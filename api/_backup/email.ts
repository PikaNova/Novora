import { createHash } from 'node:crypto';
import { authSql } from '../_auth.js';
import { loadSmtpConfig } from '../_emailAuth.js';
import { sendEmailMessage, type EmailMessage, type SmtpConfig } from '../_email/emailSender.js';
import { BackupError } from './format.js';
import { backupEncryptionKey, encryptBackup, isBackupEncryptionReady } from './crypto.js';
import { buildBackupRecoveryGuide } from './recoveryGuide.js';
import { storageMode } from './storage.js';

export const EMAIL_BACKUP_MAX_BYTES = 12 * 1024 * 1024;

export type EmailBackupConfig = { recipient: string; enabled: boolean };

export type PublicEmailBackupConfig = EmailBackupConfig & { configured: boolean; encryptionReady: boolean };

export type EmailMessageSender = (smtp: SmtpConfig, message: EmailMessage, timeoutMs?: number) => Promise<void>;

export async function buildEncryptedEmailBackup(id: string, createdAt: number, text: string) {
  const bytes = Buffer.from(await encryptBackup(text), 'utf8');
  if (bytes.length > EMAIL_BACKUP_MAX_BYTES)
    throw new BackupError(`邮件备份超过 ${EMAIL_BACKUP_MAX_BYTES / 1024 / 1024} MiB 附件安全上限`, 413);
  const fileSha256 = createHash('sha256').update(bytes).digest('hex');
  const filename = `novora-backup-${new Date(createdAt)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')}-${id}.novora-backup.enc`;
  return {
    filename,
    fileSha256,
    attachments: [
      { filename, content: bytes, contentType: 'application/octet-stream' },
      { filename: `${filename}.sha256`, content: `${fileSha256}  ${filename}\n`, contentType: 'text/plain' },
    ],
  };
}

let setup: Promise<void> | undefined;

export function ensureEmailBackupTable(): Promise<void> {
  if (!setup)
    setup = authSql()`CREATE TABLE IF NOT EXISTS app_backup_email (
      id INTEGER PRIMARY KEY CHECK(id=1), recipient TEXT NOT NULL DEFAULT '', enabled BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at BIGINT NOT NULL DEFAULT 0
    )`
      .then(() => undefined)
      .catch((error) => {
        setup = undefined;
        throw error;
      });
  return setup;
}

async function readConfig(): Promise<EmailBackupConfig | null> {
  await ensureEmailBackupTable();
  const rows = await authSql()`SELECT recipient,enabled FROM app_backup_email WHERE id=1`;
  if (!rows.length) return null;
  return { recipient: String(rows[0].recipient), enabled: rows[0].enabled === true };
}

function validRecipient(value: unknown) {
  const recipient = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient) || recipient.length > 320)
    throw new BackupError('备份收件邮箱格式无效');
  return recipient;
}

export async function getEmailBackupConfig(): Promise<PublicEmailBackupConfig> {
  const config = await readConfig();
  return config
    ? { ...config, configured: Boolean(config.recipient), encryptionReady: await isBackupEncryptionReady() }
    : { recipient: '', enabled: false, configured: false, encryptionReady: await isBackupEncryptionReady() };
}

export async function saveEmailBackupConfig(input: { recipient: unknown; enabled: unknown }) {
  if (typeof input.enabled !== 'boolean') throw new BackupError('邮件备份开关无效');
  const recipient = validRecipient(input.recipient);
  if (input.enabled) {
    await backupEncryptionKey();
    if (!(await loadSmtpConfig())) throw new BackupError('启用邮件备份前请先配置 SMTP 邮件服务', 409);
    if (!['local', 'vercel'].includes(storageMode())) throw new BackupError('当前部署平台不支持邮件自动备份', 409);
  }
  await ensureEmailBackupTable();
  await authSql()`INSERT INTO app_backup_email(id,recipient,enabled,updated_at) VALUES(1,${recipient},${input.enabled},${Date.now()})
    ON CONFLICT(id) DO UPDATE SET recipient=EXCLUDED.recipient,enabled=EXCLUDED.enabled,updated_at=EXCLUDED.updated_at`;
  return getEmailBackupConfig();
}

export async function testEmailBackupConnection() {
  const config = await readConfig();
  if (!config?.recipient) throw new BackupError('请先保存备份收件邮箱');
  const smtp = await loadSmtpConfig();
  if (!smtp) throw new BackupError('邮件服务未配置，请先配置 SMTP', 409);
  await sendEmailMessage(smtp, {
    to: config.recipient,
    subject: '【Novora】备份发送测试',
    text: '如果您收到此邮件，说明 Novora 备份邮件配置正确。',
  });
  return { ok: true };
}

export async function publishEmailBackup(
  id: string,
  createdAt: number,
  text: string,
  config?: EmailBackupConfig | null,
  send: EmailMessageSender = sendEmailMessage,
  smtpConfig?: SmtpConfig | null,
) {
  const target = config === undefined ? await readConfig() : config;
  if (!target?.enabled || !target.recipient) throw new BackupError('邮件备份目标未启用', 409);
  const smtp = smtpConfig === undefined ? await loadSmtpConfig() : smtpConfig;
  if (!smtp) throw new BackupError('邮件服务未配置，无法发送备份', 409);
  const backup = await buildEncryptedEmailBackup(id, createdAt, text);
  await send(
    smtp,
    {
      to: target.recipient,
      subject: `Novora 数据备份 ${new Date(createdAt).toISOString()}`,
      text: buildBackupRecoveryGuide('', 'email'),
      attachments: backup.attachments,
    },
    30_000,
  );
  return { fileSha256: backup.fileSha256, filename: backup.filename };
}
