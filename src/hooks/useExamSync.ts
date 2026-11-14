import { setRuntimeDataAnchor } from '../utils/runtimeDisplayState.js';
import { journal } from '../utils/runtimeJournal.js';
import { runtimeId } from '../shared/runtimeLog.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExamItem, AlertsSettings } from '../types';
import {
  APP_SETTINGS_CHANGED_EVENT,
  APP_SETTINGS_KEY,
  getAppSettings,
  updateExamSettings,
  updateAlertsSettings,
  type ExamSettings,
} from '../utils/appSettings';
import {
  CLOUD_VERSION_EVENT,
  CLOUD_CHANGE_SIGNAL_STORAGE_KEY,
  fetchExamsFromServer,
  getLastExamApiError,
  type ExamPayload,
} from '../services/examService';
import { flushPendingExamSync, getPendingExamSync } from '../services/examOutbox';
import { getResolvedExamItems } from '../utils/appSchedule';
import type { DeviceBinding } from '../services/classBinding';
import { getCachedDeviceBinding, getClassBindingInstanceId } from '../services/classBinding';
import { ApiError, formatApiError, getSyncNotifyTitle } from '../services/apiError';
import { notify } from '../services/notify';
import { jitteredIntervalMs } from '../shared/polling';
import { parseExamVersion } from '../shared/examContracts';

interface Options {
  onUpdate?: (data: { items: ExamItem[]; title: string; alerts: AlertsSettings }) => void;
  intervalMs?: number;
  minRefreshMs?: number;
  bootstrapInstanceId?: string;
  classroomInstanceId?: string;
  classroomBindingKey?: string;
  onBootstrapBinding?: (binding: DeviceBinding | null) => void;
}

export type ExamDataSyncState =
  'local' | 'syncing' | 'synced' | 'pending' | 'offline' | 'error' | 'auth-required' | 'max-retries';
const AUTO_REFRESH_COOLDOWN_MS = 10_000;
// 首次同步若命中“看起来还未初始化”且服务端 updatedAt 并不比本地更新的响应，
// 大概率是打到了服务端某个刚启动、还没看到最新写入的旧缓存实例（详见 api/exams.ts 的说明）。
// 稍等片刻后强制重拉一次即可自愈，避免用户误以为“班级没建成功”，非要手动刷新页面才恢复。
const STALE_FIRST_SYNC_RETRY_MS = 1_500;
// 服务端开始随心跳下发版本号后，心跳就是同步触发器，这里只保留一条兜底轮询：
// 万一心跳链路先坏掉，页面仍能靠它拿到最新考试数据。
const VERSION_DRIVEN_FALLBACK_MS = 180_000;

export function useExamSync({
  onUpdate,
  intervalMs = 60000,
  minRefreshMs = AUTO_REFRESH_COOLDOWN_MS,
  bootstrapInstanceId,
  classroomInstanceId,
  classroomBindingKey,
  onBootstrapBinding,
}: Options = {}) {
  const lastApplied = useRef(0);
  const syncOperation = useRef('');
  const lastJournalState = useRef('');
  const lastPullAt = useRef(0);
  const pulling = useRef(false);
  const queuedForceRefresh = useRef(false);
  const refreshRef = useRef<((force?: boolean) => Promise<void>) | null>(null);
  const staleFirstSyncRetryDone = useRef(false);
  const bootstrapResolved = useRef(false);
  const versionDriven = useRef(false);
  const lastAdvertisedVersion = useRef(0);
  const bootstrapInstanceIdRef = useRef(bootstrapInstanceId);
  const classroomInstanceIdRef = useRef(classroomInstanceId);
  const previousClassroomInstanceId = useRef(classroomInstanceId);
  const previousClassroomBindingKey = useRef(classroomBindingKey);
  const classroomSnapshotScope = useRef('');
  if (!bootstrapResolved.current && bootstrapInstanceId) bootstrapInstanceIdRef.current = bootstrapInstanceId;
  classroomInstanceIdRef.current = classroomInstanceId;
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const onBootstrapBindingRef = useRef(onBootstrapBinding);
  onBootstrapBindingRef.current = onBootstrapBinding;

  const [syncState, setSyncState] = useState<ExamDataSyncState>(() =>
    typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : getPendingExamSync() ? 'pending' : 'local',
  );
  const [lastSyncAt, setLastSyncAt] = useState(0);
  const [hasPendingSync, setHasPendingSync] = useState(() => !!getPendingExamSync());
  const [syncError, setSyncError] = useState('');
  const [needsRelogin, setNeedsRelogin] = useState(false);
  // V3：账号被标记“必须修改密码”时单独暴露，UI 可据此引导用户先去改密
  const [passwordChangeRequired, setPasswordChangeRequired] = useState(false);

  /**
   * 错误通知去重: 仅用 error.code（不含 requestId）做去重键。
   * 相同类型的错误（如持续断网）不会重复弹出 toast。
   * 同步恢复后自动清除去重键。
   */
  const lastNotifiedErrorCode = useRef('');

  const reportSyncError = useCallback((fallback: string) => {
    const error = getLastExamApiError();
    // 优先展示 API 错误（V3 起为服务端真实原因），否则尝试从 outbox 读取 lastError
    const outboxPending = getPendingExamSync();
    const message = error ? formatApiError(error) : (outboxPending?.lastError ?? fallback);

    journal(
      'sync.failed',
      { code: error?.code || 'SYNC_FAILED', requestId: error?.requestId || '', pending: !!outboxPending },
      'error',
      'sync',
      message,
      syncOperation.current,
    );
    setSyncError(message);

    // 仅用 code 去重（而非 code + requestId），避免相同类型错误连续弹出
    const dedupeKey = error instanceof ApiError ? error.code : (outboxPending?.lastError ?? message);
    if (dedupeKey !== lastNotifiedErrorCode.current) {
      lastNotifiedErrorCode.current = dedupeKey;
      notify('error', message, getSyncNotifyTitle(error instanceof ApiError ? error.code : undefined));
    }
  }, []);

  const applyLocal = useCallback(() => {
    const s = getAppSettings();
    onUpdateRef.current?.({ items: getResolvedExamItems(), title: s.exam.title, alerts: s.alerts });
    const pending = !!getPendingExamSync();
    setHasPendingSync(pending);
    setSyncState(typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : pending ? 'pending' : 'local');
  }, []);

  const applyPayload = useCallback((payload: ExamPayload) => {
    journal(
      'sync.data_applying',
      { dataVersion: payload.updatedAt, itemCount: payload.items.length },
      'info',
      'sync',
      '应用远端数据',
      syncOperation.current,
    );
    const updates: Record<string, unknown> = {
      items: payload.items,
      title: payload.title,
      updatedAt: payload.updatedAt,
    };
    // 空数组/空 ID 也是权威快照的一部分：结束或删除最后一场考试时，必须覆盖掉本地旧数据。
    if (payload.majors !== undefined) updates.majors = payload.majors;
    if (payload.activeMajorId !== undefined) updates.activeMajorId = payload.activeMajorId;
    if (payload.scheduleMode !== undefined) updates.scheduleMode = payload.scheduleMode;
    if (payload.weeklyPlans !== undefined) updates.weeklyPlans = payload.weeklyPlans;
    if (payload.activeWeeklyPlanId !== undefined) updates.activeWeeklyPlanId = payload.activeWeeklyPlanId;
    if (payload.activeWeeklyPlanIdByClassId !== undefined)
      updates.activeWeeklyPlanIdByClassId = payload.activeWeeklyPlanIdByClassId;
    if (payload.grades !== undefined) updates.grades = payload.grades;
    if (payload.classes !== undefined) updates.classes = payload.classes;
    if (payload.initialization !== undefined) updates.initialization = payload.initialization;
    if (payload.weeklyConflictPolicy !== undefined) updates.weeklyConflictPolicy = payload.weeklyConflictPolicy;
    if (payload.designPolicy !== undefined) updates.designPolicy = payload.designPolicy;
    if (payload.majorBatchPresets !== undefined) updates.majorBatchPresets = payload.majorBatchPresets;
    updateExamSettings(updates as Partial<ExamSettings>);
    if (payload.alerts) updateAlertsSettings(payload.alerts);
    setRuntimeDataAnchor(payload.updatedAt, syncOperation.current);
    journal(
      'sync.data_applied',
      { dataVersion: payload.updatedAt },
      'info',
      'sync',
      '远端数据已写入本地',
      syncOperation.current,
    );
    const s = getAppSettings();
    onUpdateRef.current?.({ items: getResolvedExamItems(), title: s.exam.title, alerts: s.alerts });
  }, []);

  const refresh = useCallback(
    async (force = false) => {
      if (pulling.current) {
        // 心跳版本通知可能与首次拉取同时到达；把强制刷新排队，避免这次更新被吞掉。
        if (force) queuedForceRefresh.current = true;
        return;
      }
      const pullStartedAt = Date.now();
      const pullStartedMono = performance.now();
      if (!force && lastPullAt.current && pullStartedAt - lastPullAt.current < minRefreshMs) return;
      applyLocal();
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      lastPullAt.current = pullStartedAt;
      pulling.current = true;
      syncOperation.current = runtimeId('sync');
      journal(
        'sync.pull_start',
        { forced: force, dataVersion: getAppSettings().exam.updatedAt || 0 },
        'debug',
        'sync',
        '开始读取远端数据',
        syncOperation.current,
      );
      setSyncState('syncing');
      try {
        const flushed = await flushPendingExamSync(force);

        if (flushed.kind === 'saved') {
          applyPayload({ ...flushed.payload, updatedAt: flushed.updatedAt });
          setHasPendingSync(false);
          // 同步成功，清除去重键以便下次错误重新通知
          lastNotifiedErrorCode.current = '';
        } else if (flushed.kind === 'offline') {
          setSyncState('offline');
          return;
        } else if (flushed.kind === 'max-retries') {
          // 已达最大重试次数或收到不可重试错误，需用户手动干预
          setHasPendingSync(true);
          setSyncState('max-retries');
          const pending = getPendingExamSync();
          setSyncError(pending?.lastError ?? '已达最大自动重试次数，请手动刷新或联系管理员。');
          return;
        } else if (flushed.kind === 'deferred') {
          setHasPendingSync(true);
          setSyncState('pending');
          return;
        } else if (flushed.kind === 'unauthorized') {
          // 登录已失效——设置标志并提示用户重新登录
          setSyncState('auth-required');
          setNeedsRelogin(true);
          if ('auth-required' !== lastNotifiedErrorCode.current) {
            lastNotifiedErrorCode.current = 'auth-required';
            notify('warning', '登录状态已失效，请重新登录后继续操作。', '登录已失效');
          }
          return;
        } else if (flushed.kind === 'error') {
          setHasPendingSync(true);
          setSyncState('error');
          // V3：账号被标记「必须修改密码」时单独暴露状态，供 UI 引导用户完成改密
          if (getLastExamApiError()?.code === 'PASSWORD_CHANGE_REQUIRED') setPasswordChangeRequired(true);
          reportSyncError('待同步数据暂时无法上传，本机数据已保留。');
          return;
        }

        // 本地仍有待办时绝不以云端旧数据覆盖。
        if (getPendingExamSync()) {
          setHasPendingSync(true);
          setSyncState('pending');
          return;
        }

        const cachedBinding = getCachedDeviceBinding();
        const effectiveClassroomId =
          classroomInstanceIdRef.current ??
          (cachedBinding && !cachedBinding.revoked && !cachedBinding.isManagement && cachedBinding.classId
            ? getClassBindingInstanceId()
            : undefined);
        const bootstrapId =
          effectiveClassroomId || (bootstrapResolved.current && cachedBinding)
            ? undefined
            : bootstrapInstanceIdRef.current;
        const bindingAtRequest = JSON.stringify(cachedBinding);
        const remote = await fetchExamsFromServer(bootstrapId, {
          fresh: force,
          classroomInstanceId: bootstrapId ? undefined : effectiveClassroomId,
        });
        // A bootstrap started before pairing must not overwrite the new class or binding.
        if (JSON.stringify(getCachedDeviceBinding()) !== bindingAtRequest) {
          queuedForceRefresh.current = true;
          return;
        }
        if (bootstrapId && remote) {
          onBootstrapBindingRef.current?.(remote.binding ?? null);
          bootstrapResolved.current = true;
        }
        if (!remote) {
          setSyncState('error');
          reportSyncError('暂时无法读取云端考试与班级数据。');
          return;
        }
        const localAt = getAppSettings().exam?.updatedAt ?? 0;
        const baseline = Math.max(lastApplied.current, localAt);
        journal(
          'sync.data_received',
          {
            remoteVersion: remote.updatedAt,
            localVersion: baseline,
            result: remote.updatedAt > baseline ? 'apply' : 'not_newer',
          },
          'debug',
          'sync',
          '收到远端数据版本',
          syncOperation.current,
        );
        const classroomScope = effectiveClassroomId
          ? `${effectiveClassroomId}:${remote.classes?.map((item) => `${item.gradeId}/${item.id}`).join(',')}`
          : '';
        if (
          bootstrapId ||
          remote.updatedAt > baseline ||
          (!!classroomScope && classroomSnapshotScope.current !== classroomScope)
        ) {
          lastApplied.current = remote.updatedAt;
          applyPayload(remote);
          classroomSnapshotScope.current = classroomScope;
        } else if (
          baseline === 0 &&
          !staleFirstSyncRetryDone.current &&
          !remote.grades?.length &&
          !remote.classes?.length &&
          !remote.majors?.length
        ) {
          // 本次是本会话首次同步，且拿到的数据看起来“还没初始化”（年级/班级/大型考试都是空的），
          // 但服务端自己报的 updatedAt 又没有比本地更新——这通常意味着请求被路由到了服务端某个
          // 刚启动、还未感知到最新写入的实例（例如另一台管理员设备刚创建完班级）。
          // 不要就此断定“确实没有班级”，稍等一下强制重新拉取一次，命中新数据后即可自愈，
          // 不再需要用户手动刷新页面。
          staleFirstSyncRetryDone.current = true;
          window.setTimeout(() => {
            void refresh(true);
          }, STALE_FIRST_SYNC_RETRY_MS);
        }
        setHasPendingSync(false);
        setLastSyncAt(Date.now());
        setSyncState('synced');
        setSyncError('');
        // 同步成功，清除错误去重键与账号状态标志
        lastNotifiedErrorCode.current = '';
        setNeedsRelogin(false);
        setPasswordChangeRequired(false);
      } finally {
        journal(
          'sync.pull_finished',
          { durationMs: Math.max(0, performance.now() - pullStartedMono) },
          'debug',
          'sync',
          '数据拉取批次结束',
          syncOperation.current,
        );
        pulling.current = false;
        if (queuedForceRefresh.current) {
          queuedForceRefresh.current = false;
          window.setTimeout(() => {
            void refreshRef.current?.(true);
          }, 0);
        }
      }
    },
    [applyLocal, applyPayload, reportSyncError, minRefreshMs],
  );

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pull = () => {
      if (!cancelled) void refresh();
    };
    pull();
    const schedule = () => {
      if (timer) clearTimeout(timer);
      const base = versionDriven.current ? Math.max(intervalMs, VERSION_DRIVEN_FALLBACK_MS) : intervalMs;
      timer = setTimeout(() => {
        if (document.visibilityState === 'visible') pull();
        schedule();
      }, jitteredIntervalMs(base));
    };
    schedule();
    const onOnline = () => {
      if (!cancelled) void refresh(true);
    };
    const onVisible = () => {
      if (!cancelled && document.visibilityState === 'visible') void refresh(true);
    };
    const onFocus = () => {
      if (!cancelled) void refresh(true);
    };
    const onPageShow = () => {
      if (!cancelled) void refresh(true);
    };
    const onLocalChanged = () => {
      applyLocal();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === APP_SETTINGS_KEY) applyLocal();
      if (event.key === CLOUD_CHANGE_SIGNAL_STORAGE_KEY) {
        const version = parseExamVersion(event.newValue?.split(':', 1)[0]);
        if (version) {
          versionDriven.current = true;
          if (!cancelled) void refresh(true);
        }
      }
    };
    const onCloudVersion = (event: Event) => {
      const version = parseExamVersion((event as CustomEvent<{ version?: unknown }>).detail?.version);
      if (!version) return;
      versionDriven.current = true;
      if (version > lastAdvertisedVersion.current) {
        lastAdvertisedVersion.current = version;
        void refresh(true);
      }
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener(APP_SETTINGS_CHANGED_EVENT, onLocalChanged);
    window.addEventListener('storage', onStorage);
    window.addEventListener(CLOUD_VERSION_EVENT, onCloudVersion);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener(APP_SETTINGS_CHANGED_EVENT, onLocalChanged);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(CLOUD_VERSION_EVENT, onCloudVersion);
    };
  }, [intervalMs, refresh, applyLocal]);

  refreshRef.current = refresh;

  useEffect(() => {
    if (
      previousClassroomInstanceId.current === classroomInstanceId &&
      previousClassroomBindingKey.current === classroomBindingKey
    )
      return;
    previousClassroomInstanceId.current = classroomInstanceId;
    previousClassroomBindingKey.current = classroomBindingKey;
    if (classroomInstanceId) void refresh(true);
  }, [classroomBindingKey, classroomInstanceId, refresh]);

  useEffect(() => {
    if (lastJournalState.current === syncState) return;
    lastJournalState.current = syncState;
    journal(
      'sync.state',
      { state: syncState, pending: hasPendingSync },
      ['error', 'max-retries', 'auth-required'].includes(syncState)
        ? 'error'
        : syncState === 'offline'
          ? 'warn'
          : 'info',
      'sync',
      syncError || '数据同步状态变化',
      syncOperation.current,
    );
  }, [syncState, hasPendingSync, syncError]);

  return {
    refresh,
    reloadLocal: applyLocal,
    syncState,
    lastSyncAt,
    hasPendingSync,
    syncError,
    needsRelogin,
    passwordChangeRequired,
  };
}
