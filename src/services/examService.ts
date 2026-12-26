import type { ExamItem, MajorExam, AlertsSettings } from '../types';
import type { DesignPolicy, ScheduleMode, WeeklyPlan, WeeklyConflictPolicy } from '../types/exam';
import type { SchoolClass, SchoolGrade } from '../types/school';
import type { ExamSettings } from '../utils/appSettings';
import { ApiError, apiErrorFromResponse, networkApiError } from './apiError';
import { clearRequestDedupe, fetchWithTimeout } from './fetchWithTimeout';
import { saveDesignPolicyDraft, clearDesignPolicyDraft } from './designPolicyDraft';
import { runQueued } from './syncQueue';
import { recordExamSave, recordExamSaveConflict } from './examSaveMetrics';
import {
  canAccessClass as sharedCanAccessClass,
  canAccessGrade as sharedCanAccessGrade,
  hasPermission as sharedHasPermission,
  type PermissionScope,
} from '../shared/permissionRules';
import { examSnapshotQuery, parseExamPayload, parseExamVersion, type ExamPayload } from '../shared/examContracts';
import { mergeExamSnapshotPartial } from '../shared/examSnapshotDelta';
import {
  clearAuthSession,
  authHeaders,
  deviceAuthHeaders,
  getAuthToken,
  GRADE_ADMIN_FIRST_LOGIN_KEY,
  hasValidLocalSession,
  readSessionUserRaw,
  storeAuthSession,
  writeSessionUser,
} from './auth/session';
import { apiFetch } from './auth/client';
import { getDeviceCredential } from './classBinding';
import {
  changedExamDomains,
  fullExamSaveBody,
  mergeExamRevisions,
  presentExamSaveDomains,
  revisionDomainsFor,
  EXAM_REVISION_DOMAINS,
  EXAM_REVISION_DOMAIN_FIELDS,
  type ExamSaveDomain,
  type ExamSaveSnapshot,
} from '../shared/examSaveDiff';

export type { ExamPayload };

const API_URL = '/api/exams';
const LOGIN_URL = '/api/login';
export const CLOUD_VERSION_STORAGE_KEY = 'exam_cloud_updated_at';
export const CLOUD_CHANGE_SIGNAL_STORAGE_KEY = 'exam_cloud_change_signal';
const CLOUD_SNAPSHOT_KEY = 'exam_cloud_snapshot';
const CLOUD_ETAG_KEY = 'exam_cloud_etag';
/**
 * 最近一次 409 返回的云端快照（与 `CLOUD_SNAPSHOT_KEY` 分开存）。
 *
 * 冲突后的重试（客户端三方合并 → 再提交）需要一份「与服务端版本配套的基线」才能继续只提交变化域。
 * 但不能把它写成 `getCloudSnapshot()`：调用方把 getCloudSnapshot() 当作三方合并的 base，
 * 换成 remote 会让「远端已改、本地未改」的字段被误判成本地值，静默丢掉对方的改动。
 * 因此单独存一份，仅在保存时作为逐域比对基线使用。
 */
const CLOUD_CONFLICT_BASE_KEY = 'exam_cloud_conflict_base';
/**
 * 版本化快照的部署能力标记：只有服务端在某次心跳里明确报告支持长期缓存时才置位。
 * 同步版本号本身在所有部署都返回，但本地 / Docker / 内网部署仍走普通快照请求，
 * 避免把云端边缘缓存策略误套到本地服务。
 */
const EDGE_CACHE_SUPPORT_KEY = 'exam_board_edge_cache_support';
/**
 * 心跳会带上服务端当前的快照版本号（所有部署）。收到事件后由 useExamSync 决定
 * 是否需要拉取快照，避免再单独轮询一次。
 */
export const CLOUD_VERSION_EVENT = 'exam-board:cloud-version';
let lastExamApiError: ApiError | null = null;
let lastAuthApiError: ApiError | null = null;
let generatedRecoveryKey: string | null = null;

const SAVE_RATE_LIMITED_MAX_ATTEMPTS = 4;
const SAVE_RATE_LIMITED_FALLBACK_WAIT_MS = 900;
const SAVE_RATE_LIMITED_MAX_WAIT_MS = 5_000;

export function getLastExamApiError(): ApiError | null {
  return lastExamApiError;
}
export function getLastAuthApiError(): ApiError | null {
  return lastAuthApiError;
}
export function takeGeneratedRecoveryKey(): string | null {
  const value = generatedRecoveryKey;
  generatedRecoveryKey = null;
  return value;
}

function rememberCloudSnapshot(payload: ExamPayload): void {
  try {
    if (payload.updatedAt < getCloudVersion()) return;
    localStorage.setItem(CLOUD_VERSION_STORAGE_KEY, String(payload.updatedAt));
    localStorage.setItem(CLOUD_SNAPSHOT_KEY, JSON.stringify(payload));
  } catch {
    /* 离线/隐私模式下仍可正常使用当前会话数据 */
  }
}

/** A successful exam snapshot write is visible to this tab and every same-origin tab. */
export function notifyCloudSnapshotChanged(version: number): void {
  const parsed = parseExamVersion(version);
  if (!parsed) return;
  const currentVersion = Math.max(parsed, getCloudVersion());
  invalidateExamSnapshotReuse();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(CLOUD_VERSION_EVENT, { detail: { version: currentVersion } }));
  }
  try {
    localStorage.setItem(CLOUD_VERSION_STORAGE_KEY, String(currentVersion));
    localStorage.setItem(CLOUD_CHANGE_SIGNAL_STORAGE_KEY, `${currentVersion}:${Date.now()}`);
  } catch {
    /* Same-tab notification remains available when storage is disabled. */
  }
}

/** 本机已应用的云端快照版本号；0 表示还没同步过。 */
export function getCloudVersion(): number {
  try {
    return parseExamVersion(localStorage.getItem(CLOUD_VERSION_STORAGE_KEY));
  } catch {
    return 0;
  }
}

export function supportsEdgeCache(): boolean {
  try {
    return localStorage.getItem(EDGE_CACHE_SUPPORT_KEY) === '1';
  } catch {
    return false;
  }
}

export function markEdgeCacheSupport(enabled = true): void {
  try {
    localStorage.setItem(EDGE_CACHE_SUPPORT_KEY, enabled ? '1' : '0');
  } catch {
    /* 隐私模式下退化为普通轮询 */
  }
}

/** 最近一次成功读取或保存的云端完整快照，是三方合并的共同基线。 */
export function getCloudSnapshot(): ExamPayload | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(CLOUD_SNAPSHOT_KEY) || 'null');
    return parsed && typeof parsed === 'object' ? parseExamPayload(parsed) : null;
  } catch {
    return null;
  }
}

// ── 统一的网络错误分类 ────────────────────────────────────────────────────────────
function classifyFetchError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof TypeError && /fetch|network|load/i.test(err.message)) {
    return networkApiError();
  }
  console.error('[examService] unexpected error:', err);
  return new ApiError({
    status: 0,
    code: 'UNEXPECTED_ERROR',
    message: '发生了意外错误，请刷新页面后重试。',
    retryable: false,
  });
}

/**
 * 并发单飞：同一时刻只保留一次快照读取（包含 304 之后的完整回读）。
 *
 * 之前每个调用方各发一条：条件请求拿到 304、本地又没有缓存快照时，每个调用方都会
 * 各自再发一次完整快照——一屏能叠出 6 条 /api/exams，而且它们是顺序发生的，
 * 请求合并层（只管同时在途）拦不住。管理端开机、总览、设计规则、批量预设、
 * 大屏轮询都调这里，收敛成一次就能砍掉大半。
 */
let snapshotFlight: Promise<ExamPayload | null> | null = null;
let freshSnapshotFlight: Promise<ExamPayload | null> | null = null;
let snapshotGeneration = 0;

/**
 * 结果窗口：刚取到的快照在这段时间内直接被复用，不再发条件请求。
 *
 * 单飞只能合并"同时在途"的调用；开机首轮里 `useExamSync` / `useAdminSyncEngine` /
 * 总览 / 设计规则 / 批量预设是错峰发起的（相隔几百毫秒），单飞拦不住，一屏仍会叠出 5 条。
 * 快照本身有 ETag 与本地缓存兜底，1 秒内的复用不会带来可感知的数据滞后；
 * 任何一次写操作都会立刻作废这个窗口（见 saveExamsToServer）。
 */
let snapshotReuseWindowMs = 1_000;
let lastSnapshot: { at: number; payload: ExamPayload | null } | null = null;

/** 写操作后调用：保证紧接着的读取不会拿到写完之前的快照。 */
export function invalidateExamSnapshotReuse(): void {
  lastSnapshot = null;
  snapshotGeneration += 1;
}

/** 仅供测试：清掉正在共享的那次读取与结果窗口。 */
export function __resetSnapshotFlightForTests(): void {
  snapshotFlight = null;
  freshSnapshotFlight = null;
  snapshotGeneration = 0;
  lastSnapshot = null;
}

/** 仅供测试：把结果窗口调短，避免用例真的等 1 秒。 */
export function __setSnapshotReuseWindowForTests(ms: number): void {
  snapshotReuseWindowMs = Math.max(0, ms);
}

export async function fetchExamsFromServer(
  bootstrapInstanceId?: string,
  options: { fresh?: boolean; classroomInstanceId?: string } = {},
): Promise<ExamPayload | null> {
  // bootstrap 带设备身份、URL 也不同，单独走，不与普通快照合并。
  if (bootstrapInstanceId) return fetchExamsOnce(bootstrapInstanceId);
  if (options.classroomInstanceId)
    return fetchExamsOnce(undefined, null, options.fresh === true, options.classroomInstanceId);
  if (options.fresh && freshSnapshotFlight) return freshSnapshotFlight;
  // 强制读取正在进行时，普通读取也复用它，避免旧的条件请求与强制请求并行，
  // 让旧响应在强制刷新之后回写本地缓存。
  if (!options.fresh && freshSnapshotFlight) return freshSnapshotFlight;
  if (!options.fresh && lastSnapshot && Date.now() - lastSnapshot.at < snapshotReuseWindowMs) {
    return lastSnapshot.payload;
  }
  if (!options.fresh && snapshotFlight) return snapshotFlight;
  if (options.fresh) {
    const previous = snapshotFlight;
    const fresh = (async () => {
      // 强制读取必须等旧条件请求结束，避免旧响应在新响应之后回写缓存。
      if (previous) await previous.catch(() => null);
      return startSnapshotFlight(true);
    })();
    freshSnapshotFlight = fresh;
    fresh.then(
      () => {
        if (freshSnapshotFlight === fresh) freshSnapshotFlight = null;
      },
      () => {
        if (freshSnapshotFlight === fresh) freshSnapshotFlight = null;
      },
    );
    return fresh;
  }
  return startSnapshotFlight(false);
}

function startSnapshotFlight(fresh: boolean): Promise<ExamPayload | null> {
  const generation = ++snapshotGeneration;
  const flight = fetchExamsOnce(undefined, fresh ? null : knownSnapshotRevisions(), fresh).then((payload) => {
    if (generation === snapshotGeneration) lastSnapshot = { at: Date.now(), payload };
    return payload;
  });
  if (!fresh) {
    snapshotFlight = flight;
    flight.then(
      () => {
        if (snapshotFlight === flight) snapshotFlight = null;
      },
      () => {
        if (snapshotFlight === flight) snapshotFlight = null;
      },
    );
  }
  return flight;
}

/**
 * 本地缓存能不能用来做增量读：每个修订域都要有修订号、且该域涉及的字段都在缓存里。
 *
 * 只有服务端说「这个域没变」时我们才不发它的字段，所以必须保证本地确实有那份内容——
 * 缺修订号（老缓存）或缺字段时返回 null，退回整份读取。
 */
function knownSnapshotRevisions(): Record<string, number> | null {
  const snapshot = getCloudSnapshot();
  if (!snapshot) return null;
  const record = snapshot as unknown as Record<string, unknown>;
  const revisions = record.revisions;
  if (!revisions || typeof revisions !== 'object') return null;
  const table = revisions as Record<string, unknown>;
  const since: Record<string, number> = {};
  for (const domain of EXAM_REVISION_DOMAINS) {
    const value = table[domain];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    for (const field of EXAM_REVISION_DOMAIN_FIELDS[domain]) {
      if (!Object.prototype.hasOwnProperty.call(record, field)) return null;
    }
    since[domain] = value;
  }
  return since;
}

/** 增量读的 URL：`resource=snapshot&since=<各域修订号>`。 */
function examSnapshotSinceQuery(since: Record<string, number>): string {
  const params = new URLSearchParams({ resource: 'snapshot', since: JSON.stringify(since) });
  return params.toString();
}

async function fetchExamsOnce(
  bootstrapInstanceId?: string,
  since: Record<string, number> | null = null,
  fresh = false,
  classroomInstanceId?: string,
): Promise<ExamPayload | null> {
  try {
    const headers: Record<string, string> = {};
    const isBootstrap = !!bootstrapInstanceId;
    const isClassroom = !!classroomInstanceId;
    if (isBootstrap || isClassroom) Object.assign(headers, deviceAuthHeaders(getDeviceCredential()));
    else Object.assign(headers, authHeaders());
    const etag = isBootstrap || isClassroom || fresh ? null : localStorage.getItem(CLOUD_ETAG_KEY);
    if (etag) headers['If-None-Match'] = etag;
    // 只有服务端明确支持版本化边缘缓存且本机已知版本时，才改用版本化快照 URL：
    // 数据没变就是同一个 URL，可被边缘长期缓存；其它情况保持原来的请求形状。
    const cloudVersion = isBootstrap || isClassroom || fresh ? 0 : getCloudVersion();
    let url = API_URL;
    if (isBootstrap) {
      url = `${API_URL}?action=bootstrap&instanceId=${encodeURIComponent(bootstrapInstanceId)}`;
    } else if (isClassroom) {
      url = `${API_URL}?action=classroom-snapshot&instanceId=${encodeURIComponent(classroomInstanceId)}`;
    } else if (fresh) {
      url = `${API_URL}?_fresh=${Date.now()}-${Math.random().toString(36).slice(2)}`;
    } else if (since) {
      // 有完整本地缓存：只问变了的那几个域（整份 135KB → 常见情况几 KB）。
      url = `${API_URL}?${examSnapshotSinceQuery(since)}`;
    } else if (cloudVersion > 0 && supportsEdgeCache()) {
      url = `${API_URL}?${examSnapshotQuery(cloudVersion)}`;
    }

    const res = await fetchWithTimeout(
      url,
      { method: 'GET', headers, cache: isBootstrap || isClassroom || fresh ? 'no-store' : 'no-cache' },
      15_000,
    );

    if (res.status === 304) {
      if (isClassroom || isBootstrap) return null;
      const snap = getCloudSnapshot();
      if (snap) return snap;
      const fullUrl = fresh ? `${API_URL}?_fresh=${Date.now()}-${Math.random().toString(36).slice(2)}` : API_URL;
      const full = await fetchWithTimeout(
        fullUrl,
        { method: 'GET', headers: authHeaders(), cache: fresh ? 'no-store' : 'no-cache' },
        15_000,
      );
      if (!full.ok) {
        lastExamApiError = await apiErrorFromResponse(full, '读取考试与班级数据失败');
        return null;
      }
      const fullEtag = full.headers.get('ETag');
      if (fullEtag) localStorage.setItem(CLOUD_ETAG_KEY, fullEtag);
      const fullData = await full.json();
      if (!fullData?.ok) {
        lastExamApiError = new ApiError({
          status: 500,
          code: 'INVALID_RESPONSE',
          message: '服务器返回了无效的数据，请刷新后重试。',
          retryable: true,
        });
        return null;
      }
      const fullPayload = parseExamPayload(fullData);
      rememberCloudSnapshot(fullPayload);
      return fullPayload;
    }

    if (!res.ok) {
      lastExamApiError = await apiErrorFromResponse(res, '读取考试与班级数据失败');
      return null;
    }
    const freshEtag = isClassroom ? null : res.headers.get('ETag');
    if (freshEtag) localStorage.setItem(CLOUD_ETAG_KEY, freshEtag);
    const data = await res.json();
    if (!data?.ok) {
      lastExamApiError = new ApiError({
        status: 500,
        code: 'INVALID_RESPONSE',
        message: '服务器返回了无效的数据，请刷新后重试。',
        retryable: true,
      });
      return null;
    }
    // 服务端按域增量回应：与本地缓存叠加后再解析。缓存不可用（被清空/换账号）时
    // 退一次整份读取，绝不拿半份数据当完整快照用。
    if (data?.partial === true) {
      if (isClassroom || isBootstrap) return null;
      const base = getCloudSnapshot();
      const merged = mergeExamSnapshotPartial(base as unknown as Record<string, unknown> | null, data);
      if (!merged) return fetchExamsOnce(bootstrapInstanceId, null, fresh, classroomInstanceId);
      const mergedPayload = parseExamPayload(merged);
      rememberCloudSnapshot(mergedPayload);
      lastExamApiError = null;
      return mergedPayload;
    }
    const payload = parseExamPayload(data);
    if (!isClassroom && !isBootstrap) rememberCloudSnapshot(payload);
    lastExamApiError = null;
    return payload;
  } catch (err) {
    lastExamApiError = classifyFetchError(err);
    return null;
  }
}

export interface SaveExamsInput {
  items: ExamItem[];
  action?: 'initialize';
  baseUpdatedAt?: number;
  clientSyncLabel?: string;
  clientQueueKey?: string;
  title?: string;
  majors?: MajorExam[];
  activeMajorId?: string;
  alerts?: AlertsSettings | null;
  scheduleMode?: ScheduleMode;
  weeklyPlans?: WeeklyPlan[];
  activeWeeklyPlanId?: string | null;
  activeWeeklyPlanIdByClassId?: Record<string, string | null>;
  grades?: SchoolGrade[];
  classes?: SchoolClass[];
  initialization?: ExamSettings['initialization'];
  weeklyConflictPolicy?: WeeklyConflictPolicy | null;
  majorExamCreationLockEnabled?: boolean;
  /** 新建大型考试时，将窗口保存与发布状态合并到同一次快照写入。 */
  publishMajorId?: string;
}

export type SaveExamsResult =
  | number
  | 'unauthorized'
  | { kind: 'conflict'; remote: ExamPayload | null }
  | { kind: 'error'; error: ApiError }
  | null;

/**
 * 最近一次保存里被服务端冻结的归档考试（服务端版本）。
 *
 * 服务端对已归档考试一律只读：客户端提交的修改/删除会被回退，并把这些条目原样回传。
 * 不消费它就会出现「本机显示删掉了/改好了，刷新又变回来」。
 */
let frozenArchivedMajors: MajorExam[] = [];

/** 取走并清空最近一次保存被冻结的归档考试；调用方负责回灌本地状态并提示用户。 */
export function takeFrozenArchivedMajors(): MajorExam[] {
  const value = frozenArchivedMajors;
  frozenArchivedMajors = [];
  return value;
}

/**
 * 把服务端冻结的归档考试并回一份 local majors：同 id 用服务端版本替换，服务端有的本地没有就补回。
 * 单独抽出来是为了让「本地已删、服务端仍冻结保留」这条路径可测。
 */
export function applyFrozenArchivedMajors(majors: MajorExam[], frozen: MajorExam[]): MajorExam[] {
  if (!frozen.length) return majors;
  const frozenById = new Map(frozen.map((major) => [String(major.id), major]));
  const kept = majors.map((major) => frozenById.get(String(major.id)) ?? major);
  const restored = frozen.filter((major) => !majors.some((item) => String(item.id) === String(major.id)));
  return [...kept, ...restored];
}

/**
 * 与服务端基线对齐的「已保存快照」：只有版本号与快照一致时才可用于逐域比对。
 *
 * 先看本机已应用的快照；对不上时再看最近一次 409 回传的云端版本——冲突重试正是拿它当基线，
 * 否则每次冲突都会退回「整份提交」，把 A 段省下来的字节又还回去。
 * 两者都对不上（例如快照属于更早的版本）才返回 null，由调用方退回整份提交。
 */
function saveBaseSnapshot(baseUpdatedAt: number): ExamPayload | null {
  if (!(baseUpdatedAt > 0)) return null;
  const snapshot = getCloudSnapshot();
  if (snapshot && snapshot.updatedAt === baseUpdatedAt) return snapshot;
  const conflictBase = getConflictBaseSnapshot();
  return conflictBase && conflictBase.updatedAt === baseUpdatedAt ? conflictBase : null;
}

/** 冲突重试的基线：只在 409 之后写入，成功后清除。 */
function rememberConflictBase(payload: ExamPayload): void {
  try {
    localStorage.setItem(CLOUD_CONFLICT_BASE_KEY, JSON.stringify(payload));
  } catch {
    /* 隐私模式下退化为整份提交 */
  }
}

function getConflictBaseSnapshot(): ExamPayload | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(CLOUD_CONFLICT_BASE_KEY) || 'null');
    return parsed && typeof parsed === 'object' ? parseExamPayload(parsed) : null;
  } catch {
    return null;
  }
}

function clearConflictBase(): void {
  try {
    localStorage.removeItem(CLOUD_CONFLICT_BASE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * 重建 409 的完整 remote。
 *
 * 客户端带了 baseRevisions 时服务端只回冲突域（`remotePartial: true`）；其余域与客户端手里的
 * 基线一致，叠加即可还原完整快照。必须用**原始 JSON** 叠加后再解析——若把部分载荷直接交给
 * parseExamPayload，缺席字段会被填成默认值（空数组/null），反而覆盖掉基线里的真实内容。
 * 没有可用基线时返回 null，由调用方按「冲突数据不完整」处理（不静默丢字段）。
 */
function rebuildConflictRemote(data: unknown, base: ExamPayload | null): ExamPayload | null {
  const envelope = (data ?? {}) as { remote?: unknown; remotePartial?: unknown };
  const source = envelope.remote;
  if (!source || typeof source !== 'object') return null;
  if (envelope.remotePartial !== true) return parseExamPayload(source);
  if (!base) return null;
  return parseExamPayload({
    ...(base as unknown as Record<string, unknown>),
    ...(source as Record<string, unknown>),
  });
}

function toSaveSnapshot(input: SaveExamsInput): ExamSaveSnapshot {
  return {
    items: input.items,
    title: input.title ?? '',
    majors: input.majors ?? [],
    activeMajorId: input.activeMajorId ?? '',
    alerts: input.alerts,
    scheduleMode: input.scheduleMode,
    weeklyPlans: input.weeklyPlans,
    activeWeeklyPlanId: input.activeWeeklyPlanId,
    activeWeeklyPlanIdByClassId: input.activeWeeklyPlanIdByClassId,
    grades: input.grades,
    classes: input.classes,
    initialization: input.initialization,
    weeklyConflictPolicy: input.weeklyConflictPolicy,
    majorExamCreationLockEnabled: input.majorExamCreationLockEnabled,
  };
}

/** 最近一次保存提交了哪些域、多少字节；供「提交瘦身」观测与测试断言。 */
export interface ExamSaveSummary {
  domains: ExamSaveDomain[];
  bytes: number;
  skipped: boolean;
}

let lastSaveSummary: ExamSaveSummary | null = null;

export function getLastExamSaveSummary(): ExamSaveSummary | null {
  return lastSaveSummary;
}

function recordSaveSummary(domains: readonly ExamSaveDomain[], bytes: number, skipped: boolean): void {
  lastSaveSummary = { domains: [...domains], bytes, skipped };
  recordExamSave({ domains, bytes, skipped });
  console.info(
    skipped
      ? '[examService] save skipped: 与服务端基线一致，未发起请求'
      : `[examService] save domains=${domains.join('+') || 'none'} bytes=${bytes}`,
  );
}

async function saveExamsToServerNow(input: SaveExamsInput): Promise<SaveExamsResult> {
  try {
    const baseUpdatedAt = input.baseUpdatedAt ?? getCloudVersion();
    // 只提交改动的域：先与服务端基线快照逐域比对。拿不到可比基线（版本对不上或没有快照）
    // 时退回整份提交，行为与改动前完全一致。
    const base = saveBaseSnapshot(baseUpdatedAt);
    const diff = base && !input.action ? changedExamDomains(toSaveSnapshot(input), base) : null;
    if (diff && diff.domains.length === 0) {
      // 本地状态与服务端基线逐域一致：不发请求，直接按已保存处理，省掉一次全局写槽。
      recordSaveSummary([], 0, true);
      return baseUpdatedAt;
    }
    /**
     * 这里刻意**不做**「内容指纹去重」：试过一版「同一份内容 10 秒内不再推」，
     * 结果把 outbox 重放、冲突重试与归档冻结回灌这几条必须重推的路径一起挡掉了
     * （tests/examOutbox.pipeline.test.ts 与 tests/examFrozenArchivedMajors.test.ts 立刻报红）。
     * 真正安全的去重只有上面那条：与**服务端基线**逐域比过、确认没有变化才跳过。
     */
    const submitBody = diff ? diff.body : fullExamSaveBody(toSaveSnapshot(input));
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const requestBody: Record<string, unknown> = {
      ...submitBody,
      baseUpdatedAt,
    };
    if (input.publishMajorId) requestBody.publishMajorId = input.publishMajorId;
    // 有可比基线时同时给出域级修订号：服务端据此只校验「本次要写的域」，
    // 改不同域的两台设备不再互相 409。老服务端会忽略该字段，退回整行版本比较。
    const baseRevisions = base?.revisions;
    if (diff && baseRevisions !== undefined) requestBody.baseRevisions = baseRevisions;
    if (input.action) requestBody.action = input.action;
    recordSaveSummary(
      diff ? diff.domains : presentExamSaveDomains(requestBody),
      JSON.stringify(requestBody).length,
      false,
    );

    const res = await apiFetch(API_URL, { method: 'POST', headers, body: JSON.stringify(requestBody) }, 20_000);

    if (res.status === 401) {
      lastExamApiError = await apiErrorFromResponse(res, '登录状态已失效');
      logoutAdmin();
      return 'unauthorized';
    }
    if (res.status === 409) {
      const data = await res.json().catch(() => null);
      if (data?.code === 'DATA_CONFLICT' || data?.remote) {
        recordExamSaveConflict(Array.isArray(data?.conflicts) ? data.conflicts.map(String) : []);
        const remote = rebuildConflictRemote(data, base);
        // 记下服务端版本：调用方的三方合并会用 remote.updatedAt 重试，那时只有这份快照配得上该版本号。
        if (remote) rememberConflictBase(remote);
        return { kind: 'conflict', remote };
      }
      const replay = new Response(JSON.stringify(data), { status: res.status, headers: res.headers });
      const error = await apiErrorFromResponse(replay, '云端拒绝了本次保存');
      lastExamApiError = error;
      return { kind: 'error', error };
    }
    // V3：403 专门处理——区分「PASSWORD_CHANGE_REQUIRED」与「PERMISSION_DENIED」，
    // 避免前端统一展示为笼统的「权限不足」。真实错误文本已在 apiErrorFromResponse 中优先取服务端原始文本。
    if (!res.ok) {
      const error = await apiErrorFromResponse(res, '考试数据同步失败');
      lastExamApiError = error;
      return { kind: 'error', error };
    }
    const data = await res.json();
    if (!data?.ok) return null;
    if (input.action === 'initialize' && typeof data.recoveryKey === 'string') generatedRecoveryKey = data.recoveryKey;
    const updatedAt = Number(data.updatedAt ?? Date.now());
    // 本次提交已经落地，冲突基线作废；留着只会让后续版本号比较多一条擦边命中的可能。
    clearConflictBase();
    const frozen = Array.isArray(data.frozenMajors) ? (data.frozenMajors as MajorExam[]) : [];
    frozenArchivedMajors = frozen;
    // 归档条目按服务端版本写进基线快照：否则本地基线仍是"已删除/已改名"的旧值，
    // 下一次三方合并还会把这份错误差异当成"本机修改"再推一遍。
    const submittedMajors = input.majors ?? [];
    const majorsForBase = applyFrozenArchivedMajors(submittedMajors, frozen);
    const previousSnapshot = getCloudSnapshot();
    // 修订号基线：只采信「本次真正提交过」的域，其余域保留旧修订号——
    // 它们的本地内容仍基于旧版本，跟着换新号会变成静默覆盖别人改动。
    const submittedRevisionDomains = diff ? revisionDomainsFor(diff.domains) : EXAM_REVISION_DOMAINS;
    const mergedRevisions = mergeExamRevisions(
      previousSnapshot?.revisions ?? base?.revisions,
      data.revisions,
      submittedRevisionDomains,
    );
    const revisionsKnown = previousSnapshot?.revisions !== undefined || data.revisions !== undefined;
    rememberCloudSnapshot({
      items: input.items,
      title: input.title ?? '',
      majors: majorsForBase,
      activeMajorId: input.activeMajorId ?? '',
      alerts: input.alerts ?? null,
      ...(revisionsKnown ? { revisions: mergedRevisions } : {}),
      scheduleMode: input.scheduleMode ?? previousSnapshot?.scheduleMode,
      weeklyPlans: input.weeklyPlans ?? previousSnapshot?.weeklyPlans,
      activeWeeklyPlanId: input.activeWeeklyPlanId ?? previousSnapshot?.activeWeeklyPlanId,
      activeWeeklyPlanIdByClassId: input.activeWeeklyPlanIdByClassId ?? previousSnapshot?.activeWeeklyPlanIdByClassId,
      grades: input.grades ?? previousSnapshot?.grades,
      classes: input.classes ?? previousSnapshot?.classes,
      initialization: input.initialization ?? previousSnapshot?.initialization,
      weeklyConflictPolicy: input.weeklyConflictPolicy ?? previousSnapshot?.weeklyConflictPolicy,
      designPolicy: previousSnapshot?.designPolicy,
      majorBatchPresets: previousSnapshot?.majorBatchPresets,
      updatedAt,
    });
    notifyCloudSnapshotChanged(updatedAt);
    lastExamApiError = null;
    return updatedAt;
  } catch (err) {
    const error = classifyFetchError(err);
    const wrappedError =
      error.code === 'NETWORK_UNAVAILABLE' || error.code === 'NETWORK_TIMEOUT'
        ? new ApiError({ ...error, message: '无法连接服务器，本机修改已保留，联网后会自动重试。' })
        : error;
    lastExamApiError = wrappedError;
    return { kind: 'error', error: wrappedError };
  }
}

function saveRateLimitedWaitMs(retryAfterMs: number | undefined): number {
  const suggested = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : SAVE_RATE_LIMITED_FALLBACK_WAIT_MS;
  return Math.min(SAVE_RATE_LIMITED_MAX_WAIT_MS, suggested);
}

function waitForSaveRetry(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 经全局 syncQueue 排队（高优先级）：与设备写入共享同一最小请求间隔，避免并发打爆 Neon 免费额度。 */
export async function saveExamsToServer(input: SaveExamsInput): Promise<SaveExamsResult> {
  // 有写入就作废快照复用窗口：否则紧接着的读取可能拿回写之前的快照。
  invalidateExamSnapshotReuse();
  for (let attempt = 1; ; attempt += 1) {
    const result = await runQueued(() => saveExamsToServerNow(input), {
      priority: 'high',
      key: input.clientQueueKey,
      label: input.clientSyncLabel ?? '保存考试安排',
      supersededValue: input.clientQueueKey ? null : undefined,
    });
    const error = result && typeof result === 'object' && result.kind === 'error' ? result.error : null;
    if (error?.code !== 'RATE_LIMITED' || attempt >= SAVE_RATE_LIMITED_MAX_ATTEMPTS) return result;
    await waitForSaveRetry(saveRateLimitedWaitMs(error.retryAfterMs));
  }
}

/** V3：失败时写入 localStorage 草稿，下次打开管理页可提示恢复。同样经全局队列排队（普通优先级）。 */
export async function saveDesignPolicy(designPolicy: DesignPolicy): Promise<DesignPolicy> {
  try {
    const response = await runQueued(() =>
      apiFetch(
        API_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'design-policy', designPolicy }),
        },
        20_000,
      ),
    );
    if (!response.ok) {
      const error = await apiErrorFromResponse(response, '考试端设计规则保存失败');
      saveDesignPolicyDraft(designPolicy, error.message);
      throw error;
    }
    const data = await response.json();
    if (!data?.designPolicy) throw new Error('服务器未返回设计规则');
    const saved = data.designPolicy as DesignPolicy;
    clearDesignPolicyDraft();
    const snapshot = getCloudSnapshot();
    if (snapshot)
      rememberCloudSnapshot({ ...snapshot, designPolicy: saved, updatedAt: Number(data.updatedAt ?? saved.updatedAt) });
    else localStorage.setItem(CLOUD_VERSION_STORAGE_KEY, String(data.updatedAt ?? saved.updatedAt));
    notifyCloudSnapshotChanged(Number(data.updatedAt ?? saved.updatedAt));
    return saved;
  } catch (err) {
    if (!(err instanceof ApiError)) {
      const wrapped = classifyFetchError(err);
      saveDesignPolicyDraft(designPolicy, wrapped.message);
      throw wrapped;
    }
    throw err;
  }
}

export async function saveMajorBatchPresets(presets: {
  subjectGroups: unknown[];
  timeGroups: unknown[];
}): Promise<{ subjectGroups: unknown[]; timeGroups: unknown[]; updatedAt: number }> {
  const response = await runQueued(() =>
    apiFetch(
      API_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'major-batch-presets', presets }),
      },
      20_000,
    ),
  );
  if (!response.ok) {
    const error = await apiErrorFromResponse(response, '批量预设保存失败');
    throw error;
  }
  const data = await response.json();
  if (!data?.majorBatchPresets) throw new Error('服务器未返回批量预设');
  const saved = data.majorBatchPresets;
  const snapshot = getCloudSnapshot();
  if (snapshot)
    rememberCloudSnapshot({
      ...snapshot,
      majorBatchPresets: saved,
      updatedAt: Number(data.updatedAt ?? saved.updatedAt),
    });
  else localStorage.setItem(CLOUD_VERSION_STORAGE_KEY, String(data.updatedAt ?? saved.updatedAt));
  notifyCloudSnapshotChanged(Number(data.updatedAt ?? saved.updatedAt));
  return saved;
}

export async function isLoginRequired(): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(LOGIN_URL, { method: 'GET', headers: { 'Cache-Control': 'no-store' } }, 10_000);
    if (!res.ok) {
      lastAuthApiError = await apiErrorFromResponse(res, '无法读取登录配置');
      return true;
    }
    const data = await res.json();
    lastAuthApiError = null;
    return !!data?.required;
  } catch (err) {
    lastAuthApiError = classifyFetchError(err);
    return true;
  }
}

export async function getAdminRecoveryStatus(): Promise<boolean> {
  const res = await fetchWithTimeout(
    `${LOGIN_URL}?action=recovery-status`,
    { headers: { 'Cache-Control': 'no-store' } },
    10_000,
  );
  if (!res.ok) throw await apiErrorFromResponse(res, '无法读取账户恢复配置');
  const data = await res.json();
  return data?.configured === true;
}

export async function recoverSuperAdminAccount(
  username: string,
  recoveryKey: string,
  newPassword: string,
): Promise<void> {
  const res = await fetchWithTimeout(
    LOGIN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'recover-super-admin', username, recoveryKey, newPassword }),
    },
    15_000,
  );
  if (!res.ok) throw await apiErrorFromResponse(res, '超级管理员账户恢复失败');
}

export async function repairSuperAdminAccount(
  username: string,
  recoveryKey: string,
  newPassword: string,
): Promise<{ created: boolean }> {
  const res = await fetchWithTimeout(
    LOGIN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'repair-super-admin', username, recoveryKey, newPassword }),
    },
    15_000,
  );
  const data = await res
    .clone()
    .json()
    .catch(() => null);
  if (!res.ok || data?.ok !== true) throw await apiErrorFromResponse(res, '超级管理员账户修复失败');
  return { created: data.created === true };
}

// 与后端 AdminScope 形状一致（实际上就是共享的 PermissionScope），保留本地名字以向后兼容现有引用方。
export type AdminScope = PermissionScope;
export type AdminUserContext = {
  id: number;
  username: string;
  displayName: string;
  roleId: string;
  roleName: string;
  permissions: string[];
  scopes: AdminScope[];
  mustChangePassword: boolean;
  restoreGeneration?: string;
};

export type LoginSession = {
  token: string | null;
  user: AdminUserContext | null;
};

function parseAdminUserContext(data: unknown): AdminUserContext | null {
  if (!data || typeof data !== 'object') return null;
  const u = data as Record<string, unknown>;
  if (typeof u.id !== 'number' || !Number.isFinite(u.id)) return null;
  if (typeof u.username !== 'string' || !u.username) return null;
  if (typeof u.displayName !== 'string' || typeof u.roleId !== 'string' || typeof u.roleName !== 'string') return null;
  if (!Array.isArray(u.permissions) || !u.permissions.every((p) => typeof p === 'string')) return null;
  if (!Array.isArray(u.scopes)) return null;
  const scopes: AdminScope[] = [];
  for (const scope of u.scopes) {
    const s = scope && typeof scope === 'object' ? (scope as Record<string, unknown>) : null;
    if (!s || (s.type !== 'all' && s.type !== 'grade' && s.type !== 'class')) return null;
    if (typeof s.gradeId !== 'string' || typeof s.classId !== 'string') return null;
    scopes.push({ type: s.type, gradeId: s.gradeId, classId: s.classId });
  }
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    roleId: u.roleId,
    roleName: u.roleName,
    permissions: u.permissions,
    scopes,
    mustChangePassword: u.mustChangePassword === true,
    restoreGeneration: typeof u.restoreGeneration === 'string' ? u.restoreGeneration : '',
  };
}

export function getAdminUser(): AdminUserContext | null {
  try {
    return parseAdminUserContext(readSessionUserRaw());
  } catch {
    return null;
  }
}

export function shouldPromptGradeAdminSetup(user: AdminUserContext | null): boolean {
  if (!user || user.roleId !== 'grade_admin' || user.mustChangePassword) return false;
  try {
    return localStorage.getItem(GRADE_ADMIN_FIRST_LOGIN_KEY) === String(user.id);
  } catch {
    return false;
  }
}

export function clearGradeAdminSetupPrompt(): void {
  try {
    localStorage.removeItem(GRADE_ADMIN_FIRST_LOGIN_KEY);
  } catch {
    /* storage optional */
  }
}

// 以下三个函数现在委托给 src/shared/permissionRules.ts 的共享实现，与后端 api/_auth.ts 的
// hasPermission/canAccessGrade/canAccessClass 保持完全一致的判断逻辑（注意：旧版 adminCanGrade 对年级范围的
// 判断曾与后端存在细微差异，现统一以后端的更严谨版本为准）。
export function adminCan(permission: string, user = getAdminUser()): boolean {
  return sharedHasPermission(user, permission);
}

export function adminCanGrade(gradeId: string, user = getAdminUser()): boolean {
  return sharedCanAccessGrade(user, gradeId);
}

export function adminCanClass(gradeId: string, classId: string, user = getAdminUser()): boolean {
  return sharedCanAccessClass(user, gradeId, classId);
}

/** V3：登录/进入管理页时主动刷新一次真实权限，消除前端 localStorage 缓存与服务端实际角色的漂移（见权限排查报告原因 5）。 */
export async function refreshAdminUser(): Promise<AdminUserContext | null> {
  try {
    if (!getAuthToken()) return null;
    const res = await apiFetch(`${LOGIN_URL}?action=me`, { headers: { 'Cache-Control': 'no-store' } }, 10_000);
    if (!res.ok) {
      if (res.status === 401) logoutAdmin();
      return null;
    }
    const data = await res.json();
    if (!data?.user) return null;
    const user = parseAdminUserContext(data.user);
    if (!user) return null;
    writeSessionUser(user);
    return user;
  } catch {
    return getAdminUser();
  }
}

export async function loginAdmin(username: string, password: string): Promise<LoginSession | null> {
  try {
    const res = await fetchWithTimeout(
      LOGIN_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      },
      15_000,
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      lastAuthApiError = await apiErrorFromResponse(
        new Response(JSON.stringify(data), { status: res.status, headers: res.headers }),
        '登录失败',
      );
      return null;
    }
    const token = typeof data.token === 'string' && data.token ? data.token : null;
    const user = parseAdminUserContext(data.user);
    storeAuthSession(token, Number(data.expiresAt ?? 0), user, data.firstLogin === true);
    lastAuthApiError = null;
    return { token, user };
  } catch (err) {
    lastAuthApiError = classifyFetchError(err);
    return null;
  }
}

export async function guestLogin(
  instanceId: string,
  gradeId: string,
  classId: string,
): Promise<{ token: string; user: AdminUserContext | null } | null> {
  try {
    const res = await fetchWithTimeout(
      LOGIN_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...deviceAuthHeaders(getDeviceCredential()),
        },
        body: JSON.stringify({ action: 'guest-login', instanceId, gradeId, classId }),
      },
      15_000,
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      lastAuthApiError = await apiErrorFromResponse(
        new Response(JSON.stringify(data), { status: res.status, headers: res.headers }),
        '访客登录失败',
      );
      return null;
    }
    const token = typeof data.token === 'string' && data.token ? data.token : null;
    const user = parseAdminUserContext(data.user);
    storeAdminSession(token, Number(data.expiresAt ?? 0), user);
    lastAuthApiError = null;
    return { token: token ?? '', user };
  } catch (err) {
    lastAuthApiError = classifyFetchError(err);
    return null;
  }
}

export function storeAdminSession(
  token: string | null,
  expiresAt: number,
  user: AdminUserContext | null,
  firstLogin = false,
): void {
  storeAuthSession(token, expiresAt, user, firstLogin);
}

export function hasValidLocalToken(): boolean {
  return hasValidLocalSession();
}

export function logoutAdmin(): void {
  clearAuthSession();
  // fetchWithTimeout 要求在登出/切号时清掉在途合并表，否则上一个身份的 GET 结果可能被复用。
  clearRequestDedupe();
}

// ─────────────────────────────────────────────────────────────────
// resetCloudData
// 重置云端指定类别数据。调用方只需传入 categories（"all"|"major"|...
// ），内部统一处理 Token / 错误分类，不再散落在页面层用 raw fetch。
// ─────────────────────────────────────────────────────────────────
export type ResetCategory = 'all' | 'major' | 'weekly' | 'school' | 'settings' | 'devices';

export async function resetCloudData(categories: ResetCategory[]): Promise<void> {
  const response = await apiFetch(
    API_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset-data', categories }),
    },
    30_000,
  );
  if (!response.ok) {
    // Preserve the original response body for apiErrorFromResponse
    const body = await response.text();
    const replay = new Response(body, { status: response.status, headers: response.headers });
    throw await apiErrorFromResponse(replay, '数据库重置失败');
  }
  const data = await response.json().catch(() => null);
  if (!data?.ok) {
    throw new Error((data?.error as string | undefined) ?? '数据库重置失败');
  }
  notifyCloudSnapshotChanged(Number(data.updatedAt ?? 0));
}
