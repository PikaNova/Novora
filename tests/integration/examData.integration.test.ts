import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  BUILTIN_ROLES,
  authenticateUser,
  authSql,
  changeOwnPassword,
  ensureAuthTables,
  getActor,
  makePasswordHash,
} from '../../api/_auth.js';
import { acquireGlobalWriteSlot, database, ensureTableOnce } from '../../api/_exams/db.js';
import { examPayload } from '../../api/_exams/payload.js';
import {
  handleDevicePairingCode,
  handleDevicePairingCodes,
  handleDeviceBindingOptions,
  handleDeviceCommand,
  handleDeviceRoleUpdate,
  handleDeviceRevoke,
  handleManagedDeviceSetup,
} from '../../api/_exams/routes/deviceAdminRoutes.js';
import {
  handleDeviceBinding,
  handleDeviceBindingStatus,
  handleDeviceHeartbeat,
  handleDevicePair,
} from '../../api/_exams/routes/deviceSelfRoutes.js';
import {
  handleBootstrap,
  handleClassroomSnapshot,
  handleExamDataPost,
} from '../../api/_exams/routes/examDataRoutes.js';
import { createDeviceCredential, hashDeviceSecret } from '../../api/_exams/deviceCredentials.js';
import { handleDevicePairingSettings, handleResetData } from '../../api/_exams/routes/settingsRoutes.js';
import {
  __resetRateLimiterForTests,
  consumeRateLimit,
  consumeRequestRateLimit,
  readRateLimitSetting,
} from '../../api/_rateLimiter.js';

import { handleTimeControl } from '../../api/_exams/routes/timeControlRoutes.js';
import type { ExamRow } from '../../api/_exams/types.js';
import examsHandler from '../../api/exams.js';
import usersHandler from '../../api/users.js';

type Scope = { type: 'all' | 'grade' | 'class'; gradeId?: string; classId?: string };
type Login = { id: number; token: string };

const adminPassword = process.env.ADMIN_PASSWORD ?? '';
let admin: Login;

function makeRes() {
  const calls: { statusCode?: number; body: Record<string, unknown>; headers: Record<string, unknown> } = {
    body: {},
    headers: {},
  };
  const res: VercelResponse = {
    setHeader(name: string, value: unknown) {
      calls.headers[name] = value;
      return res;
    },
    getHeader(name: string) {
      return calls.headers[name];
    },
    status(code: number) {
      calls.statusCode = code;
      return res;
    },
    json(body: unknown) {
      calls.statusCode ??= 200;
      calls.body = body as Record<string, unknown>;
      return res;
    },
    send(body: unknown) {
      calls.statusCode ??= 200;
      calls.body = body as Record<string, unknown>;
      return res;
    },
    end() {
      calls.statusCode ??= 200;
      return res;
    },
  } as unknown as VercelResponse;
  return { res, calls };
}

function makeReq(token: string, body: Record<string, unknown>): VercelRequest {
  return {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    query: {},
    cookies: {},
    body,
  } as unknown as VercelRequest;
}

function makeTopLevelReq(
  method: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  query: Record<string, string> = {},
): VercelRequest {
  return {
    method,
    headers,
    query,
    cookies: {},
    body,
  } as unknown as VercelRequest;
}

async function clearDatabase() {
  const sql = database();
  await sql`
    TRUNCATE TABLE
      app_audit_logs,
      app_user_scopes,
      app_users,
      app_roles,
      app_auth,
      app_telemetry_config,
      device_instances,
      device_pairing_codes,
      classisland_plugin_instances,
      write_throttle,
      exam_data
    RESTART IDENTITY CASCADE
  `;
  await sql`
    INSERT INTO exam_data (id, items, title, updated_at)
    VALUES (1, '[]', '', 0)
  `;
  await sql`
    INSERT INTO write_throttle (id, next_allowed_at)
    VALUES (1, 0)
  `;
}

async function releaseWriteSlot() {
  await database()`UPDATE write_throttle SET next_allowed_at = ${-Date.now()} WHERE id = 1`;
  // pg 客户端可能在前一条请求的 Promise 完成后仍有结果回调排队；给连接一个
  // tick，确保后续路由看到已释放的槽位。
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

async function seedRoles() {
  const sql = authSql();
  const now = Date.now();
  for (const role of BUILTIN_ROLES) {
    await sql`
      INSERT INTO app_roles (id, name, description, permissions, built_in, created_at, updated_at)
      VALUES (${role.id}, ${role.name}, ${role.description}, ${JSON.stringify(role.permissions)}::jsonb, TRUE, ${now}, ${now})
      ON CONFLICT (id) DO NOTHING
    `;
  }
}

async function resetDatabase(): Promise<Login> {
  await ensureTableOnce();
  await ensureAuthTables();
  await clearDatabase();
  await seedRoles();
  const login = await authenticateUser('admin', adminPassword);
  assert.ok(login, 'the integration runner must bootstrap the disposable super administrator');
  return { id: login.actor.id, token: login.token };
}

async function createUser(username: string, roleId: string, scopes: Scope[]): Promise<Login> {
  const password = await makePasswordHash(`${username}-password`);
  const now = Date.now();
  const sql = authSql();
  const rows = (await sql`
    INSERT INTO app_users (username, display_name, password_hash, password_salt, role_id, status, must_change_password, token_version, created_at, updated_at)
    VALUES (${username}, ${username}, ${password.hash}, ${password.salt}, ${roleId}, 'active', FALSE, 1, ${now}, ${now})
    RETURNING id
  `) as unknown as Array<{ id: number }>;
  const id = Number(rows[0]?.id);
  assert.ok(id > 0, 'test user must be created');
  for (const scope of scopes) {
    await sql`
      INSERT INTO app_user_scopes (user_id, scope_type, grade_id, class_id)
      VALUES (${id}, ${scope.type}, ${scope.gradeId ?? ''}, ${scope.classId ?? ''})
    `;
  }
  const login = await authenticateUser(username, `${username}-password`);
  assert.ok(login, 'test user must authenticate through the real auth path');
  return { id, token: login.token };
}

async function seedExam(input: {
  grades?: Array<Record<string, unknown>>;
  classes?: Array<Record<string, unknown>>;
  majors?: Array<Record<string, unknown>>;
  weeklyPlans?: Array<Record<string, unknown>>;
}) {
  const sql = database();
  const updatedAt = Date.now();
  await sql`
    UPDATE exam_data
    SET items = '[]'::jsonb,
        title = 'Seed exam',
        majors = ${JSON.stringify(input.majors ?? [])}::jsonb,
        active_major_id = ${input.majors?.[0]?.id ?? ''},
        alerts = NULL,
        weekly_plans = ${JSON.stringify(input.weeklyPlans ?? [])}::jsonb,
        schedule_mode = 'major-only',
        active_weekly_plan_id = '',
        active_weekly_plan_by_class = '{}'::jsonb,
        weekly_conflict_policy = NULL,
        grades = ${JSON.stringify(input.grades ?? [])}::jsonb,
        classes = ${JSON.stringify(input.classes ?? [])}::jsonb,
        initialization = '{}'::jsonb,
        updated_at = ${updatedAt}
    WHERE id = 1
  `;
}

async function readPayload() {
  const rows = (await database()`
    SELECT items, title, majors, active_major_id, alerts, weekly_plans, schedule_mode,
           active_weekly_plan_id, active_weekly_plan_by_class, weekly_conflict_policy,
           grades, classes, initialization, design_policy, major_batch_presets, exam_metadata,
           lifecycle, revisions, updated_at
    FROM exam_data WHERE id = 1
  `) as unknown as ExamRow[];
  return examPayload(rows[0] ?? {});
}

function bodyFrom(payload: ReturnType<typeof examPayload>, patch: Record<string, unknown> = {}) {
  return {
    items: payload.items,
    title: payload.title,
    majors: payload.majors,
    activeMajorId: payload.activeMajorId,
    alerts: payload.alerts,
    weeklyPlans: payload.weeklyPlans,
    scheduleMode: payload.scheduleMode,
    activeWeeklyPlanId: payload.activeWeeklyPlanId,
    activeWeeklyPlanIdByClassId: payload.activeWeeklyPlanIdByClassId,
    weeklyConflictPolicy: payload.weeklyConflictPolicy,
    grades: payload.grades,
    classes: payload.classes,
    initialization: payload.initialization,
    baseUpdatedAt: payload.updatedAt,
    ...patch,
  };
}

async function post(token: string, body: Record<string, unknown>) {
  const { res, calls } = makeRes();
  await handleExamDataPost(makeReq(token, body), res, Date.now());
  return calls;
}

async function postReset(token: string, categories: string[]) {
  const { res, calls } = makeRes();
  await handleResetData(makeReq(token, { categories }), res);
  return calls;
}

async function postDeviceRevoke(token: string, instanceId: string) {
  const { res, calls } = makeRes();
  await handleDeviceRevoke(makeReq(token, { instanceId }), res);
  return calls;
}

async function postUser(token: string, body: Record<string, unknown>) {
  const { res, calls } = makeRes();
  await usersHandler(makeReq(token, { resource: 'users', ...body }), res);
  return calls;
}

async function getAudit(token: string) {
  const { res, calls } = makeRes();
  const req = { ...makeReq(token, {}), method: 'GET', query: { resource: 'audit' } } as unknown as VercelRequest;
  await usersHandler(req, res);
  return calls;
}

async function searchAudit(token: string, query: Record<string, string> = {}) {
  const { res, calls } = makeRes();
  const req = {
    ...makeReq(token, {}),
    method: 'GET',
    query: { resource: 'audit-search', ...query },
  } as unknown as VercelRequest;
  await usersHandler(req, res);
  return calls;
}

/** 走真实的 GET /api/exams（顶层入口），用于验证 ETag 协商。 */
async function getSnapshot(token: string, headers: Record<string, string> = {}, query: Record<string, string> = {}) {
  const { res, calls } = makeRes();
  const req = makeTopLevelReq('GET', {}, { authorization: `Bearer ${token}`, ...headers }, query);
  await examsHandler(req, res);
  return calls;
}

test('快照 GET 的 ETag 协商：强 ETag 与反代改写的弱 ETag 都要命中 304', async () => {
  const first = await getSnapshot(admin.token);
  assert.equal(first.statusCode, 200);
  const etag = String(first.headers['ETag'] ?? '');
  assert.match(etag, /^"exam-\d+"$/, '应用自己发的是强 ETag');

  // 反代（openresty/nginx）gzip 之后会把 ETag 改写成 W/"..."，客户端原样回传。
  // 以前应用侧用严格相等比较，于是永远不命中 304 —— 每次轮询都重传整份快照。
  // 真实 Node 请求头是小写；这里按线上形状传（大小写不匹配会让断言失真）。
  const weak = await getSnapshot(admin.token, { 'if-none-match': `W/${etag}` });
  assert.equal(weak.statusCode, 304, '弱 ETag 必须命中，否则每次轮询都要重传整份快照');

  const strong = await getSnapshot(admin.token, { 'if-none-match': etag });
  assert.equal(strong.statusCode, 304);

  const stale = await getSnapshot(admin.token, { 'if-none-match': '"exam-9999999999999"' });
  assert.equal(stale.statusCode, 200, 'ETag 不匹配时必须返回完整快照');
  assert.ok(String(stale.body).length > 0);
});

/**
 * 域级增量读：整份快照 ~135KB（班级、科目、周测…），改一个域也会让文档版本前进、
 * 客户端随即重下整份。带 `since` 时服务端只回真的变了的域。
 */
test('快照增量读：带 since 只回变化的域，整份读取行为不变', async () => {
  // 造一份"像真的"快照：20 个班级 + 8 个科目，整份明显比增量大。
  await seedExam({
    grades: [{ id: 'g1', name: 'Grade one' }],
    classes: Array.from({ length: 20 }, (_, index) => ({
      id: `c${index + 1}`,
      gradeId: 'g1',
      name: `Class ${index + 1}`,
    })),
    majors: [
      {
        id: 'm1',
        name: '大型考试',
        items: Array.from({ length: 8 }, (_, index) => ({
          id: `i${index + 1}`,
          name: `Subject ${index + 1}`,
          startTime: '2026-09-25T09:00',
          endTime: '2026-09-25T11:00',
          enabled: true,
        })),
      },
    ],
  });
  await releaseWriteSlot();
  const seeded = await readPayload();
  const written = await post(admin.token, bodyFrom(seeded));
  assert.equal(written.statusCode, 200);

  const full = await getSnapshot(admin.token);
  assert.equal(full.statusCode, 200);
  const fullBody = JSON.parse(String(full.body)) as Record<string, unknown>;
  const revisions = fullBody.revisions as Record<string, number>;
  assert.equal(
    Object.values(revisions).every((value) => typeof value === 'number'),
    true,
    '整份快照必须带各域修订号（客户端据此判断能不能问增量）',
  );
  assert.equal(Array.isArray(fullBody.classes) && fullBody.classes.length, 20);

  // 1) 客户端手上就是最新：一个域的字段都不该下发（只回非域字段）
  const unchanged = await getSnapshot(
    admin.token,
    {},
    {
      resource: 'snapshot',
      since: JSON.stringify(revisions),
    },
  );
  assert.equal(unchanged.statusCode, 200);
  const unchangedBody = JSON.parse(String(unchanged.body)) as Record<string, unknown>;
  assert.equal(unchangedBody.partial, true);
  assert.equal(unchangedBody.classes, undefined, '没变的班级域不该再传');
  assert.equal(unchangedBody.items, undefined);
  assert.equal(unchangedBody.majors, undefined);
  assert.deepEqual(unchangedBody.revisions, revisions);
  assert.ok(
    String(unchanged.body).length * 3 < String(full.body).length,
    `增量响应要明显更小：${String(unchanged.body).length} vs ${String(full.body).length}`,
  );

  // 2) 只改提醒设置：再用旧修订号问，只回 alerts 域
  await releaseWriteSlot();
  const before = await readPayload();
  const savedAlerts = await post(admin.token, {
    alerts: { enabled: false, durationSec: 8, states: {}, custom: [], silentMode: 'all', updatedAt: Date.now() },
    baseUpdatedAt: before.updatedAt,
    baseRevisions: revisions,
  });
  assert.equal(savedAlerts.statusCode, 200);

  const delta = await getSnapshot(
    admin.token,
    {},
    {
      resource: 'snapshot',
      since: JSON.stringify(revisions),
    },
  );
  const deltaBody = JSON.parse(String(delta.body)) as Record<string, unknown>;
  assert.equal(deltaBody.partial, true);
  assert.ok(deltaBody.alerts, '变化过的 alerts 域必须下发');
  assert.equal(deltaBody.classes, undefined, '改提醒设置不该重传班级');
  assert.equal(deltaBody.items, undefined, '改提醒设置不该重传科目');
  const deltaRevisions = deltaBody.revisions as Record<string, number>;
  assert.equal(deltaRevisions.alerts, revisions.alerts + 1);
  assert.equal(deltaRevisions.classes, revisions.classes);

  // 3) 不带 since 的老客户端：仍然是整份快照，行为不变
  const plain = await getSnapshot(admin.token);
  const plainBody = JSON.parse(String(plain.body)) as Record<string, unknown>;
  assert.equal(plainBody.partial, undefined);
  assert.equal(Array.isArray(plainBody.classes) && plainBody.classes.length, 20);
  assert.equal(plainBody.alerts !== undefined, true);

  // 4) since 格式不对（缺域/不是数字）：退回整份，不猜
  const broken = await getSnapshot(admin.token, {}, { resource: 'snapshot', since: '{"major":1}' });
  const brokenBody = JSON.parse(String(broken.body)) as Record<string, unknown>;
  assert.equal(brokenBody.partial, undefined, '看不懂的 since 一律整份下发');
  assert.equal(Array.isArray(brokenBody.classes) && brokenBody.classes.length, 20);
});

beforeEach(async () => {
  assert.ok(adminPassword.length >= 16, 'the integration runner must inject a strong temporary password');
  admin = await resetDatabase();
  await __resetRateLimiterForTests();
});

after(async () => {
  await clearDatabase();
  const rows = (await database()`
    SELECT
      (SELECT COUNT(*)::int FROM exam_data) AS exam_count,
      (SELECT COUNT(*)::int FROM app_users) AS user_count,
      (SELECT COUNT(*)::int FROM app_user_scopes) AS scope_count
  `) as unknown as Array<{ exam_count: number; user_count: number; scope_count: number }>;
  assert.equal(Number(rows[0]?.exam_count), 1);
  assert.equal(Number(rows[0]?.user_count), 0);
  assert.equal(Number(rows[0]?.scope_count), 0);
});

test('database write: deleting grades and classes removes matching scopes and their former access', async () => {
  await seedExam({
    grades: [
      { id: 'g1', name: 'Grade one' },
      { id: 'g2', name: 'Grade two' },
    ],
    classes: [
      { id: 'c1', gradeId: 'g1', name: 'Class one' },
      { id: 'c2', gradeId: 'g2', name: 'Class two' },
    ],
  });
  const removedGrade = await createUser('removed-grade', 'grade_admin', [{ type: 'grade', gradeId: 'g1' }]);
  await createUser('removed-class', 'class_admin', [{ type: 'class', gradeId: 'g1', classId: 'c1' }]);
  await createUser('kept-grade', 'grade_admin', [{ type: 'grade', gradeId: 'g2' }]);
  await createUser('kept-class', 'class_admin', [{ type: 'class', gradeId: 'g2', classId: 'c2' }]);

  const current = await readPayload();
  const response = await post(
    admin.token,
    bodyFrom(current, {
      grades: [{ id: 'g2', name: 'Grade two' }],
      classes: [{ id: 'c2', gradeId: 'g2', name: 'Class two' }],
    }),
  );

  assert.equal(response.statusCode, 200);
  const scopes = (await authSql()`SELECT scope_type, grade_id, class_id FROM app_user_scopes`) as unknown as Array<{
    scope_type: string;
    grade_id: string;
    class_id: string;
  }>;
  assert.equal(
    scopes.some((scope) => scope.grade_id === 'g1' || scope.class_id === 'c1'),
    false,
  );
  assert.equal(
    scopes.some((scope) => scope.scope_type === 'grade' && scope.grade_id === 'g2'),
    true,
  );
  assert.equal(
    scopes.some((scope) => scope.scope_type === 'class' && scope.class_id === 'c2'),
    true,
  );
  assert.equal(
    scopes.some((scope) => scope.scope_type === 'all'),
    true,
  );

  const afterDeletion = await readPayload();
  await releaseWriteSlot();
  const denied = await post(
    removedGrade.token,
    bodyFrom(afterDeletion, {
      majors: [
        {
          id: 'removed-grade-major',
          name: 'No remaining scope',
          items: [],
          order: 0,
          targetGradeIds: ['g1'],
          targetClassIds: [],
        },
      ],
      activeMajorId: 'removed-grade-major',
    }),
  );
  assert.equal(denied.statusCode, 403);
});

test('database write: stale out-of-scope data cannot block or overwrite an owned quick-exam change', async () => {
  const formal = {
    id: 'formal',
    name: 'Formal server',
    items: [],
    order: 0,
    targetGradeIds: ['g1'],
    targetClassIds: [],
  };
  const ownWeekly = { id: 'own-weekly', gradeId: 'g1', classId: 'c1', name: 'Own server' };
  const otherWeekly = { id: 'other-weekly', gradeId: 'g2', classId: 'c2', name: 'Other old' };
  await seedExam({
    grades: [{ id: 'g1' }, { id: 'g2' }],
    classes: [
      { id: 'c1', gradeId: 'g1' },
      { id: 'c2', gradeId: 'g2' },
    ],
    majors: [formal],
    weeklyPlans: [ownWeekly, otherWeekly],
  });
  const classAdmin = await createUser('class-owner', 'class_admin', [{ type: 'class', gradeId: 'g1', classId: 'c1' }]);
  const stale = await readPayload();

  const newer = await readPayload();
  const superWrite = await post(
    admin.token,
    bodyFrom(newer, {
      weeklyPlans: newer.weeklyPlans.map((plan) =>
        plan.id === 'other-weekly' ? { ...plan, name: 'Other current' } : plan,
      ),
    }),
  );
  assert.equal(superWrite.statusCode, 200);
  await releaseWriteSlot();
  const current = await readPayload();

  const quick = {
    id: 'quick-owned',
    name: 'Quick owned',
    items: [{ id: 'quick-item', name: 'Math' }],
    order: 1,
    targetGradeIds: ['g1'],
    targetClassIds: ['c1'],
    source: 'quick',
    temporary: true,
    createdBy: classAdmin.id,
  };
  await releaseWriteSlot();
  await __resetRateLimiterForTests();
  const create = await post(
    classAdmin.token,
    bodyFrom(stale, {
      majors: [{ ...formal, name: 'Stale formal edit' }, quick],
      items: quick.items,
      title: quick.name,
      activeMajorId: quick.id,
      baseUpdatedAt: current.updatedAt,
    }),
  );
  assert.equal(create.statusCode, 200);
  let persisted = await readPayload();
  assert.equal(persisted.majors.find((major) => major.id === 'formal')?.name, 'Formal server');
  assert.equal(persisted.weeklyPlans.find((plan) => plan.id === 'other-weekly')?.name, 'Other current');
  assert.ok(persisted.majors.some((major) => major.id === quick.id));

  const beforeDelete = await readPayload();
  await releaseWriteSlot();
  const remove = await post(
    classAdmin.token,
    bodyFrom(beforeDelete, {
      majors: [{ ...formal, name: 'Another stale formal edit' }],
      items: [],
      title: formal.name,
      activeMajorId: formal.id,
      weeklyPlans: stale.weeklyPlans,
    }),
  );
  assert.equal(remove.statusCode, 200);
  persisted = await readPayload();
  assert.equal(
    persisted.majors.some((major) => major.id === quick.id),
    false,
  );
  assert.equal(persisted.majors.find((major) => major.id === formal.id)?.name, 'Formal server');
  assert.equal(persisted.weeklyPlans.find((plan) => plan.id === 'other-weekly')?.name, 'Other current');
});

test('database write: a class administrator cannot modify a formal exam in scope', async () => {
  const formal = {
    id: 'formal',
    name: 'Formal server',
    items: [],
    order: 0,
    targetGradeIds: ['g1'],
    targetClassIds: ['c1'],
  };
  await seedExam({ grades: [{ id: 'g1' }], classes: [{ id: 'c1', gradeId: 'g1' }], majors: [formal] });
  const classAdmin = await createUser('class-denied', 'class_admin', [{ type: 'class', gradeId: 'g1', classId: 'c1' }]);
  const current = await readPayload();

  const response = await post(
    classAdmin.token,
    bodyFrom(current, {
      majors: [{ ...formal, name: 'Forbidden formal change' }],
      title: 'Forbidden formal change',
    }),
  );

  assert.equal(response.statusCode, 403);
  assert.equal(response.body?.code, 'PERMISSION_DENIED');
  const persisted = await readPayload();
  assert.equal(persisted.majors.find((major) => major.id === formal.id)?.name, 'Formal server');
});

test('database write: concurrent writes yield exactly one success and one rejection (429 slot or 409 stale)', async () => {
  await seedExam({});
  const base = await readPayload();

  const [first, second] = await Promise.all([
    post(admin.token, bodyFrom(base, { title: 'Concurrent first' })),
    post(admin.token, bodyFrom(base, { title: 'Concurrent second' })),
  ]);

  const statuses = [first.statusCode, second.statusCode].sort();
  assert.equal(statuses[0], 200, 'exactly one concurrent writer must succeed');
  assert.ok(
    statuses[1] === 429 || statuses[1] === 409,
    `expected the second writer to be rejected (429 slot or 409 stale), got ${statuses[1]}`,
  );
  const rejected = [first, second].find((response) => response.statusCode === statuses[1]);
  if (statuses[1] === 429) assert.equal(rejected?.body?.code, 'RATE_LIMITED');
  if (statuses[1] === 409) assert.equal(rejected?.body?.code, 'DATA_CONFLICT');
  const persisted = await readPayload();
  assert.ok(['Concurrent first', 'Concurrent second'].includes(persisted.title));
});

test('database device route: a grade administrator cannot revoke a device in another grade', async () => {
  await seedExam({
    grades: [{ id: 'g1' }, { id: 'g2' }],
    classes: [
      { id: 'c1', gradeId: 'g1' },
      { id: 'c2', gradeId: 'g2' },
    ],
  });
  const gradeAdmin = await createUser('device-scope-admin', 'grade_admin', [{ type: 'grade', gradeId: 'g1' }]);
  await database()`INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, updated_at)
    VALUES ('other-grade-device', 'g2', 'c2', FALSE, ${Date.now()})`;

  const response = await postDeviceRevoke(gradeAdmin.token, 'other-grade-device');
  assert.equal(response.statusCode, 403);
  const rows =
    (await database()`SELECT revoked FROM device_instances WHERE instance_id='other-grade-device'`) as unknown as Array<{
      revoked: boolean;
    }>;
  assert.equal(rows[0]?.revoked, false);
  const denied =
    await authSql()`SELECT result FROM app_audit_logs WHERE action='device.revoke' AND resource_id='other-grade-device'`;
  assert.equal(denied[0]?.result, 'rejected');
});

test('database audit search: revoking a device is visible to an all-scope administrator', async () => {
  await database()`INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, updated_at)
    VALUES ('audit-device', 'g1', 'c1', FALSE, ${Date.now()})`;
  const response = await postDeviceRevoke(admin.token, 'audit-device');
  assert.equal(response.statusCode, 200);
  const result = await searchAudit(admin.token, { action: 'device.revoke', target: 'audit-device' });
  assert.equal(result.statusCode, 200);
  const logs = Array.isArray(result.body.logs) ? result.body.logs : [];
  assert.equal(logs.length, 1);
  assert.equal(logs[0].resourceId, 'audit-device');
  assert.equal(logs[0].username, 'admin');
  assert.equal(logs[0].result, 'success');
});

test('database device route: audit failure rolls back device revocation', async () => {
  const sql = database();
  await sql`INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, updated_at)
    VALUES ('audit-rollback-device', 'g1', 'c1', FALSE, ${Date.now()})`;
  await sql`CREATE OR REPLACE FUNCTION test_reject_device_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action = 'device.revoke' THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$`;
  await sql`CREATE TRIGGER test_reject_device_audit BEFORE INSERT ON app_audit_logs
    FOR EACH ROW EXECUTE FUNCTION test_reject_device_audit()`;
  try {
    await assert.rejects(postDeviceRevoke(admin.token, 'audit-rollback-device'));
    const rows =
      await sql`SELECT revoked, grade_id, class_id FROM device_instances WHERE instance_id='audit-rollback-device'`;
    assert.equal(rows[0]?.revoked, false);
    assert.equal(rows[0]?.grade_id, 'g1');
    assert.equal(rows[0]?.class_id, 'c1');
  } finally {
    await sql`DROP TRIGGER IF EXISTS test_reject_device_audit ON app_audit_logs`;
    await sql`DROP FUNCTION IF EXISTS test_reject_device_audit()`;
  }
});

test('exam snapshot audits object changes atomically and rejects conflicts without audit events', async () => {
  const sql = database();
  await seedExam({
    grades: [
      { id: 'g1', name: 'Old' },
      { id: 'g2', name: 'Removed' },
    ],
  });
  const before = await readPayload();
  const saved = await post(admin.token, {
    grades: [
      { id: 'g1', name: 'New' },
      { id: 'g3', name: 'Added' },
    ],
    baseUpdatedAt: before.updatedAt,
  });
  assert.equal(saved.statusCode, 200);
  const events = await sql`SELECT action, resource_id, detail FROM app_audit_logs
    WHERE action LIKE 'exam-data.grade.%' ORDER BY resource_id`;
  assert.deepEqual(
    events.map((row) => [row.action, row.resource_id]),
    [
      ['exam-data.grade.edit', 'g1'],
      ['exam-data.grade.delete', 'g2'],
      ['exam-data.grade.create', 'g3'],
    ],
  );
  assert.equal((events[0].detail as Record<string, unknown>).oldName, 'Old');
  assert.equal((events[0].detail as Record<string, unknown>).newName, 'New');
  await releaseWriteSlot();
  const conflict = await post(admin.token, {
    grades: [{ id: 'g4', name: 'Conflict' }],
    baseUpdatedAt: before.updatedAt,
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal((await sql`SELECT id FROM app_audit_logs WHERE action LIKE 'exam-data.grade.%'`).length, 3);
});

test('exam snapshot rolls back when object audit fails', async () => {
  const sql = database();
  await seedExam({ grades: [{ id: 'g1', name: 'Old' }] });
  const before = await readPayload();
  await sql`ALTER TABLE app_audit_logs ADD CONSTRAINT audit_grade_test CHECK (action <> 'exam-data.grade.edit') NOT VALID`;
  try {
    await assert.rejects(post(admin.token, { grades: [{ id: 'g1', name: 'New' }], baseUpdatedAt: before.updatedAt }));
    const after = await readPayload();
    assert.deepEqual(after.grades, before.grades);
    assert.equal(after.updatedAt, before.updatedAt);
    assert.equal((await sql`SELECT id FROM app_audit_logs WHERE action='exam-data.update'`).length, 0);
  } finally {
    await sql`ALTER TABLE app_audit_logs DROP CONSTRAINT audit_grade_test`;
  }
});

test('database audit failure rolls back device role and time-control changes', async () => {
  const sql = database();
  await seedExam({ grades: [{ id: 'g1' }], classes: [{ id: 'c1', gradeId: 'g1' }] });
  await sql`INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, is_management, updated_at)
    VALUES ('role-rollback-device', 'g1', 'c1', FALSE, FALSE, ${Date.now()})`;
  const beforeTime = await sql`SELECT offset_ms, revision FROM app_time_control WHERE id=1`;
  await sql`CREATE OR REPLACE FUNCTION test_reject_role_time_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action IN ('device.role.management', 'settings.time-sync.offset') THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$`;
  await sql`CREATE TRIGGER test_reject_role_time_audit BEFORE INSERT ON app_audit_logs
    FOR EACH ROW EXECUTE FUNCTION test_reject_role_time_audit()`;
  try {
    const roleResponse = makeRes();
    await assert.rejects(
      handleDeviceRoleUpdate(
        makeReq(admin.token, {
          instanceId: 'role-rollback-device',
          targetRole: 'management',
        }),
        roleResponse.res,
      ),
    );
    const device =
      await sql`SELECT grade_id, class_id, is_management FROM device_instances WHERE instance_id='role-rollback-device'`;
    assert.equal(device[0]?.grade_id, 'g1');
    assert.equal(device[0]?.class_id, 'c1');
    assert.equal(device[0]?.is_management, false);
    await releaseWriteSlot();
    const timeResponse = makeRes();
    await assert.rejects(
      handleTimeControl(makeReq(admin.token, { operation: 'set-offset', offsetMs: 5000 }), timeResponse.res),
    );
    const afterTime = await sql`SELECT offset_ms, revision FROM app_time_control WHERE id=1`;
    assert.deepEqual(afterTime, beforeTime);
  } finally {
    await sql`DROP TRIGGER IF EXISTS test_reject_role_time_audit ON app_audit_logs`;
    await sql`DROP FUNCTION IF EXISTS test_reject_role_time_audit()`;
  }
});

test('database audit failure rolls back an own-password change', async () => {
  const sql = authSql();
  const before = await sql`SELECT password_hash, password_salt, token_version FROM app_users WHERE id=${admin.id}`;
  await sql`CREATE OR REPLACE FUNCTION test_reject_password_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action = 'user.password.change' THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$`;
  await sql`CREATE TRIGGER test_reject_password_audit BEFORE INSERT ON app_audit_logs
    FOR EACH ROW EXECUTE FUNCTION test_reject_password_audit()`;
  try {
    await assert.rejects(changeOwnPassword(admin.id, adminPassword, 'replacement-password'));
    const after = await sql`SELECT password_hash, password_salt, token_version FROM app_users WHERE id=${admin.id}`;
    assert.deepEqual(after, before);
  } finally {
    await sql`DROP TRIGGER IF EXISTS test_reject_password_audit ON app_audit_logs`;
    await sql`DROP FUNCTION IF EXISTS test_reject_password_audit()`;
  }
  const result = await changeOwnPassword(admin.id, adminPassword, 'replacement-password');
  assert.equal(result.ok, true);
  const audits = await sql`SELECT username, result FROM app_audit_logs WHERE action='user.password.change'`;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].username, 'admin');
  assert.equal(audits[0].result, 'success');
});

test('database audit failure rolls back a new device command', async () => {
  const sql = database();
  await sql`INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, is_management, updated_at)
    VALUES ('command-rollback-device', 'g1', 'c1', FALSE, FALSE, ${Date.now()})`;
  await sql`CREATE OR REPLACE FUNCTION test_reject_command_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action LIKE 'device.command.%' THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$`;
  await sql`CREATE TRIGGER test_reject_command_audit BEFORE INSERT ON app_audit_logs
    FOR EACH ROW EXECUTE FUNCTION test_reject_command_audit()`;
  try {
    await assert.rejects(
      handleDeviceCommand(
        makeReq(admin.token, {
          instanceId: 'command-rollback-device',
          commandAction: 'pause',
          idempotencyKey: 'rollback-command',
        }),
        makeRes().res,
      ),
    );
    const commands = await sql`SELECT id FROM device_commands WHERE instance_id='command-rollback-device'`;
    assert.equal(commands.length, 0);
    const devices =
      await sql`SELECT temporary_command FROM device_instances WHERE instance_id='command-rollback-device'`;
    assert.equal(devices[0]?.temporary_command, null);
  } finally {
    await sql`DROP TRIGGER IF EXISTS test_reject_command_audit ON app_audit_logs`;
    await sql`DROP FUNCTION IF EXISTS test_reject_command_audit()`;
  }
});

test('database reset route: a scoped actor with reset permission cannot reset school data', async () => {
  await seedExam({ grades: [{ id: 'g1' }], classes: [{ id: 'c1', gradeId: 'g1' }] });
  const now = Date.now();
  await authSql()`INSERT INTO app_roles (id, name, description, permissions, built_in, created_at, updated_at)
    VALUES ('scoped_reset', 'Scoped reset', '', ${JSON.stringify(['initialization.run'])}::jsonb, FALSE, ${now}, ${now})`;
  const scopedActor = await createUser('scoped-reset-admin', 'scoped_reset', [{ type: 'grade', gradeId: 'g1' }]);

  const response = await postReset(scopedActor.token, ['school']);
  assert.equal(response.statusCode, 403);
  const persisted = await readPayload();
  assert.equal(
    persisted.grades.some((grade) => grade.id === 'g1'),
    true,
  );
});

test('device receipt writes audit once and rolls back when audit fails', async () => {
  const sql = database();
  const now = Date.now();
  const credential = createDeviceCredential();
  await sql`INSERT INTO device_instances (instance_id, device_credential_hash, updated_at) VALUES ('receipt-test', ${hashDeviceSecret(credential)}, ${now})`;
  await sql`INSERT INTO device_commands (id, instance_id, action, created_at, status) VALUES ('receipt-1', 'receipt-test', 'pause', ${now}, 'claimed')`;
  const heartbeat = async () => {
    const { res, calls } = makeRes();
    await handleDeviceHeartbeat(
      makeTopLevelReq(
        'POST',
        { instanceId: 'receipt-test', acknowledgedCommandId: 'receipt-1', currentExam: 'active' },
        { authorization: `Bearer ${credential}` },
      ),
      res,
    );
    return calls;
  };
  await sql`ALTER TABLE app_audit_logs ADD CONSTRAINT audit_receipt_test CHECK (action <> 'device.command.result') NOT VALID`;
  try {
    await assert.rejects(heartbeat());
    assert.equal((await sql`SELECT status FROM device_commands WHERE id='receipt-1'`)[0].status, 'claimed');
  } finally {
    await sql`ALTER TABLE app_audit_logs DROP CONSTRAINT audit_receipt_test`;
  }
  assert.equal((await heartbeat()).statusCode, 200);
  assert.equal((await heartbeat()).statusCode, 200);
  assert.equal(
    (await sql`SELECT id FROM app_audit_logs WHERE action='device.command.result' AND detail->>'commandId'='receipt-1'`)
      .length,
    1,
  );
  await sql`INSERT INTO device_commands (id, instance_id, action, created_at, status, expires_at) VALUES ('expired-1', 'receipt-test', 'end', ${now}, 'pending', ${now - 1})`;
  await heartbeat();
  await heartbeat();
  assert.equal((await sql`SELECT status FROM device_commands WHERE id='expired-1'`)[0].status, 'expired');
  assert.equal(
    (await sql`SELECT id FROM app_audit_logs WHERE action='device.command.result' AND detail->>'commandId'='expired-1'`)
      .length,
    1,
  );
});

test('database users route: user creation writes scopes and audit together', async () => {
  const response = await postUser(admin.token, {
    action: 'create',
    username: 'new-admin',
    displayName: 'New admin',
    password: 'strong-password',
    roleId: 'grade_admin',
    scopes: [{ type: 'grade', gradeId: 'g1' }],
  });
  assert.equal(response.statusCode, 200);
  const users = await authSql()`SELECT id FROM app_users WHERE username='new-admin'`;
  assert.equal(users.length, 1);
  const scopeRows = await authSql()`SELECT grade_id FROM app_user_scopes WHERE user_id=${users[0].id}`;
  assert.equal(scopeRows[0].grade_id, 'g1');
  const audits = await authSql()`SELECT resource_id FROM app_audit_logs WHERE action='user.create'`;
  assert.equal(audits[0].resource_id, String(users[0].id));
});

test('database users route: audit failure rolls back user creation', async () => {
  const sql = authSql();
  await sql`ALTER TABLE app_audit_logs ADD CONSTRAINT audit_create_test CHECK (action <> 'user.create') NOT VALID`;
  try {
    const response = await postUser(admin.token, {
      action: 'create',
      username: 'audit-rollback',
      displayName: 'Rollback',
      password: 'strong-password',
      roleId: 'grade_admin',
      scopes: [{ type: 'grade', gradeId: 'g1' }],
    });
    assert.notEqual(response.statusCode, 200);
    assert.equal((await sql`SELECT id FROM app_users WHERE username='audit-rollback'`).length, 0);
  } finally {
    await sql`ALTER TABLE app_audit_logs DROP CONSTRAINT audit_create_test`;
  }
});

test('database users route: role changes invalidate the old token', async () => {
  const target = await createUser('role-change-target', 'grade_admin', [{ type: 'grade', gradeId: 'g1' }]);
  const response = await postUser(admin.token, {
    action: 'update',
    id: target.id,
    displayName: 'Role change target',
    roleId: 'viewer',
    status: 'active',
    scopes: [{ type: 'grade', gradeId: 'g1' }],
  });
  assert.equal(response.statusCode, 200);
  assert.equal(await getActor(target.token), null);
});

test('database roles route: 权限变化让该角色的账号重新登录，只改说明不动会话', async () => {
  const roleName = `权限探针角色-${Date.now().toString(36)}`;
  const created = await postUser(admin.token, {
    resource: 'roles',
    action: 'save',
    name: roleName,
    description: 'integration probe',
    permissions: ['overview.read'],
  });
  assert.equal(created.statusCode, 200);
  const roleId = (created.body?.roles as Array<{ id: string; name: string }>).find(
    (role) => role.name === roleName,
  )?.id;
  assert.ok(roleId, '新建的角色必须出现在返回列表里');

  const member = await createUser('role-perm-member', roleId, [{ type: 'grade', gradeId: 'g1' }]);
  assert.ok(await getActor(member.token), '改权限之前该账号的令牌可用');

  // 只改说明：不动会话
  const renamed = await postUser(admin.token, {
    resource: 'roles',
    action: 'save',
    id: roleId,
    name: roleName,
    description: 'integration probe v2',
    permissions: ['overview.read'],
  });
  assert.equal(renamed.statusCode, 200);
  assert.equal(Number(renamed.body?.sessionsInvalidated ?? -1), 0, '只改说明不该踢人');
  assert.ok(await getActor(member.token), '只改说明时令牌仍然可用');

  // 改权限：该角色的账号必须重新登录（客户端权限是登录时缓存的，不失效就会前端后端不一致）
  const changed = await postUser(admin.token, {
    resource: 'roles',
    action: 'save',
    id: roleId,
    name: roleName,
    description: 'integration probe v2',
    permissions: ['overview.read', 'major.read'],
  });
  assert.equal(changed.statusCode, 200);
  assert.equal(Number(changed.body?.sessionsInvalidated), 1, '应当报告 1 个会话被失效');
  assert.equal(await getActor(member.token), null, '旧令牌必须失效');

  const versions = (await authSql()`SELECT token_version FROM app_users WHERE id=${member.id}`) as unknown as Array<{
    token_version: number;
  }>;
  assert.equal(Number(versions[0]?.token_version), 2, 'token_version 应当 +1');
});

test('database audit route: an all-scope administrator receives recent login failure alerts', async () => {
  const now = Date.now();
  for (const offset of [0, 1_000, 2_000]) {
    await authSql()`INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, grade_id, class_id, detail, created_at)
      VALUES (NULL, 'login-alert-target', 'auth.login.failed', 'user', '', '', '', NULL, ${now - offset})`;
  }
  const response = await getAudit(admin.token);
  assert.equal(response.statusCode, 200);
  const alerts = Array.isArray(response.body?.loginFailureAlerts) ? response.body.loginFailureAlerts : [];
  assert.equal(
    alerts.some(
      (alert: { username?: string; failureCount?: number }) =>
        alert.username === 'login-alert-target' && alert.failureCount === 3,
    ),
    true,
  );
});

test('database audit search: filters and only exposes whitelisted device command details', async () => {
  const now = Date.now();
  await authSql()`INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, detail, created_at)
    VALUES (NULL, 'audit-search-user', 'exam.publish', 'exam_record', 'audit-exam', '{"secret":"private"}'::jsonb, ${now})`;
  const filtered = await searchAudit(admin.token, { username: 'audit-search-user', action: 'exam.publish' });
  assert.equal(filtered.statusCode, 200);
  const logs = Array.isArray(filtered.body?.logs) ? filtered.body.logs : [];
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.resourceId, 'audit-exam');
  assert.equal(typeof logs[0]?.id, 'number');
  assert.equal(logs[0]?.detail, null, 'non-device audit details remain private');
  const legacy = await getAudit(admin.token);
  const legacyLogs = Array.isArray(legacy.body.logs) ? legacy.body.logs : [];
  assert.equal(legacyLogs.find((row: { action: string }) => row.action === 'exam.publish')?.detail, null);
  await authSql()`INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, detail, created_at)
    VALUES (NULL, 'device-result-user', 'device.command.result', 'device', 'classroom-1',
      '{"commandId":"cmd-1","commandAction":"pause","status":"acknowledged","private":"omit"}'::jsonb, ${now + 1})`;
  const deviceResult = await searchAudit(admin.token, { action: 'device.command.result' });
  const deviceLogs = Array.isArray(deviceResult.body?.logs) ? deviceResult.body.logs : [];
  assert.deepEqual(deviceLogs[0]?.detail, {
    commandId: 'cmd-1',
    commandAction: 'pause',
    status: 'acknowledged',
  });
  const invalid = await searchAudit(admin.token, { from: String(now), to: String(now - 1) });
  assert.equal(invalid.statusCode, 400);
});

test('database audit search filters recorded results and preserves unknown history', async () => {
  const now = Date.now();
  for (const result of ['success', 'failed', 'rejected', null]) {
    await authSql()`INSERT INTO app_audit_logs (username, action, result, created_at)
      VALUES ('result-filter-test', 'test.result', ${result}, ${now})`;
  }
  for (const result of ['success', 'failed', 'rejected', 'unknown']) {
    const response = await searchAudit(admin.token, { username: 'result-filter-test', result });
    assert.equal(response.statusCode, 200);
    const logs = Array.isArray(response.body.logs) ? response.body.logs : [];
    assert.equal(logs.length, 1);
    assert.equal(logs[0].result, result === 'unknown' ? null : result);
  }
  const invalid = await searchAudit(admin.token, { result: 'unexpected' });
  assert.equal(invalid.statusCode, 400);
});

test('database audit search combines categories and result filters', async () => {
  const now = Date.now();
  for (const [action, result] of [
    ['auth.login.failed', 'failed'],
    ['exam-data.grade.create', 'success'],
    ['exam.record.pause', 'success'],
    ['device.command.result', 'failed'],
    ['backup.restore', 'success'],
    ['legacy.event', null],
  ]) {
    await authSql()`INSERT INTO app_audit_logs (username, action, result, created_at)
      VALUES ('category-filter-test', ${action}, ${result}, ${now})`;
  }
  for (const [category, expected] of [
    ['account', 1],
    ['exam', 2],
    ['device', 1],
    ['system', 1],
    ['other', 1],
  ] as const) {
    const response = await searchAudit(admin.token, { username: 'category-filter-test', category });
    assert.equal(response.statusCode, 200);
    assert.equal(Array.isArray(response.body.logs) ? response.body.logs.length : 0, expected);
  }
  const filtered = await searchAudit(admin.token, {
    username: 'category-filter-test',
    category: 'device',
    result: 'failed',
  });
  assert.equal(Array.isArray(filtered.body.logs) ? filtered.body.logs.length : 0, 1);
  assert.equal((await searchAudit(admin.token, { category: 'invalid' })).statusCode, 400);
});

test('database audit reads follow the assigned role permission', async () => {
  const now = Date.now();
  await authSql()`INSERT INTO app_roles (id, name, description, permissions, built_in, created_at, updated_at)
    VALUES ('audit_all', 'Audit all', '', '["audit.read"]'::jsonb, FALSE, ${now}, ${now})`;
  const other = await createUser('audit-all-user', 'audit_all', [{ type: 'all' }]);
  assert.equal((await getAudit(other.token)).statusCode, 200);
  assert.equal((await searchAudit(other.token)).statusCode, 200);
  const scoped = await createUser('audit-scoped-user', 'audit_all', [{ type: 'grade', gradeId: 'g1' }]);
  assert.equal((await getAudit(scoped.token)).statusCode, 200);
  assert.equal((await searchAudit(scoped.token)).statusCode, 200);
  const denied = await createUser('audit-denied-user', 'viewer', [{ type: 'all' }]);
  assert.equal((await getAudit(denied.token)).statusCode, 403);
  assert.equal((await searchAudit(denied.token)).statusCode, 403);
  assert.equal((await getAudit(admin.token)).statusCode, 200);
});

test('database transaction: a later foreign-key failure rolls back the earlier write', async () => {
  const target = await createUser('rollback-target', 'grade_admin', [{ type: 'grade', gradeId: 'g1' }]);

  await assert.rejects(() =>
    authSql().transaction((transaction) => [
      transaction`UPDATE app_users SET display_name='must-rollback' WHERE id=${target.id}`,
      transaction`INSERT INTO app_user_scopes (user_id, scope_type, grade_id, class_id)
      VALUES (999999999, 'grade', 'missing-user-scope', '')`,
    ]),
  );

  const rows = (await authSql()`SELECT display_name FROM app_users WHERE id=${target.id}`) as unknown as Array<{
    display_name: string;
  }>;
  assert.equal(rows[0]?.display_name, 'rollback-target');
});

test('database reset route: a full reset clears exam and device state together', async () => {
  await seedExam({
    grades: [{ id: 'g1' }],
    classes: [{ id: 'c1', gradeId: 'g1' }],
    majors: [{ id: 'm1', name: 'Exam', items: [], order: 0, targetGradeIds: ['g1'], targetClassIds: ['c1'] }],
    weeklyPlans: [{ id: 'w1', gradeId: 'g1', classId: 'c1', name: 'Weekly' }],
  });
  const now = Date.now();
  await database()`INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, updated_at)
    VALUES ('reset-device', 'g1', 'c1', FALSE, ${now})`;
  await database()`INSERT INTO classisland_plugin_instances (plugin_instance_id, client_secret_hash, viewer_instance_id, paired, created_at, updated_at)
    VALUES ('reset-plugin', 'hash', 'reset-device', TRUE, ${now}, ${now})`;

  const response = await postReset(admin.token, ['all']);
  assert.equal(response.statusCode, 200);
  const payload = await readPayload();
  assert.equal(Number(response.body.updatedAt), payload.updatedAt, '重置响应必须返回实际落库的快照版本');
  assert.deepEqual(payload.majors, []);
  assert.deepEqual(payload.grades, []);
  assert.deepEqual(payload.classes, []);
  assert.deepEqual(payload.weeklyPlans, []);
  const devices = (await database()`SELECT COUNT(*)::int AS count FROM device_instances`) as unknown as Array<{
    count: number;
  }>;
  const plugins =
    (await database()`SELECT COUNT(*)::int AS count FROM classisland_plugin_instances`) as unknown as Array<{
      count: number;
    }>;
  assert.equal(Number(devices[0]?.count), 0);
  assert.equal(Number(plugins[0]?.count), 0);
});

test('database device route: replacing a class device revokes and unpairs the old binding', async () => {
  await seedExam({ grades: [{ id: 'g1' }], classes: [{ id: 'c1', gradeId: 'g1' }] });
  const first = makeRes();
  await handleManagedDeviceSetup(
    makeReq(admin.token, {
      instanceId: 'device-a',
      gradeId: 'g1',
      classId: 'c1',
    }),
    first.res,
  );
  assert.equal(first.calls.statusCode, 200);
  const now = Date.now();
  await database()`INSERT INTO classisland_plugin_instances (plugin_instance_id, client_secret_hash, viewer_instance_id, grade_id, class_id, paired, created_at, updated_at)
    VALUES ('plugin-a', 'hash', 'device-a', 'g1', 'c1', TRUE, ${now}, ${now})`;

  const second = makeRes();
  await releaseWriteSlot();
  await handleManagedDeviceSetup(
    makeReq(admin.token, {
      instanceId: 'device-b',
      gradeId: 'g1',
      classId: 'c1',
      replaceExisting: true,
    }),
    second.res,
  );
  assert.equal(second.calls.statusCode, 200);
  const devices =
    (await database()`SELECT instance_id, revoked, grade_id, class_id FROM device_instances ORDER BY instance_id`) as unknown as Array<{
      instance_id: string;
      revoked: boolean;
      grade_id: string;
      class_id: string;
    }>;
  assert.deepEqual(devices, [
    { instance_id: 'device-a', revoked: true, grade_id: '', class_id: '' },
    { instance_id: 'device-b', revoked: false, grade_id: 'g1', class_id: 'c1' },
  ]);
  const plugins =
    (await database()`SELECT paired, grade_id, class_id FROM classisland_plugin_instances WHERE plugin_instance_id='plugin-a'`) as unknown as Array<{
      paired: boolean;
      grade_id: string;
      class_id: string;
    }>;
  assert.deepEqual(plugins, [{ paired: false, grade_id: '', class_id: '' }]);
});

test('database device auth: one-time pairing issues a credential and setup rotation invalidates it', async () => {
  await seedExam({
    grades: [{ id: 'g1' }],
    classes: [
      { id: 'c1', gradeId: 'g1' },
      { id: 'c2', gradeId: 'g1' },
    ],
  });
  const disabledIssue = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c1' }), disabledIssue.res);
  assert.equal(disabledIssue.calls.statusCode, 403, 'pairing codes are opt-in');

  await releaseWriteSlot();
  const enabled = makeRes();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: true }), enabled.res);
  assert.equal(enabled.calls.statusCode, 200);

  const issued = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c1' }), issued.res);
  assert.equal(issued.calls.statusCode, 200);
  const code = String(issued.calls.body.code ?? '');
  assert.match(code, /^\d{6}$/);

  const paired = makeRes();
  await releaseWriteSlot();
  await handleDevicePair(makeTopLevelReq('POST', { instanceId: 'paired-device', code }), paired.res);
  assert.equal(paired.calls.statusCode, 200);
  const credential = String(paired.calls.body.deviceCredential ?? '');
  assert.ok(credential);

  const nextClassCode = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c2' }), nextClassCode.res);
  assert.equal(nextClassCode.calls.statusCode, 200);
  const rebound = makeRes();
  await releaseWriteSlot();
  await handleDevicePair(
    makeTopLevelReq('POST', { instanceId: 'paired-device', code: nextClassCode.calls.body.code }),
    rebound.res,
  );
  assert.equal(
    rebound.calls.statusCode,
    200,
    'a valid single-use code authorizes enrollment without the old credential',
  );
  assert.deepEqual(rebound.calls.body.binding, { gradeId: 'g1', classId: 'c2', revoked: false, isManagement: false });
  const rotatedCredential = String(rebound.calls.body.deviceCredential ?? '');
  assert.ok(rotatedCredential);

  const reusedCode = makeRes();
  await handleDevicePair(makeTopLevelReq('POST', { instanceId: 'other-device', code }), reusedCode.res);
  assert.equal(reusedCode.calls.statusCode, 400, 'pairing codes are single use');

  const anonymousHeartbeat = makeRes();
  await handleDeviceHeartbeat(makeTopLevelReq('POST', { instanceId: 'paired-device' }), anonymousHeartbeat.res);
  assert.equal(anonymousHeartbeat.calls.statusCode, 401);

  const authenticatedHeartbeat = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq('POST', { instanceId: 'paired-device' }, { authorization: `Bearer ${rotatedCredential}` }),
    authenticatedHeartbeat.res,
  );
  assert.equal(authenticatedHeartbeat.calls.statusCode, 200);
  const previousCredentialHeartbeat = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq('POST', { instanceId: 'paired-device' }, { authorization: `Bearer ${credential}` }),
    previousCredentialHeartbeat.res,
  );
  assert.equal(previousCredentialHeartbeat.calls.statusCode, 401, 'pairing rotates the previous credential');

  await releaseWriteSlot();
  const nextIssued = makeRes();
  await handleDeviceRevoke(makeReq(admin.token, { instanceId: 'paired-device' }), nextIssued.res);
  assert.equal(nextIssued.calls.statusCode, 200);
  await releaseWriteSlot();
  const anotherCode = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c1' }), anotherCode.res);
  assert.equal(anotherCode.calls.statusCode, 200);
  const disabled = makeRes();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: false }), disabled.res);
  assert.equal(disabled.calls.statusCode, 200);
  const afterDisable = makeRes();
  await handleDevicePair(
    makeTopLevelReq('POST', { instanceId: 'after-disable', code: anotherCode.calls.body.code }),
    afterDisable.res,
  );
  assert.equal(afterDisable.calls.statusCode, 400, 'disabling pairing invalidates outstanding codes');

  const setup = makeRes();
  await releaseWriteSlot();
  await handleManagedDeviceSetup(
    makeReq(admin.token, { instanceId: 'paired-device', gradeId: 'g1', classId: 'c1' }),
    setup.res,
  );
  assert.equal(setup.calls.statusCode, 200);
  const oldCredentialHeartbeat = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq('POST', { instanceId: 'paired-device' }, { authorization: `Bearer ${credential}` }),
    oldCredentialHeartbeat.res,
  );
  assert.equal(oldCredentialHeartbeat.calls.statusCode, 401, 'setup rotation invalidates the prior credential');

  const newCredential = String(setup.calls.body.deviceCredential);
  const rotatedHeartbeat = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq('POST', { instanceId: 'paired-device' }, { authorization: `Bearer ${newCredential}` }),
    rotatedHeartbeat.res,
  );
  assert.equal(rotatedHeartbeat.calls.statusCode, 200);
  await releaseWriteSlot();
  const revoked = makeRes();
  await handleDeviceRevoke(makeReq(admin.token, { instanceId: 'paired-device' }), revoked.res);
  assert.equal(revoked.calls.statusCode, 200);
  const revokedHeartbeat = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq('POST', { instanceId: 'paired-device' }, { authorization: `Bearer ${newCredential}` }),
    revokedHeartbeat.res,
  );
  assert.equal(revokedHeartbeat.calls.statusCode, 401);
});

test('database device pairing setting survives stale exam snapshot writes', async () => {
  await seedExam({ grades: [], classes: [] });
  await database()`UPDATE exam_data SET exam_metadata='{"devicePairingCodesEnabled": true, "devicePairingCodeMinutes": 45, "devicePairingAllowReplacement": true}'::jsonb WHERE id=1`;
  await releaseWriteSlot();
  const staleSnapshot = await readPayload();
  const written = await post(admin.token, bodyFrom(staleSnapshot, { metadata: {} }));
  assert.equal(written.statusCode, 200);
  const rows =
    (await database()`SELECT exam_metadata->>'devicePairingCodesEnabled' AS enabled FROM exam_data WHERE id=1`) as unknown as Array<{
      enabled: string;
    }>;
  assert.equal(rows[0]?.enabled, 'true');
  const metadata = (await database()`SELECT exam_metadata FROM exam_data WHERE id=1`)[0].exam_metadata as Record<
    string,
    unknown
  >;
  assert.equal(metadata.devicePairingCodeMinutes, 45);
  assert.equal(metadata.devicePairingAllowReplacement, true, 'stale snapshots cannot overwrite the replacement policy');
});

test('classroom snapshot authenticates binding and blocks cross-class and anonymous reads', async () => {
  await seedExam({
    grades: [{ id: 'g1' }],
    classes: [
      { id: 'c1', gradeId: 'g1' },
      { id: 'c2', gradeId: 'g1' },
    ],
    majors: [
      { id: 'm1', targetClassIds: ['c1'], items: [] },
      { id: 'm2', targetClassIds: ['c2'], items: [] },
    ],
  });
  const credential = createDeviceCredential();
  await database()`INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, is_management, device_credential_hash, updated_at)
    VALUES ('scoped-device', 'g1', 'c1', FALSE, FALSE, ${hashDeviceSecret(credential)}, ${Date.now()})`;
  const query = { action: 'classroom-snapshot', instanceId: 'scoped-device', gradeId: 'g1', classId: 'c2' };
  const headers = { authorization: `Bearer ${credential}` };
  const scoped = makeRes();
  await handleClassroomSnapshot(makeTopLevelReq('GET', {}, headers, query), scoped.res, Date.now());
  assert.equal(scoped.calls.statusCode, 200);
  assert.deepEqual(
    (scoped.calls.body.classes as Array<{ id: string }>).map(({ id }) => id),
    ['c1'],
  );
  assert.deepEqual(
    (scoped.calls.body.majors as Array<{ id: string }>).map(({ id }) => id),
    ['m1'],
  );
  assert.equal(scoped.calls.headers['Cache-Control'], 'private, no-store');
  const ordinaryDeviceRead = makeRes();
  await examsHandler(makeTopLevelReq('GET', {}, headers, { classId: 'c2', gradeId: 'other' }), ordinaryDeviceRead.res);
  assert.equal(ordinaryDeviceRead.calls.statusCode, 200);
  assert.deepEqual(
    (ordinaryDeviceRead.calls.body.classes as Array<{ id: string }>).map(({ id }) => id),
    ['c1'],
    'classroom device scope must come from its database credential binding, not query parameters',
  );
  const anonymous = makeRes();
  await examsHandler(makeTopLevelReq('GET'), anonymous.res);
  assert.equal(anonymous.calls.statusCode, 401);
  const bootstrap = makeRes();
  await handleBootstrap(makeTopLevelReq('GET', {}, {}, { instanceId: 'new-device' }), bootstrap.res, Date.now());
  assert.deepEqual(bootstrap.calls.body.classes, []);
  assert.deepEqual(bootstrap.calls.body.majors, []);
  await database()`UPDATE device_instances SET revoked=TRUE WHERE instance_id='scoped-device'`;
  const revoked = makeRes();
  await handleClassroomSnapshot(makeTopLevelReq('GET', {}, headers, query), revoked.res, Date.now());
  assert.equal(revoked.calls.statusCode, 403);
});

test('database audit: changed revision domains are classified without attributing stale unrelated changes', async () => {
  const initial = await readPayload();
  const baseRevisions = initial.revisions;
  await releaseWriteSlot();
  const first = await post(admin.token, {
    grades: [{ id: 'g1', name: 'Grade one' }],
    baseUpdatedAt: initial.updatedAt,
    baseRevisions,
  });
  assert.equal(first.statusCode, 200);
  await releaseWriteSlot();
  const second = await post(admin.token, {
    alerts: { enabled: false, durationSec: 8, states: {}, custom: [], silentMode: 'all', updatedAt: Date.now() },
    baseUpdatedAt: initial.updatedAt,
    baseRevisions,
  });
  assert.equal(second.statusCode, 200);
  const rows =
    (await authSql()`SELECT action FROM app_audit_logs WHERE action LIKE 'exam-data.%' AND action <> 'exam-data.update' ORDER BY id`) as Array<{
      action: string;
    }>;
  assert.deepEqual(
    rows.map((row) => row.action),
    ['exam-data.grade.create', 'exam-data.alerts.update'],
  );
});

test('database audit: grade create, edit and delete identify the changed object', async () => {
  for (const grades of [[{ id: 'g1', name: 'First' }], [{ id: 'g1', name: 'Changed' }], []]) {
    const before = await readPayload();
    await releaseWriteSlot();
    const response = await post(admin.token, { grades, baseUpdatedAt: before.updatedAt });
    assert.equal(response.statusCode, 200);
  }
  const rows = await authSql()`SELECT action, resource_type, resource_id FROM app_audit_logs
    WHERE action LIKE 'exam-data.grade.%' ORDER BY id`;
  assert.deepEqual(
    rows.map((row) => [row.action, row.resource_type, row.resource_id]),
    [
      ['exam-data.grade.create', 'grade', 'g1'],
      ['exam-data.grade.edit', 'grade', 'g1'],
      ['exam-data.grade.delete', 'grade', 'g1'],
    ],
  );
  const response = await searchAudit(admin.token, { action: 'exam-data.grade.edit' });
  const logs = Array.isArray(response.body.logs) ? response.body.logs : [];
  assert.equal(logs[0]?.detail?.oldName, 'First');
  assert.equal(logs[0]?.detail?.newName, 'Changed');
});

test('database write: the global write slot admits exactly one concurrent acquirer', async () => {
  const results = await Promise.all([acquireGlobalWriteSlot(), acquireGlobalWriteSlot()]);
  assert.equal(results.filter(Boolean).length, 1);
});

test('top-level handler: OPTIONS bypasses the rate limiter', async () => {
  const responses = Array.from({ length: 40 }, () => makeRes());
  await Promise.all(
    responses.map(({ res }) =>
      examsHandler(
        makeTopLevelReq('OPTIONS', {}, { origin: 'https://example.com', 'x-forwarded-for': '203.0.113.10' }),
        res,
      ),
    ),
  );
  assert.equal(
    responses.every(({ calls }) => calls.statusCode === 204),
    true,
  );

  const next = makeRes();
  await examsHandler(makeTopLevelReq('GET', {}, { authorization: `Bearer ${admin.token}` }), next.res);
  assert.equal(next.calls.statusCode, 200);
});

test('top-level handler: concurrent reads return the same current snapshot', async () => {
  await seedExam({
    majors: [{ id: 'm1', name: 'Shared', items: [], order: 0, targetGradeIds: [], targetClassIds: [] }],
  });
  let responses = Array.from({ length: 5 }, () => makeRes());
  await Promise.all(
    responses.map(({ res }) =>
      examsHandler(
        makeTopLevelReq('GET', {}, { 'x-forwarded-for': '203.0.113.11', authorization: `Bearer ${admin.token}` }),
        res,
      ),
    ),
  );
  if (!responses.every(({ calls }) => calls.statusCode === 200)) {
    // Neon pooler can surface a transient transport 500 under parallel load; retry the batch once.
    responses = Array.from({ length: 5 }, () => makeRes());
    await Promise.all(
      responses.map(({ res }) =>
        examsHandler(
          makeTopLevelReq('GET', {}, { 'x-forwarded-for': '203.0.113.11', authorization: `Bearer ${admin.token}` }),
          res,
        ),
      ),
    );
  }
  assert.deepEqual(
    responses.map(({ calls }) => calls.statusCode),
    [200, 200, 200, 200, 200],
    'concurrent read statuses',
  );
  const parsed = responses.map(({ calls }) => JSON.parse(calls.body as unknown as string));
  const updatedAts = new Set(parsed.map((body) => body.updatedAt));
  assert.equal(updatedAts.size, 1, 'concurrent reads must return the same updatedAt');
  assert.deepEqual(
    parsed.map((body) => body.majors?.map((major: { id: string }) => major.id)),
    [['m1'], ['m1'], ['m1'], ['m1'], ['m1']],
    'concurrent read major ids',
  );
});

test('top-level handler: concurrent reset requests complete safely (one throttled when the 900ms slot window is not exceeded)', async () => {
  await seedExam({
    majors: [{ id: 'm1', name: 'Reset', items: [], order: 0, targetGradeIds: [], targetClassIds: [] }],
  });
  const headers = { authorization: `Bearer ${admin.token}` };
  const first = makeRes();
  const second = makeRes();
  await Promise.all([
    examsHandler(makeTopLevelReq('POST', { action: 'reset-data', categories: ['major'] }, headers), first.res),
    examsHandler(makeTopLevelReq('POST', { action: 'reset-data', categories: ['major'] }, headers), second.res),
  ]);
  const statuses = [first.calls.statusCode, second.calls.statusCode].sort();
  assert.ok(
    statuses.every((code) => code === 200 || code === 429),
    `unexpected statuses ${statuses.join(',')}`,
  );
  assert.ok(statuses.includes(200), 'at least one reset must succeed');
  if (statuses.includes(429)) {
    assert.equal([first, second].find(({ calls }) => calls.statusCode === 429)?.calls.body?.code, 'RATE_LIMITED');
  }
});

test('top-level handler: the general entry limit rejects the request over its budget', async () => {
  const maximum = readRateLimitSetting(process.env.ENTRY_RATE_LIMIT_MAX_REQUESTS, 30);
  const responses = Array.from({ length: maximum + 1 }, () => makeRes());
  for (const { res } of responses)
    await examsHandler(
      makeTopLevelReq('GET', {}, { 'x-forwarded-for': '203.0.113.12', authorization: `Bearer ${admin.token}` }),
      res,
    );
  assert.equal(
    responses.slice(0, maximum).every(({ calls }) => calls.statusCode === 200),
    true,
  );
  assert.equal(responses[maximum].calls.statusCode, 429);
  assert.equal(responses[maximum].calls.body?.code, 'RATE_LIMITED');
});

test('shared rate limiter: concurrent requests across handlers consume one database-backed budget', async () => {
  const key = `integration-shared-limit:${Date.now()}:${process.pid}`;
  const options = { windowMs: 60_000, maxRequests: 4 };
  const decisions = await Promise.all(Array.from({ length: 12 }, () => consumeRateLimit(key, options)));
  assert.equal(decisions.filter((decision) => decision.allowed).length, 4);
  assert.ok(decisions.filter((decision) => !decision.allowed).every((decision) => decision.retryAfterMs > 0));
});

test('shared rate limiter: rotating bearer tokens still share an IP ceiling', async () => {
  const reqFor = (token: string) => ({
    headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.28' },
    method: 'POST',
    body: { action: 'snapshot-save' },
  });
  const decisions = await Promise.all(
    ['arbitrary-token-a', 'arbitrary-token-b', 'arbitrary-token-c', 'arbitrary-token-d'].map((token) =>
      consumeRequestRateLimit('integration-rotating-token', reqFor(token), { windowMs: 60_000, maxRequests: 1 }, 2),
    ),
  );
  assert.equal(decisions.filter((decision) => decision.allowed).length, 2);
  assert.equal(decisions.filter((decision) => !decision.allowed).length, 2);
});

// 域级提交（v2.8.7 / T-287-01）：客户端只发变化的域，服务端未携带的域必须保持原值。
test('database write: 只携带 classes 时，其它域保持服务端当前值', async () => {
  await seedExam({
    grades: [{ id: 'g1', name: 'Grade one' }],
    classes: [{ id: 'c1', gradeId: 'g1', name: 'Class one' }],
    majors: [{ id: 'm1', name: 'Midterm', items: [{ id: 'i1', name: 'Math' }], order: 0 }],
    weeklyPlans: [{ id: 'w1', gradeId: 'g1', classId: 'c1', name: 'Week one' }],
  });
  const before = await readPayload();

  const response = await post(admin.token, {
    classes: [{ id: 'c1', gradeId: 'g1', name: 'Class one renamed' }],
    baseUpdatedAt: before.updatedAt,
  });
  assert.equal(response.statusCode, 200);

  const after = await readPayload();
  assert.deepEqual(
    after.classes.map((item) => item.name),
    ['Class one renamed'],
  );
  assert.equal(after.title, before.title);
  assert.equal(after.activeMajorId, before.activeMajorId);
  assert.deepEqual(after.majors, before.majors);
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(after.weeklyPlans, before.weeklyPlans);
  assert.deepEqual(after.alerts, before.alerts);
  assert.ok(after.updatedAt > before.updatedAt, '保存成功必须推进文档版本号');
});

test('database write: alerts 未携带时保留，显式 null 才清空', async () => {
  await seedExam({ grades: [{ id: 'g1', name: 'Grade one' }] });
  const alerts = { enabled: true, durationSec: 8, states: {}, custom: [] };
  const seeded = await post(admin.token, bodyFrom(await readPayload(), { alerts }));
  assert.equal(seeded.statusCode, 200);
  const withAlerts = await readPayload();
  assert.ok(withAlerts.alerts, '前置条件：服务端已有全屏提醒配置');

  await releaseWriteSlot();
  const partial = await post(admin.token, {
    classes: [{ id: 'c1', gradeId: 'g1', name: 'Class one' }],
    baseUpdatedAt: withAlerts.updatedAt,
  });
  assert.equal(partial.statusCode, 200);
  assert.ok((await readPayload()).alerts, '未携带 alerts 的提交不得把提醒清空');

  await releaseWriteSlot();
  const cleared = await post(admin.token, {
    alerts: null,
    baseUpdatedAt: (await readPayload()).updatedAt,
  });
  assert.equal(cleared.statusCode, 200);
  assert.equal((await readPayload()).alerts, null, '显式 null 才代表清空');
});

test('database write: 空提交与非法 items 都在占用写槽前返回 400', async () => {
  await seedExam({});
  const before = await readPayload();

  const empty = await post(admin.token, { baseUpdatedAt: before.updatedAt });
  assert.equal(empty.statusCode, 400);

  const invalidItems = await post(admin.token, { items: 'not-an-array', baseUpdatedAt: before.updatedAt });
  assert.equal(invalidItems.statusCode, 400);
  assert.equal(invalidItems.body.error, 'items must be an array');
});

// 域级版本（v2.8.8 / T-288）：跨域并发不再互相 409，同域并发仍然冲突。
const revisionsOf = (body: Record<string, unknown>): Record<string, number> =>
  (body.revisions ?? {}) as Record<string, number>;

test('database write: 携带 baseRevisions 时，改不同域的两台设备互不冲突', async () => {
  await seedExam({
    grades: [{ id: 'g1', name: 'Grade one' }],
    classes: [{ id: 'c1', gradeId: 'g1', name: 'Class one' }],
    majors: [{ id: 'm1', name: 'Midterm', items: [{ id: 'i1', name: 'Math' }], order: 0 }],
    weeklyPlans: [{ id: 'w1', gradeId: 'g1', classId: 'c1', name: 'Week one' }],
  });
  const base = await readPayload();
  assert.deepEqual(base.revisions, {}, '干净库的修订号应从空表开始');

  const first = await post(admin.token, {
    classes: [{ id: 'c1', gradeId: 'g1', name: 'Class one renamed' }],
    baseUpdatedAt: base.updatedAt,
    baseRevisions: base.revisions,
  });
  assert.equal(first.statusCode, 200);
  assert.equal(revisionsOf(first.body).classes, 1, '只有真被改动的域才推进修订号');
  assert.equal(revisionsOf(first.body).weekly ?? 0, 0);

  await releaseWriteSlot();
  // 第二台设备拿着同一份（此时已过期的）基线，只提交周测：跨域并发不应被挡下。
  const second = await post(admin.token, {
    weeklyPlans: [{ id: 'w1', gradeId: 'g1', classId: 'c1', name: 'Week one edited' }],
    baseUpdatedAt: base.updatedAt,
    baseRevisions: base.revisions,
  });
  assert.equal(second.statusCode, 200, '改周测不该被别人的班级改动挡下');

  const after = await readPayload();
  assert.equal(after.classes[0]?.name, 'Class one renamed');
  assert.equal(after.weeklyPlans[0]?.name, 'Week one edited');
  assert.equal(after.revisions?.classes, 1);
  assert.equal(after.revisions?.weekly, 1);
  assert.equal(after.revisions?.major ?? 0, 0, '没被改动的域修订号不动');
});

test('database write: 同一个域被并发修改时仍然 409，并只列出冲突域', async () => {
  await seedExam({
    grades: [{ id: 'g1', name: 'Grade one' }],
    classes: [{ id: 'c1', gradeId: 'g1', name: 'Class one' }],
  });
  const base = await readPayload();
  const first = await post(admin.token, {
    classes: [{ id: 'c1', gradeId: 'g1', name: 'First write' }],
    baseUpdatedAt: base.updatedAt,
    baseRevisions: base.revisions,
  });
  assert.equal(first.statusCode, 200);

  await releaseWriteSlot();
  const stale = await post(admin.token, {
    classes: [{ id: 'c1', gradeId: 'g1', name: 'Second write' }],
    baseUpdatedAt: base.updatedAt,
    baseRevisions: base.revisions,
  });
  assert.equal(stale.statusCode, 409);
  assert.deepEqual(stale.body.conflicts, ['classes'], '409 只应报出真正冲突的域');
  assert.equal(revisionsOf(stale.body).classes, 1, '409 也要回传当前修订号，供客户端更新基线');
  // 带 baseRevisions 的客户端只收冲突域：其余域按定义与它的基线一致，由客户端自己补全。
  assert.equal(stale.body.remotePartial, true);
  assert.deepEqual(Object.keys(stale.body.remote as Record<string, unknown>).sort(), [
    'classes',
    'revisions',
    'updatedAt',
  ]);
  assert.equal((await readPayload()).classes[0]?.name, 'First write', '冲突方不得写入');
});

test('database write: 不带 baseRevisions 的老客户端仍按整行版本判定冲突', async () => {
  await seedExam({ classes: [{ id: 'c1', gradeId: 'g1', name: 'Class one' }] });
  const stale = await readPayload();
  const first = await post(admin.token, bodyFrom(stale, { classes: [{ id: 'c1', gradeId: 'g1', name: 'Written' }] }));
  assert.equal(first.statusCode, 200);

  await releaseWriteSlot();
  // 老客户端：整份提交 + 旧 updatedAt，即便改的是另一个域也必须 409（与改动前行为一致）。
  const legacy = await post(admin.token, bodyFrom(stale, { scheduleMode: 'weekly-only' }));
  assert.equal(legacy.statusCode, 409);
  assert.deepEqual(legacy.body.conflicts, [], '老客户端拿不到域级冲突信息');
  assert.equal(legacy.body.remotePartial, undefined, '老客户端仍然拿整份 remote');
  assert.ok((legacy.body.remote as Record<string, unknown>).majors !== undefined, '整份 remote 必须含非冲突域');
  assert.equal((await readPayload()).scheduleMode, 'major-only');
});

test('pairing batch: configured TTL, scoped status, consumption and disable/re-enable', async () => {
  await seedExam({
    grades: [{ id: 'g1', name: '一年级' }],
    classes: [
      { id: 'c1', gradeId: 'g1', name: '一班' },
      { id: 'c2', gradeId: 'g1', name: '二班' },
    ],
  });
  const settings = makeRes();
  await releaseWriteSlot();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: true, expiresInMinutes: 25 }), settings.res);
  assert.equal(settings.calls.statusCode, 200);
  const batch = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { classIds: ['c1', 'c2'] }), batch.res);
  assert.equal(batch.calls.statusCode, 200);
  const codes = batch.calls.body.codes as Array<{
    id: string;
    code: string;
    classId: string;
    createdAt: number;
    expiresAt: number;
  }>;
  assert.equal(codes.length, 2);
  assert.equal(new Set(codes.map((c) => c.code)).size, 2);
  for (const code of codes) {
    assert.match(code.code, /^\d{6}$/);
    assert.equal(code.expiresAt - code.createdAt, 25 * 60000);
    assert.equal('codeHash' in code, false);
  }
  await seedRoles();
  const reader = await createUser('scoped-pairing-reader', 'class_admin', [
    { type: 'class', gradeId: 'g1', classId: 'c1' },
  ]);
  const list = makeRes();
  await handleDevicePairingCodes({ ...makeReq(reader.token, {}), method: 'GET' } as VercelRequest, list.res);
  assert.equal(list.calls.statusCode, 200);
  const records = list.calls.body.codes as Array<Record<string, unknown>>;
  assert.deepEqual(
    records.map((c) => c.classId),
    ['c1'],
  );
  assert.equal(records[0].code, codes[0].code, 'authorized readers recover digits after refreshing');
  assert.equal('code_hash' in records[0], false);
  assert.equal('code_encrypted' in records[0], false);
  const storedCodes = await database()`SELECT code_encrypted FROM device_pairing_codes`;
  assert.ok(storedCodes.every((row) => typeof row.code_encrypted === 'string' && row.code_encrypted.startsWith('v1.')));
  assert.ok(storedCodes.every((row) => !codes.some((code) => row.code_encrypted === code.code)));

  const disabledCode = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids: [codes[1].id], operation: 'disable' }), disabledCode.res);
  assert.equal(disabledCode.calls.statusCode, 200);
  const disabledList = makeRes();
  await handleDevicePairingCodes({ ...makeReq(admin.token, {}), method: 'GET' } as VercelRequest, disabledList.res);
  assert.equal(
    (disabledList.calls.body.codes as Array<{ id: string; status: string }>).find((code) => code.id === codes[1].id)
      ?.status,
    'disabled',
  );
  const enabledCode = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids: [codes[1].id], operation: 'enable' }), enabledCode.res);
  assert.equal(enabledCode.calls.statusCode, 200);
  const denied = makeRes();
  await handleDevicePairingCode(makeReq(reader.token, { classIds: ['c1', 'c2'] }), denied.res);
  assert.equal(denied.calls.statusCode, 403);
  const paired = makeRes();
  await releaseWriteSlot();
  await handleDevicePair(makeTopLevelReq('POST', { instanceId: 'batch-classroom', code: codes[0].code }), paired.res);
  assert.equal(paired.calls.statusCode, 200);
  const used = makeRes();
  await handleDevicePairingCodes({ ...makeReq(admin.token, {}), method: 'GET' } as VercelRequest, used.res);
  assert.equal(
    (used.calls.body.codes as Array<{ id: string; status: string }>).find((c) => c.id === codes[0].id)?.status,
    'used',
  );
  await releaseWriteSlot();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: false }), makeRes().res);
  await releaseWriteSlot();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: true }), makeRes().res);
  const old = makeRes();
  await handleDevicePair(makeTopLevelReq('POST', { instanceId: 'old-code', code: codes[1].code }), old.res);
  assert.equal(old.calls.statusCode, 400);
  const deletedCode = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids: [codes[1].id], operation: 'delete' }), deletedCode.res);
  assert.equal(deletedCode.calls.statusCode, 200, 'expired pairing codes remain deletable');
  const afterDelete = makeRes();
  await handleDevicePairingCodes({ ...makeReq(admin.token, {}), method: 'GET' } as VercelRequest, afterDelete.res);
  assert.equal(
    (afterDelete.calls.body.codes as Array<{ id: string }>).some((code) => code.id === codes[1].id),
    false,
  );
});

test('pairing management: scoped atomic batches, disable/enable, deletion and single-use protection', async () => {
  await seedExam({
    grades: [{ id: 'g1' }],
    classes: [
      { id: 'c1', gradeId: 'g1' },
      { id: 'c2', gradeId: 'g1' },
    ],
  });
  await releaseWriteSlot();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: true }), makeRes().res);
  const issued = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { classIds: ['c1', 'c2'] }), issued.res);
  assert.equal(issued.calls.statusCode, 200);
  const codes = issued.calls.body.codes as Array<{ id: string; code: string }>;
  const ids = codes.map((code) => code.id);
  await seedRoles();
  const scoped = await createUser('pairing-manager', 'class_admin', [{ type: 'class', gradeId: 'g1', classId: 'c1' }]);
  for (const operation of ['enable', 'disable', 'delete']) {
    const denied = makeRes();
    await handleDevicePairingCodes(makeReq(scoped.token, { ids, operation }), denied.res);
    assert.equal(denied.calls.statusCode, 409);
    assert.equal(
      Number(
        (await database()`SELECT count(*) AS count FROM device_pairing_codes WHERE invalidated_at IS NULL`)[0].count,
      ),
      2,
      'mixed-scope batches cannot partially change records',
    );
  }
  const anonymous = makeRes();
  await handleDevicePairingCodes(makeTopLevelReq('GET'), anonymous.res);
  assert.equal(anonymous.calls.statusCode, 401);
  const disabled = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids, operation: 'disable' }), disabled.res);
  assert.equal(disabled.calls.statusCode, 200);
  const cannotPair = makeRes();
  await handleDevicePair(
    makeTopLevelReq('POST', { instanceId: 'management-probe', code: codes[0].code }),
    cannotPair.res,
  );
  assert.equal(cannotPair.calls.statusCode, 400);
  const enabled = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids, operation: 'enable' }), enabled.res);
  assert.equal(enabled.calls.statusCode, 200);
  const paired = makeRes();
  await releaseWriteSlot();
  await handleDevicePair(makeTopLevelReq('POST', { instanceId: 'management-probe', code: codes[0].code }), paired.res);
  assert.equal(paired.calls.statusCode, 200);
  const cannotRevive = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids, operation: 'enable' }), cannotRevive.res);
  assert.equal(cannotRevive.calls.statusCode, 409, 'used codes cannot be revived');
  await database()`UPDATE device_pairing_codes SET expires_at=0 WHERE code_id=${ids[1]}`;
  const expired = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids: [ids[1]], operation: 'enable' }), expired.res);
  assert.equal(expired.calls.statusCode, 409, 'expired codes cannot be revived');
  const deleted = makeRes();
  await handleDevicePairingCodes(makeReq(admin.token, { ids, operation: 'delete' }), deleted.res);
  assert.equal(deleted.calls.statusCode, 200);
  assert.equal(Number((await database()`SELECT count(*) AS count FROM device_pairing_codes`)[0].count), 0);
  const heartbeat = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq(
      'POST',
      { instanceId: 'management-probe' },
      { authorization: `Bearer ${paired.calls.body.deviceCredential}` },
    ),
    heartbeat.res,
  );
  assert.equal(heartbeat.calls.statusCode, 200, 'deleting used codes does not revoke the paired device');
});

test('legacy class selection: occupied markers and authenticated class switches preserve paired plugins', async () => {
  await seedExam({
    grades: [{ id: 'g1', name: '一年级' }],
    classes: [
      { id: 'c1', gradeId: 'g1', name: '一班' },
      { id: 'c2', gradeId: 'g1', name: '二班' },
    ],
  });
  const first = makeRes();
  await releaseWriteSlot();
  await handleDeviceBinding(
    makeTopLevelReq('POST', { instanceId: 'legacy-classroom', gradeId: 'g1', classId: 'c1' }),
    first.res,
  );
  assert.equal(first.calls.statusCode, 200);
  const verified = makeRes();
  await handleDeviceBindingStatus(
    makeTopLevelReq(
      'GET',
      {},
      { authorization: `Bearer ${first.calls.body.deviceCredential}` },
      { instanceId: 'legacy-classroom' },
    ),
    verified.res,
  );
  assert.equal(verified.calls.statusCode, 200);
  assert.deepEqual(verified.calls.body.binding, { gradeId: 'g1', classId: 'c1', revoked: false, isManagement: false });
  assert.equal(verified.calls.body.gradeName, '一年级');
  assert.equal(verified.calls.body.className, '一班');
  const forged = makeRes();
  await handleDeviceBindingStatus(
    makeTopLevelReq(
      'GET',
      {},
      { authorization: `Bearer ${createDeviceCredential()}` },
      { instanceId: 'legacy-classroom' },
    ),
    forged.res,
  );
  assert.equal(forged.calls.statusCode, 403, 'knowing an instance ID cannot disclose its binding');
  assert.equal('binding' in forged.calls.body, false);
  const options = makeRes();
  await handleDeviceBindingOptions(makeTopLevelReq('GET', {}, {}, { instanceId: 'another-classroom' }), options.res);
  assert.deepEqual(options.calls.body.occupiedClassIds, ['c1']);
  assert.equal('bindings' in options.calls.body, false, 'public options disclose class occupancy only');
  const now = Date.now();
  await database()`INSERT INTO classisland_plugin_instances(plugin_instance_id, client_secret_hash, viewer_instance_id, grade_id, class_id, paired, created_at, updated_at)
    VALUES ('legacy-plugin', 'hash', 'legacy-classroom', 'g1', 'c1', TRUE, ${now}, ${now})`;
  const switched = makeRes();
  await releaseWriteSlot();
  await handleDeviceBinding(
    makeTopLevelReq(
      'POST',
      { instanceId: 'legacy-classroom', gradeId: 'g1', classId: 'c2' },
      { authorization: `Bearer ${first.calls.body.deviceCredential}` },
    ),
    switched.res,
  );
  assert.equal(switched.calls.statusCode, 200);
  assert.deepEqual(
    await database()`SELECT paired,grade_id,class_id FROM classisland_plugin_instances WHERE plugin_instance_id='legacy-plugin'`,
    [{ paired: true, grade_id: 'g1', class_id: 'c2' }],
  );
});

test('direct class selection: public names only, credential protection, independent replacement policy and enabled guard', async () => {
  await seedExam({
    grades: [{ id: 'g1', name: '一年级' }],
    classes: [
      { id: 'c1', gradeId: 'g1', name: '一班', secret: 'private' },
      { id: 'c2', gradeId: 'g1', name: '二班' },
    ],
  });
  const options = makeRes();
  await handleDeviceBindingOptions(makeTopLevelReq('GET', {}, {}, { instanceId: 'new-classroom' }), options.res);
  assert.equal(options.calls.statusCode, 200);
  assert.deepEqual(options.calls.body.classes, [
    { id: 'c1', gradeId: 'g1', name: '一班' },
    { id: 'c2', gradeId: 'g1', name: '二班' },
  ]);
  assert.deepEqual(options.calls.body.occupiedClassIds, []);
  const first = makeRes();
  await releaseWriteSlot();
  await handleDeviceBinding(
    makeTopLevelReq('POST', { instanceId: 'direct-one', gradeId: 'g1', classId: 'c1' }),
    first.res,
  );
  assert.equal(first.calls.statusCode, 200);
  assert.ok(first.calls.body.deviceCredential);
  const forged = makeRes();
  await handleDeviceBinding(
    makeTopLevelReq('POST', { instanceId: 'direct-one', gradeId: 'g1', classId: 'c1' }),
    forged.res,
  );
  assert.equal(forged.calls.statusCode, 403);
  assert.equal(forged.calls.body.code, 'DEVICE_IDENTITY_INVALID');
  assert.equal(forged.calls.body.error, '无法验证此设备身份，请使用新设备身份或由管理员重新绑定');
  await database()`INSERT INTO classisland_plugin_instances(plugin_instance_id,client_secret_hash,viewer_instance_id,grade_id,class_id,paired,pair_token_hash,pair_expires_at,created_at,updated_at)
    VALUES ('direct-plugin','hash','direct-one','g1','c1',TRUE,'direct-pair-token',9999999999999,0,0)`;
  await database()`INSERT INTO device_commands(id,instance_id,action,created_at,status)
    VALUES ('direct-command','direct-one','pause',0,'pending')`;
  const conflict = makeRes();
  await handleDeviceBinding(
    makeTopLevelReq('POST', { instanceId: 'direct-two', gradeId: 'g1', classId: 'c1' }),
    conflict.res,
  );
  assert.equal(conflict.calls.statusCode, 409);
  assert.equal(conflict.calls.body.code, 'CLASS_DEVICE_EXISTS');
  const directSettings = makeRes();
  await releaseWriteSlot();
  await handleDevicePairingSettings(
    makeReq(admin.token, { enabled: false, allowDirectBindingReplacement: true }),
    directSettings.res,
  );
  assert.equal(directSettings.calls.statusCode, 200);
  assert.equal(directSettings.calls.body.allowDeviceReplacement, false);
  assert.equal(directSettings.calls.body.allowDirectBindingReplacement, true);
  const replaced = makeRes();
  await releaseWriteSlot();
  await handleDeviceBinding(
    makeTopLevelReq('POST', { instanceId: 'direct-two', gradeId: 'g1', classId: 'c1' }),
    replaced.res,
  );
  assert.equal(replaced.calls.statusCode, 200);
  assert.equal(replaced.calls.body.replaced, true);
  assert.deepEqual(await database()`SELECT instance_id,revoked FROM device_instances ORDER BY instance_id`, [
    { instance_id: 'direct-one', revoked: true },
    { instance_id: 'direct-two', revoked: false },
  ]);
  assert.deepEqual(
    await database()`SELECT paired,grade_id,class_id,pair_token_hash FROM classisland_plugin_instances WHERE plugin_instance_id='direct-plugin'`,
    [{ paired: false, grade_id: '', class_id: '', pair_token_hash: null }],
  );
  assert.equal((await database()`SELECT status FROM device_commands WHERE id='direct-command'`)[0].status, 'expired');
  await releaseWriteSlot();
  const revokedRebind = makeRes();
  await handleDeviceBinding(
    makeTopLevelReq('POST', { instanceId: 'direct-one', gradeId: 'g1', classId: 'c2' }),
    revokedRebind.res,
  );
  assert.equal(revokedRebind.calls.statusCode, 200, 'a revoked old device can enroll into a blank class');
  assert.ok(revokedRebind.calls.body.deviceCredential);
  assert.notEqual(revokedRebind.calls.body.deviceCredential, first.calls.body.deviceCredential);
  assert.equal(revokedRebind.calls.body.replaced, false);
  assert.deepEqual(await database()`SELECT class_id, revoked FROM device_instances WHERE instance_id='direct-one'`, [
    { class_id: 'c2', revoked: false },
  ]);
  await releaseWriteSlot();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: true }), makeRes().res);
  const blocked = makeRes();
  await handleDeviceBinding(
    makeTopLevelReq('POST', { instanceId: 'direct-three', gradeId: 'g1', classId: 'c1', replaceExisting: true }),
    blocked.res,
  );
  assert.equal(blocked.calls.statusCode, 403);
  assert.equal(blocked.calls.body.code, 'PAIRING_REQUIRED');
});

test('pairing replacement: default off preserves code; opt-in revokes old terminal, guest generation, plugin and commands', async () => {
  await seedExam({ grades: [{ id: 'g1' }], classes: [{ id: 'c1', gradeId: 'g1' }] });
  const defaults = makeRes();
  await handleDevicePairingSettings(makeTopLevelReq('GET'), defaults.res);
  assert.equal(defaults.calls.body.allowDeviceReplacement, false);
  assert.equal(defaults.calls.body.allowDirectBindingReplacement, false);
  await releaseWriteSlot();
  const settings = makeRes();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: true }), settings.res);
  assert.equal(settings.calls.body.allowDeviceReplacement, false);
  assert.equal(settings.calls.body.allowDirectBindingReplacement, false);
  const oldCredential = createDeviceCredential();
  await database()`INSERT INTO device_instances(instance_id,grade_id,class_id,device_credential_hash,updated_at)
    VALUES ('old-terminal','g1','c1',${hashDeviceSecret(oldCredential)},0)`;
  await database()`INSERT INTO classisland_plugin_instances(plugin_instance_id,client_secret_hash,viewer_instance_id,grade_id,class_id,paired,pair_token_hash,pair_expires_at,created_at,updated_at)
    VALUES ('old-plugin','secret-hash','old-terminal','g1','c1',TRUE,'old-pair-token',9999999999999,0,0)`;
  await database()`INSERT INTO device_commands(id,instance_id,action,created_at,status)
    VALUES ('old-command','old-terminal','pause',0,'pending')`;
  const issued = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c1' }), issued.res);
  assert.equal(issued.calls.statusCode, 200);
  const code = issued.calls.body.code;
  await releaseWriteSlot();
  const conflict = makeRes();
  await handleDevicePair(
    makeTopLevelReq('POST', { instanceId: 'new-terminal', code, replaceExisting: true }),
    conflict.res,
  );
  assert.equal(conflict.calls.statusCode, 409, 'client flags cannot override the server setting');
  assert.equal(conflict.calls.body.code, 'CLASS_DEVICE_EXISTS');
  assert.equal((await database()`SELECT consumed_at FROM device_pairing_codes`)[0].consumed_at, null);
  assert.equal(
    (await database()`SELECT revoked FROM device_instances WHERE instance_id='old-terminal'`)[0].revoked,
    false,
  );
  await releaseWriteSlot();
  const enabled = makeRes();
  await handleDevicePairingSettings(makeReq(admin.token, { enabled: true, allowDeviceReplacement: true }), enabled.res);
  assert.equal(enabled.calls.statusCode, 200);
  assert.equal(enabled.calls.body.allowDeviceReplacement, true);
  await releaseWriteSlot();
  const paired = makeRes();
  await handleDevicePair(makeTopLevelReq('POST', { instanceId: 'new-terminal', code }), paired.res);
  assert.equal(paired.calls.statusCode, 200);
  const bindings = await database()`SELECT instance_id FROM device_instances WHERE class_id='c1' AND revoked=FALSE`;
  assert.deepEqual(
    bindings.map((row) => row.instance_id),
    ['new-terminal'],
  );
  const old = (
    await database()`SELECT revoked,device_credential_hash,guest_token_version FROM device_instances WHERE instance_id='old-terminal'`
  )[0];
  assert.equal(old.revoked, true);
  assert.equal(old.device_credential_hash, '');
  assert.equal(Number(old.guest_token_version), 2);
  const plugin = (
    await database()`SELECT paired,grade_id,class_id,pair_token_hash FROM classisland_plugin_instances WHERE plugin_instance_id='old-plugin'`
  )[0];
  assert.deepEqual(plugin, { paired: false, grade_id: '', class_id: '', pair_token_hash: null });
  assert.equal((await database()`SELECT status FROM device_commands WHERE id='old-command'`)[0].status, 'expired');
  const heartbeat = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq('POST', { instanceId: 'old-terminal' }, { authorization: `Bearer ${oldCredential}` }),
    heartbeat.res,
  );
  assert.equal(heartbeat.calls.statusCode, 401);
  const snapshot = makeRes();
  await handleClassroomSnapshot(
    makeTopLevelReq('GET', {}, { authorization: `Bearer ${oldCredential}` }, { instanceId: 'old-terminal' }),
    snapshot.res,
    Date.now(),
  );
  assert.equal(snapshot.calls.statusCode, 403);
  const current = makeRes();
  await handleDeviceHeartbeat(
    makeTopLevelReq(
      'POST',
      { instanceId: 'new-terminal' },
      { authorization: `Bearer ${paired.calls.body.deviceCredential}` },
    ),
    current.res,
  );
  assert.equal(current.calls.statusCode, 200);
});

test('pairing replacement: concurrent codes leave one terminal; management devices and revoked issuers cannot consume codes', async () => {
  await seedExam({ grades: [{ id: 'g1' }], classes: [{ id: 'c1', gradeId: 'g1' }] });
  await releaseWriteSlot();
  await handleDevicePairingSettings(
    makeReq(admin.token, { enabled: true, allowDeviceReplacement: true }),
    makeRes().res,
  );
  const firstCode = makeRes();
  const secondCode = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c1' }), firstCode.res);
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c1' }), secondCode.res);
  await releaseWriteSlot();
  const first = makeRes();
  const second = makeRes();
  await Promise.all([
    handleDevicePair(
      makeTopLevelReq('POST', { instanceId: 'concurrent-one', code: firstCode.calls.body.code }),
      first.res,
    ),
    handleDevicePair(
      makeTopLevelReq('POST', { instanceId: 'concurrent-two', code: secondCode.calls.body.code }),
      second.res,
    ),
  ]);
  assert.equal([first, second].filter(({ calls }) => calls.statusCode === 200).length, 1);
  assert.equal([first, second].filter(({ calls }) => calls.statusCode === 429).length, 1);
  const retryId = first.calls.statusCode === 429 ? 'concurrent-one' : 'concurrent-two';
  const retryCode = first.calls.statusCode === 429 ? firstCode.calls.body.code : secondCode.calls.body.code;
  await releaseWriteSlot();
  const retry = makeRes();
  await handleDevicePair(makeTopLevelReq('POST', { instanceId: retryId, code: retryCode }), retry.res);
  assert.equal(retry.calls.statusCode, 200);
  assert.deepEqual(
    (await database()`SELECT instance_id FROM device_instances WHERE class_id='c1' AND revoked=FALSE`).map(
      (row) => row.instance_id,
    ),
    [retryId],
  );

  const protectedCode = makeRes();
  await handleDevicePairingCode(makeReq(admin.token, { gradeId: 'g1', classId: 'c1' }), protectedCode.res);
  await database()`INSERT INTO device_instances(instance_id,is_management,updated_at) VALUES ('protected-manager',TRUE,0)`;
  await releaseWriteSlot();
  const denied = makeRes();
  await handleDevicePair(
    makeTopLevelReq('POST', { instanceId: 'protected-manager', code: protectedCode.calls.body.code }),
    denied.res,
  );
  assert.equal(denied.calls.statusCode, 403);
  assert.equal(denied.calls.body.code, 'MANAGEMENT_DEVICE');
  assert.equal(
    (await database()`SELECT consumed_at FROM device_pairing_codes WHERE code_id=${protectedCode.calls.body.id}`)[0]
      .consumed_at,
    null,
  );
  assert.equal((await database()`SELECT revoked FROM device_instances WHERE instance_id=${retryId}`)[0].revoked, false);

  await database()`UPDATE app_users SET status='disabled' WHERE id=${admin.id}`;
  await releaseWriteSlot();
  const issuerDenied = makeRes();
  await handleDevicePair(
    makeTopLevelReq('POST', { instanceId: 'issuer-probe', code: protectedCode.calls.body.code }),
    issuerDenied.res,
  );
  assert.equal(issuerDenied.calls.statusCode, 403);
  assert.equal(
    (await database()`SELECT consumed_at FROM device_pairing_codes WHERE code_id=${protectedCode.calls.body.id}`)[0]
      .consumed_at,
    null,
  );
});
