// 设备管理员路由（需管理员/授权身份）：绑定列表、可绑定选项、托管设备开通、角色变更、远程命令、撤销绑定。
// 从 api/exams.ts 拆分而来，逻辑与对外行为保持不变。
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { randomUUID } from 'node:crypto';
import { acquireWriteSlotOrReject, database, ensureTableOnce } from '../db.js';
import { examPayload } from '../payload.js';
import { allScope } from '../permissions.js';
import { actorScopeLabel } from '../plugin.js';
import type { ExamRow } from '../types.js';
import {
  DEVICE_ONLINE_WINDOW_MS,
  parseDeviceLastCommand,
  type DeviceCommandAction,
  type DeviceCommand,
  type DeviceCommandRow,
  type DeviceInstanceRow,
  type DeviceLastCommand,
  type PluginInstanceRow,
} from '../../../src/shared/deviceContracts.js';
import { formatDateTimeInZone } from '../../../src/utils/zonedTime.js';
import { ensureAuthTables, type AdminActor, canAccessClass, requireActor, writeAudit, writeAuditTx } from '../../_auth.js';
import { createDevicePairingCode, hashDeviceSecret } from '../deviceCredentials.js';
import {
  readPairingSettings,
  MAX_PAIRING_BATCH,
  type DevicePairingCodeInfo,
} from '../../../src/shared/devicePairing.js';
import { createDeviceCredential } from '../deviceCredentials.js';
import { encryptSecret, decryptSecret } from '../../_platformUsage/crypto.js';

async function pairingDisplaySecret(): Promise<string> {
  const rows = await database()`SELECT token_secret FROM app_auth WHERE id=1`;
  const secret = rows[0]?.token_secret;
  if (typeof secret !== 'string' || !secret) throw new Error('配对码加密密钥不可用');
  return secret;
}

function canManageDevice(
  actor: AdminActor,
  device: { grade_id: string; class_id: string; is_management?: boolean; management_actor_id?: unknown },
): boolean {
  return device.is_management
    ? allScope(actor) || Number(device.management_actor_id) === actor.id
    : canAccessClass(actor, device.grade_id, device.class_id);
}

/** 设备列表里那条"最近指令"的对外形状。 */
function commandJson(row: DeviceCommandRow): DeviceLastCommand | null {
  return parseDeviceLastCommand({
    id: String(row.id ?? ''),
    action: row.action,
    status: row.status,
    createdAt: Number(row.created_at),
    ...(row.expires_at == null ? {} : { expiresAt: Number(row.expires_at) }),
    ...(String(row.failure_reason ?? '') ? { failureReason: String(row.failure_reason) } : {}),
  });
}

export async function handleDeviceBindings(req: VercelRequest, res: VercelResponse): Promise<void> {
  const sql = database();
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const deviceActor = await requireActor(req, res, 'device.read');
  if (!deviceActor) return;
  await ensureTableOnce();
  const [deviceRows, pluginRows, commandRows] = await Promise.all([
    sql`SELECT * FROM device_instances ORDER BY updated_at DESC LIMIT 2001` as unknown as Promise<DeviceInstanceRow[]>,
    sql`SELECT plugin_instance_id, grade_id, class_id, viewer_instance_id, paired, viewer_last_seen_at, updated_at FROM classisland_plugin_instances ORDER BY updated_at DESC LIMIT 2001` as unknown as Promise<
      PluginInstanceRow[]
    >,
    // 每台设备最近一条指令：后台据此显示"待认领 / 已执行 / 已过期 / 失败：原因"，
    // 而不是发完只看到一句"已发送"就再也无从得知到底执行了没有。
    sql`SELECT DISTINCT ON (instance_id) instance_id, id, action, status, created_at, expires_at, failure_reason
      FROM device_commands ORDER BY instance_id, created_at DESC` as unknown as Promise<DeviceCommandRow[]>,
  ]);
  const commandByInstance = new Map<string, DeviceCommandRow>();
  for (const row of commandRows ?? []) commandByInstance.set(String(row.instance_id ?? ''), row);
  let rows = deviceRows;
  let visiblePluginRows = pluginRows;
  if (deviceActor)
    rows = rows.filter((row) =>
      row.is_management === true
        ? allScope(deviceActor!) || Number(row.management_actor_id ?? 0) === deviceActor!.id
        : canAccessClass(deviceActor!, String(row.grade_id ?? ''), String(row.class_id ?? '')),
    );
  if (deviceActor)
    visiblePluginRows = visiblePluginRows.filter((row) =>
      canAccessClass(deviceActor!, String(row.grade_id ?? ''), String(row.class_id ?? '')),
    );
  const truncated = rows.length > 500 || visiblePluginRows.length > 500;
  res.status(200).json({
    ok: true,
    bindings: rows.slice(0, 500).map((row) => {
      const stored = commandByInstance.get(String(row.instance_id ?? ''));
      const lastCommand = stored ? commandJson(stored) : null;
      return {
        instanceId: row.instance_id,
        gradeId: row.grade_id,
        classId: row.class_id,
        revoked: row.revoked === true,
        isManagement: row.is_management === true,
        managementRoleName: row.management_role_name ?? '',
        managementScopeLabel: row.management_scope_label ?? '',
        page: row.page,
        clientVersion: row.client_version,
        status: row.status,
        currentExam: row.current_exam,
        currentSubject: row.current_subject,
        examStart: row.exam_start,
        examEnd: row.exam_end,
        lastSeenAt: Number(row.last_seen_at),
        updatedAt: Number(row.updated_at),
        ...(lastCommand ? { lastCommand } : {}),
      };
    }),
    plugins: visiblePluginRows.slice(0, 500).map((row) => ({
      pluginInstanceId: row.plugin_instance_id,
      viewerInstanceId: row.viewer_instance_id ?? '',
      gradeId: row.grade_id ?? '',
      classId: row.class_id ?? '',
      paired: row.paired === true,
      pluginLastSeenAt: Number(row.updated_at),
      viewerLastSeenAt: Number(row.viewer_last_seen_at),
    })),
    truncated,
  });
  return;
}

export async function handleDeviceBindingOptions(req: VercelRequest, res: VercelResponse): Promise<void> {
  const sql = database();
  res.setHeader('Cache-Control', 'no-store');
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
  await ensureTableOnce();
  const school = await sql`SELECT grades, classes, exam_metadata FROM exam_data WHERE id=1`;
  const pairing = readPairingSettings(school[0]?.exam_metadata);
  const actor = pairing.enabled ? await requireActor(req, res, 'device.bind') : null;
  if (pairing.enabled && !actor) return;
  const rows = (await sql`
    SELECT DISTINCT grade_id, class_id
    FROM device_instances
    WHERE class_id<>'' AND revoked=FALSE AND is_management=FALSE AND instance_id<>${instanceId}
  `) as unknown as Array<{ grade_id: string; class_id: string }>;
  res.status(200).json({
    ok: true,
    ...(!pairing.enabled
      ? {
          grades: examPayload(school[0] ?? {})
            .grades.filter((grade) => grade.enabled)
            .map(({ id, name }) => ({ id, name })),
          classes: examPayload(school[0] ?? {})
            .classes.filter((item) => item.enabled)
            .map(({ id, name, gradeId }) => ({ id, name, gradeId })),
        }
      : {}),
    occupiedClassIds: rows
      .filter((row) => !pairing.enabled || (actor && canAccessClass(actor, row.grade_id, row.class_id)))
      .map((row) => row.class_id)
      .filter(Boolean),
  });
  return;
}

export async function handleDevicePairingCode(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const actor = await requireActor(req, res, 'device.bind');
  if (!actor) return;
  const sql = database();
  await ensureTableOnce();
  res.setHeader('Cache-Control', 'no-store');
  const schoolRows =
    (await sql`SELECT grades, classes, exam_metadata FROM exam_data WHERE id=1`) as unknown as ExamRow[];
  const settings = readPairingSettings(schoolRows[0]?.exam_metadata);
  if (!settings.enabled) {
    res.status(403).json({ ok: false, error: '管理员尚未在系统设置中启用设备配对码' });
    return;
  }
  const payload = examPayload(schoolRows[0] ?? {});
  const requested = Array.isArray(req.body?.classIds) ? [...new Set(req.body.classIds)] : [req.body?.classId];
  if (
    !requested.length ||
    requested.length > MAX_PAIRING_BATCH ||
    requested.some((id) => typeof id !== 'string' || !id || id.length > 128)
  ) {
    res.status(400).json({ ok: false, error: '请一次选择 1–100 个班级' });
    return;
  }
  const targets = requested.map((id) => payload.classes.find((item) => item.id === id));
  if (targets.some((item) => !item)) {
    res.status(400).json({ ok: false, error: '所选班级不存在' });
    return;
  }
  if (targets.some((item) => item && !canAccessClass(actor, item.gradeId, item.id))) {
    res.status(403).json({ ok: false, error: '所选班级超出当前账号的管理范围' });
    return;
  }
  if (!Array.isArray(req.body?.classIds) && targets[0]?.gradeId !== req.body?.gradeId) {
    res.status(400).json({ ok: false, error: '年级信息不匹配' });
    return;
  }
  const now = Date.now();
  let codes: DevicePairingCodeInfo[] = [];
  const displaySecret = await pairingDisplaySecret();
  for (let attempt = 0; attempt < 5 && !codes.length; attempt += 1) {
    const uniqueCodes = new Set<string>();
    const generated = targets.map((target) => {
      let code = createDevicePairingCode();
      while (uniqueCodes.has(code)) code = createDevicePairingCode();
      uniqueCodes.add(code);
      return {
        code,
        id: randomUUID(),
        codeHash: hashDeviceSecret(code),
        encrypted: encryptSecret(code, displaySecret),
        gradeId: target!.gradeId,
        classId: target!.id,
      };
    });
    const inserted = await sql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(780214031)`,
      tx`DELETE FROM device_pairing_codes WHERE expires_at < ${now - 86_400_000} OR consumed_at < ${now - 86_400_000}`,
      tx`WITH candidates AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(generated)}::jsonb)
          AS c(id text, "codeHash" text, "gradeId" text, "classId" text, encrypted text)
      ) INSERT INTO device_pairing_codes(code_id, code_hash, grade_id, class_id, created_by, created_at, expires_at, code_encrypted)
      SELECT c.id, c."codeHash", c."gradeId", c."classId", ${actor.id}, ${now}, ${now + settings.expiresInMinutes * 60000}, c.encrypted
      FROM candidates c, exam_data school
      WHERE school.id=1 AND school.exam_metadata->>'devicePairingCodesEnabled'='true'
        AND COALESCE((school.exam_metadata->>'devicePairingCodeMinutes')::integer, 10)=${settings.expiresInMinutes}
        AND NOT EXISTS (SELECT 1 FROM device_pairing_codes existing JOIN candidates ON existing.code_hash=candidates."codeHash")
        AND NOT EXISTS (SELECT 1 FROM candidates WHERE NOT school.classes @> jsonb_build_array(jsonb_build_object('id', candidates."classId", 'gradeId', candidates."gradeId")))
      RETURNING code_id`,
    ]);
    if (inserted[2].length === generated.length) {
      codes = generated.map((item) => ({
        id: item.id,
        code: item.code,
        gradeId: item.gradeId,
        classId: item.classId,
        createdAt: now,
        expiresAt: now + settings.expiresInMinutes * 60000,
        consumedAt: null,
        status: 'pending',
      }));
    }
  }
  if (!codes.length) {
    res.status(409).json({ ok: false, error: '设置已变化或配对码冲突，请重试' });
    return;
  }
  await writeAudit(actor, 'device.pairing-code.issue', 'class', codes.map((item) => item.classId).join(','), {
    classIds: codes.map((item) => item.classId),
    count: codes.length,
  });
  res.status(200).json({ ok: true, codes, ...(codes.length === 1 ? codes[0] : {}) });
  return;
}

export async function handleDevicePairingCodes(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const actor = await requireActor(req, res, 'device.bind');
  if (!actor) return;
  const sql = database();
  await ensureTableOnce();
  if (req.method === 'POST') {
    const operation: unknown = req.body?.operation;
    const rawIds: unknown = req.body?.ids;
    if (
      !Array.isArray(rawIds) ||
      !rawIds.length ||
      rawIds.length > MAX_PAIRING_BATCH ||
      rawIds.some((id) => typeof id !== 'string' || !id || id.length > 128) ||
      (operation !== 'enable' && operation !== 'disable' && operation !== 'delete')
    ) {
      res.status(400).json({ ok: false, error: '请选择 1–100 条配对码及有效操作' });
      return;
    }
    const ids = [...new Set(rawIds)] as string[];
    const now = Date.now();
    const results = await sql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(780214031)`,
      tx`WITH targets AS MATERIALIZED (
        SELECT code_id FROM device_pairing_codes
        WHERE code_id=ANY(${ids}::text[]) AND (${allScope(actor)} OR EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(actor.scopes)}::jsonb) AS scope(type text, "gradeId" text, "classId" text)
          WHERE (scope.type='grade' AND scope."gradeId"=grade_id)
            OR (scope.type='class' AND scope."gradeId"=grade_id AND scope."classId"=class_id)
        )) AND (${operation}='delete' OR (consumed_at IS NULL AND expires_at>${now}))
        AND (${operation}<>'enable' OR EXISTS(SELECT 1 FROM exam_data WHERE id=1 AND exam_metadata->>'devicePairingCodesEnabled'='true'))
      ), removed AS (
        DELETE FROM device_pairing_codes WHERE ${operation}='delete' AND code_id IN (SELECT code_id FROM targets)
          AND (SELECT count(*) FROM targets)=${ids.length} RETURNING code_id
      ), changed AS (
        UPDATE device_pairing_codes SET invalidated_at=CASE WHEN ${operation}='disable' THEN ${now}::bigint ELSE NULL END
        WHERE ${operation}<>'delete' AND code_id IN (SELECT code_id FROM targets)
          AND (SELECT count(*) FROM targets)=${ids.length} RETURNING code_id
      ) SELECT code_id FROM removed UNION ALL SELECT code_id FROM changed`,
    ]);
    if (results[1].length !== ids.length) {
      res.status(409).json({ ok: false, error: '所选记录已变化、超出权限范围或已失效，请刷新后重试' });
      return;
    }
    const auditAction =
      operation === 'enable'
        ? 'device.pairing-code.enable'
        : operation === 'disable'
          ? 'device.pairing-code.disable'
          : 'device.pairing-code.delete';
    await writeAudit(actor, auditAction, 'device-pairing-code', ids.join(','), {
      count: ids.length,
    });
    res.status(200).json({ ok: true });
    return;
  }
  const settingsRows = await sql`SELECT exam_metadata FROM exam_data WHERE id=1`;
  const settings = readPairingSettings(settingsRows[0]?.exam_metadata);
  const [rows, occupiedRows] = await Promise.all([
    sql`SELECT code_id, grade_id, class_id, created_at, expires_at, consumed_at, invalidated_at, code_encrypted FROM device_pairing_codes
      WHERE (created_at > ${Date.now() - 86_400_000} OR expires_at>${Date.now()})
        AND (${allScope(actor)} OR EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(actor.scopes)}::jsonb) AS scope(type text, "gradeId" text, "classId" text)
          WHERE (scope.type='grade' AND scope."gradeId"=grade_id) OR (scope.type='class' AND scope."gradeId"=grade_id AND scope."classId"=class_id)
        )) ORDER BY created_at DESC LIMIT 500`,
    sql`SELECT DISTINCT grade_id, class_id FROM device_instances WHERE revoked=FALSE AND is_management=FALSE`,
  ]);
  const occupied = new Set(occupiedRows.map((row) => `${row.grade_id}:${row.class_id}`));
  const displaySecret = await pairingDisplaySecret();
  const codes: DevicePairingCodeInfo[] = rows
    .filter((row) => canAccessClass(actor, String(row.grade_id), String(row.class_id)))
    .map((row) => {
      const expiresAt = Number(row.expires_at);
      const consumedAt = row.consumed_at == null ? null : Number(row.consumed_at);
      const disabled = row.invalidated_at != null || !settings.enabled;
      const bound = occupied.has(`${row.grade_id}:${row.class_id}`);
      const status =
        consumedAt != null
          ? 'used'
          : disabled
            ? 'disabled'
            : expiresAt <= Date.now()
              ? 'expired'
              : bound
                ? 'bound'
                : 'pending';
      return {
        id: String(row.code_id),
        gradeId: String(row.grade_id),
        classId: String(row.class_id),
        createdAt: Number(row.created_at),
        expiresAt,
        consumedAt,
        status,
        code: decryptSecret(String(row.code_encrypted ?? ''), displaySecret) ?? undefined,
        disabled: row.invalidated_at != null,
      };
    });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ok: true, ...settings, codes });
}

export async function handleManagedDeviceSetup(req: VercelRequest, res: VercelResponse): Promise<void> {
  const sql = database();
  const setupActor = await requireActor(req, res, 'device.bind');
  if (!setupActor) return;
  const instanceId = String(req.body?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  const gradeId = String(req.body?.gradeId ?? '')
    .trim()
    .slice(0, 128);
  const classId = String(req.body?.classId ?? '')
    .trim()
    .slice(0, 128);
  const bindManagement = req.body?.bindManagement === true;
  const replaceExisting = req.body?.replaceExisting === true;
  if (!instanceId || (!bindManagement && !classId)) {
    res.status(400).json({ ok: false, error: '请选择至少一种设备用途' });
    return;
  }
  if (classId && (!gradeId || !canAccessClass(setupActor, gradeId, classId))) {
    res.status(403).json({ ok: false, error: '所选班级超出当前账号的管理范围' });
    return;
  }
  await ensureTableOnce();
  const schoolRows = (await sql`SELECT grades, classes FROM exam_data WHERE id=1`) as unknown as ExamRow[];
  const schoolPayload = examPayload(schoolRows[0] ?? {});
  if (classId && !schoolPayload.classes.some((item) => item.id === classId && item.gradeId === gradeId)) {
    res.status(400).json({ ok: false, error: '所选班级不存在或年级信息不匹配' });
    return;
  }
  const existingTarget = (await sql`SELECT is_management, management_actor_id, grade_id, class_id, revoked
    FROM device_instances WHERE instance_id=${instanceId} LIMIT 1`) as unknown as Array<{
    is_management: boolean;
    management_actor_id: number | string;
    grade_id: string;
    class_id: string;
    revoked: boolean;
  }>;
  const target = existingTarget[0];
  if (
    target &&
    !target.revoked &&
    (target.is_management
      ? !allScope(setupActor) && Number(target.management_actor_id ?? 0) !== setupActor.id
      : !canAccessClass(setupActor, target.grade_id ?? '', target.class_id ?? ''))
  ) {
    res.status(403).json({ ok: false, error: '不能覆盖其他账号管理的设备' });
    return;
  }
  if (classId) {
    const existing =
      (await sql`SELECT instance_id, last_seen_at, status FROM device_instances WHERE class_id=${classId} AND revoked=FALSE AND instance_id<>${instanceId} ORDER BY updated_at DESC LIMIT 1`) as unknown as Array<{
        instance_id: string;
        last_seen_at: number | string;
        status: string;
      }>;
    if (existing[0] && !replaceExisting) {
      const lastSeenAt = Number(existing[0].last_seen_at ?? 0);
      res.status(409).json({
        ok: false,
        code: 'CLASS_DEVICE_EXISTS',
        error: '该班级已有考试端',
        existing: {
          instanceId: existing[0].instance_id,
          status: existing[0].status,
          lastSeenAt,
          online: Date.now() - lastSeenAt <= DEVICE_ONLINE_WINDOW_MS,
        },
      });
      return;
    }
  }
  if (!(await acquireWriteSlotOrReject(req, res))) return;
  const now = Date.now();
  const nextGradeId = bindManagement ? '' : gradeId;
  const nextClassId = bindManagement ? '' : classId;
  const managementActorId = bindManagement ? Number(setupActor?.id ?? 0) : 0;
  const managementRoleName = bindManagement ? String(setupActor?.roleName ?? '管理设备') : '';
  const managementScopeLabel = bindManagement ? actorScopeLabel(setupActor, schoolPayload) : '';
  const deviceCredential = createDeviceCredential();
  const results = await sql.transaction((transaction) => [
    transaction`SELECT pg_advisory_xact_lock(780214031)`,
    transaction`WITH bound AS (
      INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, is_management, management_actor_id, management_role_name, management_scope_label, device_credential_hash, updated_at)
      SELECT ${instanceId}, ${nextGradeId}, ${nextClassId}, FALSE, ${bindManagement}, ${managementActorId}, ${managementRoleName}, ${managementScopeLabel}, ${hashDeviceSecret(deviceCredential)}, ${now}
      WHERE (${replaceExisting} OR ${nextClassId}='' OR NOT EXISTS (
        SELECT 1 FROM device_instances WHERE class_id=${nextClassId} AND revoked=FALSE AND instance_id<>${instanceId}
      )) AND NOT EXISTS (
        SELECT 1 FROM device_instances WHERE instance_id=${instanceId}
          AND (grade_id<>${target?.grade_id ?? ''} OR class_id<>${target?.class_id ?? ''}
            OR is_management<>${target?.is_management ?? false} OR management_actor_id<>${Number(target?.management_actor_id ?? 0)}
            OR revoked<>${target?.revoked ?? true})
      )
      ON CONFLICT (instance_id) DO UPDATE SET
        guest_token_version=device_instances.guest_token_version+1,
        grade_id=EXCLUDED.grade_id,
        class_id=EXCLUDED.class_id,
        revoked=FALSE,
        is_management=EXCLUDED.is_management,
        management_actor_id=EXCLUDED.management_actor_id,
        management_role_name=EXCLUDED.management_role_name,
        management_scope_label=EXCLUDED.management_scope_label,
        device_credential_hash=EXCLUDED.device_credential_hash,
        updated_at=EXCLUDED.updated_at
      RETURNING instance_id
    ), replaced AS (
      UPDATE device_instances SET revoked=TRUE, grade_id='', class_id='', device_credential_hash='', updated_at=${now}
      WHERE ${replaceExisting} AND ${nextClassId}<>'' AND class_id=${nextClassId} AND instance_id<>${instanceId}
        AND revoked=FALSE AND EXISTS (SELECT 1 FROM bound)
      RETURNING instance_id
    ), plugins AS (
      UPDATE classisland_plugin_instances SET paired=FALSE, grade_id='', class_id='', updated_at=${now}
      WHERE viewer_instance_id IN (SELECT instance_id FROM replaced)
      RETURNING plugin_instance_id
    ), audit_insert AS (
      INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, detail, result, created_at)
      SELECT ${setupActor.id}, ${setupActor.username}, 'device.setup', 'device', ${instanceId},
        ${JSON.stringify({ bindManagement, gradeId, classId, replaced: replaceExisting })}::jsonb, 'success', ${now} FROM bound
    ) SELECT instance_id FROM bound`,
    bindManagement
      ? transaction`UPDATE classisland_plugin_instances SET paired=FALSE, grade_id='', class_id='', updated_at=${now} WHERE viewer_instance_id=${instanceId}
          AND EXISTS (SELECT 1 FROM device_instances WHERE instance_id=${instanceId} AND device_credential_hash=${hashDeviceSecret(deviceCredential)})`
      : transaction`UPDATE classisland_plugin_instances SET grade_id=${gradeId}, class_id=${classId}, updated_at=${now} WHERE viewer_instance_id=${instanceId} AND paired=TRUE
          AND EXISTS (SELECT 1 FROM device_instances WHERE instance_id=${instanceId} AND device_credential_hash=${hashDeviceSecret(deviceCredential)})`,
  ]);
  if (!(results[1] as unknown[]).length) {
    res.status(409).json({ ok: false, error: '设备绑定已变化或班级已有设备，请刷新后重试' });
    return;
  }
  res.status(200).json({
    ok: true,
    binding: {
      gradeId: nextGradeId,
      classId: nextClassId,
      revoked: false,
      isManagement: bindManagement,
    },
    deviceCredential,
    updatedAt: now,
  });
  return;
}

export async function handleDeviceRoleUpdate(req: VercelRequest, res: VercelResponse): Promise<void> {
  const sql = database();
  const roleActor = await requireActor(req, res, 'device.bind');
  if (!roleActor) return;
  const instanceId = String(req.body?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  const targetRole = String(req.body?.targetRole ?? '');
  const gradeId = String(req.body?.gradeId ?? '')
    .trim()
    .slice(0, 128);
  const classId = String(req.body?.classId ?? '')
    .trim()
    .slice(0, 128);
  const replaceExisting = req.body?.replaceExisting === true;
  if (!instanceId || (targetRole !== 'management' && targetRole !== 'class-terminal')) {
    res.status(400).json({ ok: false, error: '设备和目标角色无效' });
    return;
  }
  await ensureTableOnce();
  const targetRows =
    (await sql`SELECT instance_id, grade_id, class_id, revoked, is_management, management_actor_id FROM device_instances WHERE instance_id=${instanceId}`) as unknown as Array<{
      instance_id: string;
      grade_id: string;
      class_id: string;
      revoked: boolean;
      is_management: boolean;
      management_actor_id: number | string;
    }>;
  const target = targetRows[0];
  if (!target) {
    res.status(404).json({ ok: false, error: '设备不存在或尚未上报状态' });
    return;
  }
  const canManageTarget = target.is_management
    ? roleActor.permissions.includes('*') ||
      roleActor.scopes.some((scope) => scope.type === 'all') ||
      Number(target.management_actor_id ?? 0) === roleActor.id
    : canAccessClass(roleActor, target.grade_id ?? '', target.class_id ?? '');
  if (!canManageTarget) {
    res.status(403).json({ ok: false, error: '该设备超出当前账号的管理范围' });
    return;
  }

  const payloadRows = (await sql`SELECT grades, classes FROM exam_data WHERE id=1`) as unknown as ExamRow[];
  const payload = examPayload(payloadRows[0] ?? {});
  const now = Date.now();
  if (targetRole === 'management') {
    const managementScopeLabel = actorScopeLabel(roleActor, payload);
    if (!(await acquireWriteSlotOrReject(req, res))) return;
    const results = await sql.transaction((transaction) => [
      transaction`SELECT pg_advisory_xact_lock(780214031)`,
      transaction`WITH changed AS (
        UPDATE device_instances SET guest_token_version=guest_token_version+1, grade_id='', class_id='', revoked=FALSE, is_management=TRUE,
          management_actor_id=${roleActor.id}, management_role_name=${roleActor.roleName}, management_scope_label=${managementScopeLabel}, updated_at=${now}
        WHERE instance_id=${instanceId} AND grade_id=${target.grade_id} AND class_id=${target.class_id}
          AND is_management=${target.is_management} AND management_actor_id=${Number(target.management_actor_id)} AND revoked=${target.revoked}
        RETURNING instance_id
      ), plugins AS (
        UPDATE classisland_plugin_instances SET paired=FALSE, grade_id='', class_id='', updated_at=${now}
        WHERE viewer_instance_id IN (SELECT instance_id FROM changed) RETURNING plugin_instance_id
      ), audit_insert AS (
        INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, detail, result, created_at)
        SELECT ${roleActor.id}, ${roleActor.username}, 'device.role.management', 'device', ${instanceId},
          ${JSON.stringify({ previousRole: target.is_management ? 'management' : 'class-terminal', previousGradeId: target.grade_id, previousClassId: target.class_id })}::jsonb, 'success', ${now} FROM changed
      ) SELECT instance_id FROM changed`,
    ]);
    if (!(results[1] as unknown[]).length) {
      res.status(409).json({ ok: false, error: '设备绑定已变化，请刷新后重试' });
      return;
    }
    res.status(200).json({
      ok: true,
      binding: {
        gradeId: '',
        classId: '',
        revoked: false,
        isManagement: true,
      },
      managementRoleName: roleActor.roleName,
      managementScopeLabel,
      updatedAt: now,
    });
    return;
  }

  const targetClass = payload.classes.find((item) => item.id === classId && item.gradeId === gradeId);
  if (!gradeId || !classId || !targetClass) {
    res.status(400).json({ ok: false, error: '请选择有效的年级和班级' });
    return;
  }
  if (!canAccessClass(roleActor, gradeId, classId)) {
    res.status(403).json({ ok: false, error: '所选班级超出当前账号的管理范围' });
    return;
  }
  const occupied =
    (await sql`SELECT instance_id, last_seen_at, status FROM device_instances WHERE class_id=${classId} AND revoked=FALSE AND instance_id<>${instanceId} ORDER BY updated_at DESC LIMIT 1`) as unknown as Array<{
      instance_id: string;
      last_seen_at: number | string;
      status: string;
    }>;
  if (occupied[0] && !replaceExisting) {
    const lastSeenAt = Number(occupied[0].last_seen_at ?? 0);
    res.status(409).json({
      ok: false,
      code: 'CLASS_DEVICE_EXISTS',
      error: '该班级已有考试端',
      existing: {
        instanceId: occupied[0].instance_id,
        status: occupied[0].status,
        lastSeenAt,
        online: Date.now() - lastSeenAt <= DEVICE_ONLINE_WINDOW_MS,
      },
    });
    return;
  }
  if (!(await acquireWriteSlotOrReject(req, res))) return;
  const results = await sql.transaction((transaction) => [
    transaction`SELECT pg_advisory_xact_lock(780214031)`,
    transaction`WITH changed AS (
      UPDATE device_instances SET guest_token_version=guest_token_version+1, grade_id=${gradeId}, class_id=${classId}, revoked=FALSE,
        is_management=FALSE, management_actor_id=0, management_role_name='', management_scope_label='', updated_at=${now}
      WHERE instance_id=${instanceId} AND grade_id=${target.grade_id} AND class_id=${target.class_id}
        AND is_management=${target.is_management} AND management_actor_id=${Number(target.management_actor_id)} AND revoked=${target.revoked}
        AND (${replaceExisting} OR NOT EXISTS (SELECT 1 FROM device_instances WHERE class_id=${classId} AND revoked=FALSE AND instance_id<>${instanceId}))
      RETURNING instance_id
    ), replaced AS (
      UPDATE device_instances SET revoked=TRUE, grade_id='', class_id='', device_credential_hash='', updated_at=${now}
      WHERE class_id=${classId} AND revoked=FALSE AND instance_id<>${instanceId} AND EXISTS (SELECT 1 FROM changed)
      RETURNING instance_id
    ), plugins AS (
      UPDATE classisland_plugin_instances SET paired=FALSE, grade_id='', class_id='', updated_at=${now}
      WHERE viewer_instance_id IN (SELECT instance_id FROM replaced) RETURNING plugin_instance_id
    ), linked AS (
      UPDATE classisland_plugin_instances SET grade_id=${gradeId}, class_id=${classId}, updated_at=${now}
      WHERE viewer_instance_id IN (SELECT instance_id FROM changed) AND paired=TRUE RETURNING plugin_instance_id
    ), audit_insert AS (
      INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, grade_id, class_id, detail, result, created_at)
      SELECT ${roleActor.id}, ${roleActor.username}, 'device.role.class-terminal', 'device', ${instanceId}, ${gradeId}, ${classId},
        ${JSON.stringify({ previousRole: target.is_management ? 'management' : 'class-terminal', gradeId, classId, replaced: !!occupied[0] })}::jsonb, 'success', ${now} FROM changed
    ) SELECT instance_id FROM changed`,
  ]);
  if (!(results[1] as unknown[]).length) {
    res.status(409).json({ ok: false, error: '设备绑定已变化或班级已有设备，请刷新后重试' });
    return;
  }
  res.status(200).json({
    ok: true,
    binding: { gradeId, classId, revoked: false, isManagement: false },
    replaced: !!occupied[0],
    updatedAt: now,
  });
  return;
}

export async function handleDeviceCommand(req: VercelRequest, res: VercelResponse): Promise<void> {
  const sql = database();
  const instanceId = String(req.body?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  const commandAction = String(req.body?.commandAction ?? '');
  if (!instanceId || !['pause', 'resume', 'extend', 'end'].includes(commandAction)) {
    res.status(400).json({ ok: false, error: 'Invalid device command' });
    return;
  }
  const deviceActor = await requireActor(req, res, 'device.revoke');
  if (!deviceActor) return;
  await ensureTableOnce();
  {
    const bindings =
      (await sql`SELECT grade_id, class_id, is_management, management_actor_id FROM device_instances WHERE instance_id=${instanceId}`) as unknown as Array<{
        grade_id: string;
        class_id: string;
      }>;
    if (!bindings[0]) {
      res.status(404).json({ ok: false, error: '设备不存在' });
      return;
    }
    if (!canManageDevice(deviceActor, bindings[0])) {
      await writeAudit(deviceActor, `device.command.${commandAction}`, 'device', instanceId, null, '', '', 'rejected');
      res.status(403).json({ ok: false, error: '设备超出当前账号的管理范围' });
      return;
    }
  }
  const idempotencyKey = String(req.body?.idempotencyKey ?? '')
    .trim()
    .slice(0, 160);
  if (idempotencyKey) {
    const existing =
      (await sql`SELECT id, action, minutes, created_at, status, idempotency_key, expires_at, claimed_at, acknowledged_at, failure_reason
      FROM device_commands WHERE instance_id=${instanceId} AND idempotency_key=${idempotencyKey} LIMIT 1`) as unknown as Array<
        Record<string, unknown>
      >;
    if (existing[0]) {
      const command = {
        id: String(existing[0].id),
        action: existing[0].action as DeviceCommandAction,
        ...(existing[0].minutes == null ? {} : { minutes: Number(existing[0].minutes) }),
        createdAt: Number(existing[0].created_at),
        status: String(existing[0].status) as DeviceCommand['status'],
        idempotencyKey,
        expiresAt: Number(existing[0].expires_at),
        ...(existing[0].claimed_at == null ? {} : { claimedAt: Number(existing[0].claimed_at) }),
        ...(existing[0].acknowledged_at == null ? {} : { acknowledgedAt: Number(existing[0].acknowledged_at) }),
        ...(String(existing[0].failure_reason ?? '') ? { failureReason: String(existing[0].failure_reason) } : {}),
      } satisfies DeviceCommand;
      res.status(200).json({ ok: true, command });
      return;
    }
  }
  if (!(await acquireWriteSlotOrReject(req, res))) return;
  await ensureAuthTables();
  const createdAt = Date.now();
  /*
   * 手动指令默认保留 24 小时（上限也是 24h）：以前是 15 分钟，设备离线一会儿指令就被标成
   * expired 且永不执行，而老师那边只看到"已发送"——教室端什么也没发生。
   * 现在过期只作为兜底，过期/失败会显示在设备列表里，可以重发。
   */
  const expiresAt = Math.min(
    createdAt + 24 * 60 * 60 * 1000,
    Math.max(createdAt + 60_000, Number(req.body?.expiresAt) || createdAt + 24 * 60 * 60 * 1000),
  );
  const command: DeviceCommand = {
    id: `cmd_${createdAt}_${Math.random().toString(36).slice(2, 7)}`,
    action: commandAction as DeviceCommandAction,
    minutes: commandAction === 'extend' ? Math.min(120, Math.max(1, Number(req.body?.minutes) || 5)) : undefined,
    createdAt,
    status: 'pending' as const,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    expiresAt,
  };
  let persisted: DeviceCommand = command;
  const inserted = await sql`WITH created AS (
    INSERT INTO device_commands (id, instance_id, action, minutes, created_at, status, idempotency_key, expires_at)
    VALUES (${command.id}, ${instanceId}, ${command.action}, ${command.minutes ?? null}, ${command.createdAt}, 'pending', ${idempotencyKey}, ${expiresAt})
    ON CONFLICT (instance_id, idempotency_key) WHERE idempotency_key <> '' DO NOTHING
    RETURNING id, action, minutes, created_at, status, idempotency_key, expires_at
  ), device_update AS (
    UPDATE device_instances SET temporary_command=${JSON.stringify(command)}::jsonb, updated_at=${Date.now()}
    WHERE instance_id=${instanceId} AND EXISTS (SELECT 1 FROM created)
  ), audit_insert AS (
    INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, grade_id, class_id, detail, result, created_at)
    SELECT ${deviceActor?.id ?? null}, ${deviceActor?.username ?? ''}, ${`device.command.${commandAction}`}, 'device', ${instanceId}, '', '',
      ${JSON.stringify({ commandId: command.id, status: command.status, ...(command.minutes == null ? {} : { minutes: command.minutes }) })}::jsonb,
      'success', ${Date.now()} FROM created
  ) SELECT * FROM created`;
  if (!inserted[0] && idempotencyKey) {
    const existing =
      (await sql`SELECT id, action, minutes, created_at, status, idempotency_key, expires_at, claimed_at, acknowledged_at, failure_reason
      FROM device_commands WHERE instance_id=${instanceId} AND idempotency_key=${idempotencyKey} LIMIT 1`) as unknown as Array<
        Record<string, unknown>
      >;
    if (existing[0]) {
      persisted = {
        id: String(existing[0].id),
        action: existing[0].action as DeviceCommandAction,
        ...(existing[0].minutes == null ? {} : { minutes: Number(existing[0].minutes) }),
        createdAt: Number(existing[0].created_at),
        status: String(existing[0].status) as DeviceCommand['status'],
        idempotencyKey,
        expiresAt: Number(existing[0].expires_at),
        ...(existing[0].claimed_at == null ? {} : { claimedAt: Number(existing[0].claimed_at) }),
        ...(existing[0].acknowledged_at == null ? {} : { acknowledgedAt: Number(existing[0].acknowledged_at) }),
        ...(String(existing[0].failure_reason ?? '') ? { failureReason: String(existing[0].failure_reason) } : {}),
      } satisfies DeviceCommand;
    }
  }
  // 目标设备当前在不在线：不在线时前端要明确提示"指令会保留到设备上线"，而不是乐观报成功。
  const deviceRows =
    (await sql`SELECT last_seen_at FROM device_instances WHERE instance_id=${instanceId}`) as unknown as Array<{
      last_seen_at?: unknown;
    }>;
  const lastSeenAt = Number(deviceRows[0]?.last_seen_at ?? 0);
  const deviceOnline = Number.isFinite(lastSeenAt) && Date.now() - lastSeenAt <= DEVICE_ONLINE_WINDOW_MS;
  res.status(200).json({
    ok: true,
    command: persisted,
    deviceOnline,
    ...(deviceOnline
      ? {}
      : {
          deliveryHint: `设备当前离线（最后在线 ${lastSeenAt > 0 ? formatDateTimeInZone(lastSeenAt) : '从未上线'}）：指令最多保留 24 小时，设备上线后自动执行；过期可在设备列表重发。`,
        }),
  });
  return;
}

export async function handleDeviceRevoke(req: VercelRequest, res: VercelResponse): Promise<void> {
  const sql = database();
  const instanceId = String(req.body?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  const pluginInstanceIds = Array.isArray(req.body?.pluginInstanceIds)
    ? req.body.pluginInstanceIds
        .map((value: unknown) => String(value).trim().slice(0, 128))
        .filter(Boolean)
        .slice(0, 20)
    : [];
  if (!instanceId && !pluginInstanceIds.length) {
    res.status(400).json({ ok: false, error: 'Device instance is required' });
    return;
  }
  const deviceActor = await requireActor(req, res, 'device.revoke');
  if (!deviceActor) return;
  await ensureTableOnce();
  {
    const bindings = instanceId
      ? ((await sql`SELECT grade_id, class_id, is_management, management_actor_id FROM device_instances WHERE instance_id=${instanceId}`) as unknown as Array<{
          grade_id: string;
          class_id: string;
        }>)
      : [];
    if (bindings[0] && !canManageDevice(deviceActor, bindings[0])) {
      await writeAudit(deviceActor, 'device.revoke', 'device', instanceId, null, '', '', 'rejected');
      res.status(403).json({ ok: false, error: '设备超出当前账号的管理范围' });
      return;
    }
    if (pluginInstanceIds.length) {
      const plugins =
        (await sql`SELECT grade_id, class_id FROM classisland_plugin_instances WHERE plugin_instance_id=ANY(${pluginInstanceIds})`) as unknown as Array<{
          grade_id: string;
          class_id: string;
        }>;
      if (plugins.some((item) => !canAccessClass(deviceActor!, item.grade_id, item.class_id))) {
        await writeAudit(deviceActor, 'device.revoke', 'device', instanceId || pluginInstanceIds.join(','), null, '', '', 'rejected');
        res.status(403).json({ ok: false, error: '插件实例超出当前账号的管理范围' });
        return;
      }
    }
  }
  if (!(await acquireWriteSlotOrReject(req, res))) return;
  const now = Date.now();
  await sql.transaction((tx) => [
    ...(instanceId ? [tx`UPDATE device_instances SET revoked=TRUE, grade_id='', class_id='', is_management=FALSE, device_credential_hash='', updated_at=${now} WHERE instance_id=${instanceId}`] : []),
    tx`UPDATE classisland_plugin_instances SET paired=FALSE, grade_id='', class_id='', updated_at=${now}
      WHERE (${pluginInstanceIds.length > 0} AND plugin_instance_id=ANY(${pluginInstanceIds})) OR (${instanceId !== ''} AND viewer_instance_id=${instanceId})`,
    writeAuditTx(tx, deviceActor, 'device.revoke', 'device', instanceId || pluginInstanceIds.join(',')),
  ]);
  res.status(200).json({ ok: true });
  return;
}
