import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/browserGlobals.js';
import { AUTH_TOKEN_KEY } from '../src/services/auth/session.js';
import { saveExamsToServer } from '../src/services/examService.js';
import { __resetSyncQueueForTests } from '../src/services/syncQueue.js';

const payload = {
  items: [],
  title: '周测',
  majors: [
    {
      id: 'major-1',
      name: '周测',
      items: [],
      order: 0,
      source: 'regular' as const,
      targetGradeIds: [],
      targetClassIds: [],
      temporary: false,
      priorityOverSchedule: false,
      endedAt: null,
    },
  ],
  activeMajorId: 'major-1',
  alerts: null,
};

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function rateLimitedResponse(): Response {
  return response(
    {
      ok: false,
      code: 'RATE_LIMITED',
      error: '数据正在同步，系统将很快自动重试。',
      retryable: true,
    },
    429,
    { 'Retry-After': '0.005' },
  );
}

test('保存遇到限流时按服务端提示重试并成功', async () => {
  localStorage.clear();
  localStorage.setItem(AUTH_TOKEN_KEY, 'test-token');
  __resetSyncQueueForTests();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return calls === 1 ? rateLimitedResponse() : response({ ok: true, updatedAt: 101, revisions: { major: 1 } });
  }) as typeof fetch;
  try {
    const result = await saveExamsToServer(payload);
    assert.equal(result, 101);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    __resetSyncQueueForTests();
  }
});

test('保存连续限流达到上限后返回限流错误', async () => {
  localStorage.clear();
  localStorage.setItem(AUTH_TOKEN_KEY, 'test-token');
  __resetSyncQueueForTests();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return rateLimitedResponse();
  }) as typeof fetch;
  try {
    const result = await saveExamsToServer(payload);
    assert.equal(
      result && typeof result === 'object' && result.kind === 'error' ? result.error.code : '',
      'RATE_LIMITED',
    );
    assert.equal(calls, 4);
  } finally {
    globalThis.fetch = originalFetch;
    __resetSyncQueueForTests();
  }
});
