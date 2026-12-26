import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../services/auth/client';
import { clearPendingExamSync } from '../../services/examOutbox';
import { clearAuthSession } from '../../services/auth/session';
import { notify } from '../../services/notify';
import { confirmDialog, infoDialog } from '../../services/appDialog';
import InlineSelect from '../InlineSelect';
import { Switch } from './Switch';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Cloud,
  Download,
  Github,
  HardDrive,
  Info,
  KeyRound,
  LockKeyhole,
  Mail,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
  Upload,
  X,
} from 'lucide-react';

type BackupRun = {
  id: string;
  kind: string;
  status: string;
  created_at: number;
  size_bytes: number;
  checksum: string;
  error: string;
  filename?: string;
  file_sha256?: string;
  fileStored?: boolean;
  github_status?: 'pending' | 'success' | 'failed';
  github_path?: string;
  github_commit_sha?: string;
  github_error?: string;
  email_status?: 'pending' | 'success' | 'failed';
  email_error?: string;
};
type Status = {
  mode: 'local' | 'vercel' | 'windows' | 'unconfigured';
  enabled: boolean;
  retention: number;
  frequency: 'daily' | 'weekly';
  schedulerReady: boolean;
  busy: boolean;
  maxBytes: number;
  runs: BackupRun[];
  hasMore: boolean;
  backupKey?: { ready: boolean; source: 'environment' | 'managed' | 'missing' | 'recovery' };
  github?: {
    owner: string;
    repository: string;
    branch: string;
    directory: string;
    enabled: boolean;
    configured: boolean;
    encryptionReady: boolean;
  };
  email?: {
    recipient: string;
    enabled: boolean;
    configured: boolean;
    encryptionReady: boolean;
  };
};
type RemoteGitHubBackup = { path: string; name: string; commitSha: string; createdAt: string };
function githubBackupKey(backup: RemoteGitHubBackup) {
  return `${backup.path}|${backup.commitSha}`;
}
type Preview = {
  uploadId: string;
  checksum: string;
  bytes: number;
  createdAt: number;
  tables: Array<{ table: string; rows: number }>;
  administrators: string[];
  filename: string;
  fileSha256: string;
  sourceFileSha256?: string;
};
const CHUNK = 512 * 1024;
const RETENTION_OPTIONS = Array.from({ length: 365 }, (_, index) => index + 1).map((value) => ({
  value: String(value),
  label: `${value} 份`,
}));
const FREQUENCY_OPTIONS = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
];
const CONTENT_LABELS: Record<string, string> = {
  app_roles: '角色与权限定义',
  app_users: '管理员账号',
  app_user_scopes: '账号授权范围',
  exam_data: '学校与考试基础设置',
  exam_records: '考试记录',
  exam_record_operations: '考试操作记录',
  exam_announcements: '考试公告',
  exam_announcement_images: '公告图片引用',
  exam_announcement_receipts: '公告送达回执',
  exam_announcement_templates: '公告模板',
  device_instances: '设备绑定',
  classisland_plugin_instances: '插件实例',
  app_time_control: '时间控制设置',
  app_diagnostic_settings: '诊断设置',
};
function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}
function formatDate(at: number) {
  return new Date(at).toLocaleString();
}
function targetState(configured: boolean, enabled: boolean, ready: boolean) {
  if (!configured) return { label: '未配置', tone: 'muted' };
  if (!ready) return { label: enabled ? '待配置密钥' : '已保存', tone: enabled ? 'warn' : 'muted' };
  return enabled ? { label: '已启用', tone: 'good' } : { label: '已关闭', tone: 'muted' };
}
function decodeBase64(text: string) {
  return Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
}
async function encodeBase64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
async function sha256(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function saveDownload(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
async function request(url: string, init?: RequestInit) {
  const response = await apiFetch(url, init, 60_000);
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) throw new Error(body.error || `请求失败 (${response.status})`);
  return body;
}
export default function BackupRestoreSection({ onRestored }: { onRestored: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [cronSecret, setCronSecret] = useState('');
  const [retention, setRetention] = useState(14);
  const [frequency, setFrequency] = useState<'daily' | 'weekly'>('daily');
  const [historyOffset, setHistoryOffset] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busyMessage, setBusyMessage] = useState('');
  const [githubRepository, setGithubRepository] = useState('');
  const [githubDirectory, setGithubDirectory] = useState('novora-backups');
  const [githubToken, setGithubToken] = useState('');
  const [githubConfigured, setGithubConfigured] = useState(false);
  const [githubEnabled, setGithubEnabled] = useState(false);
  const [githubBackups, setGithubBackups] = useState<RemoteGitHubBackup[]>([]);
  const [githubSelectedPath, setGithubSelectedPath] = useState('');
  const [emailRecipient, setEmailRecipient] = useState('');
  const [emailConfigured, setEmailConfigured] = useState(false);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [settingsModal, setSettingsModal] = useState<'automatic' | 'key' | 'github' | 'email' | 'restore' | null>(null);
  const recoveryKeyInput = useRef<HTMLInputElement>(null);
  const refresh = async (offset = 0) => {
    const next = await request(`/api/backups?offset=${offset}`);
    setStatus(next);
    setAutomatic(next.enabled);
    setRetention(next.retention);
    setFrequency(next.frequency === 'weekly' ? 'weekly' : 'daily');
    setHistoryOffset(offset);
    setGithubRepository(
      next.github?.owner && next.github.repository ? `${next.github.owner}/${next.github.repository}` : '',
    );
    setGithubDirectory(next.github?.directory ?? 'novora-backups');
    setGithubConfigured(next.github?.configured ?? false);
    setGithubEnabled(next.github?.enabled ?? false);
    setEmailRecipient(next.email?.recipient ?? '');
    setEmailConfigured(next.email?.configured ?? false);
    setEmailEnabled(next.email?.enabled ?? false);
  };
  useEffect(() => {
    refresh().catch((e) => notify('error', e instanceof Error ? e.message : '读取备份设置失败', '备份设置读取失败'));
  }, []);
  useEffect(() => {
    if (!settingsModal || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) setSettingsModal(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [settingsModal, busy]);
  const act = async (action: () => Promise<void>, reload = true, message = '正在处理，请稍候…') => {
    setBusy(true);
    setBusyMessage(message);
    try {
      await action();
      if (reload) await refresh();
      return true;
    } catch (e) {
      notify('error', e instanceof Error ? e.message : '操作失败', '备份操作失败');
      return false;
    } finally {
      setBusy(false);
      setBusyMessage('');
    }
  };
  const create = () =>
    act(
      async () => {
        if (status?.mode === 'vercel') {
          const generated = await request('/api/backups', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'create' }),
          });
          await downloadTransient(generated, '备份已生成并下载');
          return;
        }
        await request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'create' }),
        });
      },
      true,
      status?.mode === 'vercel' ? '正在生成、校验并下载备份…' : '正在创建并保存备份…',
    );
  const saveConfig = () =>
    act(async () => {
      await request('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'configure', enabled: automatic, retention, frequency }),
      });
    });
  const backupKeyAction = (action: 'key-generate' | 'key-export') =>
    act(
      async () => {
        const result = await request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        });
        saveDownload(result.filename, new Blob([result.content], { type: 'application/json' }));
        if (action === 'key-generate')
          notify('success', '备份密钥已就绪，请将恢复密钥文件保存在当前设备以外的安全位置。');
      },
      true,
      '正在准备恢复密钥文件…',
    );
  const importBackupKey = (file: File) =>
    act(async () => {
      await request('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'key-import', content: await file.text() }),
      });
      notify('success', '恢复密钥已导入，可以校验并恢复对应的加密备份。');
    });
  const saveGitHubConfig = () =>
    act(async () => {
      const [owner, repository, ...extra] = githubRepository.trim().split('/');
      if (!owner || !repository || extra.length) throw new Error('请按 owner/repository 填写 GitHub 仓库');
      await request('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'github-configure',
          owner,
          repository,
          directory: githubDirectory,
          token: githubToken,
          enabled: githubEnabled,
        }),
      });
      setGithubToken('');
      notify(
        'success',
        githubEnabled
          ? 'GitHub 配置已保存并通过私有仓库连接检查。'
          : 'GitHub 配置已保存，系统已自动确认备份分支并按需初始化空仓库。',
      );
    });
  const testGitHubConfig = () =>
    act(async () => {
      await request('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'github-test' }),
      });
      notify('success', 'GitHub 私有仓库连接正常，备份分支和仓库写入权限已确认。');
    }, false);
  const saveEmailConfig = () =>
    act(async () => {
      await request('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'email-configure', recipient: emailRecipient, enabled: emailEnabled }),
      });
      notify('success', emailEnabled ? '邮件备份配置已保存。' : '邮件备份配置已保存，自动投递已关闭。');
    });
  const testEmailConfig = () =>
    act(async () => {
      await request('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'email-test' }),
      });
      notify('success', '测试邮件已发送，请检查收件箱。');
    }, false);
  const refreshGitHubBackups = () =>
    act(async () => {
      const result = await request('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'github-list' }),
      });
      setGithubBackups(result.backups);
      setGithubSelectedPath(result.backups[0] ? githubBackupKey(result.backups[0]) : '');
    }, false);
  const importGitHubBackup = (backup: RemoteGitHubBackup) =>
    act(
      async () => {
        const imported = await request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'github-import', path: backup.path, commitSha: backup.commitSha }),
        });
        const info = await request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'preview', uploadId: imported.uploadId }),
        });
        if (info.fileSha256 !== imported.fileSha256) throw new Error('GitHub 备份 SHA-256 校验失败');
        setPreview({ ...info, uploadId: imported.uploadId, filename: backup.name, fileSha256: info.fileSha256 });
        setPassword('');
        setConfirm('');
      },
      true,
      '正在从 GitHub 下载并校验备份…',
    );
  const downloadContent = async (id: string, expectedSha?: string) => {
    const first = await request(`/api/backups?file=${encodeURIComponent(id)}&part=0`);
    const chunks = [decodeBase64(first.content)];
    for (let part = 1; part < first.total; part++) {
      const next = await request(`/api/backups?file=${encodeURIComponent(id)}&part=${part}`);
      chunks.push(decodeBase64(next.content));
    }
    const blob = new Blob(chunks, { type: 'application/octet-stream' });
    const fileSha256 = await sha256(blob);
    const expected = expectedSha || first.fileSha256;
    if (expected && fileSha256 !== expected) throw new Error('备份文件 SHA-256 校验失败，未下载文件');
    const filename = first.filename;
    saveDownload(filename, blob);
    saveDownload(
      `${filename}.sha256`,
      new Blob([`${fileSha256}  ${filename}\n`], { type: 'text/plain;charset=utf-8' }),
    );
    return { fileSha256, filename, checksum: first.checksum };
  };
  const downloadTransient = async (generated: { id: string; fileSha256: string; filename: string }, label: string) => {
    const downloaded = await downloadContent(generated.id, generated.fileSha256);
    await request('/api/backups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'downloadComplete', id: generated.id, fileSha256: downloaded.fileSha256 }),
    });
    notify('success', `${label}。SHA-256：${downloaded.fileSha256}`);
    return downloaded;
  };
  const download = (run: BackupRun) =>
    act(async () => {
      await downloadContent(run.id, run.file_sha256 || undefined);
    }, false);
  const remove = async (run: BackupRun) => {
    if (
      !(await confirmDialog({
        title: status?.mode === 'vercel' ? '删除备份记录' : '删除服务端备份',
        message:
          status?.mode === 'vercel'
            ? '删除后将清除云端保留的这条记录和 SHA-256 校验值。已下载到本机的文件不受影响。'
            : '删除后无法从服务端下载这份备份，已保存到本机的文件不受影响。',
        tone: 'danger',
        confirmLabel: '删除',
      }))
    )
      return;
    void act(async () => {
      await request(`/api/backups?id=${encodeURIComponent(run.id)}`, { method: 'DELETE' });
    });
  };
  const chooseFile = () => {
    setSettingsModal('restore');
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => document.getElementById('backup-file-input')?.click());
    }
  };
  const uploadFile = async (file: File, selectedFiles: File[] = [file]) =>
    act(
      async () => {
        setPreview(null);
        setPassword('');
        setConfirm('');
        const encryptedFile = selectedFiles.find((item) => item.name.toLowerCase().endsWith('.enc'));
        let checksumFile: File | undefined;
        if (encryptedFile) {
          checksumFile = selectedFiles.find((item) => item.name === `${encryptedFile.name}.sha256`);
          if (selectedFiles.length !== 2 || !checksumFile)
            throw new Error('请选择邮件中的 .novora-backup.enc 和对应的 .sha256 校验文件');
          file = encryptedFile;
        } else if (selectedFiles.length !== 1) {
          throw new Error('普通备份请选择单个 .novora-backup 文件');
        }
        if (!encryptedFile && !file.name.toLowerCase().endsWith('.novora-backup') && file.type !== 'application/json')
          throw new Error('请选择 .novora-backup 文件，或同时选择加密备份及其 .sha256 校验文件');
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        const total = Math.ceil(file.size / CHUNK);
        const maxBytes = status?.maxBytes ?? 20 * 1024 * 1024;
        if (!total || file.size > maxBytes) throw new Error(`文件为空或超过 ${formatSize(maxBytes)}`);
        const localFileSha256 = await sha256(file);
        const checksumText = checksumFile ? await checksumFile.text() : '';
        for (let part = 0; part < total; part++) {
          const content = await encodeBase64(file.slice(part * CHUNK, (part + 1) * CHUNK));
          await request('/api/backups', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'upload', id, part, total, content }),
          });
        }
        const info = await request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            encryptedFile
              ? { action: 'preview-encrypted', uploadId: id, filename: file.name, checksumFile: checksumText }
              : { action: 'preview', uploadId: id },
          ),
        });
        const verifiedSha256 = encryptedFile ? info.sourceFileSha256 : info.fileSha256;
        if (verifiedSha256 !== localFileSha256) throw new Error('上传文件 SHA-256 与原文件不一致');
        setPreview({ ...info, uploadId: id, filename: file.name });
      },
      true,
      '正在上传并校验备份文件…',
    );
  const restore = async () => {
    if (!preview || confirm !== 'RESTORE' || !password) return;
    if (
      !(await confirmDialog({
        title: '确认恢复备份',
        message:
          '恢复会替换当前学校数据和账号，并让所有会话重新登录。Vercel 会先生成并下载一份恢复前保护备份及其 SHA-256 校验文件，然后才开始恢复。',
        tone: 'danger',
        confirmLabel: '继续恢复',
      }))
    )
      return;
    void act(
      async () => {
        let protection: { id: string; checksum: string; fileSha256: string } | undefined;
        if (status?.mode === 'vercel') {
          const generated = await request('/api/backups', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'protect' }),
          });
          const downloaded = await downloadTransient(generated, '恢复前保护备份已校验并下载');
          protection = { id: generated.id, checksum: generated.checksum, fileSha256: downloaded.fileSha256 };
        }
        await request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'restore',
            uploadId: preview.uploadId,
            checksum: preview.checksum,
            fileSha256: preview.fileSha256,
            protectionId: protection?.id,
            protectionChecksum: protection?.checksum,
            protectionFileSha256: protection?.fileSha256,
            password,
            confirm,
          }),
        });
        setPreview(null);
        setPassword('');
        setConfirm('');
        clearPendingExamSync();
        clearAuthSession();
        await infoDialog({
          title: '恢复完成',
          message:
            status?.mode === 'vercel'
              ? '数据已恢复。恢复前保护备份及 SHA-256 校验文件已下载到本机；请使用备份中的账号重新登录。'
              : '数据已恢复，恢复前保护备份已保存，可在上方备份列表下载。请使用备份中的账号重新登录。',
          confirmLabel: '知道了',
        });
        onRestored();
      },
      false,
      '正在恢复数据，请勿关闭页面…',
    );
  };
  const webBackupEnabled = status?.mode === 'local' || status?.mode === 'vercel';
  const githubState = targetState(
    status?.github?.configured ?? false,
    githubEnabled,
    status?.github?.encryptionReady ?? false,
  );
  const emailState = targetState(
    status?.email?.configured ?? false,
    emailEnabled,
    status?.email?.encryptionReady ?? false,
  );
  const scheduleLabel = status?.schedulerReady
    ? status.mode === 'vercel'
      ? 'Vercel Cron 已就绪'
      : 'Linux worker 已就绪'
    : status?.mode === 'vercel'
      ? '仅手动投递；未配置 Cron'
      : '仅手动投递；worker 未就绪';
  const latestSuccess = status?.runs.find((run) => run.status === 'success');
  const automaticLabel = automatic ? `${frequency === 'weekly' ? '每周' : '每天'} · 保留 ${retention} 份` : '未开启';
  return (
    <section className="set-card set-backup">
      <div className="set-card__head">
        <h2 className="set-card__title">
          <Shield size={18} />
          全量备份与恢复
        </h2>
      </div>
      <div className="set-backup__hero">
        <div className="set-backup__hero-copy">
          <p className="set-card__lead">全量备份学校数据、考试、公告、设备绑定与账号；不包含部署密钥和运行队列。</p>
          <p className="set-note">
            {status?.mode === 'vercel'
              ? 'Vercel：生成后立即下载，同时可投递到 GitHub 或邮件；历史记录仅保留记录与签名，不提供再次下载。'
              : status?.mode === 'local'
                ? `Linux：保存到本地持久目录，同时可投递到 GitHub 或邮件；当前上限 ${formatSize(status.maxBytes)}。`
                : status?.mode === 'windows'
                  ? 'Windows：备份和恢复请打开控制中心，使用 PostgreSQL .dump。'
                  : '请先配置备份存储。'}
          </p>
        </div>
        <div className="set-backup__mode-badge">
          {status?.mode === 'vercel' ? (
            <Cloud size={16} />
          ) : status?.mode === 'local' ? (
            <HardDrive size={16} />
          ) : (
            <Shield size={16} />
          )}
          <span>
            {status?.mode === 'vercel'
              ? 'Vercel'
              : status?.mode === 'local'
                ? 'Linux 自部署'
                : status?.mode === 'windows'
                  ? 'Windows 控制中心'
                  : '未配置'}
          </span>
        </div>
      </div>
      {webBackupEnabled && (
        <div className="set-backup__compact-grid">
          <div className="set-backup__compact-summary">
            <div className="set-backup__section-heading">
              <div>
                <h3>最近一次备份</h3>
                <p>
                  {latestSuccess
                    ? `${formatDate(Number(latestSuccess.created_at))} · ${formatSize(Number(latestSuccess.size_bytes))}`
                    : '还没有成功备份'}
                </p>
              </div>
              <span className={`set-backup__status is-${latestSuccess ? 'good' : 'muted'}`}>
                {latestSuccess ? <CheckCircle2 size={13} /> : null}
                {latestSuccess ? '备份成功' : '暂无记录'}
              </span>
            </div>
            {latestSuccess && (
              <p className="set-backup__compact-delivery">
                {latestSuccess.github_status === 'success'
                  ? 'GitHub 已投递'
                  : latestSuccess.github_status === 'failed'
                    ? 'GitHub 投递失败'
                    : ''}
                {latestSuccess.email_status === 'success'
                  ? ' · 邮件已发送'
                  : latestSuccess.email_status === 'failed'
                    ? ' · 邮件发送失败'
                    : ''}
              </p>
            )}
          </div>
          <div className="set-backup__compact-actions">
            <div className="set-backup__section-heading">
              <div>
                <h3>快速操作</h3>
                <p>创建、恢复或刷新备份记录</p>
              </div>
            </div>
            <div className="set-inline-actions">
              <button
                className="set-btn set-btn--primary"
                disabled={busy || !status || status.busy}
                onClick={() => void create()}
              >
                <Play size={15} />
                {status?.mode === 'vercel' ? '生成并下载' : '立即备份'}
              </button>
              <button className="set-btn" disabled={busy} onClick={() => void act(async () => {})}>
                <RefreshCw size={15} />
                刷新
              </button>
              <button
                className="set-btn"
                disabled={busy || !status || status.mode === 'windows' || status.mode === 'unconfigured'}
                onClick={chooseFile}
              >
                <Upload size={15} />
                恢复文件
              </button>
            </div>
            {busy && (
              <p className="set-note set-backup__compact-busy" role="status" aria-live="polite">
                {busyMessage}
              </p>
            )}
          </div>
        </div>
      )}
      {webBackupEnabled && (
        <div className="set-backup__settings-grid" aria-label="备份设置">
          <div className="set-backup__setting-card">
            <Clock3 size={17} />
            <div>
              <strong>自动备份</strong>
              <span>{automaticLabel}</span>
            </div>
            <button className="set-btn" disabled={busy} onClick={() => setSettingsModal('automatic')}>
              设置
            </button>
          </div>
          <div className="set-backup__setting-card">
            <KeyRound size={17} />
            <div>
              <strong>加密密钥</strong>
              <span>{status?.backupKey?.ready ? '已就绪' : '尚未初始化'}</span>
            </div>
            <button className="set-btn" disabled={busy} onClick={() => setSettingsModal('key')}>
              设置
            </button>
          </div>
          <div className="set-backup__setting-card">
            <Github size={17} />
            <div>
              <strong>GitHub 仓库</strong>
              <span>{githubState.label}</span>
            </div>
            <button className="set-btn" disabled={busy} onClick={() => setSettingsModal('github')}>
              设置
            </button>
          </div>
          <div className="set-backup__setting-card">
            <Mail size={17} />
            <div>
              <strong>邮件附件</strong>
              <span>{emailState.label}</span>
            </div>
            <button className="set-btn" disabled={busy} onClick={() => setSettingsModal('email')}>
              设置
            </button>
          </div>
        </div>
      )}
      {(status?.mode === 'local' || status?.mode === 'vercel') && (
        <div hidden className="set-backup__target set-backup__schedule">
          <div className="set-backup__target-head">
            <div className="set-backup__target-title">
              <span className="set-backup__target-icon">
                <Clock3 size={17} />
              </span>
              <div>
                <h3 className="set-card__title">自动备份计划</h3>
                <p className="set-backup__target-kicker">
                  {status.mode === 'vercel'
                    ? 'Vercel 按每日 Cron 检查，并按所选频率生成到已启用的 GitHub 或邮件目标'
                    : 'Linux worker 按所选频率创建备份并保存到本地'}
                </p>
              </div>
            </div>
            <span className={`set-backup__status is-${status.schedulerReady ? 'good' : 'warn'}`}>
              {status.schedulerReady ? '已就绪' : status.mode === 'vercel' ? '需配置 Cron' : '需配置 worker'}
            </span>
          </div>
          <div className="set-row set-backup__settings-row">
            <label className="set-label" htmlFor="backup-automatic">
              自动备份
            </label>
            <Switch
              id="backup-automatic"
              ariaLabel="自动备份"
              checked={automatic}
              disabled={!status || busy || (!status.schedulerReady && !automatic)}
              onChange={setAutomatic}
            />
            <span className="set-note">
              {status.schedulerReady
                ? status.mode === 'vercel'
                  ? '需要至少一个已启用的 GitHub 或邮件目标'
                  : '保存到 Linux 本地备份目录'
                : status.mode === 'vercel'
                  ? '需配置 CRON_SECRET 与 Vercel Cron'
                  : '需配置持久存储和任务运行器'}
            </span>
          </div>
          <div className="set-row set-backup__settings-row">
            <span className="set-label">自动备份频率</span>
            <InlineSelect
              className="set-input set-backup__retention"
              value={frequency}
              disabled={busy}
              ariaLabel="自动备份频率"
              onChange={(value) => setFrequency(value === 'weekly' ? 'weekly' : 'daily')}
              options={FREQUENCY_OPTIONS}
            />
            <span className="set-note">{frequency === 'weekly' ? '每周按上海时间周一创建' : '每天创建一份'}</span>
            {status.mode === 'vercel' && (
              <button
                className="set-btn"
                disabled={busy || (automatic && !status.schedulerReady)}
                onClick={() => void saveConfig()}
              >
                保存
              </button>
            )}
          </div>
          {status.mode === 'local' && (
            <div className="set-row set-backup__settings-row">
              <span className="set-label">保留份数</span>
              <InlineSelect
                className="set-input set-backup__retention"
                value={String(retention)}
                disabled={busy}
                ariaLabel="自动备份保留份数"
                onChange={(value) => setRetention(Number(value))}
                options={RETENTION_OPTIONS}
              />
              <button
                className="set-btn"
                disabled={busy || (automatic && !status.schedulerReady)}
                onClick={() => void saveConfig()}
              >
                保存
              </button>
            </div>
          )}
        </div>
      )}
      {webBackupEnabled && (
        <div hidden className="set-backup__overview" aria-label="备份工作方式">
          <div className="set-backup__overview-item">
            <span className="set-backup__overview-icon">
              <HardDrive size={15} />
            </span>
            <span>
              <strong>{status?.mode === 'vercel' ? '即时生成' : '本地保存'}</strong>
              <small>{status?.mode === 'vercel' ? '下载后不留文件' : '可随时下载历史文件'}</small>
            </span>
          </div>
          <div className="set-backup__overview-item">
            <span className="set-backup__overview-icon">
              <LockKeyhole size={15} />
            </span>
            <span>
              <strong>恢复前校验</strong>
              <small>校验、解密、预览后再覆盖</small>
            </span>
          </div>
          <div className="set-backup__overview-item">
            <span className="set-backup__overview-icon">
              <Clock3 size={15} />
            </span>
            <span>
              <strong>{scheduleLabel}</strong>
              <small>{status?.mode === 'vercel' ? '配置 CRON_SECRET 后自动运行' : '配置 worker 后自动运行'}</small>
            </span>
          </div>
        </div>
      )}
      {(status?.mode === 'local' || status?.mode === 'vercel') && (
        <div hidden className="set-backup__target set-backup__actions">
          <div className="set-backup__section-heading">
            <div>
              <h3>创建备份</h3>
              <p>{status.mode === 'vercel' ? '生成后立即下载一份全量备份。' : '立即创建并保存一份全量备份。'}</p>
            </div>
          </div>
          <div className="set-row set-backup__settings-row">
            <button
              className="set-btn set-btn--primary"
              disabled={busy || !status || status.busy}
              onClick={() => void create()}
            >
              <Play size={15} />
              {status.mode === 'vercel' ? '生成并下载备份' : '立即备份'}
            </button>
            <button className="set-btn" disabled={busy} onClick={() => void act(async () => {})}>
              <RefreshCw size={15} />
              刷新记录
            </button>
          </div>
        </div>
      )}
      {webBackupEnabled && (
        <div hidden className="set-backup__section-heading">
          <div>
            <h3>异地备份</h3>
            <p>先准备加密密钥，再按需启用 GitHub 或邮件投递。</p>
          </div>
        </div>
      )}
      {(status?.mode === 'local' || status?.mode === 'vercel') && (
        <details hidden className="set-backup__target" open={!status.backupKey?.ready}>
          <summary className="set-backup__target-head">
            <span className="set-backup__target-title">
              <span className="set-backup__target-icon">
                <KeyRound size={17} />
              </span>
              <span>
                <strong className="set-card__title">备份加密密钥</strong>
                <small className="set-backup__target-kicker">用于 GitHub 和邮件备份，恢复前需校验并解密</small>
              </span>
            </span>
            <span className={`set-backup__status is-${status.backupKey?.ready ? 'good' : 'warn'}`}>
              {status.backupKey?.ready ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
              {status.backupKey?.source === 'environment'
                ? '由部署配置管理'
                : status.backupKey?.ready
                  ? '密钥已就绪'
                  : '尚未初始化'}
            </span>
            <ChevronDown className="set-backup__disclosure-icon" size={16} aria-hidden="true" />
          </summary>
          <p className="set-note">
            {status.backupKey?.source === 'environment'
              ? '当前部署继续使用已有 BACKUP_ENCRYPTION_KEY，不会自动换钥。请保管好该密钥；下载恢复文件可把当前密钥带到新部署。'
              : status.backupKey?.source === 'recovery'
                ? '服务端无法读取已保存的密钥。请导入原先下载的恢复密钥文件，校验通过后即可继续使用。'
                : '首次生成后会下载恢复密钥文件。请保存在服务器和数据库之外；更换部署或数据库丢失时，需要在新部署导入它才能恢复 GitHub 或邮件备份。丢失密钥且原部署不可用时，加密备份将无法解密。'}
          </p>
          <div className="set-row set-backup__settings-row">
            {status.backupKey?.source === 'missing' ? (
              <button className="set-btn" disabled={busy} onClick={() => void backupKeyAction('key-generate')}>
                生成并下载恢复密钥
              </button>
            ) : status.backupKey?.source !== 'recovery' ? (
              <button className="set-btn" disabled={busy} onClick={() => void backupKeyAction('key-export')}>
                下载全部恢复密钥
              </button>
            ) : null}
            <button className="set-btn" disabled={busy} onClick={() => recoveryKeyInput.current?.click()}>
              导入恢复密钥
            </button>
            <input
              ref={recoveryKeyInput}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void importBackupKey(file);
              }}
            />
          </div>
        </details>
      )}
      {webBackupEnabled && (
        <details hidden className="set-backup__target" open={!!status?.backupKey?.ready && !githubConfigured}>
          <summary className="set-backup__target-head">
            <span className="set-backup__target-title">
              <span className="set-backup__target-icon">
                <Github size={17} />
              </span>
              <span>
                <strong className="set-card__title">GitHub 仓库</strong>
                <small className="set-backup__target-kicker">加密后提交到私有仓库，可从提交历史恢复</small>
              </span>
            </span>
            <span className={`set-backup__status is-${githubState.tone}`}>
              {githubState.tone === 'good' ? (
                <CheckCircle2 size={13} />
              ) : githubState.tone === 'warn' ? (
                <AlertTriangle size={13} />
              ) : null}
              {githubState.label}
            </span>
            <ChevronDown className="set-backup__disclosure-icon" size={16} aria-hidden="true" />
          </summary>
          <p className="set-note">
            备份文件包含学校数据与管理员密码哈希，请使用私有仓库；令牌只需要此仓库的 Contents 读写权限。
            首次配置时系统自动使用仓库默认分支并初始化空仓库；已有配置继续使用原分支。
            {githubConfigured ? ' 已保存访问令牌，留空即可保留。' : ''}
          </p>
          {!status?.github?.encryptionReady && (
            <p className="set-note set-backup__warning">
              启用前请先在上方生成或导入恢复密钥；没有对应密钥无法解密 GitHub 备份。
            </p>
          )}
          {!status?.schedulerReady && (
            <p className="set-note set-backup__hint">
              <Info size={14} /> 当前仍可用于手动备份投递；
              {status?.mode === 'vercel'
                ? '配置 CRON_SECRET 后才会每日自动备份。'
                : '启动 backup worker 后才会每日自动备份。'}
            </p>
          )}
          <div className="set-row set-backup__settings-row">
            <label className="set-label" htmlFor="backup-github-repository">
              仓库
            </label>
            <input
              id="backup-github-repository"
              className="set-input"
              value={githubRepository}
              placeholder="owner/repository"
              disabled={busy}
              onChange={(event) => setGithubRepository(event.target.value)}
            />
          </div>
          <div className="set-row set-backup__settings-row">
            <label className="set-label" htmlFor="backup-github-directory">
              目录
            </label>
            <input
              id="backup-github-directory"
              className="set-input"
              value={githubDirectory}
              disabled={busy}
              onChange={(event) => setGithubDirectory(event.target.value)}
            />
          </div>
          <div className="set-row set-backup__settings-row">
            <label className="set-label" htmlFor="backup-github-token">
              Fine-grained token
            </label>
            <input
              id="backup-github-token"
              className="set-input"
              type="password"
              autoComplete="new-password"
              value={githubToken}
              placeholder={githubConfigured ? '已保存；输入新令牌可替换' : '仅对此私有仓库授予 Contents 读写权限'}
              disabled={busy}
              onChange={(event) => setGithubToken(event.target.value)}
            />
          </div>
          <div className="set-row set-backup__settings-row">
            <label className="set-label" htmlFor="backup-github-enabled">
              自动投递到 GitHub
            </label>
            <Switch
              id="backup-github-enabled"
              ariaLabel="自动备份至 GitHub"
              checked={githubEnabled}
              disabled={busy || (!status?.github?.encryptionReady && !githubEnabled)}
              onChange={setGithubEnabled}
            />
          </div>
          <div className="set-row set-backup__settings-row">
            <button
              className="set-btn"
              disabled={busy || (!githubConfigured && !githubToken.trim())}
              onClick={() => void saveGitHubConfig()}
            >
              保存 GitHub 配置
            </button>
            <button className="set-btn" disabled={busy || !githubConfigured} onClick={() => void testGitHubConfig()}>
              测试连接
            </button>
          </div>
          <div className="set-row set-backup__settings-row">
            <button
              className="set-btn"
              disabled={busy || !githubConfigured}
              onClick={() => void refreshGitHubBackups()}
            >
              刷新 GitHub 备份
            </button>
          </div>
          {githubBackups.length > 0 && (
            <div className="set-row set-backup__settings-row">
              <span className="set-label">选择一份 GitHub 备份</span>
              <InlineSelect
                className="set-input"
                value={githubSelectedPath}
                options={githubBackups.map((backup) => ({
                  value: githubBackupKey(backup),
                  label: `${Number.isNaN(Date.parse(backup.createdAt)) ? backup.name : formatDate(Date.parse(backup.createdAt))} · ${backup.name}`,
                }))}
                ariaLabel="GitHub 备份历史"
                disabled={busy}
                onChange={setGithubSelectedPath}
              />
              <button
                className="set-btn"
                disabled={busy || !githubSelectedPath}
                onClick={() => {
                  const selected = githubBackups.find((backup) => githubBackupKey(backup) === githubSelectedPath);
                  if (selected) void importGitHubBackup(selected);
                }}
              >
                校验并预览
              </button>
            </div>
          )}
        </details>
      )}
      {(status?.mode === 'local' || status?.mode === 'vercel') && (
        <details
          hidden
          className="set-backup__target"
          open={!!status?.backupKey?.ready && githubConfigured && !emailConfigured}
        >
          <summary className="set-backup__target-head">
            <span className="set-backup__target-title">
              <span className="set-backup__target-icon">
                <Mail size={17} />
              </span>
              <span>
                <strong className="set-card__title">邮件附件</strong>
                <small className="set-backup__target-kicker">发送加密附件和校验文件，适合异地留存</small>
              </span>
            </span>
            <span className={`set-backup__status is-${emailState.tone}`}>
              {emailState.tone === 'good' ? (
                <CheckCircle2 size={13} />
              ) : emailState.tone === 'warn' ? (
                <AlertTriangle size={13} />
              ) : null}
              {emailState.label}
            </span>
            <ChevronDown className="set-backup__disclosure-icon" size={16} aria-hidden="true" />
          </summary>
          <p className="set-note">
            启用后，手动和每日自动备份都会发送 AES-256-GCM 加密附件及 .sha256
            校验文件；恢复时需同时选择这两个文件。附件上限为 12 MiB，邮件服务使用系统 SMTP 配置。
            {emailConfigured ? ' 已保存收件邮箱。' : ''}
          </p>
          {(!status?.email?.encryptionReady || !status?.schedulerReady) && (
            <p className="set-note set-backup__warning">
              {!status?.email?.encryptionReady
                ? '启用前请先在上方生成或导入恢复密钥；没有对应密钥无法解密邮件附件。'
                : `当前仍可手动发送；${status?.mode === 'vercel' ? '配置 CRON_SECRET 后才会每日自动备份。' : '启动 backup worker 后才会每日自动备份。'}`}
            </p>
          )}
          <div className="set-row set-backup__settings-row">
            <label className="set-label" htmlFor="backup-email-recipient">
              收件邮箱
            </label>
            <input
              id="backup-email-recipient"
              className="set-input"
              type="email"
              autoComplete="email"
              value={emailRecipient}
              placeholder="backup@example.com"
              disabled={busy}
              onChange={(event) => setEmailRecipient(event.target.value)}
            />
          </div>
          <div className="set-row set-backup__settings-row">
            <label className="set-label" htmlFor="backup-email-enabled">
              自动发送备份邮件
            </label>
            <Switch
              id="backup-email-enabled"
              ariaLabel="自动发送备份邮件"
              checked={emailEnabled}
              disabled={busy || (!status?.email?.encryptionReady && !emailEnabled)}
              onChange={setEmailEnabled}
            />
          </div>
          <div className="set-row set-backup__settings-row">
            <button className="set-btn" disabled={busy} onClick={() => void saveEmailConfig()}>
              保存邮件配置
            </button>
            <button className="set-btn" disabled={busy || !emailConfigured} onClick={() => void testEmailConfig()}>
              发送测试邮件
            </button>
          </div>
        </details>
      )}
      {settingsModal && (
        <div
          className="set-backup-modal-overlay"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget && !busy) setSettingsModal(null);
          }}
        >
          {settingsModal === 'automatic' && (
            <div
              className="set-backup-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="backup-automatic-modal-title"
            >
              <div className="set-backup-modal__head">
                <div>
                  <h3 id="backup-automatic-modal-title">自动备份设置</h3>
                  <p>设置后台自动创建备份的频率与保留数量。</p>
                </div>
                <button
                  className="set-backup-modal__close"
                  aria-label="关闭自动备份设置"
                  onClick={() => setSettingsModal(null)}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="set-backup-modal__body">
                <div className="set-row">
                  <span className="set-label">自动备份</span>
                  <Switch
                    id="backup-modal-automatic"
                    ariaLabel="自动备份"
                    checked={automatic}
                    disabled={busy || (!status?.schedulerReady && !automatic)}
                    onChange={setAutomatic}
                  />
                  <span className="set-note">
                    {status?.schedulerReady
                      ? '按计划保存到备份目录'
                      : status?.mode === 'vercel'
                        ? '需配置 CRON_SECRET 与 Vercel Cron'
                        : '需配置持久存储和任务运行器'}
                  </span>
                </div>
                {status?.mode === 'vercel' && (
                  <div className="set-fieldset">
                    <div className="set-row">
                      <span className="set-label">定时任务密钥</span>
                      <div className="set-inline-actions">
                        <button
                          className="set-btn"
                          disabled={busy || Boolean(cronSecret)}
                          onClick={() => {
                            const bytes = crypto.getRandomValues(new Uint8Array(32));
                            setCronSecret(Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''));
                          }}
                        >
                          生成密钥
                        </button>
                        <button
                          className="set-btn"
                          disabled={busy || !cronSecret}
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(cronSecret);
                              notify('success', '密钥已复制');
                            } catch {
                              notify('error', '复制失败，请选中密钥手动复制');
                            }
                          }}
                        >
                          复制密钥
                        </button>
                      </div>
                    </div>
                    {cronSecret && (
                      <input className="set-input" aria-label="生成的 CRON_SECRET" value={cronSecret} readOnly />
                    )}
                    <p className="set-note">
                      {status.schedulerReady
                        ? '已检测到 CRON_SECRET，无需替换现有密钥。'
                        : '点击生成密钥并复制，无需自行填写。'}
                      在 Vercel 项目的 Settings → Environment Variables 中，将密钥保存为
                      CRON_SECRET（Production），然后重新部署并刷新此页。
                    </p>
                    <p className="set-note">
                      项目已配置 Vercel Cron：/api/platform-usage-worker，每天 UTC 01:00（北京时间 09:00）检查备份计划。
                      生成的密钥仅保留在当前页面，不会自动修改 Vercel 配置，也不是备份恢复密钥。
                    </p>
                  </div>
                )}
                <div className="set-row">
                  <span className="set-label">备份频率</span>
                  <InlineSelect
                    className="set-input"
                    value={frequency}
                    disabled={busy}
                    ariaLabel="自动备份频率"
                    onChange={(value) => setFrequency(value === 'weekly' ? 'weekly' : 'daily')}
                    options={FREQUENCY_OPTIONS}
                  />
                </div>
                {status?.mode === 'local' && (
                  <div className="set-row">
                    <span className="set-label">保留份数</span>
                    <InlineSelect
                      className="set-input"
                      value={String(retention)}
                      disabled={busy}
                      ariaLabel="自动备份保留份数"
                      onChange={(value) => setRetention(Number(value))}
                      options={RETENTION_OPTIONS}
                    />
                  </div>
                )}
                <p className="set-note set-backup-modal__status">
                  <Clock3 size={14} /> {scheduleLabel}
                </p>
              </div>
              <div className="set-backup-modal__actions">
                <button className="set-btn" disabled={busy} onClick={() => setSettingsModal(null)}>
                  取消
                </button>
                <button
                  className="set-btn set-btn--primary"
                  disabled={busy || (automatic && !status?.schedulerReady)}
                  onClick={() => void saveConfig().then((saved) => saved && setSettingsModal(null))}
                >
                  保存设置
                </button>
              </div>
            </div>
          )}
          {settingsModal === 'key' && (
            <div className="set-backup-modal" role="dialog" aria-modal="true" aria-labelledby="backup-key-modal-title">
              <div className="set-backup-modal__head">
                <div>
                  <h3 id="backup-key-modal-title">备份加密密钥</h3>
                  <p>用于 GitHub 和邮件备份，恢复时需要对应密钥。</p>
                </div>
                <button
                  className="set-backup-modal__close"
                  aria-label="关闭备份加密密钥设置"
                  onClick={() => setSettingsModal(null)}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="set-backup-modal__body">
                <p className="set-note">
                  当前状态：<strong>{status?.backupKey?.ready ? '密钥已就绪' : '尚未初始化'}</strong>
                </p>
                <p className="set-note">请将恢复密钥保存在服务器和数据库之外的安全位置。</p>
              </div>
              <div className="set-backup-modal__actions">
                {status?.backupKey?.source === 'missing' ? (
                  <button className="set-btn" disabled={busy} onClick={() => void backupKeyAction('key-generate')}>
                    生成并下载恢复密钥
                  </button>
                ) : status?.backupKey?.source !== 'recovery' ? (
                  <button className="set-btn" disabled={busy} onClick={() => void backupKeyAction('key-export')}>
                    下载恢复密钥
                  </button>
                ) : null}
                <button className="set-btn" disabled={busy} onClick={() => recoveryKeyInput.current?.click()}>
                  导入恢复密钥
                </button>
                <button className="set-btn" onClick={() => setSettingsModal(null)}>
                  关闭
                </button>
              </div>
            </div>
          )}
          {settingsModal === 'github' && (
            <div
              className="set-backup-modal set-backup-modal--wide"
              role="dialog"
              aria-modal="true"
              aria-labelledby="backup-github-modal-title"
            >
              <div className="set-backup-modal__head">
                <div>
                  <h3 id="backup-github-modal-title">GitHub 仓库设置</h3>
                  <p>加密后提交到私有仓库，可从提交历史恢复。</p>
                </div>
                <button
                  className="set-backup-modal__close"
                  aria-label="关闭 GitHub 仓库设置"
                  onClick={() => setSettingsModal(null)}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="set-backup-modal__body">
                <div className="set-row">
                  <label className="set-label" htmlFor="backup-modal-github-repository">
                    仓库
                  </label>
                  <input
                    id="backup-modal-github-repository"
                    className="set-input"
                    value={githubRepository}
                    placeholder="owner/repository"
                    disabled={busy}
                    onChange={(event) => setGithubRepository(event.target.value)}
                  />
                </div>
                <div className="set-row">
                  <label className="set-label" htmlFor="backup-modal-github-directory">
                    目录
                  </label>
                  <input
                    id="backup-modal-github-directory"
                    className="set-input"
                    value={githubDirectory}
                    disabled={busy}
                    onChange={(event) => setGithubDirectory(event.target.value)}
                  />
                </div>
                <div className="set-row">
                  <label className="set-label" htmlFor="backup-modal-github-token">
                    Fine-grained token
                  </label>
                  <input
                    id="backup-modal-github-token"
                    className="set-input"
                    type="password"
                    autoComplete="new-password"
                    value={githubToken}
                    placeholder={githubConfigured ? '已保存；输入新令牌可替换' : '仅授予 Contents 读写权限'}
                    disabled={busy}
                    onChange={(event) => setGithubToken(event.target.value)}
                  />
                </div>
                <div className="set-row">
                  <span className="set-label">自动投递到 GitHub</span>
                  <Switch
                    id="backup-modal-github-enabled"
                    ariaLabel="自动投递到 GitHub"
                    checked={githubEnabled}
                    disabled={busy || (!status?.github?.encryptionReady && !githubEnabled)}
                    onChange={setGithubEnabled}
                  />
                </div>
                {!status?.github?.encryptionReady && (
                  <p className="set-note set-backup__warning">启用前请先生成或导入恢复密钥。</p>
                )}
                {githubBackups.length > 0 && (
                  <div className="set-row set-backup__github-history-row">
                    <span className="set-label">历史备份</span>
                    <InlineSelect
                      className="set-input set-backup__github-history"
                      value={githubSelectedPath}
                      options={githubBackups.map((backup) => ({
                        value: githubBackupKey(backup),
                        label: `${Number.isNaN(Date.parse(backup.createdAt)) ? backup.name : formatDate(Date.parse(backup.createdAt))} · ${backup.name}`,
                      }))}
                      ariaLabel="GitHub 备份历史"
                      disabled={busy}
                      onChange={setGithubSelectedPath}
                    />
                    <button
                      className="set-btn"
                      disabled={busy || !githubSelectedPath}
                      onClick={() => {
                        const selected = githubBackups.find((backup) => githubBackupKey(backup) === githubSelectedPath);
                        if (selected) void importGitHubBackup(selected);
                      }}
                    >
                      校验并预览
                    </button>
                  </div>
                )}
              </div>
              <div className="set-backup-modal__actions">
                <button
                  className="set-btn"
                  disabled={busy || !githubConfigured}
                  onClick={() => void testGitHubConfig()}
                >
                  测试连接
                </button>
                <button
                  className="set-btn"
                  disabled={busy || !githubConfigured}
                  onClick={() => void refreshGitHubBackups()}
                >
                  刷新历史
                </button>
                <button className="set-btn" onClick={() => setSettingsModal(null)}>
                  取消
                </button>
                <button
                  className="set-btn set-btn--primary"
                  disabled={busy || (!githubConfigured && !githubToken.trim())}
                  onClick={() => void saveGitHubConfig().then((saved) => saved && setSettingsModal(null))}
                >
                  保存设置
                </button>
              </div>
            </div>
          )}
          {settingsModal === 'email' && (
            <div
              className="set-backup-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="backup-email-modal-title"
            >
              <div className="set-backup-modal__head">
                <div>
                  <h3 id="backup-email-modal-title">邮件附件设置</h3>
                  <p>发送加密附件和校验文件，适合异地留存。</p>
                </div>
                <button
                  className="set-backup-modal__close"
                  aria-label="关闭邮件附件设置"
                  onClick={() => setSettingsModal(null)}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="set-backup-modal__body">
                <div className="set-row">
                  <label className="set-label" htmlFor="backup-modal-email-recipient">
                    收件邮箱
                  </label>
                  <input
                    id="backup-modal-email-recipient"
                    className="set-input"
                    type="email"
                    autoComplete="email"
                    value={emailRecipient}
                    placeholder="backup@example.com"
                    disabled={busy}
                    onChange={(event) => setEmailRecipient(event.target.value)}
                  />
                </div>
                <div className="set-row">
                  <span className="set-label">自动发送备份邮件</span>
                  <Switch
                    id="backup-modal-email-enabled"
                    ariaLabel="自动发送备份邮件"
                    checked={emailEnabled}
                    disabled={busy || (!status?.email?.encryptionReady && !emailEnabled)}
                    onChange={setEmailEnabled}
                  />
                </div>
                {!status?.email?.encryptionReady && (
                  <p className="set-note set-backup__warning">启用前请先生成或导入恢复密钥。</p>
                )}
              </div>
              <div className="set-backup-modal__actions">
                <button className="set-btn" disabled={busy || !emailConfigured} onClick={() => void testEmailConfig()}>
                  发送测试邮件
                </button>
                <button className="set-btn" onClick={() => setSettingsModal(null)}>
                  取消
                </button>
                <button
                  className="set-btn set-btn--primary"
                  disabled={busy}
                  onClick={() => void saveEmailConfig().then((saved) => saved && setSettingsModal(null))}
                >
                  保存设置
                </button>
              </div>
            </div>
          )}
          {settingsModal === 'restore' && (
            <div
              className="set-backup-modal set-backup-modal--wide set-backup-restore-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="backup-restore-modal-title"
            >
              <div className="set-backup-modal__head">
                <div>
                  <h3 id="backup-restore-modal-title">从备份恢复</h3>
                  <p>先校验并预览内容，确认后才会替换当前学校数据。</p>
                </div>
                <button
                  className="set-backup-modal__close"
                  aria-label="关闭恢复备份"
                  onClick={() => {
                    if (!busy) setSettingsModal(null);
                  }}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="set-backup-modal__body set-backup-restore-modal__body">
                <input
                  id="backup-file-input"
                  type="file"
                  accept=".novora-backup,.enc,.sha256,application/json"
                  multiple
                  hidden
                  disabled={busy}
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.currentTarget.value = '';
                    if (files.length) void uploadFile(files[0], files);
                  }}
                />
                <div className="set-backup-restore-modal__choose">
                  <button
                    className="set-btn set-btn--primary"
                    disabled={busy || !status || status.mode === 'windows' || status.mode === 'unconfigured'}
                    onClick={chooseFile}
                  >
                    <Upload size={15} />
                    选择备份文件
                  </button>
                  <span className="set-note">支持 .novora-backup；邮件备份需同时选择 .enc 和对应的 .sha256。</span>
                </div>
                {preview && (
                  <div className="set-backup__preview">
                    <h3 className="set-card__title">检查备份内容</h3>
                    <p className="set-note">文件：{preview.filename}</p>
                    <p className="set-note">
                      创建于 {formatDate(preview.createdAt)} · {formatSize(preview.bytes)} · SHA-256{' '}
                      {preview.checksum.slice(0, 16)}…
                    </p>
                    <ul className="set-backup__contents">
                      {preview.tables.map((item) => (
                        <li key={item.table}>
                          {CONTENT_LABELS[item.table] ?? '其他应用数据'} <span>{item.rows} 项</span>
                        </li>
                      ))}
                    </ul>
                    <p className="set-note">备份中的管理员：{preview.administrators.join('、')}</p>
                    <p className="set-note set-backup__warning">
                      确认后将覆盖当前学校数据和账号；恢复前会先生成保护备份。
                    </p>
                    <div className="set-backup__restore-form">
                      <label className="set-backup__field">
                        <span>当前超级管理员密码</span>
                        <input
                          aria-label="当前超级管理员密码"
                          className="set-input"
                          type="password"
                          autoComplete="current-password"
                          placeholder="输入当前密码"
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                        />
                      </label>
                      <label className="set-backup__field">
                        <span>输入 RESTORE 确认</span>
                        <input
                          aria-label="输入 RESTORE 确认恢复"
                          className="set-input"
                          placeholder="输入 RESTORE"
                          value={confirm}
                          onChange={(event) => setConfirm(event.target.value)}
                        />
                      </label>
                    </div>
                  </div>
                )}
              </div>
              {preview && (
                <div className="set-backup-modal__actions">
                  <button
                    className="set-btn set-btn--danger"
                    disabled={busy || !password || confirm !== 'RESTORE'}
                    onClick={restore}
                  >
                    <RotateCcw size={15} />
                    确认恢复
                  </button>
                  <button className="set-btn" disabled={busy} onClick={() => setPreview(null)}>
                    重新选择
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {busy && (
        <p className="set-note" role="status" aria-live="polite">
          {busyMessage}
        </p>
      )}
      {!!status?.runs.length && (
        <div className="set-backup__history">
          <div className="set-backup__section-heading">
            <div>
              <h3>备份记录</h3>
              <p>
                {status.mode === 'vercel'
                  ? 'Vercel 仅保留生成记录与文件签名，不保留可再次下载的备份文件。'
                  : '查看本机保存的备份、投递状态和校验信息。'}
              </p>
            </div>
            <span className="set-backup__count">{status.runs.length} 条</span>
          </div>
          {status.runs.map((run) => (
            <div className="set-backup__run" key={run.id}>
              <div className="set-backup__run-info">
                <strong>
                  {run.kind === 'windows'
                    ? 'Windows 数据库备份'
                    : run.kind === 'protection'
                      ? '恢复前保护备份'
                      : run.kind === 'automatic'
                        ? '自动备份'
                        : '手动备份'}
                </strong>
                <div className="set-note">
                  {run.filename && <span>{run.filename} · </span>}
                  {formatDate(Number(run.created_at))} · {formatSize(Number(run.size_bytes))} ·{' '}
                  {run.status === 'success' ? '完成' : run.status === 'running' ? '执行中' : '失败'} {run.error}
                  {run.github_status && (
                    <span className={`set-backup__delivery is-${run.github_status}`}>
                      {' '}
                      · GitHub{' '}
                      {run.github_status === 'success'
                        ? '已投递'
                        : run.github_status === 'pending'
                          ? '投递中'
                          : '投递失败'}
                      {run.github_commit_sha ? ` · ${run.github_commit_sha.slice(0, 8)}` : ''}
                      {run.github_error ? ` · ${run.github_error}` : ''}
                    </span>
                  )}
                  {run.email_status && (
                    <span className={`set-backup__delivery is-${run.email_status}`}>
                      {' '}
                      · 邮件{' '}
                      {run.email_status === 'success'
                        ? '已发送'
                        : run.email_status === 'pending'
                          ? '发送中'
                          : '发送失败'}
                      {run.email_error ? ` · ${run.email_error}` : ''}
                    </span>
                  )}
                </div>
              </div>
              {run.status === 'success' && status.mode !== 'vercel' && (
                <button
                  className="set-btn"
                  title="下载备份"
                  aria-label="下载备份"
                  disabled={busy}
                  onClick={() => void download(run)}
                >
                  <Download size={16} />
                  下载
                </button>
              )}
              {status.mode !== 'windows' && (
                <button
                  className="set-btn"
                  title={status.mode === 'vercel' ? '删除备份记录' : '删除备份'}
                  aria-label={status.mode === 'vercel' ? '删除备份记录' : '删除备份'}
                  disabled={busy}
                  onClick={() => remove(run)}
                >
                  <Trash2 size={16} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {status && status.runs.length > 0 && (historyOffset > 0 || status.hasMore) && (
        <div className="set-backup__pagination" aria-label="备份记录分页">
          <button
            className="set-btn"
            disabled={busy || historyOffset === 0}
            onClick={() => void act(() => refresh(Math.max(0, historyOffset - 10)), false, '正在加载备份记录…')}
          >
            上一页
          </button>
          <span className="set-backup__count">第 {Math.floor(historyOffset / 10) + 1} 页</span>
          <button
            className="set-btn"
            disabled={busy || !status?.hasMore}
            onClick={() => void act(() => refresh(historyOffset + 10), false, '正在加载备份记录…')}
          >
            下一页
          </button>
        </div>
      )}
      {status?.mode === 'windows' && (
        <>
          <p className="set-note">所有已完成的 .dump 均可下载；创建、定时与恢复请打开 Windows 控制中心 → 数据备份。</p>
          <button className="set-btn" disabled={busy} onClick={() => void act(async () => {})}>
            <RefreshCw size={15} />
            刷新
          </button>
        </>
      )}
      <div className="set-backup__restore-entry">
        <div>
          <strong>从备份恢复</strong>
          <span>校验文件并预览后，再确认替换当前数据。</span>
        </div>
        <button
          className="set-btn"
          disabled={busy || !status || status.mode === 'windows' || status.mode === 'unconfigured'}
          onClick={chooseFile}
        >
          <RotateCcw size={15} />
          恢复备份
        </button>
      </div>
    </section>
  );
}
