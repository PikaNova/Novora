import { createHash } from 'node:crypto';
import { authSql } from '../_auth.js';
import { BackupError } from './format.js';
import {
  decryptBackup,
  decryptBackupSecret,
  encryptBackup,
  encryptBackupSecret,
  isBackupEncryptionReady,
  backupEncryptionKey,
} from './crypto.js';
import { storageMode } from './storage.js';

export type GitHubBackupConfig = {
  owner: string;
  repository: string;
  branch: string;
  directory: string;
  token: string;
  enabled: boolean;
};

export type PublicGitHubBackupConfig = Omit<GitHubBackupConfig, 'token'> & {
  configured: boolean;
  encryptionReady: boolean;
};

type StoredGitHubBackupConfig = GitHubBackupConfig & { tokenConfigured: boolean; tokenEnc: string };

export const isGitHubBackupEncryptionReady = isBackupEncryptionReady;

type SaveGitHubBackupInput = {
  owner: unknown;
  repository: unknown;
  branch?: unknown;
  directory: unknown;
  token: unknown;
  enabled: unknown;
};

let setup: Promise<void> | undefined;

export function ensureGitHubBackupTable(): Promise<void> {
  if (!setup)
    setup = authSql()
      .transaction((tx) => [
        tx`CREATE TABLE IF NOT EXISTS app_backup_github (
          id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL DEFAULT '', repository TEXT NOT NULL DEFAULT '',
          branch TEXT NOT NULL DEFAULT 'main', directory TEXT NOT NULL DEFAULT 'novora-backups',
          token_enc TEXT NOT NULL DEFAULT '', enabled BOOLEAN NOT NULL DEFAULT FALSE, updated_at BIGINT NOT NULL DEFAULT 0)`,
        tx`CREATE TABLE IF NOT EXISTS app_backup_deliveries (
          backup_id TEXT NOT NULL, destination TEXT NOT NULL, status TEXT NOT NULL,
          path TEXT NOT NULL DEFAULT '', commit_sha TEXT NOT NULL DEFAULT '', file_sha256 TEXT NOT NULL DEFAULT '',
          error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at BIGINT NOT NULL DEFAULT 0,
          updated_at BIGINT NOT NULL, PRIMARY KEY(backup_id,destination))`,
        tx`ALTER TABLE app_backup_deliveries ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`,
        tx`ALTER TABLE app_backup_deliveries ADD COLUMN IF NOT EXISTS next_attempt_at BIGINT NOT NULL DEFAULT 0`,
      ])
      .then(() => undefined)
      .catch((error) => {
        setup = undefined;
        throw error;
      });
  return setup;
}

function safeFields(input: SaveGitHubBackupInput) {
  const owner = typeof input.owner === 'string' ? input.owner.trim() : '';
  const repository = typeof input.repository === 'string' ? input.repository.trim() : '';
  const branch = typeof input.branch === 'string' ? input.branch.trim() : '';
  const directory = typeof input.directory === 'string' ? input.directory.trim().replace(/^\/+|\/+$/g, '') : '';
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37})$/.test(owner)) throw new BackupError('GitHub 用户或组织名称无效');
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repository) || repository === '.' || repository === '..')
    throw new BackupError('GitHub 仓库名称无效');
  if (branch && !isValidBranch(branch)) throw new BackupError('GitHub 分支名称无效');
  if (
    directory.length > 180 ||
    (directory &&
      directory.split('/').some((part) => !/^[A-Za-z0-9._-]{1,80}$/.test(part) || part === '.' || part === '..'))
  )
    throw new BackupError('GitHub 备份目录无效');
  if (typeof input.enabled !== 'boolean') throw new BackupError('GitHub 备份开关无效');
  return { owner, repository, branch, directory, enabled: input.enabled };
}

function isValidBranch(branch: string) {
  return (
    branch.length > 0 &&
    branch.length <= 255 &&
    !branch.startsWith('/') &&
    !branch.endsWith('/') &&
    !branch.includes('..') &&
    !branch.includes('//') &&
    !branch.includes('@{') &&
    /^[A-Za-z0-9._/-]+$/.test(branch)
  );
}

async function readConfig(
  options: { tolerateUndecryptableToken?: boolean } = {},
): Promise<StoredGitHubBackupConfig | null> {
  await ensureGitHubBackupTable();
  const rows =
    await authSql()`SELECT owner,repository,branch,directory,token_enc,enabled FROM app_backup_github WHERE id=1`;
  if (!rows.length) return null;
  let token = '';
  if (rows[0].token_enc) {
    try {
      token = await decryptBackupSecret(String(rows[0].token_enc));
    } catch {
      if (!options.tolerateUndecryptableToken) throw new BackupError('GitHub 凭据无法解密，请重新保存访问令牌', 409);
    }
  }
  return {
    owner: String(rows[0].owner),
    repository: String(rows[0].repository),
    branch: String(rows[0].branch),
    directory: String(rows[0].directory),
    token,
    tokenConfigured: Boolean(rows[0].token_enc),
    tokenEnc: String(rows[0].token_enc ?? ''),
    enabled: rows[0].enabled === true,
  };
}

export async function getGitHubBackupConfig(): Promise<PublicGitHubBackupConfig> {
  const config = await readConfig({ tolerateUndecryptableToken: true });
  return config
    ? {
        owner: config.owner,
        repository: config.repository,
        branch: config.branch,
        directory: config.directory,
        enabled: config.enabled,
        configured: config.tokenConfigured,
        encryptionReady: await isGitHubBackupEncryptionReady(),
      }
    : {
        owner: '',
        repository: '',
        branch: 'main',
        directory: 'novora-backups',
        enabled: false,
        configured: false,
        encryptionReady: await isGitHubBackupEncryptionReady(),
      };
}

export async function saveGitHubBackupConfig(input: SaveGitHubBackupInput): Promise<PublicGitHubBackupConfig> {
  const fields = safeFields(input);
  const old = await readConfig({ tolerateUndecryptableToken: true });
  const tokenCouldNotBeRead = Boolean(old?.tokenConfigured && !old.token);
  const suppliedToken = typeof input.token === 'string' ? input.token.trim() : '';
  if (suppliedToken && (suppliedToken.length < 20 || suppliedToken.length > 500 || /\s/.test(suppliedToken)))
    throw new BackupError('GitHub 访问令牌格式无效');
  if (fields.enabled && tokenCouldNotBeRead && !suppliedToken)
    throw new BackupError('已保存的 GitHub 令牌无法解密，请输入新令牌后保存配置', 409);
  const token = suppliedToken || old?.token || '';
  if (fields.enabled && !token) throw new BackupError('启用 GitHub 备份前请先保存访问令牌');
  const sameRepository = old?.owner === fields.owner && old.repository === fields.repository;
  const branch = fields.branch || (sameRepository && isValidBranch(old?.branch ?? '') ? old!.branch : '');
  let resolvedFields = { ...fields, branch };
  const shouldCheckConnection = fields.enabled || Boolean(suppliedToken) || !sameRepository;
  if (fields.enabled) {
    if (!['local', 'vercel'].includes(storageMode())) throw new BackupError('当前部署平台不支持 GitHub 自动投递', 409);
    await backupEncryptionKey();
  }
  if (token && shouldCheckConnection) {
    const checked = await testGitHubBackupConnection({ ...resolvedFields, token });
    resolvedFields = { ...resolvedFields, branch: checked.branch };
  }
  const encrypted = suppliedToken ? await encryptBackupSecret(suppliedToken) : (old?.tokenEnc ?? '');
  await authSql()`INSERT INTO app_backup_github(id,owner,repository,branch,directory,token_enc,enabled,updated_at)
    VALUES(1,${resolvedFields.owner},${resolvedFields.repository},${resolvedFields.branch || 'main'},${resolvedFields.directory},${encrypted},${resolvedFields.enabled},${Date.now()})
    ON CONFLICT(id) DO UPDATE SET owner=EXCLUDED.owner,repository=EXCLUDED.repository,branch=EXCLUDED.branch,
      directory=EXCLUDED.directory,token_enc=EXCLUDED.token_enc,enabled=EXCLUDED.enabled,updated_at=EXCLUDED.updated_at`;
  return getGitHubBackupConfig();
}

export async function testGitHubBackupConnection(config?: GitHubBackupConfig | null, fetcher: typeof fetch = fetch) {
  const target = config === undefined ? await readConfig() : config;
  if (!target?.token) throw new BackupError('请先保存 GitHub 访问令牌');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${target.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Novora-Backup',
  };
  const repositoryUrl = `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`;
  const repoResponse = await fetcher(repositoryUrl, { headers, signal: AbortSignal.timeout(10_000) }).catch(() => {
    throw new BackupError('无法连接 GitHub，请检查网络后重试', 502);
  });
  if (repoResponse.status === 401 || repoResponse.status === 403)
    throw new BackupError('GitHub 访问令牌无效或缺少仓库 Contents 写入权限', 403);
  if (!repoResponse.ok) throw new BackupError('无法访问指定的 GitHub 仓库，请检查仓库名称和令牌权限', 502);
  const repo = (await repoResponse.json()) as {
    private?: boolean;
    archived?: boolean;
    permissions?: { push?: boolean };
    default_branch?: string;
  };
  if (repo.private !== true) throw new BackupError('备份仓库必须设为 Private，避免学校数据公开', 409);
  if (repo.archived) throw new BackupError('GitHub 仓库已归档，不能写入备份', 409);
  if (repo.permissions?.push !== true) throw new BackupError('访问令牌没有此仓库的写入权限', 403);

  const branch = target.branch || repo.default_branch || 'main';
  if (!isValidBranch(branch)) throw new BackupError('GitHub 默认分支名称无效', 409);
  const resolved = { ...target, branch };
  const branchUrl = `${repositoryUrl}/branches/${encodeURIComponent(branch)}`;
  const branchResponse = await fetcher(branchUrl, { headers, signal: AbortSignal.timeout(10_000) }).catch(() => {
    throw new BackupError('无法检查 GitHub 分支，请检查网络后重试', 502);
  });
  if (branchResponse.ok) return { ok: true, private: true, branch };
  if (branchResponse.status !== 404 && branchResponse.status !== 409)
    throw new BackupError('无法检查 GitHub 默认分支，请检查网络和令牌权限', 502);
  const branchesResponse = await fetcher(`${repositoryUrl}/branches?per_page=1`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new BackupError('无法检查 GitHub 仓库分支，请检查网络后重试', 502);
  });
  if (branchesResponse.status === 409) {
    await initializeEmptyGitHubRepository(resolved, fetcher);
    return { ok: true, private: true, branch };
  }
  if (!branchesResponse.ok) throw new BackupError('无法检查 GitHub 仓库分支，请检查网络和令牌权限', 502);
  const branches = (await branchesResponse.json()) as unknown;
  if (!Array.isArray(branches)) throw new BackupError('GitHub 仓库分支响应格式无效', 502);
  if (branches.length) throw new BackupError('GitHub 默认分支不存在，请检查仓库默认分支设置', 409);
  await initializeEmptyGitHubRepository(resolved, fetcher);
  return { ok: true, private: true, branch };
}

async function initializeEmptyGitHubRepository(config: GitHubBackupConfig, fetcher: typeof fetch) {
  const apiBase = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}/git`;
  try {
    await githubRequest(config, `${apiBase}/ref/heads/${branchRefPath(config.branch)}`, {}, fetcher);
    return;
  } catch (error) {
    // GitHub returns 409 ("Git Repository is empty") before the first commit.
    if (!(error instanceof BackupError) || (error.status !== 404 && error.status !== 409)) throw error;
  }
  const readme = await githubRequest<{ sha: string }>(
    config,
    `${apiBase}/blobs`,
    {
      method: 'POST',
      body: JSON.stringify({
        content: '# Novora backups\n\nThis private repository is managed by Novora.\n',
        encoding: 'utf-8',
      }),
    },
    fetcher,
  );
  const tree = await githubRequest<{ sha: string }>(
    config,
    `${apiBase}/trees`,
    {
      method: 'POST',
      body: JSON.stringify({ tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: readme.sha }] }),
    },
    fetcher,
  );
  const commit = await githubRequest<{ sha: string }>(
    config,
    `${apiBase}/commits`,
    {
      method: 'POST',
      body: JSON.stringify({ message: 'Initialize Novora backup repository', tree: tree.sha }),
    },
    fetcher,
  );
  try {
    await githubRequest(
      config,
      `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}/git/refs`,
      {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/heads/${config.branch}`, sha: commit.sha }),
      },
      fetcher,
    );
  } catch (error) {
    if (!(error instanceof BackupError) || (error.status !== 409 && error.status !== 422)) throw error;
    await githubRequest(config, `${apiBase}/ref/heads/${branchRefPath(config.branch)}`, {}, fetcher);
  }
}

async function githubRequest<T>(
  config: GitHubBackupConfig,
  path: string,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
  maxResponseBytes = 2 * 1024 * 1024,
): Promise<T> {
  const response = await fetcher(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Novora-Backup',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
    signal: init.signal ?? AbortSignal.timeout(25_000),
  }).catch(() => {
    throw new BackupError('GitHub 请求失败，请检查网络后重试', 502);
  });
  if (response.status === 401 || response.status === 403)
    throw new BackupError('GitHub 访问被拒绝，请检查令牌权限', 403);
  if (response.status === 404) throw new BackupError('GitHub 备份文件或分支不存在', 404);
  if (response.status === 409 || response.status === 422) throw new BackupError('GitHub 仓库发生并发更新，请重试', 409);
  if (!response.ok) throw new BackupError('GitHub 备份操作失败，请稍后重试', 502);
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (contentLength > maxResponseBytes) throw new BackupError('GitHub 响应超过允许大小', 413);
  const reader = response.body?.getReader();
  if (!reader) throw new BackupError('GitHub 响应内容为空');
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytesRead += value.length;
    if (bytesRead > maxResponseBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BackupError('GitHub 响应超过允许大小', 413);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw new BackupError('GitHub 响应格式无效', 502);
  }
}

function repoPath(config: GitHubBackupConfig, fileName: string) {
  return [config.directory, fileName].filter(Boolean).join('/');
}

function branchRefPath(branch: string) {
  return branch.split('/').map(encodeURIComponent).join('/');
}

export function githubBackupPath(config: GitHubBackupConfig, id: string, createdAt: number) {
  const date = new Date(createdAt);
  const fileName = `novora-backup-${date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')}-${id}.novora-backup.enc`;
  return repoPath(config, `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${fileName}`);
}

export async function publishGitHubBackup(
  id: string,
  createdAt: number,
  text: string,
  config?: GitHubBackupConfig | null,
  fetcher: typeof fetch = fetch,
) {
  const target = config === undefined ? await readConfig() : config;
  if (!target?.enabled || !target.token) throw new BackupError('GitHub 自动备份目标未启用', 409);
  const repositoryResponse = await fetcher(
    `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${target.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Novora-Backup',
      },
      signal: AbortSignal.timeout(10_000),
    },
  ).catch(() => {
    throw new BackupError('无法连接 GitHub，请检查网络后重试', 502);
  });
  if (!repositoryResponse.ok) throw new BackupError('无法访问指定的 GitHub 仓库，请检查仓库名称和令牌权限', 502);
  const repository = (await repositoryResponse.json()) as { private?: boolean; archived?: boolean };
  if (repository.private !== true) throw new BackupError('GitHub 仓库必须保持为 Private，避免学校数据公开', 409);
  if (repository.archived) throw new BackupError('GitHub 仓库已归档，不能写入备份', 409);
  const bytes = Buffer.from(await encryptBackup(text), 'utf8');
  const fileSha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length > 50 * 1024 * 1024)
    throw new BackupError('备份文件超过 GitHub 单文件安全上限（50 MiB），本地备份仍已保留', 413);
  const path = githubBackupPath(target, id, createdAt);
  const fileName = path.split('/').at(-1)!;
  const apiBase = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}/git`;
  const ref = await githubRequest<{ object: { sha: string } }>(
    target,
    `${apiBase}/ref/heads/${branchRefPath(target.branch)}`,
    {},
    fetcher,
  );
  const head = await githubRequest<{ tree: { sha: string } }>(
    target,
    `${apiBase}/commits/${ref.object.sha}`,
    {},
    fetcher,
  );
  const fileBlob = await githubRequest<{ sha: string }>(
    target,
    `${apiBase}/blobs`,
    { method: 'POST', body: JSON.stringify({ content: bytes.toString('base64'), encoding: 'base64' }) },
    fetcher,
  );
  const sumText = `${fileSha256}  ${fileName}\n`;
  const sumBlob = await githubRequest<{ sha: string }>(
    target,
    `${apiBase}/blobs`,
    { method: 'POST', body: JSON.stringify({ content: sumText, encoding: 'utf-8' }) },
    fetcher,
  );
  const tree = await githubRequest<{ sha: string }>(
    target,
    `${apiBase}/trees`,
    {
      method: 'POST',
      body: JSON.stringify({
        base_tree: head.tree.sha,
        tree: [
          { path, mode: '100644', type: 'blob', sha: fileBlob.sha },
          { path: `${path}.sha256`, mode: '100644', type: 'blob', sha: sumBlob.sha },
        ],
      }),
    },
    fetcher,
  );
  const commit = await githubRequest<{ sha: string }>(
    target,
    `${apiBase}/commits`,
    {
      method: 'POST',
      body: JSON.stringify({
        message: `Novora backup ${fileName}`,
        tree: tree.sha,
        parents: [ref.object.sha],
      }),
    },
    fetcher,
  );
  await githubRequest(
    target,
    `${apiBase}/refs/heads/${branchRefPath(target.branch)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: false }),
    },
    fetcher,
  );
  return { commitSha: commit.sha, fileSha256, path };
}

export async function readGitHubBackup(
  path: string,
  commitSha?: string,
  config?: GitHubBackupConfig | null,
  fetcher: typeof fetch = fetch,
) {
  const target = config === undefined ? await readConfig() : config;
  if (!target?.token) throw new BackupError('GitHub 访问令牌未配置', 409);
  const segments = path.split('/');
  if (
    segments.length < 1 ||
    segments.length > 20 ||
    segments.some((segment) => !/^[A-Za-z0-9._-]{1,180}$/.test(segment) || segment === '.' || segment === '..')
  )
    throw new BackupError('GitHub 备份路径无效');
  const prefix = target.directory ? `${target.directory.split('/').join('/')}/` : '';
  if ((prefix && !path.startsWith(prefix)) || !path.endsWith('.novora-backup.enc'))
    throw new BackupError('GitHub 备份路径必须位于已配置目录中');
  const repoRoot = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`;
  let sourceCommit = commitSha;
  if (sourceCommit && !/^[a-f0-9]{40}$/i.test(sourceCommit)) throw new BackupError('GitHub 备份历史提交号无效');
  if (!sourceCommit) {
    const apiBase = `${repoRoot}/git`;
    const ref = await githubRequest<{ object: { sha: string } }>(
      target,
      `${apiBase}/ref/heads/${branchRefPath(target.branch)}`,
      {},
      fetcher,
    );
    sourceCommit = ref.object?.sha;
  }
  if (!sourceCommit || !/^[a-f0-9]{40}$/i.test(sourceCommit)) throw new BackupError('GitHub 分支版本无效');
  const content = await githubRequest<{ content?: string; encoding?: string; sha?: string; size?: number }>(
    target,
    `${repoRoot}/contents/${segments.map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(sourceCommit)}`,
    {},
    fetcher,
    70 * 1024 * 1024,
  );
  const sidecar = await githubRequest<{ content?: string; encoding?: string }>(
    target,
    `${repoRoot}/contents/${segments.map(encodeURIComponent).join('/')}.sha256?ref=${encodeURIComponent(sourceCommit)}`,
    {},
    fetcher,
  );
  if (typeof sidecar.content !== 'string') throw new BackupError('GitHub 校验文件格式无效');
  let text: string;
  if (!Number.isSafeInteger(content.size) || Number(content.size) <= 0 || Number(content.size) > 50 * 1024 * 1024)
    throw new BackupError('GitHub 备份大小无效或超过单文件安全上限（50 MiB）', 413);
  if (content.encoding === 'base64' && typeof content.content === 'string') {
    text = Buffer.from(content.content.replace(/\s/g, ''), 'base64').toString('utf8');
  } else if (content.encoding === 'none' && content.sha) {
    const blob = await githubRequest<{ content?: string; encoding?: string }>(
      target,
      `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}/git/blobs/${encodeURIComponent(content.sha)}`,
      {},
      fetcher,
      70 * 1024 * 1024,
    );
    if (blob.encoding !== 'base64' || typeof blob.content !== 'string')
      throw new BackupError('GitHub 备份文件格式无效');
    text = Buffer.from(blob.content.replace(/\s/g, ''), 'base64').toString('utf8');
  } else {
    throw new BackupError('GitHub 备份文件格式无效');
  }
  const checksumText = Buffer.from(sidecar.content.replace(/\s/g, ''), 'base64').toString('utf8').trim();
  const expected = checksumText.match(/^([a-f0-9]{64})\s+(.+)$/);
  if (!expected || expected[2] !== segments.at(-1)) throw new BackupError('GitHub SHA-256 校验文件格式无效');
  const remoteFileSha256 = createHash('sha256').update(text, 'utf8').digest('hex');
  if (remoteFileSha256 !== expected[1]) throw new BackupError('GitHub 备份 SHA-256 校验失败');
  const clearText = await decryptBackup(text);
  const fileSha256 = createHash('sha256').update(clearText, 'utf8').digest('hex');
  return { text: clearText, fileSha256 };
}

export async function listGitHubBackups(config?: GitHubBackupConfig | null, fetcher: typeof fetch = fetch) {
  const target = config === undefined ? await readConfig() : config;
  if (!target?.token) throw new BackupError('GitHub 访问令牌未配置', 409);
  const repoRoot = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`;
  const params = new URLSearchParams({ sha: target.branch, per_page: '100' });
  if (target.directory) params.set('path', target.directory);
  const commits = await githubRequest<
    Array<{
      sha: string;
      commit?: { message?: string; author?: { date?: string } };
    }>
  >(target, `${repoRoot}/commits?${params}`, {}, fetcher);
  return commits.flatMap((entry) => {
    const message = String(entry.commit?.message ?? '').split('\n')[0];
    const name = message.startsWith('Novora backup ') ? message.slice('Novora backup '.length) : '';
    const fileDate = /^novora-backup-\d{4}(\d{2})(\d{2})T\d{6}Z-/.exec(name);
    if (
      !/^novora-backup-\d{8}T\d{6}Z-[0-9a-f-]{36}\.novora-backup\.enc$/i.test(name) ||
      !fileDate ||
      !/^[a-f0-9]{40}$/i.test(entry.sha)
    )
      return [];
    return [
      {
        path: repoPath(target, `${name.slice(14, 18)}/${fileDate[1]}/${name}`),
        name,
        commitSha: entry.sha,
        createdAt: entry.commit?.author?.date ?? '',
      },
    ];
  });
}

export async function updateBackupDelivery(
  id: string,
  destination: 'github' | 'email',
  status: 'pending' | 'success' | 'failed',
  fields: {
    path?: string;
    commitSha?: string;
    fileSha256?: string;
    error?: string;
    attempts?: number;
    nextAttemptAt?: number;
  } = {},
) {
  await ensureGitHubBackupTable();
  await authSql()`INSERT INTO app_backup_deliveries(backup_id,destination,status,path,commit_sha,file_sha256,error,attempts,next_attempt_at,updated_at)
    VALUES(${id},${destination},${status},${fields.path ?? ''},${fields.commitSha ?? ''},${fields.fileSha256 ?? ''},${fields.error ?? ''},${fields.attempts ?? 0},${fields.nextAttemptAt ?? 0},${Date.now()})
    ON CONFLICT(backup_id,destination) DO UPDATE SET status=EXCLUDED.status,path=EXCLUDED.path,
      commit_sha=EXCLUDED.commit_sha,file_sha256=EXCLUDED.file_sha256,error=EXCLUDED.error,
      attempts=EXCLUDED.attempts,next_attempt_at=EXCLUDED.next_attempt_at,updated_at=EXCLUDED.updated_at`;
}

export async function updateGitHubBackupDelivery(
  id: string,
  status: 'pending' | 'success' | 'failed',
  fields: {
    path?: string;
    commitSha?: string;
    fileSha256?: string;
    error?: string;
    attempts?: number;
    nextAttemptAt?: number;
  } = {},
) {
  return updateBackupDelivery(id, 'github', status, fields);
}
