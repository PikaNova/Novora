import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readApiBuildInfo, readWebBuildInfo, resolveBuildCommit, resolveStaticRoot } from '../api/_buildInfo.js';

test('build info: 按 COMMIT_SHA → VERCEL_GIT_COMMIT_SHA → GIT_COMMIT 的优先级取值', () => {
  assert.equal(
    resolveBuildCommit({
      COMMIT_SHA: 'aaa1111',
      VERCEL_GIT_COMMIT_SHA: 'bbb2222',
      GIT_COMMIT: 'ccc3333',
    }),
    'aaa1111',
  );
  assert.equal(resolveBuildCommit({ VERCEL_GIT_COMMIT_SHA: 'bbb2222', GIT_COMMIT: 'ccc3333' }), 'bbb2222');
  assert.equal(resolveBuildCommit({ GIT_COMMIT: 'ccc3333' }), 'ccc3333');
});

test('build info: 没注入就返回 null，而不是编一个值', () => {
  assert.equal(resolveBuildCommit({}), null);
  assert.equal(resolveBuildCommit({ COMMIT_SHA: '   ' }), null);
});

test('build info: 去掉空白并截断到 40 字符', () => {
  assert.equal(resolveBuildCommit({ COMMIT_SHA: '  abc1234  ' }), 'abc1234');
  const long = 'x'.repeat(80);
  assert.equal(resolveBuildCommit({ COMMIT_SHA: long })?.length, 40);
});

test('deployment info: static root is configurable and web version comes only from its build metadata', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'novora-web-root-'));
  try {
    const staticRoot = path.join(tempRoot, 'web');
    mkdirSync(staticRoot);
    writeFileSync(
      path.join(staticRoot, 'component-version.json'),
      JSON.stringify({ version: '2.8.4-web', commit: 'web1234', builtAt: '2026-12-05T00:00:00.000Z' }),
    );
    assert.equal(resolveStaticRoot({ NOVORA_STATIC_ROOT: staticRoot }, 'fallback'), staticRoot);
    assert.equal(resolveStaticRoot({}, 'fallback'), 'fallback');
    assert.deepEqual(readWebBuildInfo(staticRoot), {
      version: '2.8.4-web',
      commit: 'web1234',
      builtAt: '2026-12-05T00:00:00.000Z',
    });
    assert.equal(readApiBuildInfo(staticRoot)?.version, '2.8.4-web');
    assert.equal(readWebBuildInfo(path.join(tempRoot, 'missing')), null);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
