import assert from 'node:assert/strict';
import test from 'node:test';
import { publicAuditDetail } from '../api/_auth/auditDetail.js';

test('audit details expose only typed summary and command fields', () => {
  assert.deepEqual(
    publicAuditDetail('exam-data.update', {
      updatedAt: 123,
      title: '考试',
      count: { password: 'secret' },
      token: 'secret',
    }),
    { updatedAt: 123, title: '考试' },
  );
  assert.deepEqual(
    publicAuditDetail('device.command.result', {
      commandId: 'cmd-1',
      status: 'failed',
      minutes: 5,
      title: 'not a command detail',
      password: 'secret',
    }),
    { commandId: 'cmd-1', status: 'failed', minutes: 5 },
  );
  assert.equal(publicAuditDetail('user.update', { password: 'secret' }), null);
});
