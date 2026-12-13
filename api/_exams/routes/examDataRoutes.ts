// 核心考试数据读写路由：初始化引导信息、带 ETag 的读取、乐观并发写入。
// 从 api/exams.ts 拆分而来，逻辑与对外行为保持不变。
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { hashDeviceSecret, readDeviceCredential } from '../deviceCredentials.js';
import { projectClassroomSnapshot, projectScopedSnapshot } from '../classroomSnapshot.js';
import {
  acquireWriteSlotOrReject,
  database,
  ensureTableOnce,
  ensureUpdatedAtBigIntOnce,
  missingRelation,
  updatedAtIntegerOverflow,
} from '../db.js';
import { examPayload } from '../payload.js';
import { examEtag, matchesIfNoneMatch } from '../../../src/shared/examContracts.js';
import { examSnapshotDelta, parseSinceRevisions } from '../../../src/shared/examSnapshotDelta.js';
import {
  EXAM_REVISION_DOMAINS,
  EXAM_REVISION_DOMAIN_FIELDS,
  hasExamSaveDomain,
  parseExamRevisions,
  type ExamRevisionDomain,
} from '../../../src/shared/examSaveDiff.js';
import {
  freezeArchivedMajors,
  isolateQuickMajorCreate,
  sanitizeStaleSnapshot,
  validateMutation,
} from '../permissions.js';
import { computeRemovedScopeIds } from '../scopeCleanup.js';
import { preserveServerLifecycleFields } from '../examSnapshotPatch.js';
import { projectCurrentExamRecords } from '../examRecordProjection.js';
import { quickMajorTransitions } from '../quickMajorTransitions.js';
import { operationLogKey } from '../operationLog.js';
import { creationBlockedResponse, findMajorExamLock } from '../scheduleCreationGuard.js';
import type { ExamRow, UpdatedRow } from '../types.js';
import {
  type AdminActor,
  authSql,
  ensureGeneratedRecoveryKey,
  hasPermission,
  isPasswordRequired,
  requireActor,
} from '../../_auth.js';

export async function handleBootstrap(req: VercelRequest, res: VercelResponse, startedAt: number): Promise<void> {
  const sql = database();
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const instanceId = String(req.query?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  if (!instanceId) {
    res.status(400).json({ ok: false, error: 'instanceId is required' });
    return;
  }
  const selectBootstrap = async (): Promise<ExamRow[]> =>
    (await sql`
      SELECT items, title, majors, active_major_id, alerts, weekly_plans, schedule_mode,
             active_weekly_plan_id, active_weekly_plan_by_class, weekly_conflict_policy, grades, classes, initialization, design_policy, major_batch_presets, exam_metadata, lifecycle, revisions, updated_at
      FROM exam_data
      WHERE id = 1
    `) as unknown as ExamRow[];
  let rows: ExamRow[];
  try {
    rows = await selectBootstrap();
  } catch (error) {
    if (!missingRelation(error)) throw error;
    await ensureTableOnce();
    rows = await selectBootstrap();
  }
  const row = rows[0] ?? {};
  let payload = examPayload(row);
  let binding = null;
  const credential = readDeviceCredential(req.headers.authorization);
  if (credential) {
    await ensureTableOnce();
    const [device] = await sql`SELECT grade_id, class_id, is_management FROM device_instances
      WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${hashDeviceSecret(credential)}`;
    if (!device) {
      res.status(401).json({ ok: false, error: 'Invalid device credential' });
      return;
    }
    binding = {
      gradeId: device.grade_id,
      classId: device.class_id,
      isManagement: device.is_management,
      revoked: false,
    };
    if (!device.is_management) {
      payload = projectClassroomSnapshot(
        payload,
        String(device.grade_id ?? ''),
        String(device.class_id ?? ''),
        instanceId,
      );
    } else {
      payload = projectClassroomSnapshot(payload, '', '', instanceId);
    }
  } else {
    // Bootstrap is also used before pairing; it may identify a device, but must not disclose school data.
    payload = projectClassroomSnapshot(payload, '', '', instanceId);
  }
  res.setHeader('Server-Timing', `app;dur=${Date.now() - startedAt}`);
  res.status(200).json({ ...payload, binding });
  return;
}

export async function handleClassroomSnapshot(
  req: VercelRequest,
  res: VercelResponse,
  startedAt: number,
): Promise<void> {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const instanceId = String(req.query?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  const credential = readDeviceCredential(req.headers.authorization);
  if (!instanceId || !credential) {
    res.status(401).json({ ok: false, error: 'Device authentication required' });
    return;
  }
  const sql = database();
  await ensureTableOnce();
  const devices = (await sql`SELECT grade_id, class_id, is_management FROM device_instances
    WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${hashDeviceSecret(credential)}
    LIMIT 1`) as unknown as Array<{ grade_id?: string | null; class_id?: string | null; is_management?: boolean }>;
  const device = devices[0];
  if (!device || device.is_management || !device.grade_id || !device.class_id) {
    res.status(403).json({ ok: false, error: 'Device is not bound to a classroom' });
    return;
  }
  const rows =
    (await sql`SELECT items, title, majors, active_major_id, alerts, weekly_plans, schedule_mode, active_weekly_plan_id, active_weekly_plan_by_class, weekly_conflict_policy, grades, classes, initialization, design_policy, major_batch_presets, exam_metadata, lifecycle, revisions, updated_at FROM exam_data WHERE id=1`) as unknown as ExamRow[];
  const payload = projectClassroomSnapshot(
    examPayload(rows[0] ?? {}),
    String(device.grade_id),
    String(device.class_id),
    instanceId,
  );
  res.setHeader('Server-Timing', `app;dur=${Date.now() - startedAt}`);
  res.status(200).json(payload);
}

export async function handleExamDataGet(req: VercelRequest, res: VercelResponse, startedAt: number): Promise<void> {
  const deviceCredential = readDeviceCredential(req.headers.authorization);
  let deviceBinding: { instanceId: string; gradeId: string; classId: string } | null = null;
  if (deviceCredential) {
    const deviceSql = database();
    await ensureTableOnce();
    const devices = (await deviceSql`SELECT instance_id, grade_id, class_id FROM device_instances
      WHERE device_credential_hash=${hashDeviceSecret(deviceCredential)} AND revoked=FALSE AND is_management=FALSE
      LIMIT 1`) as unknown as Array<{ instance_id: string; grade_id: string | null; class_id: string | null }>;
    const device = devices[0];
    if (!device?.grade_id || !device.class_id) {
      res.status(401).json({ ok: false, error: 'Invalid classroom device credential' });
      return;
    }
    deviceBinding = { instanceId: device.instance_id, gradeId: device.grade_id, classId: device.class_id };
  }
  const actor = deviceBinding ? null : await requireActor(req, res);
  if (!deviceBinding && !actor) return;
  if (actor && actor.id !== 0 && !hasPermission(actor, 'major.read')) {
    res.status(403).json({ ok: false, code: 'PERMISSION_DENIED', error: '当前账号没有查看考试数据的权限' });
    return;
  }
  const sql = database();
  // 已移除按实例内存缓存 GET 响应体的机制（原 getCache/GET_CACHE_MS）：
  // Vercel 上同一部署会有多个独立的“热”函数实例，写入只会让
  // 处理这次写入的那个实例清空自己的内存缓存，其余实例仍会在最多 3 秒内
  // 继续把自己之前缓存的旧数据（例如年级/班级还是空的）返回给恰好被路由过去的请求，
  // 这正是“刚建好班级、第一次进后台却提示未创建，刷新一次才出现”的根本原因。
  // 现在每次 GET 都直接查库，只用 ETag 做协商缓存（304），保证任何时刻返回的
  // 都是当次真实查询到的最新数据。
  const selectUpdatedAt = async (): Promise<Array<{ updated_at?: unknown }>> =>
    (await sql`SELECT updated_at FROM exam_data WHERE id = 1`) as unknown as Array<{ updated_at?: unknown }>;
  const selectRow = async (): Promise<ExamRow[]> =>
    (await sql`SELECT items, title, majors, active_major_id, alerts, weekly_plans, schedule_mode, active_weekly_plan_id, active_weekly_plan_by_class, weekly_conflict_policy, grades, classes, initialization, design_policy, major_batch_presets, exam_metadata, lifecycle, revisions, updated_at FROM exam_data WHERE id = 1`) as unknown as ExamRow[];

  let versionRows: Array<{ updated_at?: unknown }>;
  try {
    versionRows = await selectUpdatedAt();
  } catch (error) {
    if (!missingRelation(error)) throw error;
    await ensureTableOnce();
    versionRows = await selectUpdatedAt();
  }
  const currentVersion = versionRows[0]?.updated_at;
  // Authenticated snapshots must never enter a shared edge cache.
  res.setHeader('Cache-Control', 'private, no-store');
  if (!deviceBinding && actor?.id !== 0) {
    const etag = examEtag(currentVersion);
    res.setHeader('ETag', etag);
    // 用弱比较：反代 gzip 后会把强 ETag 改写成 W/ 形式，严格相等会让 304 永远不命中。
    // 兼容大小写：真实 Node 请求头是小写，个别适配器/测试会传原样的大小写。
    if (matchesIfNoneMatch(req.headers['if-none-match'] ?? req.headers['If-None-Match'], etag)) {
      res.status(304).end();
      return;
    }
  }

  let rows: ExamRow[];
  try {
    rows = await selectRow();
  } catch (error) {
    if (!missingRelation(error)) throw error;
    await ensureTableOnce();
    rows = await selectRow();
  }
  const row = rows[0] ?? {
    items: [],
    title: '',
    majors: [],
    active_major_id: '',
    alerts: null,
    weekly_plans: [],
    schedule_mode: 'major-only',
    active_weekly_plan_id: '',
    active_weekly_plan_by_class: {},
    weekly_conflict_policy: null,
    updated_at: 0,
  };
  const payload = examPayload(row);
  if (deviceBinding || actor?.id === 0) {
    const scope = deviceBinding ?? actor?.scopes.find((scope) => scope.type === 'class');
    res.setHeader('Cache-Control', 'private, no-store');
    res
      .status(200)
      .json(
        projectClassroomSnapshot(
          payload,
          scope?.gradeId ?? '',
          scope?.classId ?? '',
          deviceBinding?.instanceId ?? actor?.username ?? '',
        ),
      );
    return;
  }
  if (actor && !actor.permissions.includes('*') && !actor.scopes.some((scope) => scope.type === 'all')) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json(projectScopedSnapshot(payload, actor.scopes));
    return;
  }
  // 域级增量读：客户端带着「我手上各域的修订号」来时，只回真的变了的域。
  // 整份快照 ~135KB，改个提醒设置也要重下整份（线上实测 1.17s），这里用写路径同一把尺子收敛。
  const since = parseSinceRevisions(req.query?.since);
  if (since) {
    const delta = examSnapshotDelta(payload as unknown as Record<string, unknown>, since);
    res.setHeader('Server-Timing', `app;dur=${Date.now() - startedAt}`);
    res.setHeader('Content-Type', 'application/json');
    res.status(200).send(
      JSON.stringify({
        ok: true,
        partial: true,
        ...delta.fields,
        revisions: delta.revisions,
        updatedAt: delta.updatedAt,
      }),
    );
    return;
  }
  const body = JSON.stringify(payload);
  res.setHeader('Server-Timing', `app;dur=${Date.now() - startedAt}`);
  res.setHeader('Content-Type', 'application/json');
  res.status(200).send(body);
  return;
}

/**
 * 409 时只回冲突域的载荷：按修订域取出对应的保存域字段，再附上修订号与文档版本。
 * 客户端用自己手里的基线补全其余字段（其余域按定义与基线一致），所以服务端不必回整份快照。
 */
function scopedConflictRemote(
  payload: ReturnType<typeof examPayload>,
  domains: readonly ExamRevisionDomain[],
): Record<string, unknown> {
  const record = payload as unknown as Record<string, unknown>;
  const scoped: Record<string, unknown> = {};
  for (const domain of domains) {
    for (const field of EXAM_REVISION_DOMAIN_FIELDS[domain]) scoped[field] = record[field];
  }
  scoped.revisions = payload.revisions ?? {};
  scoped.updatedAt = payload.updatedAt;
  return scoped;
}

export async function handleExamDataPost(req: VercelRequest, res: VercelResponse, startedAt: number): Promise<void> {
  const sql = database();
  let actor: AdminActor | null = null;
  if (await isPasswordRequired()) {
    actor = await requireActor(req, res);
    if (!actor) return;
  }
  const { action } = req.body ?? {};
  // 客户端现在只提交改动的域（见 src/shared/examSaveDiff.ts），所以不再强制要求携带 items；
  // 但仍要求至少携带一个可写域，避免空请求白占一次全局写槽。
  const requestBody = (req.body ?? {}) as Record<string, unknown>;
  if (!hasExamSaveDomain(requestBody)) {
    res.status(400).json({ ok: false, error: 'request must carry at least one exam data field' });
    return;
  }
  // A malformed partial save must not turn a missing or invalid field into empty school data.
  const hasField = (field: string) => Object.prototype.hasOwnProperty.call(requestBody, field);
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  const invalidField = (field: string, valid: (value: unknown) => boolean, message: string): boolean => {
    if (!hasField(field) || requestBody[field] === undefined || valid(requestBody[field])) return false;
    res.status(400).json({ ok: false, error: `${field} ${message}` });
    return true;
  };
  if (invalidField('items', Array.isArray, 'must be an array')) return;
  if (invalidField('majors', Array.isArray, 'must be an array')) return;
  if (invalidField('title', (value) => typeof value === 'string', 'must be a string')) return;
  if (invalidField('activeMajorId', (value) => typeof value === 'string', 'must be a string')) return;
  if (invalidField('weeklyPlans', Array.isArray, 'must be an array')) return;
  if (invalidField('grades', Array.isArray, 'must be an array')) return;
  if (invalidField('classes', Array.isArray, 'must be an array')) return;
  if (invalidField('scheduleMode', (value) => typeof value === 'string', 'must be a string')) return;
  if (invalidField('initialization', isRecord, 'must be an object')) return;
  for (const field of ['alerts', 'activeWeeklyPlanIdByClassId', 'weeklyConflictPolicy', 'designPolicy']) {
    if (invalidField(field, (value) => value === null || isRecord(value), 'must be an object or null')) return;
  }
  if (
    invalidField(
      'activeWeeklyPlanId',
      (value) => value === null || typeof value === 'string',
      'must be a string or null',
    )
  )
    return;
  if (
    invalidField(
      'publishMajorId',
      (value) => typeof value === 'string' && value.trim().length <= 128,
      'must be a string',
    )
  )
    return;
  const publishMajorId = typeof requestBody.publishMajorId === 'string' ? requestBody.publishMajorId.trim() : '';
  const publishAt = publishMajorId ? Date.now() : 0;
  if (publishMajorId) {
    const submittedMajors = Array.isArray(requestBody.majors) ? requestBody.majors : [];
    if (!submittedMajors.some((major) => String((major as Record<string, unknown>)?.id ?? '') === publishMajorId)) {
      res.status(400).json({ ok: false, error: 'publishMajorId must reference a submitted major exam' });
      return;
    }
    if (actor && !hasPermission(actor, 'major.edit')) {
      res.status(403).json({ ok: false, code: 'PERMISSION_DENIED', error: '当前账号没有发布大型考试的权限' });
      return;
    }
  }
  const attachPublishTimestamp = (body: Record<string, unknown>): Record<string, unknown> => {
    if (!publishMajorId || !Array.isArray(body.majors)) return body;
    return {
      ...body,
      majors: body.majors.map((raw) => {
        const major =
          raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : raw;
        return major &&
          typeof major === 'object' &&
          String((major as Record<string, unknown>).id ?? '') === publishMajorId
          ? { ...(major as Record<string, unknown>), publishedAt: publishAt }
          : major;
      }),
    };
  };
  // 快速考试走本地优先保存管道，没有显式动作；这里留下旧 majors 以便保存后补记生命周期转换。
  let priorMajors: unknown = null;
  let currentPayload: ReturnType<typeof examPayload> | null = null;
  /** 本次保存中被「归档只读」挡下的考试 id（仅用于回传提示，不影响写入）。 */
  let frozenArchivedIds: string[] = [];
  let frozenArchivedMajors: unknown[] = [];
  if (actor || action === 'initialize') {
    let currentRows: ExamRow[];
    try {
      currentRows =
        (await sql`SELECT items, title, majors, active_major_id, alerts, weekly_plans, schedule_mode, active_weekly_plan_id, active_weekly_plan_by_class, weekly_conflict_policy, grades, classes, initialization, design_policy, major_batch_presets, exam_metadata, lifecycle, revisions, updated_at FROM exam_data WHERE id=1`) as unknown as ExamRow[];
    } catch (error) {
      if (!missingRelation(error)) throw error;
      await ensureTableOnce();
      currentRows =
        (await sql`SELECT items, title, majors, active_major_id, alerts, weekly_plans, schedule_mode, active_weekly_plan_id, active_weekly_plan_by_class, weekly_conflict_policy, grades, classes, initialization, design_policy, major_batch_presets, revisions, updated_at FROM exam_data WHERE id=1`) as unknown as ExamRow[];
    }
    currentPayload = examPayload(currentRows[0] ?? {});
    priorMajors = currentPayload.majors;
    // Scope 删除后，旧 token 仍可能在有效期内；无 scope 的受限账号不得借助
    // stale-snapshot 清洗把越权写请求伪装成“无变化”并获得 200。
    if (actor && !actor.permissions.includes('*') && actor.scopes.length === 0) {
      res.status(403).json({
        ok: false,
        code: 'PERMISSION_DENIED',
        error: '当前账号已没有可管理的数据范围',
        requestId: res.getHeader('X-Request-Id'),
      });
      return;
    }
    if (action === 'initialize') {
      const alreadyInitialized =
        Number((currentPayload.initialization as { completedAt?: unknown } | null)?.completedAt ?? 0) > 0 ||
        currentPayload.grades.length > 0 ||
        currentPayload.classes.length > 0;
      if (alreadyInitialized) {
        res.status(409).json({
          ok: false,
          code: 'ALREADY_INITIALIZED',
          error: '云端已经存在学校结构，请在年级与班级页面调整，或先从数据维护中重置学校数据',
          requestId: res.getHeader('X-Request-Id'),
        });
        return;
      }
      if (actor && !actor.permissions.includes('*')) {
        res.status(403).json({
          ok: false,
          code: 'PERMISSION_DENIED',
          error: '只有超级管理员可以执行首次初始化',
          requestId: res.getHeader('X-Request-Id'),
        });
        return;
      }
    }
    if (actor) {
      // 归档只读优先于其它清洗：已归档的考试任何人都改不动，需要修改先取消归档。
      const archived = freezeArchivedMajors(
        currentPayload!,
        isolateQuickMajorCreate(actor, currentPayload!, req.body ?? {}),
      );
      frozenArchivedIds = archived.frozenIds;
      frozenArchivedMajors = archived.frozenMajors;
      const sanitized = sanitizeStaleSnapshot(actor, currentPayload!, archived.body);
      const permission = validateMutation(actor, currentPayload!, sanitized);
      if (!permission.ok) {
        res.status(403).json({
          ...permission,
          code: 'PERMISSION_DENIED',
          requestId: res.getHeader('X-Request-Id'),
        });
        return;
      }
      // 运行期字段（暂停/延长/发布/结束/归档…）是服务端后台动作写的，客户端整份保存不能覆盖：
      // 否则一次普通编辑就会把它们抹掉，教室端（读权威快照）永远看不到这些更改。
      // 放在权限校验之后：权限判定看的是客户端意图，不该被这次存储层修正影响。
      req.body = attachPublishTimestamp(
        Array.isArray(sanitized.majors)
          ? { ...sanitized, majors: preserveServerLifecycleFields(currentPayload!.majors, sanitized.majors) }
          : sanitized,
      );
    }
  }
  if (publishMajorId && !actor) req.body = attachPublishTimestamp((req.body ?? {}) as Record<string, unknown>);
  const {
    items,
    title,
    majors,
    activeMajorId,
    alerts,
    weeklyPlans,
    scheduleMode,
    activeWeeklyPlanId,
    activeWeeklyPlanIdByClassId,
    weeklyConflictPolicy,
    majorExamCreationLockEnabled,
    grades,
    classes,
    initialization,
    metadata,
    lifecycle,
    baseUpdatedAt,
  } = req.body ?? {};
  // 域级提交：未携带的域保持服务端当前值（曾是无条件覆写，会把客户端没发的域清空）。
  // 用 hasOwnProperty 判定「携带」，从而保留「显式 null = 清空 alerts」的语义。
  const writeBody = (req.body ?? {}) as Record<string, unknown>;
  const carries = (field: string) => Object.prototype.hasOwnProperty.call(writeBody, field);
  const hasItems = carries('items');
  const hasTitle = carries('title');
  const hasMajors = carries('majors');
  const hasActiveMajorId = carries('activeMajorId');
  const hasAlerts = carries('alerts');
  const hasWeeklyPlans = carries('weeklyPlans');
  const hasScheduleMode = carries('scheduleMode');
  const hasActiveWeeklyPlanId = carries('activeWeeklyPlanId');
  const hasActiveWeeklyPlanByClass = carries('activeWeeklyPlanIdByClassId');
  const hasGrades = carries('grades');
  const hasClasses = carries('classes');
  const hasInitialization = carries('initialization');
  const hasWeeklyConflictPolicy = carries('weeklyConflictPolicy');
  // 每个新值只序列化一次：既要写进列，也要参与「这个域到底变没变」的判定。
  const itemsJson = JSON.stringify(Array.isArray(items) ? items : []);
  const titleText = typeof title === 'string' ? title : '';
  const majorsJson = JSON.stringify(Array.isArray(majors) ? majors : []);
  const activeMajorIdText = typeof activeMajorId === 'string' ? activeMajorId : '';
  const alertsJson = alerts && typeof alerts === 'object' ? JSON.stringify(alerts) : null;
  const weeklyPlansJson =
    weeklyPlans !== undefined ? JSON.stringify(Array.isArray(weeklyPlans) ? weeklyPlans : []) : null;
  const scheduleModeText = typeof scheduleMode === 'string' ? scheduleMode : null;
  const activeWeeklyPlanIdText = typeof activeWeeklyPlanId === 'string' ? activeWeeklyPlanId : null;
  const activeWeeklyPlanByClassJson =
    activeWeeklyPlanIdByClassId && typeof activeWeeklyPlanIdByClassId === 'object'
      ? JSON.stringify(activeWeeklyPlanIdByClassId)
      : null;
  const weeklyConflictPolicyJson =
    weeklyConflictPolicy && typeof weeklyConflictPolicy === 'object' ? JSON.stringify(weeklyConflictPolicy) : null;
  const gradesJson = Array.isArray(grades) ? JSON.stringify(grades) : null;
  const classesJson = Array.isArray(classes) ? JSON.stringify(classes) : null;
  const initializationJson =
    initialization && typeof initialization === 'object' ? JSON.stringify(initialization) : null;

  // 大型考试进行中时，服务端禁止新增周测计划及快速/临时考试。
  // 这里以“新增记录”判定，编辑已有周测、调整已存在考试仍可进行。
  const storedPayload = currentPayload ?? examPayload({});
  const currentWeekly = Array.isArray(storedPayload.weeklyPlans) ? storedPayload.weeklyPlans : [];
  const nextWeekly = Array.isArray(weeklyPlans) ? weeklyPlans : currentWeekly;
  const currentWeeklyIds = new Set(currentWeekly.map((item) => String(item.id ?? '')));
  const addedWeekly = nextWeekly.filter(
    (item) => !currentWeeklyIds.has(String((item as Record<string, unknown>)?.id ?? '')),
  );
  const quickMajorAdded = Array.isArray(majors)
    ? majors.some((raw) => {
        const item = raw as Record<string, unknown>;
        const id = String(item?.id ?? '');
        const existed = storedPayload.majors.some((old) => String(old.id ?? '') === id);
        return !existed && (item.source === 'quick' || item.temporary === true);
      })
    : false;
  const lockTargetClassIds = addedWeekly
    .map((item) => String((item as Record<string, unknown>)?.classId ?? ''))
    .filter(Boolean);
  if (majorExamCreationLockEnabled === true && (addedWeekly.length || quickMajorAdded)) {
    const lock = await findMajorExamLock(
      sql,
      addedWeekly.length ? 'weekly' : 'temporary',
      [],
      lockTargetClassIds,
      Date.now(),
    );
    if (lock) {
      res.status(409).json({ ok: false, ...creationBlockedResponse(lock), requestId: res.getHeader('X-Request-Id') });
      return;
    }
  }
  // ── 域级并发判定（v2.8.8）──
  // 客户端携带 baseRevisions 时，只校验「本次真要写的修订域」：改不同域的两台设备不再互相 409；
  // 同一个域被并发修改仍然冲突（修订号不等）。老客户端不带该字段，退回整行 updated_at 比较。
  // 客户端提供了 baseRevisions 就按域校验：表里没有的域按 0 处理（服务端计数从 0 开始）。
  // 「没带这个字段」与「表里全是 0」必须区分——前者是老客户端/老快照，只能走整行版本比较。
  const baseRevisionsInput = writeBody.baseRevisions as unknown;
  const hasBaseRevisions =
    !!baseRevisionsInput && typeof baseRevisionsInput === 'object' && !Array.isArray(baseRevisionsInput);
  const baseRevisions = hasBaseRevisions ? parseExamRevisions(baseRevisionsInput) : {};
  const guardedRevisionDomains = hasBaseRevisions
    ? EXAM_REVISION_DOMAINS.filter((domain) => EXAM_REVISION_DOMAIN_FIELDS[domain].some((field) => carries(field)))
    : [];
  const guardedRevisionSet = new Set<ExamRevisionDomain>(guardedRevisionDomains);
  const usesRevisions = guardedRevisionSet.size > 0;
  const guardsRevisionDomain = (domain: ExamRevisionDomain) => guardedRevisionSet.has(domain);
  const baseRevisionOf = (domain: ExamRevisionDomain) =>
    guardedRevisionSet.has(domain) ? (baseRevisions[domain] ?? 0) : 0;
  const expectedVersion = Number(baseUpdatedAt ?? 0);
  const updatedAt = Date.now();
  let removedGradeIds: string[] = [];
  let removedClassIds: string[] = [];
  if (Array.isArray(grades) || Array.isArray(classes)) {
    const priorRows = (await sql`SELECT grades, classes FROM exam_data WHERE id = 1`) as unknown as Array<{
      grades: unknown;
      classes: unknown;
    }>;
    const priorGrades = Array.isArray(priorRows[0]?.grades)
      ? (priorRows[0].grades as Array<Record<string, unknown>>)
      : [];
    const priorClasses = Array.isArray(priorRows[0]?.classes)
      ? (priorRows[0].classes as Array<Record<string, unknown>>)
      : [];
    ({ removedGradeIds, removedClassIds } = computeRemovedScopeIds(priorGrades, priorClasses, grades, classes));
  }
  if (!(await acquireWriteSlotOrReject(req, res))) return;
  const runUpdate = async (): Promise<UpdatedRow[]> => {
    const results = await sql.transaction((transaction) => [
      transaction`
      WITH prior AS (SELECT id AS prior_id, revisions AS prior_revisions, majors AS prior_majors,
        weekly_plans AS prior_weekly_plans, grades AS prior_grades, classes AS prior_classes
        FROM exam_data WHERE id = 1 FOR UPDATE), updated AS (
      UPDATE exam_data
      SET items = CASE WHEN ${hasItems}::boolean THEN ${itemsJson}::jsonb ELSE items END,
          title = CASE WHEN ${hasTitle}::boolean THEN ${titleText} ELSE title END,
          majors = CASE WHEN ${hasMajors}::boolean THEN ${majorsJson}::jsonb ELSE majors END,
          active_major_id = CASE WHEN ${hasActiveMajorId}::boolean THEN ${activeMajorIdText} ELSE active_major_id END,
          alerts = CASE WHEN ${hasAlerts}::boolean THEN ${alertsJson}::jsonb ELSE alerts END,
          -- 周测字段：仅当请求显式携带时才覆写，否则 COALESCE 保留既有值（后台保存不带周测→不丢失）。
          weekly_plans = COALESCE(${weeklyPlansJson}::jsonb, weekly_plans),
          schedule_mode = COALESCE(${scheduleModeText}, schedule_mode),
          active_weekly_plan_id = COALESCE(${activeWeeklyPlanIdText}, active_weekly_plan_id),
          active_weekly_plan_by_class = COALESCE(${activeWeeklyPlanByClassJson}::jsonb, active_weekly_plan_by_class),
          grades = COALESCE(${gradesJson}::jsonb, grades),
          classes = COALESCE(${classesJson}::jsonb, classes),
          initialization = COALESCE(${initializationJson}::jsonb, initialization),
          exam_metadata = CASE WHEN ${metadata && typeof metadata === 'object' ? JSON.stringify(metadata) : null}::jsonb IS NULL THEN exam_metadata
            ELSE (${metadata && typeof metadata === 'object' ? JSON.stringify(metadata) : null}::jsonb - 'devicePairingCodesEnabled' - 'devicePairingCodeMinutes' - 'devicePairingAllowReplacement' - 'deviceBindingAllowReplacement')
              || jsonb_build_object('devicePairingCodesEnabled', COALESCE(exam_metadata->'devicePairingCodesEnabled', 'false'::jsonb),
                'devicePairingCodeMinutes', COALESCE(exam_metadata->'devicePairingCodeMinutes', '10'::jsonb),
                'devicePairingAllowReplacement', COALESCE(exam_metadata->'devicePairingAllowReplacement', 'false'::jsonb),
                'deviceBindingAllowReplacement', COALESCE(exam_metadata->'deviceBindingAllowReplacement', 'false'::jsonb)) END,
          lifecycle = COALESCE(${lifecycle && typeof lifecycle === 'object' ? JSON.stringify(lifecycle) : null}::jsonb, lifecycle),
          weekly_conflict_policy = COALESCE(${weeklyConflictPolicyJson}::jsonb, weekly_conflict_policy),
          -- 域级修订号：只有该域的列真的变了才 +1（IS DISTINCT FROM 读的是本语句更新前的旧值）。
          -- 没有任何变化时修订号不动，所以「提交相同的域」不会平白制造别人的冲突。
          revisions = COALESCE(revisions, '{}'::jsonb) || jsonb_build_object(
            'major', COALESCE((revisions->>'major')::bigint, 0) + CASE WHEN
              (${hasMajors}::boolean AND majors IS DISTINCT FROM ${majorsJson}::jsonb)
              OR (${hasItems}::boolean AND items IS DISTINCT FROM ${itemsJson}::jsonb)
              OR (${hasTitle}::boolean AND title IS DISTINCT FROM ${titleText})
              OR (${hasActiveMajorId}::boolean AND active_major_id IS DISTINCT FROM ${activeMajorIdText})
              THEN 1 ELSE 0 END,
            'alerts', COALESCE((revisions->>'alerts')::bigint, 0) + CASE WHEN
              (${hasAlerts}::boolean AND alerts IS DISTINCT FROM ${alertsJson}::jsonb)
              THEN 1 ELSE 0 END,
            'weekly', COALESCE((revisions->>'weekly')::bigint, 0) + CASE WHEN
              (${hasWeeklyPlans}::boolean AND weekly_plans IS DISTINCT FROM ${weeklyPlansJson}::jsonb)
              OR (${hasActiveWeeklyPlanId}::boolean AND active_weekly_plan_id IS DISTINCT FROM ${activeWeeklyPlanIdText})
              OR (${hasActiveWeeklyPlanByClass}::boolean AND active_weekly_plan_by_class IS DISTINCT FROM ${activeWeeklyPlanByClassJson}::jsonb)
              THEN 1 ELSE 0 END,
            'schedule', COALESCE((revisions->>'schedule')::bigint, 0) + CASE WHEN
              (${hasScheduleMode}::boolean AND schedule_mode IS DISTINCT FROM ${scheduleModeText})
              OR (${hasWeeklyConflictPolicy}::boolean AND weekly_conflict_policy IS DISTINCT FROM ${weeklyConflictPolicyJson}::jsonb)
              THEN 1 ELSE 0 END,
            'grades', COALESCE((revisions->>'grades')::bigint, 0) + CASE WHEN
              (${hasGrades}::boolean AND grades IS DISTINCT FROM ${gradesJson}::jsonb)
              THEN 1 ELSE 0 END,
            'classes', COALESCE((revisions->>'classes')::bigint, 0) + CASE WHEN
              (${hasClasses}::boolean AND classes IS DISTINCT FROM ${classesJson}::jsonb)
              THEN 1 ELSE 0 END,
            'initialization', COALESCE((revisions->>'initialization')::bigint, 0) + CASE WHEN
              (${hasInitialization}::boolean AND initialization IS DISTINCT FROM ${initializationJson}::jsonb)
              THEN 1 ELSE 0 END
          ),
          updated_at = GREATEST(${updatedAt}::BIGINT, updated_at + 1)
      -- 携带 baseRevisions 时按域判定并发（只看本次要写的域），否则沿用整行版本比较。
      -- 显式 BIGINT：毫秒级 baseUpdatedAt 不能在与字面量 0 比较时被 PostgreSQL 推断为 INTEGER。
      FROM prior
      WHERE id = prior.prior_id AND CASE WHEN ${usesRevisions}::boolean THEN (
              (NOT ${guardsRevisionDomain('major')}::boolean OR COALESCE((revisions->>'major')::bigint, 0) = ${baseRevisionOf('major')}::bigint)
          AND (NOT ${guardsRevisionDomain('alerts')}::boolean OR COALESCE((revisions->>'alerts')::bigint, 0) = ${baseRevisionOf('alerts')}::bigint)
          AND (NOT ${guardsRevisionDomain('weekly')}::boolean OR COALESCE((revisions->>'weekly')::bigint, 0) = ${baseRevisionOf('weekly')}::bigint)
          AND (NOT ${guardsRevisionDomain('schedule')}::boolean OR COALESCE((revisions->>'schedule')::bigint, 0) = ${baseRevisionOf('schedule')}::bigint)
          AND (NOT ${guardsRevisionDomain('grades')}::boolean OR COALESCE((revisions->>'grades')::bigint, 0) = ${baseRevisionOf('grades')}::bigint)
          AND (NOT ${guardsRevisionDomain('classes')}::boolean OR COALESCE((revisions->>'classes')::bigint, 0) = ${baseRevisionOf('classes')}::bigint)
          AND (NOT ${guardsRevisionDomain('initialization')}::boolean OR COALESCE((revisions->>'initialization')::bigint, 0) = ${baseRevisionOf('initialization')}::bigint)
        ) ELSE (${expectedVersion}::BIGINT <= 0 OR updated_at = ${expectedVersion}::BIGINT) END
      RETURNING updated_at, revisions, prior.prior_revisions, prior.prior_majors,
        prior.prior_weekly_plans, prior.prior_grades, prior.prior_classes,
        majors, weekly_plans, grades, classes
      ), audit_insert AS (
        INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, detail, result, created_at)
        SELECT ${actor?.id ?? null}, ${actor?.username ?? ''}, 'exam-data.update', 'exam_data', '1',
          jsonb_build_object('updatedAt', updated.updated_at), 'success', ${updatedAt} FROM updated
      ), domains AS (
        SELECT u.updated_at, u.revisions, d.*
        FROM updated u CROSS JOIN LATERAL (VALUES
          ('major', 'exam-data.major.update', 'exam_record', 'exam-data.major', u.prior_majors, CASE WHEN ${hasMajors} THEN u.majors ELSE NULL END),
          ('weekly', 'exam-data.weekly.update', 'weekly_plan', 'exam-data.weekly', u.prior_weekly_plans, CASE WHEN ${hasWeeklyPlans} THEN u.weekly_plans ELSE NULL END),
          ('grades', 'exam-data.grades.update', 'grade', 'exam-data.grade', u.prior_grades, CASE WHEN ${hasGrades} THEN u.grades ELSE NULL END),
          ('classes', 'exam-data.classes.update', 'class', 'exam-data.class', u.prior_classes, CASE WHEN ${hasClasses} THEN u.classes ELSE NULL END),
          ('alerts', 'exam-data.alerts.update', NULL, NULL, NULL::jsonb, NULL::jsonb),
          ('schedule', 'exam-data.schedule.update', NULL, NULL, NULL::jsonb, NULL::jsonb),
          ('initialization', 'exam-data.initialization.update', NULL, NULL, NULL::jsonb, NULL::jsonb)
        ) AS d(domain, fallback_action, resource_type, action_prefix, old_rows, new_rows)
        WHERE ${actor != null} AND COALESCE((u.revisions->>d.domain)::bigint, 0) > COALESCE((u.prior_revisions->>d.domain)::bigint, 0)
      ), valid_domains AS (
        SELECT d.*, jsonb_typeof(old_rows) = 'array' AND jsonb_typeof(new_rows) = 'array'
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(old_rows) = 'array' THEN old_rows ELSE '[]'::jsonb END
              || CASE WHEN jsonb_typeof(new_rows) = 'array' THEN new_rows ELSE '[]'::jsonb END) AS e(item)
            WHERE jsonb_typeof(item) <> 'object' OR jsonb_typeof(item->'id') IS DISTINCT FROM 'string' OR item->>'id' = ''
          ) AS valid FROM domains d
      ), object_events AS (
        SELECT d.domain, d.resource_type, d.action_prefix, d.updated_at, d.revisions,
          COALESCE(n.id, o.id) AS resource_id, o.item AS old_item, n.item AS new_item,
          CASE WHEN o.id IS NULL THEN 'create' WHEN n.id IS NULL THEN 'delete' ELSE 'edit' END AS operation
        FROM valid_domains d CROSS JOIN LATERAL (
          SELECT old_objects.id AS old_id, old_objects.item AS old_item, new_objects.id AS new_id, new_objects.item AS new_item
          FROM (SELECT DISTINCT ON (item->>'id') item->>'id' AS id, item FROM jsonb_array_elements(CASE WHEN d.valid THEN d.old_rows ELSE '[]'::jsonb END) WITH ORDINALITY e(item, ord) ORDER BY item->>'id', ord DESC) old_objects
          FULL JOIN (SELECT DISTINCT ON (item->>'id') item->>'id' AS id, item FROM jsonb_array_elements(CASE WHEN d.valid THEN d.new_rows ELSE '[]'::jsonb END) WITH ORDINALITY e(item, ord) ORDER BY item->>'id', ord DESC) new_objects ON old_objects.id = new_objects.id
        ) pairs
        CROSS JOIN LATERAL (SELECT pairs.old_id AS id, pairs.old_item AS item) o
        CROSS JOIN LATERAL (SELECT pairs.new_id AS id, pairs.new_item AS item) n
        WHERE d.valid AND o.item IS DISTINCT FROM n.item
      ), detail_audit AS (
        INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, detail, result, created_at)
        SELECT ${actor?.id ?? null}::bigint, ${actor?.username ?? ''}::text, action_prefix || '.' || operation, resource_type, resource_id,
          jsonb_strip_nulls(jsonb_build_object('updatedAt', updated_at, 'revision', COALESCE((revisions->>domain)::bigint, 0),
            'oldName', CASE WHEN jsonb_typeof(old_item->'name') = 'string' AND length(old_item->>'name') <= 120 THEN old_item->>'name' END,
            'newName', CASE WHEN jsonb_typeof(new_item->'name') = 'string' AND length(new_item->>'name') <= 120 THEN new_item->>'name' END,
            'oldEnabled', CASE WHEN jsonb_typeof(old_item->'enabled') = 'boolean' THEN old_item->'enabled' END,
            'newEnabled', CASE WHEN jsonb_typeof(new_item->'enabled') = 'boolean' THEN new_item->'enabled' END)), 'success', ${updatedAt}::bigint FROM object_events
        UNION ALL
        SELECT ${actor?.id ?? null}::bigint, ${actor?.username ?? ''}::text, d.fallback_action, 'exam_data', '1',
          jsonb_build_object('updatedAt', d.updated_at, 'revision', COALESCE((d.revisions->>d.domain)::bigint, 0)), 'success', ${updatedAt}::bigint
        FROM valid_domains d WHERE NOT EXISTS (SELECT 1 FROM object_events e WHERE e.domain = d.domain)
      ), publish_audit AS (
        INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, detail, result, created_at)
        SELECT ${actor?.id ?? null}::bigint, ${actor?.username ?? ''}::text, 'exam.record.publish', 'exam_record', ${publishMajorId},
          jsonb_build_object('updatedAt', updated.updated_at, 'combinedWithSnapshot', true), 'success', ${updatedAt}::bigint
        FROM updated
        WHERE ${Boolean(publishMajorId)}
      ) SELECT updated_at, revisions, prior_revisions, prior_majors, prior_weekly_plans, prior_grades, prior_classes FROM updated
    `,
      projectCurrentExamRecords(transaction),
    ]);
    return (results[0] ?? []) as unknown as UpdatedRow[];
  };
  let updatedRows: UpdatedRow[];
  try {
    updatedRows = await runUpdate();
  } catch (e) {
    if (missingRelation(e)) {
      await ensureTableOnce();
      updatedRows = await runUpdate();
    } else if (updatedAtIntegerOverflow(e)) {
      // 旧实例数据库的 updated_at 仍为 INTEGER：自动升级后重试本次保存。
      await ensureUpdatedAtBigIntOnce();
      updatedRows = await runUpdate();
    } else {
      throw e;
    }
  }
  if (!updatedRows?.length) {
    const rows =
      (await sql`SELECT items, title, majors, active_major_id, alerts, weekly_plans, schedule_mode, active_weekly_plan_id, active_weekly_plan_by_class, weekly_conflict_policy, grades, classes, initialization, design_policy, major_batch_presets, exam_metadata, lifecycle, revisions, updated_at FROM exam_data WHERE id = 1`) as unknown as ExamRow[];
    const row = rows[0] ?? {};
    const currentPayload = examPayload(row);
    const { ok: _ok, ...remote } = currentPayload;
    // 只列出「本次携带、且基线修订号已经对不上」的域：客户端据此知道是哪个域被并发改了，
    // 而不是把整份快照都当成冲突。老客户端（不带 baseRevisions）得到空数组，行为与改动前一致。
    const conflicts = guardedRevisionDomains.filter(
      (domain) => (currentPayload.revisions?.[domain] ?? 0) !== (baseRevisions[domain] ?? 0),
    );
    // 客户端带了 baseRevisions 时只回冲突域：其余域按定义与它的基线一致，客户端拿手里的基线补全即可。
    // 老客户端（不带 baseRevisions）拿不到域级信息，仍然回整份 remote，行为与改动前一致。
    const scopedRemote = usesRevisions && conflicts.length ? scopedConflictRemote(currentPayload, conflicts) : null;
    res.status(409).json({
      ok: false,
      code: 'DATA_CONFLICT',
      error: '云端数据已发生变化',
      conflicts,
      revisions: currentPayload.revisions ?? {},
      remote: scopedRemote ?? remote,
      ...(scopedRemote ? { remotePartial: true } : {}),
      requestId: res.getHeader('X-Request-Id'),
    });
    return;
  }
  const persistedUpdatedAt = Number(updatedRows[0]?.updated_at ?? updatedAt);
  if (removedGradeIds.length || removedClassIds.length) {
    const authDb = authSql();
    await Promise.all([
      ...removedClassIds.map(
        (classId) => authDb`DELETE FROM app_user_scopes WHERE scope_type = 'class' AND class_id = ${classId}`,
      ),
      ...removedGradeIds.map(
        (gradeId) => authDb`DELETE FROM app_user_scopes WHERE scope_type = 'grade' AND grade_id = ${gradeId}`,
      ),
    ]);
  }
  const recoveryKey = action === 'initialize' ? await ensureGeneratedRecoveryKey() : null;
  // 快速考试的生命周期转换补记操作日志：本地优先路径也要留下「谁在什么时候改了什么」。
  const quickTransitions = quickMajorTransitions(priorMajors, majors);
  if (quickTransitions.length) {
    await Promise.all(
      quickTransitions.map(
        (transition) => sql`
        INSERT INTO exam_record_operations (
          idempotency_key, action, source_record_id, result_record_id,
          actor_id, from_status, to_status, reason, created_at
        )
        VALUES (${operationLogKey(transition.recordId, transition.action, persistedUpdatedAt)}, ${transition.action},
          ${transition.recordId}, ${transition.recordId}, ${actor?.id ?? null},
          ${transition.fromStatus}, ${transition.toStatus}, '', ${persistedUpdatedAt})
        ON CONFLICT (idempotency_key) DO NOTHING
      `,
      ),
    );
  }
  res.setHeader('Server-Timing', `app;dur=${Date.now() - startedAt}`);
  res.status(200).json({
    ok: true,
    updatedAt: persistedUpdatedAt,
    // 客户端用它推进「本次提交过的域」的并发基线，其余域保持旧修订号（本地内容仍基于旧版本）。
    revisions: parseExamRevisions((updatedRows[0] as { revisions?: unknown } | undefined)?.revisions),
    ...(recoveryKey ? { recoveryKey } : {}),
    ...(frozenArchivedIds.length ? { ignoredArchivedMajors: frozenArchivedIds } : {}),
    // 冻结条目的服务端版本：客户端用它把本地副本纠回来（否则本地显示删除/改名、刷新又回来）。
    ...(frozenArchivedMajors.length ? { frozenMajors: frozenArchivedMajors } : {}),
  });
  return;
}
