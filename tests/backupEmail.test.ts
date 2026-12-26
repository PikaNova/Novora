import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildEncryptedEmailBackup, EMAIL_BACKUP_MAX_BYTES, publishEmailBackup } from '../api/_backup/email.js';
import { decryptBackup, verifyEncryptedBackupChecksum } from '../api/_backup/crypto.js';

test('email backup encrypts its attachment and verifies the matching sidecar before decryption', async (t) => {
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = 'b'.repeat(64);
  t.after(() => {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  });

  const source = JSON.stringify({ format: 'novora-backup', school: 'confidential test fixture' });
  const id = '4a1d8ad3-f51a-42ca-9a07-107ba187de20';
  const createdAt = Date.UTC(2026, 10, 8);
  const backup = await buildEncryptedEmailBackup(id, createdAt, source);
  const encrypted = backup.attachments[0].content as Uint8Array;
  const encryptedText = Buffer.from(encrypted).toString('utf8');
  assert.equal(JSON.parse(encryptedText).format, 'novora-backup-encrypted-v1');
  assert.ok(!encryptedText.includes('confidential test fixture'));
  assert.equal(await decryptBackup(encryptedText), source);
  assert.equal(backup.fileSha256, createHash('sha256').update(encrypted).digest('hex'));
  assert.equal(
    verifyEncryptedBackupChecksum(encryptedText, String(backup.attachments[1].content), backup.filename),
    backup.fileSha256,
  );
  assert.throws(
    () =>
      verifyEncryptedBackupChecksum(
        encryptedText,
        `${backup.fileSha256[0] === '0' ? '1' : '0'}${String(backup.attachments[1].content).slice(1)}`,
        backup.filename,
      ),
    /SHA-256 校验失败/,
  );
  assert.throws(
    () => verifyEncryptedBackupChecksum(encryptedText, String(backup.attachments[1].content), 'other.enc'),
    /文件不匹配/,
  );
});

test('email delivery sends encrypted backup and checksum attachments only', async (t) => {
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = 'c'.repeat(64);
  t.after(() => {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  });

  let sent: Parameters<NonNullable<Parameters<typeof publishEmailBackup>[4]>>[1] | undefined;
  const result = await publishEmailBackup(
    '4a1d8ad3-f51a-42ca-9a07-107ba187de20',
    Date.UTC(2026, 10, 8),
    JSON.stringify({ secret: 'not in the email body' }),
    { recipient: 'backup@example.com', enabled: true },
    async (_smtp, message) => {
      sent = message;
    },
    {
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      requireTls: false,
      user: 'sender@example.com',
      pass: 'test-password',
      from: 'sender@example.com',
      fromName: 'Novora',
    },
  );
  assert.equal(
    result.fileSha256,
    createHash('sha256')
      .update(sent!.attachments![0].content as Uint8Array)
      .digest('hex'),
  );
  assert.equal(sent?.to, 'backup@example.com');
  assert.equal(sent?.attachments?.length, 2);
  assert.ok(sent?.attachments?.[0].filename.endsWith('.novora-backup.enc'));
  assert.ok(sent?.attachments?.[1].filename.endsWith('.novora-backup.enc.sha256'));
  assert.ok(!String(sent?.text).includes('not in the email body'));
  assert.match(String(sent?.text), /恢复流程/);
  assert.match(String(sent?.text), /导入.*恢复密钥/);
  assert.match(String(sent?.text), /输入 `RESTORE`/);
  assert.match(String(sent?.text), /两个附件/);
});

test('email backup rejects files above the attachment limit', async (t) => {
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = 'd'.repeat(64);
  t.after(() => {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  });
  await assert.rejects(
    buildEncryptedEmailBackup('backup-id', Date.now(), 'x'.repeat(EMAIL_BACKUP_MAX_BYTES)),
    /附件安全上限/,
  );
});
