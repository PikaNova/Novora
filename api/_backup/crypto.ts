import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { BackupError } from './format.js';
import { backupEncryptionKey, backupEncryptionKeys } from './keyStore.js';
export { backupEncryptionKey } from './keyStore.js';

export const ENCRYPTED_BACKUP_FORMAT = 'novora-backup-encrypted-v1';

export async function isBackupEncryptionReady(): Promise<boolean> {
  try {
    await backupEncryptionKey();
    return true;
  } catch {
    return false;
  }
}

export async function encryptBackup(text: string) {
  const iv = randomBytes(12);
  const { id, key } = await backupEncryptionKey();
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return JSON.stringify({
    format: ENCRYPTED_BACKUP_FORMAT,
    keyId: id,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: encrypted.toString('base64'),
  });
}

export async function decryptBackup(text: string) {
  let envelope: { format?: unknown; keyId?: unknown; iv?: unknown; tag?: unknown; data?: unknown };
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
  const keys =
    typeof envelope.keyId === 'string' ? [await backupEncryptionKey(envelope.keyId)] : await backupEncryptionKeys();
  for (const { key } of keys) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      // Legacy encrypted backups predate key identifiers; try each imported recovery key.
    }
  }
  throw new BackupError('备份解密失败，请确认已导入创建备份时使用的恢复密钥', 409);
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

export async function encryptBackupSecret(value: string) {
  const iv = randomBytes(12);
  const { id, key } = await backupEncryptionKey();
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${id}.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

export async function decryptBackupSecret(value: string) {
  const parts = value.split('.');
  const [keyId, iv, tag, encrypted] = parts.length === 4 ? parts : [undefined, ...parts];
  if (!iv || !tag || !encrypted) throw new Error('Invalid encrypted backup secret');
  const keys = keyId ? [await backupEncryptionKey(keyId)] : await backupEncryptionKeys();
  for (const { key } of keys) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      // Legacy encrypted GitHub tokens also predate key identifiers.
    }
  }
  throw new Error('Invalid encrypted backup secret');
}
