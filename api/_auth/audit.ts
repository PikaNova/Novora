// api/_auth/audit.ts
// 审计写入。与鉴权流程解耦：未来改成异步队列或不可篡改存储时，
// 业务侧调用的 writeAudit 签名不变。
import { authSql, ensureAuthTables } from './db.js';
import type { SqlTx } from '../_dbAdapter.js';
import type { AdminActor } from './shapes.js';
import { logServer } from '../_runtimeLogs/serverJournal.js';

type AuditResult = 'success' | 'failed' | 'rejected';

async function insertAudit(
  executor: SqlTx,
  actor: AdminActor | null,
  action: string,
  resourceType: string,
  resourceId = '',
  detail: unknown = null,
  gradeId = '',
  classId = '',
  result: AuditResult = 'success',
): Promise<void> {
  await executor`INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, grade_id, class_id, detail, result, created_at)
      VALUES (${actor?.id ?? null}, ${actor?.username ?? ''}, ${action}, ${resourceType}, ${resourceId}, ${gradeId}, ${classId}, ${detail == null ? null : JSON.stringify(detail)}::jsonb, ${result}, ${Date.now()})`;
}

export async function writeAudit(
  actor: AdminActor | null,
  action: string,
  resourceType: string,
  resourceId = '',
  detail: unknown = null,
  gradeId = '',
  classId = '',
  result: AuditResult = 'success',
): Promise<void> {
  try {
    await ensureAuthTables();
    await insertAudit(authSql(), actor, action, resourceType, resourceId, detail, gradeId, classId, result);
  } catch {
    logServer('server.audit.write_failed', {}, 'error', '审计记录写入失败');
    console.error('[audit] 审计记录写入失败');
  }
}

/** 高风险业务事务使用此入口：写入失败会让调用方事务回滚。 */
export function writeAuditTx(
  executor: SqlTx,
  actor: AdminActor | null,
  action: string,
  resourceType: string,
  resourceId = '',
  detail: unknown = null,
  gradeId = '',
  classId = '',
  result: AuditResult = 'success',
): ReturnType<SqlTx> {
  return executor`INSERT INTO app_audit_logs (user_id, username, action, resource_type, resource_id, grade_id, class_id, detail, result, created_at)
    VALUES (${actor?.id ?? null}, ${actor?.username ?? ''}, ${action}, ${resourceType}, ${resourceId}, ${gradeId}, ${classId}, ${detail == null ? null : JSON.stringify(detail)}::jsonb, ${result}, ${Date.now()})`;
}
