// 设备终端自助服务路由（无需管理员身份，由设备自己调用）：绑定查询/自报、心跳上报。
// 从 api/exams.ts 拆分而来，逻辑与对外行为保持不变。
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { acquireWriteSlotOrReject, database, ensureTableOnce, missingRelation } from '../db.js';
import { archiveFinishedQuickRecords, autoEndRequestedRecords, autoStartDueRecords } from '../examAutoLifecycle.js';
import { DEVICE_HEARTBEAT_REFRESH_MS, parseDeviceCommand } from '../../../src/shared/deviceContracts.js';
import { parseExamVersion } from '../../../src/shared/examContracts.js';
import { isEdgeDeployment } from '../../_deployTarget.js';
import {
  createDeviceCredential,
  hashDeviceSecret,
  matchesDeviceSecret,
  readDeviceCredential,
} from '../deviceCredentials.js';
import { actorFromUserRow, userById } from '../../_auth/identities.js';
import { canAccessClass, hasPermission, writeAudit } from '../../_auth.js';
import { readPairingSettings } from '../../../src/shared/devicePairing.js';

type DeviceHeartbeatRow = {
  grade_id: string;
  class_id: string;
  revoked: boolean;
  is_management: boolean;
  temporary_command?: unknown;
  exam_version?: unknown;
  time_control_revision?: number | string;
  time_sync_request_id?: string;
};

export async function handleDeviceBindingStatus(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const instanceId = req.query?.instanceId;
  const credential = readDeviceCredential(req.headers.authorization);
  if (typeof instanceId !== 'string' || !instanceId.trim() || instanceId.length > 128 || !credential) {
    res.status(401).json({ ok: false, code: 'DEVICE_IDENTITY_INVALID', error: '无法验证此设备身份' });
    return;
  }
  const sql = database();
  await ensureTableOnce();
  const rows = await sql`SELECT d.grade_id, d.class_id, d.revoked, d.is_management, d.device_credential_hash,
    e.grades, e.classes FROM device_instances d LEFT JOIN exam_data e ON e.id=1
    WHERE d.instance_id=${instanceId}`;
  const row = rows[0];
  if (!row || !matchesDeviceSecret(credential, String(row.device_credential_hash))) {
    res
      .status(403)
      .json({ ok: false, code: 'DEVICE_IDENTITY_INVALID', error: '设备身份已失效，请使用新设备身份或联系管理员' });
    return;
  }
  const grades = Array.isArray(row.grades) ? (row.grades as Array<Record<string, unknown>>) : [];
  const classes = Array.isArray(row.classes) ? (row.classes as Array<Record<string, unknown>>) : [];
  res.status(200).json({
    ok: true,
    binding: {
      gradeId: row.grade_id || '',
      classId: row.class_id || '',
      revoked: row.revoked === true,
      isManagement: row.is_management === true,
    },
    gradeName: grades.find((grade) => grade.id === row.grade_id)?.name || '',
    className: classes.find((item) => item.id === row.class_id)?.name || '',
  });
}

export async function handleDeviceBinding(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const { instanceId, gradeId, classId } = req.body ?? {};
  if (
    [instanceId, gradeId, classId].some((value) => typeof value !== 'string' || !value.trim() || value.length > 128)
  ) {
    res.status(400).json({ ok: false, error: '请选择年级和班级' });
    return;
  }
  const sql = database();
  await ensureTableOnce();
  const school = await sql`SELECT classes, exam_metadata FROM exam_data WHERE id=1`;
  const pairing = readPairingSettings(school[0]?.exam_metadata);
  if (pairing.enabled) {
    res.status(403).json({ ok: false, code: 'PAIRING_REQUIRED', error: '请使用管理员提供的配对码' });
    return;
  }
  const classes = Array.isArray(school[0]?.classes) ? (school[0].classes as Array<Record<string, unknown>>) : [];
  if (!classes.some((item) => item.id === classId && item.gradeId === gradeId)) {
    res.status(400).json({ ok: false, error: '所选班级不存在' });
    return;
  }
  const credential = readDeviceCredential(req.headers.authorization);
  const existing =
    await sql`SELECT is_management, device_credential_hash, revoked FROM device_instances WHERE instance_id=${instanceId}`;
  if (
    existing[0] &&
    (existing[0].is_management === true ||
      (existing[0].revoked !== true && !matchesDeviceSecret(credential, String(existing[0].device_credential_hash))))
  ) {
    res.status(403).json({
      ok: false,
      code: 'DEVICE_IDENTITY_INVALID',
      error: '无法验证此设备身份，请使用新设备身份或由管理员重新绑定',
    });
    return;
  }
  const occupied =
    await sql`SELECT 1 FROM device_instances WHERE class_id=${classId} AND revoked=FALSE AND instance_id<>${instanceId} LIMIT 1`;
  if (occupied.length) {
    if (!pairing.allowDirectBindingReplacement) {
      res.status(409).json({
        ok: false,
        code: 'CLASS_DEVICE_EXISTS',
        error: '该班级已有考试端，请管理员先在设备管理中撤销或重新绑定。',
      });
      return;
    }
  }
  if (!(await acquireWriteSlotOrReject(req, res))) return;
  const now = Date.now();
  const deviceCredential = createDeviceCredential();
  const results = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(780214031)`,
    tx`WITH bound AS (
      INSERT INTO device_instances(instance_id, grade_id, class_id, revoked, is_management, device_credential_hash, updated_at)
      SELECT ${instanceId}, ${gradeId}, ${classId}, FALSE, FALSE, ${hashDeviceSecret(deviceCredential)}, ${now}
      FROM exam_data WHERE id=1 AND COALESCE(exam_metadata->>'devicePairingCodesEnabled', 'false')<>'true'
        AND classes @> ${JSON.stringify([{ id: classId, gradeId }])}::jsonb
        AND (${pairing.allowDirectBindingReplacement} OR NOT EXISTS (
          SELECT 1 FROM device_instances WHERE class_id=${classId} AND revoked=FALSE AND instance_id<>${instanceId}
        ))
      ON CONFLICT(instance_id) DO UPDATE SET grade_id=EXCLUDED.grade_id, class_id=EXCLUDED.class_id,
        guest_token_version=device_instances.guest_token_version+1,
        revoked=FALSE, device_credential_hash=EXCLUDED.device_credential_hash, updated_at=EXCLUDED.updated_at
      WHERE device_instances.is_management=FALSE
        AND (device_instances.revoked=TRUE OR device_instances.device_credential_hash=${credential ? hashDeviceSecret(credential) : ''})
      RETURNING instance_id
     ), replaced AS (
       UPDATE device_instances SET revoked=TRUE, device_credential_hash='', guest_token_version=guest_token_version+1,
         temporary_command=NULL, updated_at=${now}
       WHERE instance_id<>${instanceId} AND revoked=FALSE AND class_id=${classId} AND EXISTS (SELECT 1 FROM bound)
       RETURNING instance_id
    ), plugins AS (
       UPDATE classisland_plugin_instances SET paired=FALSE, grade_id='', class_id='', pair_token_hash=NULL, pair_expires_at=NULL, updated_at=${now}
       WHERE viewer_instance_id IN (SELECT instance_id FROM replaced)
      RETURNING plugin_instance_id
     ), linked AS (
       UPDATE classisland_plugin_instances SET paired=TRUE, grade_id=${gradeId}, class_id=${classId}, updated_at=${now}
       WHERE viewer_instance_id=${instanceId} AND paired=TRUE AND EXISTS(SELECT 1 FROM bound)
       RETURNING plugin_instance_id
     ), commands AS (
       UPDATE device_commands SET status='expired', failure_reason='设备重新绑定，原指令已失效'
       WHERE status IN ('pending','claimed') AND (instance_id IN (SELECT instance_id FROM replaced)
         OR (instance_id=${instanceId} AND EXISTS(SELECT 1 FROM bound)))
       RETURNING id
    ) SELECT instance_id FROM bound`,
  ]);
  if (!results[1].length) {
    res.status(409).json({ ok: false, error: '班级已绑定其他设备或配对设置已变化，请刷新后重试' });
    return;
  }
  res.status(200).json({
    ok: true,
    deviceCredential,
    binding: { gradeId, classId, revoked: false, isManagement: false },
    replaced: occupied.length > 0,
  });
}

export async function handleDevicePair(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed' });
    return;
  }
  const instanceId = String(req.body?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  const code = String(req.body?.code ?? '').trim();
  if (!instanceId || !/^\d{6}$/.test(code)) {
    res.status(400).json({ ok: false, error: '设备或配对码缺失' });
    return;
  }
  const sql = database();
  await ensureTableOnce();
  const codeHash = hashDeviceSecret(code);
  const candidateRows = (await sql`SELECT grade_id, class_id, created_by FROM device_pairing_codes
    WHERE code_hash=${codeHash} AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at>${Date.now()} LIMIT 1`) as unknown as Array<{
    grade_id: string;
    class_id: string;
    created_by: string | number;
  }>;
  const candidate = candidateRows[0];
  if (!candidate) {
    res.status(400).json({ ok: false, error: '配对码无效、已使用或已过期' });
    return;
  }
  const issuerRow = await userById(Number(candidate.created_by));
  const issuer = issuerRow?.status === 'active' ? await actorFromUserRow(issuerRow) : null;
  if (
    !issuer ||
    issuer.mustChangePassword ||
    !hasPermission(issuer, 'device.bind') ||
    !canAccessClass(issuer, candidate.grade_id, candidate.class_id)
  ) {
    res.status(403).json({ ok: false, error: '配对码签发账号已无权管理该班级，请重新生成配对码' });
    return;
  }
  const schoolRows = (await sql`SELECT classes FROM exam_data WHERE id=1`) as unknown as Array<{ classes?: unknown }>;
  const classes = Array.isArray(schoolRows[0]?.classes)
    ? (schoolRows[0]?.classes as Array<Record<string, unknown>>)
    : [];
  if (
    !classes.some(
      (item) => String(item.id ?? '') === candidate.class_id && String(item.gradeId ?? '') === candidate.grade_id,
    )
  ) {
    res.status(400).json({ ok: false, error: '配对码指定的班级已不存在，请重新生成配对码' });
    return;
  }
  if (!(await acquireWriteSlotOrReject(req, res))) return;
  const now = Date.now();
  const deviceCredential = createDeviceCredential();
  // The lock statement completes before the next statement takes its snapshot.
  // Keep this batched transaction compatible with both PostgreSQL and Neon HTTP.
  const transactionResults = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(780214031)`,
    tx`WITH candidate AS MATERIALIZED (
      SELECT code.* FROM device_pairing_codes code
      WHERE code_hash=${codeHash} AND consumed_at IS NULL AND invalidated_at IS NULL
        AND expires_at>(extract(epoch FROM clock_timestamp()) * 1000)::bigint
      FOR UPDATE
    ), decision AS MATERIALIZED (
      SELECT candidate.*, CASE
        WHEN school.exam_metadata->>'devicePairingCodesEnabled' IS DISTINCT FROM 'true' THEN 'PAIRING_DISABLED'
        WHEN NOT EXISTS (
          SELECT 1 FROM app_users u JOIN app_roles r ON r.id=u.role_id
          WHERE u.id=candidate.created_by AND u.status='active' AND u.must_change_password=FALSE
            AND (r.permissions ? '*' OR (r.permissions ? 'device.bind' AND EXISTS (
              SELECT 1 FROM app_user_scopes scope WHERE scope.user_id=u.id AND (
                scope.scope_type='all'
                OR (scope.scope_type='grade' AND scope.grade_id=candidate.grade_id)
                OR (scope.scope_type='class' AND scope.grade_id=candidate.grade_id AND scope.class_id=candidate.class_id)
              )
            )))
        ) THEN 'ISSUER_FORBIDDEN'
        WHEN NOT COALESCE(school.classes @> jsonb_build_array(jsonb_build_object('id', candidate.class_id, 'gradeId', candidate.grade_id)), FALSE)
          THEN 'CLASS_NOT_FOUND'
        WHEN EXISTS (SELECT 1 FROM device_instances WHERE instance_id=${instanceId} AND is_management=TRUE)
          THEN 'MANAGEMENT_DEVICE'
        WHEN school.exam_metadata->>'devicePairingAllowReplacement' IS DISTINCT FROM 'true'
          AND EXISTS (SELECT 1 FROM device_instances occupied
            WHERE occupied.class_id=candidate.class_id AND occupied.revoked=FALSE AND occupied.instance_id<>${instanceId})
          THEN 'CLASS_DEVICE_EXISTS'
        ELSE '' END AS error_code
      FROM candidate LEFT JOIN exam_data school ON school.id=1
    ), bound AS (
      INSERT INTO device_instances (instance_id, grade_id, class_id, revoked, is_management, management_actor_id,
        management_role_name, management_scope_label, device_credential_hash, updated_at)
      SELECT ${instanceId}, grade_id, class_id, FALSE, FALSE, 0, '', '', ${hashDeviceSecret(deviceCredential)}, ${now}
      FROM decision WHERE error_code=''
      ON CONFLICT (instance_id) DO UPDATE SET grade_id=EXCLUDED.grade_id, class_id=EXCLUDED.class_id, revoked=FALSE,
        is_management=FALSE, management_actor_id=0, management_role_name='', management_scope_label='',
        guest_token_version=device_instances.guest_token_version+1, temporary_command=NULL,
        device_credential_hash=EXCLUDED.device_credential_hash, updated_at=EXCLUDED.updated_at
      WHERE device_instances.is_management=FALSE
      RETURNING grade_id, class_id, updated_at
    ), replaced AS (
      UPDATE device_instances SET revoked=TRUE, device_credential_hash='', guest_token_version=guest_token_version+1,
        temporary_command=NULL, updated_at=${now}
      WHERE instance_id<>${instanceId} AND revoked=FALSE AND class_id IN (SELECT class_id FROM bound)
      RETURNING instance_id
    ), plugins AS (
      UPDATE classisland_plugin_instances SET paired=FALSE, grade_id='', class_id='',
        pair_token_hash=NULL, pair_expires_at=NULL, updated_at=${now}
      WHERE viewer_instance_id IN (SELECT instance_id FROM replaced)
        OR (viewer_instance_id=${instanceId} AND EXISTS(SELECT 1 FROM bound))
      RETURNING plugin_instance_id
    ), commands AS (
      UPDATE device_commands SET status='expired', failure_reason='设备重新配对，原指令已失效'
      WHERE status IN ('pending','claimed') AND (instance_id IN (SELECT instance_id FROM replaced)
        OR (instance_id=${instanceId} AND EXISTS(SELECT 1 FROM bound)))
      RETURNING id
    ), consumed AS (
      UPDATE device_pairing_codes SET consumed_at=${now}
      WHERE code_hash=${codeHash} AND EXISTS(SELECT 1 FROM bound) RETURNING code_id
    ) SELECT decision.error_code, bound.grade_id, bound.class_id, bound.updated_at,
        (SELECT count(*)::int FROM replaced) AS replaced_count
      FROM decision LEFT JOIN bound ON TRUE`,
  ]);
  const device = transactionResults[1][0] as
    | {
        error_code: string;
        grade_id: string | null;
        class_id: string | null;
        updated_at: number | string | null;
        replaced_count: number;
      }
    | undefined;
  if (!device) {
    res.status(400).json({ ok: false, code: 'INVALID_PAIRING_CODE', error: '配对码无效、已使用或已过期' });
    return;
  }
  if (device.error_code || !device.class_id) {
    const errors: Record<string, { status: number; message: string }> = {
      PAIRING_DISABLED: { status: 403, message: '管理员已关闭配对码，请刷新后使用班级选择绑定' },
      ISSUER_FORBIDDEN: { status: 403, message: '配对码签发账号已无权管理该班级，请重新生成配对码' },
      CLASS_NOT_FOUND: { status: 400, message: '配对码指定的班级已不存在，请重新生成配对码' },
      MANAGEMENT_DEVICE: { status: 403, message: '管理设备不能通过配对码换绑，请使用管理员设备管理' },
      CLASS_DEVICE_EXISTS: { status: 409, message: '该班级已有考试端，系统未允许自动替换；配对码仍可使用。' },
    };
    const error = errors[device.error_code] ?? {
      status: 409,
      message: '设备状态已变化，请刷新后重试；配对码仍可使用。',
    };
    res
      .status(error.status)
      .json({ ok: false, code: device.error_code || 'DEVICE_STATE_CHANGED', error: error.message });
    return;
  }
  await writeAudit(issuer, 'device.pair', 'device', instanceId, {
    gradeId: device.grade_id,
    classId: device.class_id,
    replacedCount: device.replaced_count,
  });
  res.status(200).json({
    ok: true,
    deviceCredential,
    binding: { gradeId: device.grade_id, classId: device.class_id, revoked: false, isManagement: false },
    updatedAt: Number(device.updated_at),
  });
}

export async function handleDeviceHeartbeat(req: VercelRequest, res: VercelResponse): Promise<void> {
  const sql = database();
  const instanceId = String(req.body?.instanceId ?? '')
    .trim()
    .slice(0, 128);
  if (!instanceId) {
    res.status(400).json({ ok: false, error: 'instanceId is required' });
    return;
  }
  const credential = readDeviceCredential(req.headers.authorization);
  if (!credential) {
    res.status(401).json({ ok: false, code: 'DEVICE_AUTH_REQUIRED', error: '需要重新配对设备' });
    return;
  }
  const now = Date.now();
  const value = (key: string, max = 160) =>
    String(req.body?.[key] ?? '')
      .trim()
      .slice(0, max);
  const run = async () => {
    await ensureTableOnce();
    const authorized = (await sql`SELECT device_credential_hash FROM device_instances
      WHERE instance_id=${instanceId} AND revoked=FALSE LIMIT 1`) as unknown as Array<{
      device_credential_hash: string;
    }>;
    if (!matchesDeviceSecret(credential, String(authorized[0]?.device_credential_hash ?? ''))) {
      res.status(401).json({ ok: false, code: 'DEVICE_AUTH_REQUIRED', error: '设备凭据无效，请重新配对' });
      return;
    }
    // 设备这一侧是天然的「每分钟一次」触发器：教室端空着（还没拉任何一场考试）时，
    // 顺手推进「到点自动开考」与「申请停止后的结束判定」；已经在考的教室不必重复做前一件事。
    // 设备心跳也顺手推进生命周期：上报"本机没有考试"时才补开考（保持原有语义），
    // 判定结束与快速考试归档每次都跑。
    if (!value('currentExam')) await autoStartDueRecords(now);
    await autoEndRequestedRecords(now);
    await archiveFinishedQuickRecords(now);
    const acknowledgedCommandId = value('acknowledgedCommandId', 128);
    const failedCommandId = value('failedCommandId', 128);
    const commandFailureReason = value('commandFailureReason', 500);
    const timeControlRevision = Math.max(0, Math.trunc(Number(req.body?.timeControlRevision) || 0));
    const timeSyncRequestId = value('timeSyncRequestId', 128);
    const timeSyncRequestStatus = ['synced', 'failed'].includes(value('timeSyncRequestStatus', 16))
      ? value('timeSyncRequestStatus', 16)
      : '';
    const timeSyncRequestError = value('timeSyncRequestError', 500);
    const timeSyncRequestAt = Math.max(0, Math.trunc(Number(req.body?.timeSyncRequestAt) || 0));
    const deviceCredentialHash = hashDeviceSecret(credential);
    if (acknowledgedCommandId) {
      await sql`WITH changed AS (
        UPDATE device_commands SET status='acknowledged', acknowledged_at=${now}, failure_reason=''
        WHERE id=${acknowledgedCommandId} AND instance_id=${instanceId} AND status IN ('pending','claimed')
          AND EXISTS (SELECT 1 FROM device_instances WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash}) RETURNING action, minutes
      ) INSERT INTO app_audit_logs (username, action, resource_type, resource_id, detail, result, created_at)
        SELECT '', 'device.command.result', 'device', ${instanceId},
          jsonb_strip_nulls(jsonb_build_object('commandId', ${acknowledgedCommandId}::text, 'commandAction', action, 'status', 'acknowledged', 'minutes', minutes)), 'success', ${now} FROM changed`;
      await sql`UPDATE device_instances SET temporary_command=NULL WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash} AND temporary_command->>'id'=${acknowledgedCommandId}`;
    }
    if (failedCommandId) {
      await sql`WITH changed AS (
        UPDATE device_commands SET status='failed', failure_reason=${commandFailureReason || '设备执行失败'}
        WHERE id=${failedCommandId} AND instance_id=${instanceId} AND status IN ('pending','claimed')
          AND EXISTS (SELECT 1 FROM device_instances WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash}) RETURNING action, minutes
      ) INSERT INTO app_audit_logs (username, action, resource_type, resource_id, detail, result, created_at)
        SELECT '', 'device.command.result', 'device', ${instanceId},
          jsonb_strip_nulls(jsonb_build_object('commandId', ${failedCommandId}::text, 'commandAction', action, 'status', 'failed', 'minutes', minutes)), 'failed', ${now} FROM changed`;
      await sql`UPDATE device_instances SET temporary_command=NULL WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash} AND temporary_command->>'id'=${failedCommandId}`;
    }
    // 心跳写入合并成一条语句：内容没变且 60 秒内已经刷新过 last_seen_at 时，DO UPDATE 的
    // WHERE 不成立就不会真正写行（省掉一次 UPDATE 的 WAL 与死元组）；命中写入时用 RETURNING
    // 直接取回绑定与命令状态，省掉原来紧跟其后的那次 SELECT。
    const writtenRows =
      (await sql`UPDATE device_instances SET page=${value('page')}, client_version=${value('clientVersion', 40)},
        status=${value('status', 40)}, current_exam=${value('currentExam')}, current_exam_kind=${value('currentExamKind', 40)}, current_subject=${value('currentSubject')},
        exam_start=${value('examStart', 40)}, exam_end=${value('examEnd', 40)},
        time_control_revision=GREATEST(time_control_revision, ${timeControlRevision}),
        time_sync_request_id=CASE WHEN ${timeSyncRequestId} <> '' THEN ${timeSyncRequestId} ELSE time_sync_request_id END,
        time_sync_request_status=CASE WHEN ${timeSyncRequestId} <> '' THEN ${timeSyncRequestStatus} ELSE time_sync_request_status END,
        time_sync_request_error=CASE WHEN ${timeSyncRequestId} <> '' THEN ${timeSyncRequestError} ELSE time_sync_request_error END,
        time_sync_request_at=CASE WHEN ${timeSyncRequestId} <> '' THEN ${timeSyncRequestAt} ELSE time_sync_request_at END,
        last_seen_at=${now}, updated_at=${now}
      WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash}
        AND (last_seen_at <= ${now - DEVICE_HEARTBEAT_REFRESH_MS}
        OR page IS DISTINCT FROM ${value('page')}
        OR client_version IS DISTINCT FROM ${value('clientVersion', 40)}
        OR status IS DISTINCT FROM ${value('status', 40)}
        OR current_exam IS DISTINCT FROM ${value('currentExam')}
        OR current_exam_kind IS DISTINCT FROM ${value('currentExamKind', 40)}
        OR current_subject IS DISTINCT FROM ${value('currentSubject')}
        OR exam_start IS DISTINCT FROM ${value('examStart', 40)}
        OR exam_end IS DISTINCT FROM ${value('examEnd', 40)}
        OR time_control_revision IS DISTINCT FROM ${timeControlRevision}
        OR (${timeSyncRequestId} <> '' AND (time_sync_request_id IS DISTINCT FROM ${timeSyncRequestId}
          OR time_sync_request_status IS DISTINCT FROM ${timeSyncRequestStatus}
          OR time_sync_request_error IS DISTINCT FROM ${timeSyncRequestError}
          OR time_sync_request_at IS DISTINCT FROM ${timeSyncRequestAt})))
      RETURNING grade_id, class_id, revoked, is_management, temporary_command, time_control_revision,
        time_sync_request_id, (SELECT updated_at FROM exam_data WHERE id=1) AS exam_version`) as unknown as DeviceHeartbeatRow[];
    // 跳过写入时拿不到 RETURNING 行；把这个补读并进下面同一个事务，避免多一次往返。
    const needsRowFallback = writtenRows.length === 0;
    const commandResults = await sql.transaction((transaction) => [
      ...(needsRowFallback
        ? [
            transaction`SELECT grade_id, class_id, revoked, is_management, temporary_command, time_control_revision,
              time_sync_request_id, (SELECT updated_at FROM exam_data WHERE id=1) AS exam_version
              FROM device_instances WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash}`,
          ]
        : []),
      transaction`WITH changed AS (
        UPDATE device_commands SET status='expired', failure_reason='命令已过期'
        WHERE instance_id=${instanceId} AND status IN ('pending','claimed') AND expires_at IS NOT NULL AND expires_at <= ${now}
          AND EXISTS (SELECT 1 FROM device_instances WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash})
        RETURNING id, action, minutes
      ) INSERT INTO app_audit_logs (username, action, resource_type, resource_id, detail, result, created_at)
        SELECT '', 'device.command.result', 'device', ${instanceId},
          jsonb_strip_nulls(jsonb_build_object('commandId', id, 'commandAction', action, 'status', 'expired', 'minutes', minutes)), 'failed', ${now} FROM changed`,
      transaction`UPDATE device_commands SET status='claimed', claimed_at=${now}
        WHERE id = (
          SELECT id FROM device_commands
          WHERE instance_id=${instanceId} AND status='pending' AND (expires_at IS NULL OR expires_at > ${now})
            AND EXISTS (SELECT 1 FROM device_instances WHERE instance_id=${instanceId} AND revoked=FALSE AND device_credential_hash=${deviceCredentialHash})
          ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1
        )
        RETURNING id, action, minutes, created_at, status, idempotency_key, expires_at, claimed_at, acknowledged_at, failure_reason`,
    ]);
    const device = (needsRowFallback ? commandResults[0] : writtenRows)[0] as DeviceHeartbeatRow | undefined;
    if (!device) {
      res.status(401).json({ ok: false, code: 'DEVICE_AUTH_REQUIRED', error: '设备凭据已失效，请重新配对' });
      return;
    }
    const pending = commandResults[commandResults.length - 1] as unknown as Array<Record<string, unknown>>;
    const claimed = pending[0];
    // BIGINT 列在两种驱动下都可能以字符串返回，统一转成数字后再交给 parseDeviceCommand
    //（与 deviceAdminRoutes 的读数口径一致），否则刚认领的命令会因为类型不符被丢弃。
    const queued = claimed
      ? parseDeviceCommand({
          id: claimed.id,
          action: claimed.action,
          minutes: claimed.minutes == null ? undefined : Number(claimed.minutes),
          createdAt: Number(claimed.created_at),
          status: claimed.status,
          idempotencyKey: claimed.idempotency_key,
          expiresAt: claimed.expires_at == null ? undefined : Number(claimed.expires_at),
          claimedAt: claimed.claimed_at == null ? undefined : Number(claimed.claimed_at),
          acknowledgedAt: claimed.acknowledged_at == null ? undefined : Number(claimed.acknowledged_at),
          failureReason: claimed.failure_reason,
        })
      : null;
    const hasBinding = !!device && (device.revoked === true || device.is_management === true || !!device.class_id);
    // 把当前快照版本号随心跳带回，所有部署都用它触发教室端拉取最新快照，
    // 这样后台修改后不依赖 30/60 秒的兜底轮询。
    const examVersion = parseExamVersion(device?.exam_version);
    const controls =
      (await sql`SELECT offset_ms, revision, sync_request_id, sync_requested_at FROM app_time_control WHERE id=1`) as unknown as Array<{
        offset_ms: number | string;
        revision: number | string;
        sync_request_id: string;
        sync_requested_at: number | string;
      }>;
    const control = controls[0];
    const syncRequestId = String(control?.sync_request_id ?? '');
    res.status(200).json({
      ok: true,
      revoked: device?.revoked === true,
      binding: hasBinding
        ? {
            gradeId: device.grade_id ?? '',
            classId: device.class_id ?? '',
            revoked: device.revoked === true,
            isManagement: device.is_management === true,
          }
        : null,
      command: queued ?? parseDeviceCommand(device?.temporary_command) ?? null,
      timeControl: {
        revision: Number(control?.revision ?? 1),
        offsetMs: Number(control?.offset_ms ?? 0),
        syncRequestId: device?.is_management || device?.time_sync_request_id === syncRequestId ? '' : syncRequestId,
        syncRequestedAt: Number(control?.sync_requested_at ?? 0),
      },
      version: examVersion,
      versionedSnapshotCache: isEdgeDeployment(),
    });
  };
  try {
    await run();
  } catch (error) {
    if (!missingRelation(error)) throw error;
    await ensureTableOnce();
    await run();
  }
  return;
}
