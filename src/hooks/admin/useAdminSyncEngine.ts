import { useEffect } from 'react';
import type { MutableRefObject } from 'react';
import type { NavigateFunction, Location } from 'react-router-dom';
import {
  adminCan,
  fetchExamsFromServer,
  getAdminRecoveryStatus,
  hasValidLocalToken,
  isLoginRequired,
  refreshAdminUser,
  type AdminUserContext,
} from '../../services/examService';
import { getAppSettings } from '../../utils/appSettings';
import { getPendingExamSync } from '../../services/examOutbox';
import type { MajorExam } from '../../types';
import type { ExamPayload } from '../../shared/examContracts';
import type { WeeklyState } from './useWeeklyScheduleSync';
import type { ApplyAdminSnapshotOptions } from './applyAdminSnapshot';
import type { SyncState } from './adminPageUtils';
import { adminSectionUrl } from './adminRoutes';

export const OPEN_ADMIN: AdminUserContext = {
  id: 0,
  username: 'local-admin',
  displayName: '本地管理员',
  roleId: 'super_admin',
  roleName: '超级管理员',
  permissions: ['*'],
  scopes: [{ type: 'all', gradeId: '', classId: '' }],
  mustChangePassword: false,
};

// Owns cloud-connectivity/sync status (`sync`/`online`/`cloudReadConfirmed`/
// `recoveryConfigured`), the URL-parameter-driven modal openers, the boot-time
// auth + cloud reconciliation flow, and the online/offline flush effect.
// Because boot-time reconciliation can overwrite almost every domain's state
// with a freshly fetched remote snapshot, this hook needs each domain's
// setters passed in directly; it is initialized last so every other domain
// hook already exists.
export function useAdminSyncEngine(params: {
  navigate: NavigateFunction;
  location: Pick<Location, 'search'>;
  adminUser: AdminUserContext | null;
  setAdminUser: (user: AdminUserContext | null) => void;
  setReady: (ready: boolean) => void;
  setSync: (state: SyncState) => void;
  setOnline: (online: boolean) => void;
  cloudReadConfirmed: boolean;
  setCloudReadConfirmed: (confirmed: boolean) => void;
  setRecoveryConfigured: (configured: boolean | null) => void;
  pendingRef: MutableRefObject<boolean>;
  stateRef: MutableRefObject<{ majors: MajorExam[]; activeMajorId: string }>;
  weeklyStateRef: MutableRefObject<WeeklyState>;
  initializationCompletedAt: number | undefined;
  gradesLength: number;
  classesLength: number;
  setAlertsOpen: (open: boolean) => void;
  setAnnounceOpen: (open: boolean) => void;
  setWizardOpen: (open: boolean) => void;
  applyRemoteSnapshot: (remote: ExamPayload, options?: ApplyAdminSnapshotOptions) => void;
  pushToServer: (ms: MajorExam[], activeId: string, syncLabel?: string) => Promise<void>;
  pushWeeklyToServer: (weekly: WeeklyState, syncLabel?: string) => Promise<void>;
}) {
  const {
    navigate,
    location,
    adminUser,
    setAdminUser,
    setReady,
    setSync,
    setOnline,
    cloudReadConfirmed,
    setCloudReadConfirmed,
    setRecoveryConfigured,
    pendingRef,
    stateRef,
    weeklyStateRef,
    initializationCompletedAt,
    gradesLength,
    classesLength,
    setAlertsOpen,
    setAnnounceOpen,
    setWizardOpen,
    applyRemoteSnapshot,
    pushToServer,
    pushWeeklyToServer,
  } = params;

  // URL 开关：提醒/公告弹窗、初始化向导，以及「先配置后完善」的放行标记。
  // 「当前在哪个板块」由路由决定（见 adminRoutes.ts），这里不再消费 ?tab=。
  useEffect(() => {
    const search = new URLSearchParams(location.search);
    if (search.get('alerts') === '1' && adminCan('alerts.read', adminUser)) setAlertsOpen(true);
    if (search.get('announce') === '1') setAnnounceOpen(true);
    const setupRequired = !initializationCompletedAt || gradesLength === 0 || classesLength === 0;
    const allowIncomplete = search.get('allowIncomplete') === '1';
    if (
      search.get('initialize') === '1' &&
      !allowIncomplete &&
      cloudReadConfirmed &&
      setupRequired &&
      adminCan('initialization.run', adminUser)
    )
      setWizardOpen(true);
    if (allowIncomplete && cloudReadConfirmed && adminCan('initialization.run', adminUser))
      void getAdminRecoveryStatus()
        .then(setRecoveryConfigured)
        .catch(() => setRecoveryConfigured(null));
  }, [
    adminUser,
    location.search,
    cloudReadConfirmed,
    initializationCompletedAt,
    gradesLength,
    classesLength,
    setAlertsOpen,
    setAnnounceOpen,
    setRecoveryConfigured,
    setWizardOpen,
  ]);

  // 开机：鉴权 + 拉取服务器数据
  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      const hasToken = hasValidLocalToken();
      const requiredP = hasToken ? Promise.resolve(true) : isLoginRequired();
      const remoteP = fetchExamsFromServer();
      const userP = hasToken ? refreshAdminUser() : Promise.resolve(null);
      // 会话失效时保留当前板块（例如刷新时正好掉线），登录后回到原处而不是默认板块。
      // 直接读 window.location：这条路径不该把 pathname 加进 effect 依赖——那会让
      // 每次切板块都重跑整段开机流程（重拉快照 + 重新对账）。
      const loginTarget = () =>
        `/login?next=${encodeURIComponent(`${window.location.pathname}${window.location.search}`)}`;

      const required = await requiredP;
      if (cancelled) return;
      if (required && !hasValidLocalToken()) {
        navigate(loginTarget(), { replace: true });
        return;
      }
      const verifiedUser = await userP;
      if (cancelled) return;
      if (required && !verifiedUser) {
        navigate(loginTarget(), { replace: true });
        return;
      }
      if (verifiedUser?.mustChangePassword) {
        setAdminUser(verifiedUser);
        setReady(true);
        navigate(adminSectionUrl({ tab: 'users', extra: { password: '1' } }), { replace: true });
        return;
      }
      setAdminUser(verifiedUser ?? OPEN_ADMIN);
      setReady(true);

      const remote = await remoteP;
      if (cancelled) return;
      if (remote) setCloudReadConfirmed(true);
      const pendingSync = getPendingExamSync();

      // 本地还有待同步的改动（含「删除草稿」）时绝不能用云端快照整体覆盖本地：
      // 覆盖会把本机刚删掉的考试复活（表现就是"本机显示删除、刷新又出现"）。
      // 待同步一律交给 pushToServer，真冲突由它的三方合并处理。
      if (remote && !pendingSync) {
        applyRemoteSnapshot(remote, { preserveEmptyMajors: true });
        pendingRef.current = false;
        setSync('saved');
      } else if (pendingSync) {
        pendingRef.current = true;
        const localExam = getAppSettings().exam;
        void pushToServer(localExam.majors, localExam.activeMajorId);
        void pushWeeklyToServer({
          scheduleMode: localExam.scheduleMode,
          weeklyPlans: localExam.weeklyPlans,
          activeWeeklyPlanId: localExam.activeWeeklyPlanId,
          activeWeeklyPlanIdByClassId: localExam.activeWeeklyPlanIdByClassId,
          grades: localExam.grades,
          classes: localExam.classes,
          weeklyConflictPolicy: localExam.weeklyConflictPolicy,
        });
      } else {
        setSync(remote ? 'saved' : 'offline');
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [
    location.search,
    navigate,
    pushToServer,
    pushWeeklyToServer,
    applyRemoteSnapshot,
    pendingRef,
    setAdminUser,
    setCloudReadConfirmed,
    setReady,
    setSync,
  ]);

  // 网络状态：回线时自动回推未同步变更
  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      if (pendingRef.current) {
        void pushToServer(stateRef.current.majors, stateRef.current.activeMajorId);
        void pushWeeklyToServer(weeklyStateRef.current);
      }
    };
    const goOffline = () => {
      setOnline(false);
      setSync('offline');
    };
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, [pushToServer, pushWeeklyToServer, setOnline, setSync, pendingRef, stateRef, weeklyStateRef]);
}
