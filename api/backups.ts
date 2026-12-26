import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCors } from './_cors.js';
import { checkLoginLockout, getActor, type AdminActor, writeAudit } from './_auth.js';
import { authSql } from './_auth/db.js';
import { matches } from './_auth/passwords.js';
import { storageMode } from './_backup/storage.js';
import { saveGitHubBackupConfig, testGitHubBackupConnection } from './_backup/github.js';
import { saveEmailBackupConfig, testEmailBackupConnection } from './_backup/email.js';
import { readWindowsPart } from './_backup/windows.js';
import { backupKeyStatus, exportBackupKeys, importBackupKeyFile, initializeBackupKey } from './_backup/keyStore.js';
import { BackupError, CHUNK_BYTES, validId } from './_backup/format.js';
import {
  backupStatus,
  configureBackup,
  createBackup,
  createTransientBackup,
  readTransientPart,
  completeTransientDownload,
  previewBackup,
  previewEncryptedBackup,
  readBackup,
  removeBackup,
  restoreBackup,
  uploadPart,
  getRemoteGitHubBackups,
  stageGitHubBackupForRestore,
} from './_backup/service.js';

// Backup generation may encrypt and send mail attachments up to 12 MiB.
export const config = { maxDuration: 60 };

function authorizedSuperAdmin(actor: AdminActor | null): actor is AdminActor {
  return (
    !!actor &&
    !actor.mustChangePassword &&
    actor.roleId === 'super_admin' &&
    actor.permissions.includes('*') &&
    actor.scopes.some((scope) => scope.type === 'all')
  );
}
function input(req: VercelRequest): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
}
function idFrom(req: VercelRequest, key: string): string {
  const value = req.query[key];
  return validId(Array.isArray(value) ? value[0] : value);
}
export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!applyCors(req, res, { methods: ['GET', 'POST', 'DELETE'] })) return;
  try {
    const actor = await getActor(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
    if (!authorizedSuperAdmin(actor))
      return res.status(actor ? 403 : 401).json({ ok: false, error: '需要超级管理员权限' });
    if (req.method === 'GET' && req.query.file !== undefined) {
      if (storageMode() === 'windows')
        return res.status(200).json(await readWindowsPart(String(req.query.file), Number(req.query.part ?? 0)));
      const id = idFrom(req, 'file');
      const part = Number(Array.isArray(req.query.part) ? req.query.part[0] : (req.query.part ?? 0));
      if (storageMode() === 'vercel') return res.status(200).json(await readTransientPart(actor.id, id, part));
      const text = await readBackup(id);
      const bytes = Buffer.from(text, 'utf8');
      const count = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
      if (!Number.isInteger(part) || part < 0 || part >= count) throw new BackupError('无效的下载分块');
      return res.status(200).json({
        ok: true,
        id,
        part,
        total: count,
        content: bytes.subarray(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES).toString('base64'),
        filename: `novora-backup-${id}.novora-backup`,
        fileSha256: String(
          (await authSql()`SELECT file_sha256 FROM app_backup_runs WHERE id=${id}`)[0]?.file_sha256 ?? '',
        ),
      });
    }
    if (req.method === 'GET') {
      const status = await backupStatus(Number(req.query.offset ?? 0));
      const backupKey = ['local', 'vercel'].includes(storageMode())
        ? await backupKeyStatus()
        : { ready: false, source: 'missing' as const };
      return res.status(200).json({ ok: true, ...status, backupKey });
    }
    if (storageMode() === 'windows')
      throw new BackupError('Windows 备份创建、自动任务和恢复请使用 Windows 控制中心', 409);
    const body = input(req);
    if (
      req.method === 'POST' &&
      ['key-generate', 'key-export', 'key-import'].includes(String(body.action)) &&
      !['local', 'vercel'].includes(storageMode())
    )
      throw new BackupError('当前部署平台不支持 Web 备份密钥管理', 409);
    if (req.method === 'POST' && body.action === 'key-generate') {
      const content = await initializeBackupKey();
      await writeAudit(actor, 'backup.key.exported', 'backup', 'encryption-key');
      return res.status(200).json({ ok: true, content, filename: 'novora-backup-recovery-key.json' });
    }
    if (req.method === 'POST' && body.action === 'key-export') {
      const content = await exportBackupKeys();
      await writeAudit(actor, 'backup.key.exported', 'backup', 'encryption-key');
      return res.status(200).json({ ok: true, content, filename: 'novora-backup-recovery-keys.json' });
    }
    if (req.method === 'POST' && body.action === 'key-import') {
      if (typeof body.content !== 'string') throw new BackupError('请选择恢复密钥文件');
      await importBackupKeyFile(body.content);
      await writeAudit(actor, 'backup.key.imported', 'backup', 'encryption-key');
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'POST' && body.action === 'create') {
      if (storageMode() === 'vercel')
        return res.status(201).json({ ok: true, ...(await createTransientBackup(actor.id)) });
      const id = await createBackup();
      return res.status(201).json({ ok: true, id });
    }
    if (req.method === 'POST' && body.action === 'protect') {
      if (storageMode() !== 'vercel') throw new BackupError('恢复前保护备份由 Linux 自部署自动保存', 409);
      return res.status(201).json({ ok: true, ...(await createTransientBackup(actor.id, 'protection')) });
    }
    if (req.method === 'POST' && body.action === 'downloadComplete') {
      if (storageMode() !== 'vercel') throw new BackupError('下载会话不适用于当前部署', 409);
      return res
        .status(200)
        .json(await completeTransientDownload(actor.id, String(body.id ?? ''), String(body.fileSha256 ?? '')));
    }
    if (req.method === 'POST' && body.action === 'configure') {
      await configureBackup(body.enabled, body.retention, body.frequency);
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'POST' && body.action === 'github-configure') {
      const github = await saveGitHubBackupConfig({
        owner: body.owner,
        repository: body.repository,
        branch: body.branch,
        directory: body.directory,
        token: body.token,
        enabled: body.enabled,
      });
      return res.status(200).json({ ok: true, github });
    }
    if (req.method === 'POST' && body.action === 'github-test') {
      return res.status(200).json(await testGitHubBackupConnection());
    }
    if (req.method === 'POST' && body.action === 'github-list') {
      return res.status(200).json({ ok: true, backups: await getRemoteGitHubBackups() });
    }
    if (req.method === 'POST' && body.action === 'github-import') {
      const result = await stageGitHubBackupForRestore(actor.id, String(body.path ?? ''), String(body.commitSha ?? ''));
      return res.status(200).json({ ok: true, ...result });
    }
    if (req.method === 'POST' && body.action === 'email-configure') {
      const email = await saveEmailBackupConfig({ recipient: body.recipient, enabled: body.enabled });
      return res.status(200).json({ ok: true, email });
    }
    if (req.method === 'POST' && body.action === 'email-test') {
      return res.status(200).json(await testEmailBackupConnection());
    }
    if (req.method === 'POST' && body.action === 'upload') {
      await uploadPart(actor.id, body);
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'POST' && body.action === 'preview') {
      const result = await previewBackup(actor.id, {
        uploadId: typeof body.uploadId === 'string' ? body.uploadId : undefined,
        id: typeof body.id === 'string' ? body.id : undefined,
      });
      return res.status(200).json({ ok: true, ...result.preview });
    }
    if (req.method === 'POST' && body.action === 'preview-encrypted') {
      if (
        typeof body.uploadId !== 'string' ||
        typeof body.checksumFile !== 'string' ||
        typeof body.filename !== 'string'
      )
        throw new BackupError('请同时选择加密备份文件和对应的 .sha256 校验文件');
      const result = await previewEncryptedBackup(actor.id, {
        uploadId: body.uploadId,
        checksumFile: body.checksumFile,
        filename: body.filename,
      });
      return res.status(200).json({ ok: true, ...result.preview, sourceFileSha256: result.sourceFileSha256 });
    }
    if (req.method === 'POST' && body.action === 'restore') {
      const lockout = await checkLoginLockout(actor.username);
      if (lockout.locked) throw new BackupError('密码尝试次数过多，请稍后重试', 429);
      if (body.confirm !== 'RESTORE' || typeof body.password !== 'string' || body.password.length > 1024)
        throw new BackupError('请输入当前密码并输入 RESTORE 确认恢复');
      const rows =
        await authSql()`SELECT password_hash,password_salt FROM app_users WHERE id=${actor.id} AND status='active'`;
      if (!rows[0] || !(await matches(body.password, String(rows[0].password_hash), String(rows[0].password_salt)))) {
        await writeAudit(actor, 'auth.login.failed', 'user', String(actor.id), null, '', '', 'failed');
        throw new BackupError('当前密码不正确', 403);
      }
      await writeAudit(actor, 'auth.login', 'user', String(actor.id));
      const result = await restoreBackup(actor, {
        uploadId: typeof body.uploadId === 'string' ? body.uploadId : undefined,
        id: typeof body.id === 'string' ? body.id : undefined,
        checksum: typeof body.checksum === 'string' ? body.checksum : undefined,
        fileSha256: typeof body.fileSha256 === 'string' ? body.fileSha256 : undefined,
        protectionId: typeof body.protectionId === 'string' ? body.protectionId : undefined,
        protectionChecksum: typeof body.protectionChecksum === 'string' ? body.protectionChecksum : undefined,
        protectionFileSha256: typeof body.protectionFileSha256 === 'string' ? body.protectionFileSha256 : undefined,
      });
      return res.status(200).json({ ok: true, protectionId: result.protectionId });
    }
    if (req.method === 'DELETE') {
      await removeBackup(idFrom(req, 'id'));
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ ok: false, error: '不支持的请求方式' });
  } catch (error) {
    const status = error instanceof BackupError ? error.status : 500;
    if (status === 500) console.error('backup operation failed');
    return res.status(status).json({
      ok: false,
      error: error instanceof BackupError ? error.message : '备份操作失败，请检查服务端配置与日志',
    });
  }
}
