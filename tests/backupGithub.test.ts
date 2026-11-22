import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  githubBackupPath,
  listGitHubBackups,
  publishGitHubBackup,
  readGitHubBackup,
  testGitHubBackupConnection,
  type GitHubBackupConfig,
} from '../api/_backup/github.js';

const config: GitHubBackupConfig = {
  owner: 'novora-school',
  repository: 'private-backups',
  branch: 'main',
  directory: 'school-data',
  token: 'github-token-for-test-only',
  enabled: true,
};

test('GitHub backup requires a private repository with write access and an existing branch', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/repos/novora-school/private-backups'))
      return Response.json({ private: true, archived: false, permissions: { push: true } });
    return Response.json({ name: 'main' });
  };
  assert.deepEqual(await testGitHubBackupConnection(config, fetcher), { ok: true, private: true, branch: 'main' });
  assert.equal(calls.length, 2);
  await assert.rejects(
    testGitHubBackupConnection(config, async () => Response.json({ private: false, permissions: { push: true } })),
    /必须设为 Private/,
  );
  await assert.rejects(
    testGitHubBackupConnection(config, async () => Response.json({ private: true, permissions: { push: false } })),
    /写入权限/,
  );
});

test('GitHub connection uses the repository default branch when no legacy branch is configured', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/repos/novora-school/private-backups'))
      return Response.json({ private: true, archived: false, permissions: { push: true }, default_branch: 'trunk' });
    if (url.endsWith('/branches/trunk')) return Response.json({ name: 'trunk' });
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  assert.deepEqual(await testGitHubBackupConnection({ ...config, branch: '' }, fetcher), {
    ok: true,
    private: true,
    branch: 'trunk',
  });
  assert.ok(calls.some((url) => url.endsWith('/branches/trunk')));
});

test('GitHub connection initializes an empty repository with one root commit and default branch', async () => {
  const requests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    requests.push({ method, url, body });
    if (url.endsWith('/repos/novora-school/private-backups'))
      return Response.json({
        private: true,
        archived: false,
        permissions: { push: true },
        default_branch: 'trunk',
      });
    if (url.endsWith('/branches/trunk')) return new Response(null, { status: 404 });
    if (url.endsWith('/branches?per_page=1')) return Response.json([]);
    if (url.endsWith('/git/ref/heads/trunk')) return new Response(null, { status: 409 });
    if (url.endsWith('/git/blobs')) return Response.json({ sha: 'readme-blob' });
    if (url.endsWith('/git/trees')) return Response.json({ sha: 'root-tree' });
    if (url.endsWith('/git/commits')) return Response.json({ sha: 'root-commit' });
    if (url.endsWith('/git/refs') && method === 'POST') return Response.json({ ref: 'refs/heads/trunk' });
    throw new Error(`Unexpected GitHub request: ${method} ${url}`);
  };

  assert.deepEqual(await testGitHubBackupConnection({ ...config, branch: '' }, fetcher), {
    ok: true,
    private: true,
    branch: 'trunk',
  });
  const commit = requests.find((request) => request.url.endsWith('/git/commits'))?.body;
  assert.deepEqual(commit, { message: 'Initialize Novora backup repository', tree: 'root-tree' });
  assert.deepEqual(requests.find((request) => request.url.endsWith('/git/refs'))?.body, {
    ref: 'refs/heads/trunk',
    sha: 'root-commit',
  });
});

test('GitHub connection does not initialize a repository with another existing branch', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/repos/novora-school/private-backups'))
      return Response.json({
        private: true,
        archived: false,
        permissions: { push: true },
        default_branch: 'trunk',
      });
    if (url.endsWith('/branches/trunk')) return new Response(null, { status: 404 });
    if (url.endsWith('/branches?per_page=1')) return Response.json([{ name: 'main' }]);
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  await assert.rejects(testGitHubBackupConnection({ ...config, branch: '' }, fetcher), /默认分支不存在/);
});

test('GitHub writes encrypted backup and SHA-256 sidecar in one commit, then validates and decrypts it', async (t) => {
  const previousKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = 'a'.repeat(64);
  t.after(() => {
    if (previousKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = previousKey;
  });

  const backupText = JSON.stringify({
    format: 'novora-backup',
    secretSchoolData: 'not stored in GitHub in clear text',
  });
  const id = '4a1d8ad3-f51a-42ca-9a07-107ba187de20';
  const createdAt = Date.UTC(2026, 10, 7, 1, 2, 3);
  const path = githubBackupPath(config, id, createdAt);
  let encryptedFile = '';
  let sidecar = '';
  let writtenTree: Record<string, unknown> | undefined;
  const methods: string[] = [];
  const writeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    methods.push(`${method} ${url}`);
    if (url.endsWith('/repos/novora-school/private-backups')) return Response.json({ private: true, archived: false });
    if (url.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: 'parent-commit' } });
    if (url.endsWith('/git/commits/parent-commit')) return Response.json({ tree: { sha: 'base-tree' } });
    if (url.endsWith('/git/blobs') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { content: string; encoding: string };
      if (body.encoding === 'base64') encryptedFile = Buffer.from(body.content, 'base64').toString('utf8');
      else sidecar = body.content;
      return Response.json({ sha: body.encoding === 'base64' ? 'encrypted-blob' : 'checksum-blob' });
    }
    if (url.endsWith('/git/trees')) {
      writtenTree = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ sha: 'new-tree' });
    }
    if (url.endsWith('/git/commits') && method === 'POST') return Response.json({ sha: 'new-commit' });
    if (url.endsWith('/git/refs/heads/main') && method === 'PATCH') return Response.json({ ref: 'refs/heads/main' });
    throw new Error(`Unexpected GitHub request: ${method} ${url}`);
  };

  const published = await publishGitHubBackup(id, createdAt, backupText, config, writeFetch);
  assert.equal(published.path, path);
  assert.equal(published.commitSha, 'new-commit');
  assert.ok(encryptedFile);
  assert.ok(!encryptedFile.includes('not stored in GitHub in clear text'));
  assert.equal(JSON.parse(encryptedFile).format, 'novora-backup-encrypted-v1');
  const ciphertextSha = createHash('sha256').update(encryptedFile).digest('hex');
  assert.equal(sidecar, `${ciphertextSha}  ${path.split('/').at(-1)}\n`);
  const entries = writtenTree?.tree as Array<{ path: string }>;
  assert.deepEqual(entries.map((entry) => entry.path).sort(), [path, `${path}.sha256`].sort());
  assert.ok(methods.at(-1)?.startsWith('PATCH '), 'the branch moves only after both files and the commit exist');

  const readCalls: string[] = [];
  const readFetch: typeof fetch = async (input) => {
    const url = String(input);
    readCalls.push(url);
    if (url.includes('/commits?'))
      return Response.json([
        {
          sha: 'a'.repeat(40),
          commit: {
            message: `Novora backup ${path.split('/').at(-1)}`,
            author: { date: new Date(createdAt).toISOString() },
          },
        },
        {
          sha: 'c'.repeat(40),
          commit: { message: 'User update', author: { date: new Date(createdAt).toISOString() } },
        },
      ]);
    if (url.includes('.sha256?'))
      return Response.json({ content: Buffer.from(sidecar).toString('base64'), encoding: 'base64' });
    return Response.json({
      content: Buffer.from(encryptedFile).toString('base64'),
      encoding: 'base64',
      size: Buffer.byteLength(encryptedFile),
    });
  };
  assert.deepEqual(await listGitHubBackups(config, readFetch), [
    {
      path,
      name: path.split('/').at(-1),
      commitSha: 'a'.repeat(40),
      createdAt: new Date(createdAt).toISOString(),
    },
  ]);
  assert.deepEqual(await readGitHubBackup(path, 'a'.repeat(40), config, readFetch), {
    text: backupText,
    fileSha256: createHash('sha256').update(backupText).digest('hex'),
  });
  assert.equal(readCalls.length, 3);
  assert.ok(readCalls.slice(-2).every((url) => url.includes(`ref=${'a'.repeat(40)}`)));
  await assert.rejects(
    readGitHubBackup(path, 'a'.repeat(40), config, async (input) => {
      if (String(input).includes('/commits?')) return Response.json([]);
      if (String(input).includes('.sha256?'))
        return Response.json({
          content: Buffer.from('0'.repeat(64) + '  wrong-name\n').toString('base64'),
          encoding: 'base64',
        });
      return Response.json({
        content: Buffer.from(encryptedFile).toString('base64'),
        encoding: 'base64',
        size: Buffer.byteLength(encryptedFile),
      });
    }),
    /校验文件格式无效/,
  );
});
