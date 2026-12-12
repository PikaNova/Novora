import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

// Vercel Hobby 用「api/ 目录直连函数」时是「一个文件 = 一个 Serverless Function」，
// 单次部署上限 12 个：2026-09-06 新增 api/diagnostic-logs.ts 后正好越线，部署直接失败。
// 下划线开头的私有模块不计入，纯类型声明的 .d.ts 也不产生函数。
test('api directory stays within the Vercel Hobby function limit', async () => {
  const entries = (await readdir('api', { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith('_') && name.endsWith('.ts') && !name.endsWith('.d.ts'));
  assert.ok(
    entries.length <= 12,
    `api/ 公开函数 ${entries.length} 个，超过 Vercel Hobby 的 12 个上限：${entries.join('、')}`,
  );
});

// 合并入口后，旧 URL 靠 vercel.json rewrite 保住（老客户端、公告正文里的绝对地址都还在用）。
test('merged api entries keep their legacy urls working', async () => {
  const config = JSON.parse(await readFile('vercel.json', 'utf8')) as {
    rewrites: Array<{ source: string; destination: string }>;
  };
  const rewrites = new Map(config.rewrites.map((rule) => [rule.source, rule.destination]));
  for (const legacy of [
    '/api/health',
    '/api/status',
    '/api/email-worker',
    '/api/diagnostic-worker',
    '/api/time',
    '/api/update-check',
    '/api/redeploy',
    '/api/error-report',
    '/api/announcement-images',
    '/api/platform-usage',
    '/api/platform-usage-config',
    '/api/platform-usage-refresh',
    '/api/platform-usage-worker',
  ]) {
    assert.ok(rewrites.has(legacy), `缺少 ${legacy} 的 rewrite`);
  }
  // 图片代理的目标必须不带查询串：destination 自带 query 时，源请求的 ?id= 有被替换掉的风险。
  assert.equal(rewrites.get('/api/announcement-images'), '/api/announcements');

  // 本地 / 内网部署走 server/routes.ts，同一批 URL 必须映射到同一个合并入口。
  const routes = await readFile('server/routes.ts', 'utf8');
  for (const [name, module] of [
    ['time', 'system'],
    ['update-check', 'system'],
    ['redeploy', 'system'],
    ['announcement-images', 'announcements'],
    ['error-report', 'telemetry'],
    ['platform-usage', 'system'],
    ['platform-usage-config', 'system'],
    ['platform-usage-refresh', 'system'],
    ['platform-usage-worker', 'system'],
  ]) {
    assert.match(routes, new RegExp(`['"]?${name}['"]?:\\s*'${module}'`), `${name} 应映射到 ${module}`);
  }
});

test('deployment config supplies security and PWA revalidation headers', async () => {
  const config = JSON.parse(await readFile('vercel.json', 'utf8')) as {
    headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  };
  const global = config.headers.find((item) => item.source === '/(.*)');
  const names = new Set(global?.headers.map((header) => header.key));
  for (const name of [
    'Content-Security-Policy',
    'X-Content-Type-Options',
    'X-Frame-Options',
    'Referrer-Policy',
    'Permissions-Policy',
  ]) {
    assert.ok(names.has(name), `missing ${name}`);
  }
  const csp = global?.headers.find((header) => header.key === 'Content-Security-Policy')?.value ?? '';
  for (const directive of ["default-src 'self'", "object-src 'none'", "frame-ancestors 'none'", "base-uri 'self'"]) {
    assert.ok(csp.includes(directive), `missing CSP directive: ${directive}`);
  }
  const templates = config.headers.find((item) => item.source === '/templates/(.*)');
  const templateHeaders = new Map(templates?.headers.map((header) => [header.key, header.value]));
  assert.equal(templateHeaders.get('X-Frame-Options'), 'SAMEORIGIN');
  assert.ok(templateHeaders.get('Content-Security-Policy')?.includes("frame-ancestors 'self'"));
  assert.equal(csp.includes("frame-ancestors 'self'"), false, 'application pages must not allow same-origin framing');
  assert.ok(csp.includes("frame-src 'self'"), 'application may load its same-origin sandboxed template iframe');
  for (const source of ['/service-worker.js', '/manifest.webmanifest']) {
    const rule = config.headers.find((item) => item.source === source);
    assert.equal(
      rule?.headers.find((header) => header.key === 'Cache-Control')?.value,
      'public, max-age=0, must-revalidate',
    );
  }
});

test('平台用量采样挂在每天一次的 cron 上', async () => {
  const config = JSON.parse(await readFile('vercel.json', 'utf8')) as {
    crons?: Array<{ path: string; schedule: string }>;
  };
  const cron = config.crons?.find((entry) => entry.path === '/api/platform-usage-worker');
  assert.ok(cron, '缺少平台用量采样的 cron 条目');
  // Hobby 只允许每天一次；写成更频繁会在部署阶段被拒。
  assert.equal(cron?.schedule, '0 1 * * *');
});

test('service worker uses the current shell cache and removes stale Novora caches', async () => {
  const worker = await readFile('public/service-worker.js', 'utf8');
  const { version } = JSON.parse(await readFile('package.json', 'utf8')) as { version: string };
  const escapedVersion = version.replace(/\./g, '\\.');
  assert.match(worker, new RegExp(`novora-shell-v${escapedVersion}`));
  assert.match(worker, new RegExp(`novora-runtime-v${escapedVersion}`));
  assert.match(worker, /key\.startsWith\('novora-shell-'\)/);
  assert.match(worker, /key\.startsWith\('novora-runtime-'\)/);
});

// 服务端曾把缺失的哈希分包兜底成 200 的 index.html，Service Worker 又把它按脚本
// URL 写进缓存，导致该 URL 永远返回 HTML（Failed to fetch dynamically imported
// module）。缓存写入必须排除这种「类型不符」的响应。
test('service worker refuses to cache HTML served for non-document requests', async () => {
  const worker = await readFile('public/service-worker.js', 'utf8');
  assert.match(worker, /contentType\.includes\('text\/html'\)\s*&&\s*request\.mode !== 'navigate'/);
  assert.match(worker, /if \(canCache\(request, response\)\)/);
});

test('static server returns 404 for missing assets instead of an HTML fallback', async () => {
  const source = await readFile('server/static.ts', 'utf8');
  assert.match(source, /resolveStaticRequestKind\(requestPath, Boolean\(candidate\)\) === 'missing-asset'/);
  assert.match(source, /MISSING_ASSET_CACHE_CONTROL/);
});
