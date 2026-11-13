import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { authSql } from '../_auth/db.js';
import { BackupError } from './format.js';

export const BACKUP_KEY_FILE_FORMAT = 'novora-backup-key-v1';
export type BackupKey = { id: string; key: Buffer };
let setup: Promise<void> | undefined;

function keyId(key: Buffer) {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function environmentKey(): BackupKey | null {
  const value = (process.env.BACKUP_ENCRYPTION_KEY ?? '').trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) return null;
  const key = Buffer.from(value, 'hex');
  return { id: keyId(key), key };
}

async function ensureKeyTable() {
  if (!setup)
    setup = authSql()
      .transaction((tx) => [
        tx`CREATE TABLE IF NOT EXISTS app_backup_keys (
      key_id TEXT PRIMARY KEY, key_enc TEXT NOT NULL, created_at BIGINT NOT NULL
    )`,
        tx`CREATE TABLE IF NOT EXISTS app_backup_key_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), active_key_id TEXT NOT NULL DEFAULT ''
    )`,
        tx`INSERT INTO app_backup_key_settings(id,active_key_id) VALUES(1,'') ON CONFLICT(id) DO NOTHING`,
      ])
      .then(() => undefined)
      .catch((error) => {
        setup = undefined;
        throw error;
      });
  await setup;
}

async function wrappingKey() {
  const rows = await authSql()`SELECT token_secret FROM app_auth WHERE id=1 LIMIT 1`;
  if (typeof rows[0]?.token_secret !== 'string' || !rows[0].token_secret)
    throw new BackupError('管理员密钥配置尚未初始化', 409);
  return createHash('sha256').update(`novora-backup-key:${rows[0].token_secret}`).digest();
}

function wrap(key: Buffer, root: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', root, iv);
  const data = Buffer.concat([cipher.update(key), cipher.final()]);
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${data.toString('base64url')}`;
}

function unwrap(value: string, root: Buffer) {
  const [iv, tag, data] = value.split('.');
  if (!iv || !tag || !data) throw new BackupError('服务端保存的备份密钥格式无效', 500);
  const decipher = createDecipheriv('aes-256-gcm', root, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const key = Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]);
  if (key.length !== 32) throw new BackupError('服务端保存的备份密钥长度无效', 500);
  return key;
}

async function readManagedBackupKey(id?: string): Promise<BackupKey | null> {
  await ensureKeyTable();
  let rows;
  if (id) rows = await authSql()`SELECT key_id,key_enc FROM app_backup_keys WHERE key_id=${id} LIMIT 1`;
  else {
    const state = await authSql()`SELECT active_key_id FROM app_backup_key_settings WHERE id=1 LIMIT 1`;
    const activeId = String(state[0]?.active_key_id ?? '');
    if (!activeId) return null;
    rows = await authSql()`SELECT key_id,key_enc FROM app_backup_keys WHERE key_id=${activeId} LIMIT 1`;
    if (!rows.length) throw new BackupError('当前备份密钥记录缺失，请导入恢复密钥文件', 409);
  }
  if (typeof rows[0]?.key_enc !== 'string' || typeof rows[0]?.key_id !== 'string') return null;
  const key = unwrap(String(rows[0].key_enc), await wrappingKey());
  if (keyId(key) !== rows[0].key_id) throw new BackupError('服务端保存的备份密钥标识无效', 500);
  return { id: String(rows[0].key_id), key };
}

export async function backupEncryptionKeys(): Promise<BackupKey[]> {
  const keys: BackupKey[] = [];
  const environment = environmentKey();
  if (environment) keys.push(environment);
  try {
    await ensureKeyTable();
    const rows = await authSql()`SELECT key_id,key_enc FROM app_backup_keys ORDER BY created_at DESC`;
    if (rows.length) {
      const root = await wrappingKey();
      for (const row of rows) {
        try {
          const key = unwrap(String(row.key_enc), root);
          const id = String(row.key_id);
          if (keyId(key) === id && !keys.some((candidate) => candidate.id === id)) keys.push({ id, key });
        } catch {
          // Keep other readable keys available; a matching recovery file can repair this record.
        }
      }
    }
  } catch (error) {
    if (!keys.length) throw error;
  }
  if (!keys.length) throw new BackupError('请先在备份设置中生成或导入恢复密钥，再启用加密备份', 409);
  return keys;
}

export async function backupEncryptionKey(id?: string): Promise<BackupKey> {
  const environment = environmentKey();
  if (id && environment?.id === id) return environment;
  if (!id && environment) return environment;
  const managed = await readManagedBackupKey(id);
  if (managed) return managed;
  throw new BackupError('请先在备份设置中生成或导入恢复密钥，再启用加密备份', 409);
}

export async function backupKeyStatus() {
  const environment = environmentKey();
  if (environment) return { ready: true, source: 'environment' as const };
  try {
    const managed = await readManagedBackupKey();
    return { ready: Boolean(managed), source: managed ? ('managed' as const) : ('missing' as const) };
  } catch {
    return { ready: false, source: 'recovery' as const };
  }
}

function keyFile(entry: BackupKey) {
  return (
    JSON.stringify({ format: BACKUP_KEY_FILE_FORMAT, id: entry.id, key: entry.key.toString('hex') }, null, 2) + '\n'
  );
}

export async function exportBackupKey() {
  return keyFile(await backupEncryptionKey());
}

export async function exportBackupKeys() {
  const keys = await backupEncryptionKeys();
  return (
    JSON.stringify(
      { format: 'novora-backup-keyring-v1', keys: keys.map(({ id, key }) => ({ id, key: key.toString('hex') })) },
      null,
      2,
    ) + '\n'
  );
}

export async function initializeBackupKey() {
  const environment = environmentKey();
  if (environment) return keyFile(environment);
  await ensureKeyTable();
  const existing = await readManagedBackupKey();
  if (existing) return keyFile(existing);
  const key = randomBytes(32);
  const id = keyId(key);
  const encrypted = wrap(key, await wrappingKey());
  await authSql()`INSERT INTO app_backup_keys(key_id,key_enc,created_at) VALUES(${id},${encrypted},${Date.now()}) ON CONFLICT(key_id) DO NOTHING`;
  await authSql()`UPDATE app_backup_key_settings SET active_key_id=${id} WHERE id=1 AND active_key_id=''`;
  const active = await readManagedBackupKey();
  if (!active) throw new BackupError('备份密钥初始化失败，请重试', 500);
  return keyFile(active);
}

export async function importBackupKeyFile(text: string) {
  if (text.length > 128 * 1024) throw new BackupError('恢复密钥文件格式无效');
  let parsed: { format?: unknown; id?: unknown; key?: unknown; keys?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BackupError('恢复密钥文件格式无效');
  }
  const entries =
    parsed.format === BACKUP_KEY_FILE_FORMAT
      ? [parsed]
      : parsed.format === 'novora-backup-keyring-v1' && Array.isArray(parsed.keys)
        ? parsed.keys
        : [];
  if (!entries.length || entries.length > 100) throw new BackupError('恢复密钥文件格式无效');
  const normalized = entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || typeof (entry as { key?: unknown }).key !== 'string')
      throw new BackupError('恢复密钥文件格式无效');
    const item = entry as { id?: unknown; key: string };
    if (!/^[a-f0-9]{64}$/i.test(item.key)) throw new BackupError('恢复密钥文件格式无效');
    const key = Buffer.from(item.key, 'hex');
    const id = keyId(key);
    if (item.id !== undefined && item.id !== id) throw new BackupError('恢复密钥文件校验失败');
    return { id, key };
  });
  if (new Set(normalized.map(({ id }) => id)).size !== normalized.length)
    throw new BackupError('恢复密钥文件包含重复密钥');
  await ensureKeyTable();
  const root = await wrappingKey();
  for (const { id, key } of normalized) {
    const encrypted = wrap(key, root);
    const current = await authSql()`SELECT active_key_id FROM app_backup_key_settings WHERE id=1`;
    const activeId = String(current[0]?.active_key_id ?? '');
    const activeRows = activeId
      ? await authSql()`SELECT key_id,key_enc FROM app_backup_keys WHERE key_id=${activeId} LIMIT 1`
      : [];
    let activeKeyWorks = Boolean(environmentKey());
    if (!activeKeyWorks) {
      try {
        if (activeRows[0]) {
          const activeKey = unwrap(String(activeRows[0].key_enc), root);
          activeKeyWorks = keyId(activeKey) === activeId;
        }
      } catch {
        activeKeyWorks = false;
      }
    }
    const existing = await authSql()`SELECT key_enc FROM app_backup_keys WHERE key_id=${id} LIMIT 1`;
    if (existing.length) {
      try {
        const stored = unwrap(String(existing[0].key_enc), root);
        if (!stored.equals(key)) throw new BackupError('恢复密钥标识冲突，未修改现有密钥', 409);
      } catch (error) {
        if (error instanceof BackupError && error.status === 409) throw error;
        await authSql()`UPDATE app_backup_keys SET key_enc=${encrypted} WHERE key_id=${id}`;
      }
    } else {
      await authSql()`INSERT INTO app_backup_keys(key_id,key_enc,created_at) VALUES(${id},${encrypted},${Date.now()}) ON CONFLICT(key_id) DO NOTHING`;
    }
    if (!activeKeyWorks)
      await authSql()`UPDATE app_backup_key_settings SET active_key_id=${id} WHERE id=1 AND active_key_id=${activeId}`;
  }
}
