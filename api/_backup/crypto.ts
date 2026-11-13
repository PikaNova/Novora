import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { BackupError } from './format.js';

export const ENCRYPTED_BACKUP_FORMAT = 'novora-backup-encrypted-v1';

export function isBackupEncryptionReady() {
  return /^[a-f0-9]{64}$/i.test((process.env.BACKUP_ENCRYPTION_KEY ?? '').trim());
}

export function backupEncryptionKey() {
  const value = (process.env.BACKUP_ENCRYPTION_KEY ?? '').trim();
  if (!/^[a-f0-9]{64}$/i.test(value))
    throw new BackupError('请先配置 32 字节随机 BACKUP_ENCRYPTION_KEY，再启用加密备份', 409);
  return Buffer.from(value, 'hex');
}

export function encryptBackup(text: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', backupEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return JSON.stringify({
    format: ENCRYPTED_BACKUP_FORMAT,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: encrypted.toString('base64'),
  });
}

export function decryptBackup(text: string) {
  let envelope: { format?: unknown; iv?: unknown; tag?: unknown; data?: unknown };
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new BackupError('加密备份格式无效');
  }
  if (
    envelope.format !== ENCRYPTED_BACKUP_FORMAT ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.data !== 'string'
  )
    throw new BackupError('加密备份格式无效');
  try {
    const decipher = createDecipheriv('aes-256-gcm', backupEncryptionKey(), Buffer.from(envelope.iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new BackupError('备份解密失败，请确认使用创建备份时的 BACKUP_ENCRYPTION_KEY', 409);
  }
}

export function verifyEncryptedBackupChecksum(text: string, sidecar: string, filename: string) {
  // eslint-disable-next-line no-control-regex -- control characters are invalid in attachment names.
  if (sidecar.length > 1024 || filename.length > 255 || /[\\/\x00-\x1f]/.test(filename))
    throw new BackupError('SHA-256 校验文件格式无效');
  const match = /^([a-f0-9]{64}) {2}([^\r\n]+)\r?\n?$/i.exec(sidecar);
  if (!match || match[2] !== filename) throw new BackupError('SHA-256 校验文件与备份文件不匹配');
  const actual = createHash('sha256').update(text, 'utf8').digest('hex');
  if (match[1].toLowerCase() !== actual) throw new BackupError('加密备份 SHA-256 校验失败，文件可能已损坏');
  return actual;
}

export function encryptBackupSecret(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', backupEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptBackupSecret(value: string) {
  const [iv, tag, encrypted] = value.split('.');
  if (!iv || !tag || !encrypted) throw new Error('Invalid encrypted backup secret');
  const decipher = createDecipheriv('aes-256-gcm', backupEncryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}
