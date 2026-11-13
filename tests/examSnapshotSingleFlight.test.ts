import assert from 'node:assert/strict';
import test from 'node:test';

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  clear(): void {
    this.values.clear();
  }
  get length(): number {
    return this.values.size;
  }
  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
}

const testGlobals = globalThis as typeof globalThis & {
  localStorage?: MemoryStorage;
  navigator?: { onLine: boolean };
  fetch?: typeof fetch;
  __APP_VERSION__?: string;
  __COMMIT_SHA__?: string;
};
testGlobals.localStorage = new MemoryStorage();
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
testGlobals.__APP_VERSION__ = 'test';
testGlobals.__COMMIT_SHA__ = 'test';

const {
  fetchExamsFromServer,
  invalidateExamSnapshotReuse,
  notifyCloudSnapshotChanged,
  CLOUD_VERSION_STORAGE_KEY,
  CLOUD_CHANGE_SIGNAL_STORAGE_KEY,
  CLOUD_VERSION_EVENT,
  __resetSnapshotFlightForTests,
  __setSnapshotReuseWindowForTests,
} = await import('../src/services/examService.js');

type RecordedCall = { url: string; init?: RequestInit };

function installFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: RecordedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function snapshotResponse(title: string): Response {
  return new Response(JSON.stringify({ ok: true, title, majors: [], items: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json', ETag: '"etag-1"' },
  });
}

test('classroom reads bypass full snapshot caches and never fall back to an anonymous snapshot', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  localStorage.setItem('novora_device_credential_v1', 'dv1.test');
  localStorage.setItem('exam_cloud_snapshot', JSON.stringify({ ok: true, title: 'all classes', updatedAt: 99 }));
  localStorage.setItem('exam_cloud_etag', 'all-classes');
  const { calls, restore } = installFetch(async () => snapshotResponse('Class one'));
  try {
    const result = await fetchExamsFromServer(undefined, { classroomInstanceId: 'dev1' });
    assert.equal(result?.title, 'Class one');
    assert.match(calls[0].url, /action=classroom-snapshot&instanceId=dev1/);
    assert.equal(new Headers(calls[0].init?.headers).get('Authorization'), 'Bearer dv1.test');
    assert.equal(new Headers(calls[0].init?.headers).has('If-None-Match'), false);
    assert.equal(calls[0].init?.cache, 'no-store');
    assert.equal(localStorage.getItem('exam_cloud_etag'), 'all-classes');
    assert.match(localStorage.getItem('exam_cloud_snapshot') ?? '', /all classes/);
  } finally {
    restore();
  }
  for (const response of [
    new Response(null, { status: 304 }),
    new Response(JSON.stringify({ ok: true, partial: true }), { status: 200 }),
  ]) {
    const intercepted = installFetch(async () => response);
    try {
      assert.equal(await fetchExamsFromServer(undefined, { classroomInstanceId: 'dev1' }), null);
      assert.equal(intercepted.calls.length, 1);
    } finally {
      intercepted.restore();
    }
  }
});

test('快照单飞：并发调用只发一次网络，且都拿到同一份结果', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  const { calls, restore } = installFetch(async () => snapshotResponse('并发快照'));
  try {
    const results = await Promise.all([
      fetchExamsFromServer(),
      fetchExamsFromServer(),
      fetchExamsFromServer(),
      fetchExamsFromServer(),
    ]);
    assert.equal(calls.length, 1, '四个并发调用只应该打一次网络');
    for (const payload of results) assert.equal(payload?.title, '并发快照');
  } finally {
    restore();
  }
});

test('快照单飞：304 之后的完整回读也只发一次', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  let round = 0;
  const { calls, restore } = installFetch(async () => {
    round += 1;
    // 第一次条件请求返回 304，本地又没有缓存快照 → 必须回读一次完整快照。
    if (round === 1) return new Response(null, { status: 304 });
    return snapshotResponse('完整快照');
  });
  try {
    const results = await Promise.all([fetchExamsFromServer(), fetchExamsFromServer(), fetchExamsFromServer()]);
    assert.equal(calls.length, 2, '条件请求 + 一次完整回读，而不是每个调用方各来一遍');
    for (const payload of results) assert.equal(payload?.title, '完整快照');
  } finally {
    restore();
  }
});

test('快照单飞：bootstrap 带设备身份，不与普通快照合并', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  const { calls, restore } = installFetch(async () => snapshotResponse('快照'));
  try {
    await Promise.all([fetchExamsFromServer(), fetchExamsFromServer('instance-1')]);
    assert.equal(calls.length, 2, 'bootstrap 有自己的身份与 URL，必须单独发');
    assert.ok(
      calls.some((call) => call.url.includes('action=bootstrap')),
      'bootstrap 请求要真的发出去',
    );
  } finally {
    restore();
  }
});

test('快照单飞：共享的是「在途」而不是缓存，结束后的新调用照常发', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  __setSnapshotReuseWindowForTests(0);
  const { calls, restore } = installFetch(async () => snapshotResponse('快照'));
  try {
    await fetchExamsFromServer();
    await fetchExamsFromServer();
    assert.equal(calls.length, 2, '单飞不能变成缓存，后续调用必须重新取');
  } finally {
    restore();
    __setSnapshotReuseWindowForTests(1_000);
  }
});

test('快照复用窗口：窗口内的错峰调用不再发条件请求', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  __setSnapshotReuseWindowForTests(500);
  const { calls, restore } = installFetch(async () => snapshotResponse('窗口快照'));
  try {
    const first = await fetchExamsFromServer();
    const second = await fetchExamsFromServer();
    assert.equal(calls.length, 1, '窗口内应该复用刚取到的快照');
    assert.equal(first?.title, '窗口快照');
    assert.equal(second?.title, '窗口快照');
  } finally {
    restore();
    __setSnapshotReuseWindowForTests(1_000);
  }
});

test('强制刷新：绕过结果复用窗口读取最新快照', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  __setSnapshotReuseWindowForTests(10_000);
  let round = 0;
  const { calls, restore } = installFetch(async () => {
    round += 1;
    return snapshotResponse(round === 1 ? '旧快照' : '新快照');
  });
  try {
    const first = await fetchExamsFromServer();
    const fresh = await fetchExamsFromServer(undefined, { fresh: true });
    assert.equal(first?.title, '旧快照');
    assert.equal(fresh?.title, '新快照');
    assert.equal(calls.length, 2, '强制刷新不能复用窗口内的旧快照');
  } finally {
    restore();
    __setSnapshotReuseWindowForTests(1_000);
  }
});

test('强制刷新：等待旧条件请求结束，并让并发普通读取复用新快照', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  let releaseOld!: () => void;
  let calls = 0;
  const oldResponse = new Promise<Response>((resolve) => {
    releaseOld = () => resolve(snapshotResponse('旧快照'));
  });
  const { calls: recorded, restore } = installFetch(async () => {
    calls += 1;
    return calls === 1 ? oldResponse : snapshotResponse('新快照');
  });
  try {
    const old = fetchExamsFromServer();
    await Promise.resolve();
    const fresh = fetchExamsFromServer(undefined, { fresh: true });
    const ordinary = fetchExamsFromServer();
    await Promise.resolve();
    assert.equal(recorded.length, 1, '旧请求完成前不能再发条件请求或强制请求');
    releaseOld();
    const [oldResult, freshResult, ordinaryResult] = await Promise.all([old, fresh, ordinary]);
    assert.equal(recorded.length, 2, '强制刷新随后只发一条独立完整快照请求');
    assert.equal(oldResult?.title, '旧快照');
    assert.equal(freshResult?.title, '新快照');
    assert.equal(ordinaryResult?.title, '新快照');
  } finally {
    restore();
  }
});

test('快照写操作通知同页与同源其他标签页', () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  const globalWithWindow = globalThis as unknown as { window?: EventTarget };
  const originalWindow = globalWithWindow.window;
  const eventTarget = new EventTarget();
  globalWithWindow.window = eventTarget;
  let eventVersion = 0;
  const onChange = (event: Event) => {
    eventVersion = (event as CustomEvent<{ version?: number }>).detail?.version ?? 0;
  };
  eventTarget.addEventListener(CLOUD_VERSION_EVENT, onChange);
  try {
    notifyCloudSnapshotChanged(1_789_223_000_000);
    assert.equal(eventVersion, 1_789_223_000_000);
    assert.equal(testGlobals.localStorage?.getItem(CLOUD_VERSION_STORAGE_KEY), '1789223000000');
    assert.match(testGlobals.localStorage?.getItem(CLOUD_CHANGE_SIGNAL_STORAGE_KEY) ?? '', /^1789223000000:/);
  } finally {
    eventTarget.removeEventListener(CLOUD_VERSION_EVENT, onChange);
    if (originalWindow) globalWithWindow.window = originalWindow;
    else delete globalWithWindow.window;
  }
});

test('较旧快照通知不会让本机版本信号倒退', () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  testGlobals.localStorage?.setItem(CLOUD_VERSION_STORAGE_KEY, '1789223000001');
  notifyCloudSnapshotChanged(1_789_223_000_000);
  assert.equal(testGlobals.localStorage?.getItem(CLOUD_VERSION_STORAGE_KEY), '1789223000001');
  assert.match(testGlobals.localStorage?.getItem(CLOUD_CHANGE_SIGNAL_STORAGE_KEY) ?? '', /^1789223000001:/);
});

test('快照复用窗口：窗口过期照常重取，写入会立刻作废窗口', async () => {
  testGlobals.localStorage?.clear();
  __resetSnapshotFlightForTests();
  __setSnapshotReuseWindowForTests(60);
  const { calls, restore } = installFetch(async () => snapshotResponse('快照'));
  try {
    await fetchExamsFromServer();
    await new Promise((resolve) => setTimeout(resolve, 120));
    await fetchExamsFromServer();
    assert.equal(calls.length, 2, '窗口过期后必须重新取');

    // 写入路径会调用它；作废之后即使还在窗口内也要重新取。
    invalidateExamSnapshotReuse();
    await fetchExamsFromServer();
    assert.equal(calls.length, 3, '写入后不能复用写之前的快照');
  } finally {
    restore();
    __setSnapshotReuseWindowForTests(1_000);
  }
});
