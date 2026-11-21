import assert from 'node:assert/strict';
import test from 'node:test';
import { writeAudit } from '../api/_auth/audit.js';

test('audit write failure is observable without exposing audit data or failing the caller', async () => {
  const previousUrl = process.env.DATABASE_URL;
  const previousVercel = process.env.VERCEL;
  const previousError = console.error;
  const messages: unknown[][] = [];
  delete process.env.DATABASE_URL;
  process.env.VERCEL = '1';
  console.error = (...args: unknown[]) => messages.push(args);
  try {
    await assert.doesNotReject(writeAudit(null, 'test.action', 'test', 'private-id', { secret: 'private-value' }));
    assert.deepEqual(messages, [['[audit] 审计记录写入失败']]);
  } finally {
    console.error = previousError;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    if (previousVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
  }
});

