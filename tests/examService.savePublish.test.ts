import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/browserGlobals.js';
import { AUTH_TOKEN_KEY } from '../src/services/auth/session.js';
import { saveExamsToServer } from '../src/services/examService.js';
import { __resetSyncQueueForTests } from '../src/services/syncQueue.js';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

test('保存并发布随同一份考试快照提交发布目标', async () => {
  localStorage.clear();
  localStorage.setItem(AUTH_TOKEN_KEY, 'test-token');
  __resetSyncQueueForTests();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return jsonResponse({ ok: true, updatedAt: 101, revisions: { major: 1 } });
  }) as typeof fetch;
  try {
    await saveExamsToServer({
      items: [],
      title: '大型考试',
      majors: [
        {
          id: 'major-1',
          name: '大型考试',
          items: [],
          order: 0,
          startAt: 1,
          endAt: 2,
          publishedAt: 3,
        },
      ],
      activeMajorId: 'major-1',
      alerts: null,
      publishMajorId: 'major-1',
    });
    assert.equal(calls, 1);
    assert.equal(body.publishMajorId, 'major-1');
  } finally {
    globalThis.fetch = originalFetch;
    __resetSyncQueueForTests();
  }
});
