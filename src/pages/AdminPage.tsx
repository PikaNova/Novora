import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Watermark from '../components/Watermark';
import {
  isOwnQuickTemporaryMajor as isOwnQuickTemporaryMajorCheck,
  isQuickTemporaryMajorFullyInScope,
} from '../utils/majorOwnership';
import type { MajorExam } from '../types';
import { getAppSettings, updateAlertsSettings, updateExamSettings } from '../utils/appSettings';
import {
  adminCan,
  CLOUD_VERSION_EVENT,
  fetchExamsFromServer,
  getCloudSnapshot,
  saveExamsToServer,
  takeGeneratedRecoveryKey,
} from '../services/examService';
import { clearPendingExamSync, getPendingExamSync } from '../services/examOutbox';
import AdminDeviceSetupPrompt from '../components/AdminDeviceSetupPrompt';
import InitializationWizard, {
  type InitializationCompletion,
  type InitializationPasswordChange,
} from '../components/InitializationWizard';
import AccessDenied from '../components/AccessDenied';
import SchedulePrintPreview from '../components/SchedulePrintPreview';
import LoadingState from '../components/LoadingState';
import QuickMajorPublishModal from '../components/QuickMajorPublishModal';
import MajorBatchAddModal from '../components/MajorBatchAddModal';
import MajorEditorModal from '../components/major/MajorEditorModal';
import NoticePortal from '../components/NoticePortal';
import TimeRangePickerModal from '../components/TimeRangePickerModal';
import { notify } from '../services/notify';
import { formatApiError } from '../services/apiError';
import { runExamRecordAction, type ExamRecordListEntry } from '../services/examRecords';
import { genWeeklyOverrideId, getShanghaiDateKey, isoWeekdayOfDateKey } from '../utils/weeklySchedule';
import type { WeeklyOccurrenceActionInput } from '../components/ExamRecordsPanel';
import { examWindowFromItems } from '../utils/examWindow';
import { resolveExamEditTarget } from '../utils/examRecordEditTarget';
import { confirmDialog } from '../services/appDialog';
import { changeOwnPassword } from '../services/adminUsers';
import type { InitializationResult } from '../utils/initializationData';
import { useBackdropDismiss } from '../hooks/useBackdropDismiss';
import type { AdminTab, ExamCenterView, WeeklyExamOverride } from '../types/exam';
import { subjectAppliesToClass } from '../types/school';
import '../styles/admin.css';
import '../styles/admin-wizard-mobile-fix.css';
import '../styles/admin-track-additions.css';
import '../styles/admin-design.css';
import {
  fmtAnnTime,
  phase,
  readPendingWizardDraft,
  shouldShowWizardDraftHint,
  syncMajorStateRef,
  writePendingWizardDraft,
} from '../hooks/admin/adminPageUtils';
import { findMajorConflicts, findMajorConflictItemKeys } from '../utils/examConflicts';
import { getMajorExamLock } from '../utils/majorExamLock';
import type { SyncState } from '../hooks/admin/adminPageUtils';
import type { ExamSavePayload } from '../shared/examContracts';
import { useAdminAuthSession } from '../hooks/admin/useAdminAuthSession';
import { useAnnouncements } from '../hooks/admin/useAnnouncements';
import { useAdminModals } from '../hooks/admin/useAdminModals';
import {
  ADMIN_TAB_LABELS,
  canAccessAdminTab,
  adminSectionUrl,
  firstPermittedAdminTab,
  resolveAdminRoute,
} from '../hooks/admin/adminRoutes';
import { useInitializationWizard } from '../hooks/admin/useInitializationWizard';
import { useAlertsSettings } from '../hooks/admin/useAlertsSettings';
import { useWeeklyScheduleSync } from '../hooks/admin/useWeeklyScheduleSync';
import { useMajorScheduleActions, type MajorModal } from '../hooks/admin/useMajorScheduleActions';
import { useExamItemActions } from '../hooks/admin/useExamItemActions';
import { useSchoolStructureActions } from '../hooks/admin/useSchoolStructureActions';
import { useMajorImportExport } from '../hooks/admin/useMajorImportExport';
import { useAdminSyncEngine } from '../hooks/admin/useAdminSyncEngine';
import { nowMs } from '../utils/timeSource';

import MajorTabPanel, { STATUS } from '../components/major/MajorTabPanel';
import { AdminHeader, AdminMobileNav, SYNC_META } from '../components/admin/AdminChrome';
import { MajorModalWizard } from '../components/admin/MajorModalWizard';
import { AlertsSettingsModal } from '../components/admin/AlertsSettingsModal';
import { AdminTabBar } from '../components/admin/AdminTabBar';
import ExamCenterNav, { examCenterViews } from '../components/exam-center/ExamCenterNav';
import CurrentExamPanel from '../components/exam-center/CurrentExamPanel';
import { AdminContextBar } from '../components/admin/AdminContextBar';
import { AdminAnnounceDialog } from '../components/admin/AdminAnnounceDialog';
import { AdminIncompletePrompt } from '../components/admin/AdminIncompletePrompt';
import { AiImportModal } from '../components/admin/AiImportModal';
import { GradeAdminSetupPromptModal } from '../components/admin/GradeAdminSetupPromptModal';
import ExamRecordsPanel from '../components/ExamRecordsPanel';
import {
  DeleteItemConfirm,
  DeleteMajorConfirm,
  DeleteQuickMajorConfirm,
  DeleteSelectedConfirm,
} from '../components/admin/AdminConfirmDialogs';

const OverviewPanel = lazy(() => import('../components/OverviewPanel'));
const DashboardPanel = lazy(() => import('../components/DashboardPanel'));
const WeeklyPanel = lazy(() => import('../components/WeeklyPanel'));
const ClassManagementPanel = lazy(() => import('../components/ClassManagementPanel'));
const DeviceStatusPanel = lazy(() => import('../components/DeviceStatusPanel'));
const UserManagementPanel = lazy(() => import('../components/UserManagementPanel'));
const SchoolAnnouncementsPanel = lazy(() => import('../components/SchoolAnnouncementsPanel'));

const MAJOR_DURATION_PRESETS = [45, 60, 75, 90, 120, 150];

export default function AdminPage() {
  const backdropProps = useBackdropDismiss();
  const navigate = useNavigate();
  const location = useLocation();
  const { section: sectionParam, view: viewParam } = useParams<{ section?: string; view?: string }>();
  const initial = getAppSettings().exam;
  // 未初始化学校结构时先落到「年级与班级」，其余情况默认仪表盘。
  const defaultTab: AdminTab = initial.grades.length === 0 || initial.classes.length === 0 ? 'classes' : 'overview';
  /**
   * 当前板块与考试中心视图都来自 URL（`/admin/<板块>[/<视图>]`）。
   *
   * 这里只解析 URL 请求了什么；未指定板块（`/admin`、旧 `?tab=` 链接）时先用 `defaultTab`
   * 占位，等权限就绪后再按 `firstPermittedAdminTab` 决定落点（见下面的 adminTab）。
   * 解析失败/写法不规范时由 URL 规范化 effect 改写成规范路径。
   */
  const route = useMemo(
    () =>
      resolveAdminRoute({
        section: sectionParam,
        view: viewParam,
        legacyTab: new URLSearchParams(location.search).get('tab') ?? undefined,
        legacyView: new URLSearchParams(location.search).get('view') ?? undefined,
        fallbackTab: defaultTab,
      }),
    [sectionParam, viewParam, location.search, defaultTab],
  );
  // 兼容旧签名：年级管理员引导弹窗与「去配置班级」只要「切到某板块」，实际由路由完成。
  const setAdminTab = useCallback(
    (tab: AdminTab) => navigate(adminSectionUrl({ tab, search: location.search })),
    [navigate, location.search],
  );

  // ---- 跨领域基础设施：indirection refs（打破 Hook 间的初始化顺序环依赖）----
  const stateRef = useRef<{ majors: MajorExam[]; activeMajorId: string }>({
    majors: initial.majors,
    activeMajorId: initial.activeMajorId,
  });
  const majorTimeFlowAnchorRef = useRef<HTMLButtonElement | null>(null);
  const pendingRef = useRef(false);
  const examPushChainRef = useRef<Promise<void>>(Promise.resolve());
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const weeklySaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitRef = useRef<(ms: MajorExam[], activeId: string, immediate?: boolean, syncLabel?: string) => void>(
    () => {},
  );
  // 占位实现：真实 buildPayload 在下面 `buildPayloadRef.current = buildPayload` 处回填，
  // 调用方都在挂载后的回调里使用，所以这里只需要一个类型正确的空壳。
  const buildPayloadRef = useRef<(ms: MajorExam[], activeId: string) => ExamSavePayload>(() => ({}) as ExamSavePayload);
  const setMajorsRef = useRef<(ms: MajorExam[]) => void>(() => {});
  const setActiveMajorIdRef = useRef<(id: string) => void>(() => {});
  const editingRef = useRef<{ name: string } | null>(null);
  const setEditingRef = useRef<(value: unknown) => void>(() => {});

  // ---- 云同步基础状态（多个领域 Hook 都需要写入，故不归属单个 Hook）----
  const [sync, setSync] = useState<SyncState>('loading');
  const [examScheduleRevision, setExamScheduleRevision] = useState(0);
  const handleExamScheduleChanged = useCallback((phase: 'local' | 'saved') => {
    if (phase === 'saved') setExamScheduleRevision((value) => value + 1);
  }, []);
  const [cloudReadConfirmed, setCloudReadConfirmed] = useState(false);
  const [online, setOnline] = useState<boolean>(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [recoveryConfigured, setRecoveryConfigured] = useState<boolean | null>(null);
  const [adminNow, setAdminNow] = useState(() => nowMs());
  const [publishBusy, setPublishBusy] = useState(false);
  /**
   * 「分考试编辑器」的弹窗开关。编辑器面板本体（MajorTabPanel）与整页兜底
   * （深链 /admin/exam/editor）都不变，弹窗只是它的第二个容器：
   * 从考试中心或向导进来时叠在当前视图上，关掉即回到原处。
   */
  const [editorModalOpen, setEditorModalOpen] = useState(false);
  // 向导第 1 步会把草稿写进库、收起弹窗并直接进编辑器；用这个标记避免重复建草稿，
  // 同时记住这次的填写内容（wizardSnapshotRef），好在右下角提示里点「下一步」回到确认步骤。
  const [wizardDraftCreated, setWizardDraftCreated] = useState(false);
  // 向导创建后的唯一编辑目标。不能从 selectedGradeId/列表首项反推，否则跨年级创建时会串场。
  const [wizardTargetMajorId, setWizardTargetMajorId] = useState('');
  /** 第 1 步建出来的那条草稿 id；用户之后在编辑器里切换考试时，提示条仍指向它。 */
  const wizardDraftIdRef = useRef('');
  const wizardSnapshotRef = useRef<NonNullable<MajorModal> | null>(null);
  useEffect(() => {
    const timer = window.setInterval(() => setAdminNow(nowMs()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  // ---- 领域 Hook 编排（顺序即依赖顺序）----
  const auth = useAdminAuthSession();
  const {
    ready,
    setReady,
    adminUser,
    setAdminUser,
    currentDeviceBinding,
    gradeAdminSetupPromptOpen,
    setGradeAdminSetupPromptOpen,
  } = auth;

  const announcements = useAnnouncements();
  const { announceOpen, setAnnounceOpen, anns, annLoading, annError } = announcements;

  /**
   * URL 是否明确指定了板块（含旧 `?tab=` 深链）。没有指定时才做「第一个有权限的板块」
   * 兜底——明确指定的板块即使没权限也按「无权访问」处理，不静默改到别的页。
   */
  const adminTab = useMemo(
    () =>
      route.explicit ? route.tab : firstPermittedAdminTab((permission) => adminCan(permission, adminUser), defaultTab),
    [route.explicit, route.tab, adminUser, defaultTab],
  );
  const examView = adminTab === 'exam' ? route.examView : null;
  /**
   * URL 规范化：补上默认视图（`/admin/exam` → `/admin/exam/current`）、把旧 `?tab=` 深链
   * 改写成路径、纠正无效板块，并把强制改密改到「用户与权限」。
   *
   * 用 replace 不占历史记录，且只在当前地址与规范形态不一致时跳一次，不会来回抖。
   * 必须等权限就绪后再猜落点，否则会把没权限的用户送到默认板块的无权页。
   */
  useEffect(() => {
    if (!ready || !adminUser) return;
    const target =
      adminUser.mustChangePassword && adminTab !== 'users'
        ? adminSectionUrl({ tab: 'users', search: location.search, extra: { password: '1' } })
        : adminSectionUrl({ tab: adminTab, view: examView, search: location.search });
    if (`${location.pathname}${location.search}` !== target) navigate(target, { replace: true });
  }, [ready, adminUser, adminTab, examView, location.pathname, location.search, navigate]);

  const modals = useAdminModals({
    adminUser,
    navigate,
    locationSearch: location.search,
  });
  const {
    deniedModule,
    setDeniedModule,
    moreOpen,
    setMoreOpen,
    moreMenuStyle,
    moreTriggerRef,
    placeMoreMenu,
    selectAdminTab,
    openMyAccount,
  } = modals;

  const wizard = useInitializationWizard({
    initialValue: initial.initialization,
    navigate,
  });
  const { initialization, setInitialization, initializationRef, wizardOpen, setWizardOpen, finalizeInitialization } =
    wizard;

  const alertsSettings = useAlertsSettings({ stateRef, commitRef });
  const {
    alerts,
    setAlerts,
    alertsRef,
    alertsOpen,
    setAlertsOpen,
    alertsSection,
    setAlertsSection,
    setAlertsEnabled,
    setAlertsDuration,
    updateStateCfg,
    addCustomReminder,
    updateCustomReminder,
    removeCustomReminder,
    resetAlerts,
  } = alertsSettings;

  const weekly = useWeeklyScheduleSync({
    adminUser,
    initial: {
      scheduleMode: initial.scheduleMode,
      weeklyPlans: initial.weeklyPlans,
      activeWeeklyPlanId: initial.activeWeeklyPlanId,
      activeWeeklyPlanIdByClassId: initial.activeWeeklyPlanIdByClassId,
      grades: initial.grades,
      classes: initial.classes,
      weeklyConflictPolicy: initial.weeklyConflictPolicy,
    },
    navigate,
    stateRef,
    pendingRef,
    examPushChainRef,
    weeklySaveTimer,
    buildPayloadRef,
    setMajorsRef,
    setActiveMajorIdRef,
    setSync,
  });
  const {
    scheduleMode,
    setScheduleMode,
    weeklyPlans,
    setWeeklyPlans,
    activeWeeklyPlanId,
    setActiveWeeklyPlanId,
    activeWeeklyPlanIdByClassId,
    setActiveWeeklyPlanIdByClassId,
    grades,
    setGrades,
    classes,
    setClasses,
    weeklyConflictPolicy,
    setWeeklyConflictPolicy,
    weeklyStateRef,
    hasAllScope,
    visibleGrades,
    visibleClasses,
    visibleClassIds,
    visibleWeeklyPlans,
    pushWeeklyToServer,
    commitWeekly,
    handleScheduleModeChange,
    handleSaveWeeklyPlans,
  } = weekly;

  const major = useMajorScheduleActions({
    adminUser,
    initialMajors: initial.majors,
    initialActiveMajorId: initial.activeMajorId,
    initialSelectedGradeId: initial.selectedGradeId || initial.grades[0]?.id || '',
    initialSelectedClassId: initial.selectedClassId,
    classes,
    visibleGrades,
    visibleClasses,
    visibleClassIds,
    hasAllScope,
    alertsRef,
    setAlerts,
    weeklyStateRef,
    initializationRef,
    navigate,
    pendingRef,
    examPushChainRef,
    saveTimer,
    stateRef,
    setSync,
    onScheduleChanged: handleExamScheduleChanged,
    editingRef,
    setEditingRef,
  });
  const {
    majors,
    setMajors,
    activeMajorId,
    setActiveMajorId,
    editingMajorId,
    setEditingMajorId,
    selectedGradeId,
    setSelectedGradeId,
    selectedClassId,
    setSelectedClassId,
    majorModal,
    setMajorModal,
    majorModalStep,
    setMajorModalStep,
    keepWizardStepOnNextOpen,
    majorError,
    setMajorError,
    deleteMajorOpen,
    setDeleteMajorOpen,
    quickMajorDeleteTarget,
    setQuickMajorDeleteTarget,
    majorPrintOpen,
    setMajorPrintOpen,
    quickMajorOpen,
    setQuickMajorOpen,
    majorBatchAddOpen,
    setMajorBatchAddOpen,
    visibleMajors,
    scopedMajors,
    orderedScopedMajors,
    hasScopedMajor,
    activeMajor,
    items,
    subjectTrackModeEnabled,
    autoTrackClassIdsForMajorItem,
    activeMajorTrackSubjects,
    activeMajorTrackScopedCount,
    activeMajorUnsetTrackClassCount,
    changeSelectedGrade,
    changeSelectedClass,
    buildPayload,
    pushToServer,
    commit,
    commitItems,
    commitBatchMajorItems,
    commitMajorModal,
    removeMajor,
    removeQuickMajor,
    discardDraftMajor,
    publishQuickMajor,
    extendQuickMajor,
    endQuickMajor,
    promoteQuickMajor,
  } = major;
  const majorConflictLabels = findMajorConflicts(scopedMajors);
  const majorConflictItemKeys = findMajorConflictItemKeys(scopedMajors);
  // 打通间接引用：其余 Hook 通过这些 ref 反向调用大型考试领域的最新实现
  commitRef.current = commit;
  buildPayloadRef.current = buildPayload;
  setMajorsRef.current = setMajors;
  setActiveMajorIdRef.current = setActiveMajorId;

  const examItem = useExamItemActions({
    items,
    activeMajor,
    commitItems,
    editingMajorId,
    adminNow,
    autoTrackClassIdsForMajorItem,
  });
  const {
    editing,
    setEditing,
    customSubjectActive,
    setCustomSubjectActive,
    majorTimeFlowOpen,
    setMajorTimeFlowOpen,
    setMajorTimeFlowInitialEnd,
    editError,
    setEditError,
    deleteTarget,
    setDeleteTarget,
    selectedItemIds,
    setSelectedItemIds,
    deleteSelectedOpen,
    setDeleteSelectedOpen,
    lastDeletedExam,
    collapsedList,
    setCollapsedList,
    longDurationConfirmed,
    setLongDurationConfirmed,
    openMajorStartTimeFlow,
    cancelMajorTimeFlow,
    commitEdit,
    setExamEnabled,
    remove,
    removeItems,
    restoreExam,
  } = examItem;
  editingRef.current = editing;
  setEditingRef.current = setEditing as (value: unknown) => void;

  const school = useSchoolStructureActions({
    weeklyStateRef,
    commitWeekly,
    grades,
    classes,
    weeklyPlans,
    selectedGradeId,
    selectedClassId,
    changeSelectedGrade,
    changeSelectedClass,
    majors,
    setMajors,
    activeMajorId,
    stateRef,
  });
  const { addGrade, addClass, addClasses, removeClass, removeClasses, removeGrade, updateClassesTrack } = school;

  const majorImportExport = useMajorImportExport({
    adminUser,
    hasScopedMajor,
    activeMajor,
    activeMajorId,
    items,
    majors,
    selectedGradeId,
    commit,
    setMoreOpen,
    setMajorError,
    setMajorModal,
  });
  const {
    importOpen,
    setImportOpen,
    majorImportStep,
    setMajorImportStep,
    openImportGuide,
    setOpenImportGuide,
    importText,
    setImportText,
    importError,
    setImportError,
    majorImportPreview,
    setMajorImportPreview,
    validateMajorImportJson,
    importJson,
    exportJson,
    openMajorImport,
  } = majorImportExport;

  const syncEngine = useAdminSyncEngine({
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
    initializationCompletedAt: initialization.completedAt,
    gradesLength: grades.length,
    classesLength: classes.length,
    setAlertsOpen,
    setAnnounceOpen,
    setWizardOpen,
    setAlerts,
    setInitialization: (value) => setInitialization(value as never),
    pushToServer,
    pushWeeklyToServer,
    setMajors,
    setActiveMajorId,
    setEditingMajorId,
    setScheduleMode,
    setWeeklyPlans,
    setActiveWeeklyPlanId,
    setActiveWeeklyPlanIdByClassId,
    setGrades,
    setClasses,
    setSelectedGradeId,
    setSelectedClassId,
    setWeeklyConflictPolicy,
  });
  void syncEngine;

  // ---- 横跨多个领域、留在编排层的逻辑 ----
  const completeInitialization = async (
    result: InitializationResult,
    passwordChange: InitializationPasswordChange,
  ): Promise<InitializationCompletion> => {
    const nextWeekly = {
      scheduleMode: result.scheduleMode,
      weeklyPlans: result.weeklyPlans,
      activeWeeklyPlanId: result.activeWeeklyPlanId,
      activeWeeklyPlanIdByClassId: result.activeWeeklyPlanIdByClassId,
      grades: result.grades,
      classes: result.classes,
      weeklyConflictPolicy,
    };
    const active = result.majors.find((item) => item.id === result.activeMajorId) ?? result.majors[0];
    const payload = {
      items: active?.items ?? [],
      title: active?.name ?? '',
      majors: result.majors,
      activeMajorId: result.activeMajorId,
      alerts: alertsRef.current,
      ...nextWeekly,
      initialization: result.initialization,
    };
    const alreadySaved = !!initializationRef.current.completedAt && grades.length > 0 && classes.length > 0;
    if (!alreadySaved) {
      setSync('saving');
      const saved = await saveExamsToServer({
        ...payload,
        action: 'initialize',
        baseUpdatedAt: getCloudSnapshot()?.updatedAt ?? 0,
      });
      if (saved === 'unauthorized') {
        navigate('/login?mode=initialize&next=/admin%3Finitialize%3D1', {
          replace: true,
        });
        return { ok: false, error: '登录状态已失效，请重新登录后继续初始化' };
      }
      if (typeof saved !== 'number') {
        setSync('error');
        const message =
          saved && saved.kind === 'error' ? formatApiError(saved.error) : '初始化数据未能写入云端，请刷新后重试。';
        notify('error', message, '初始化失败');
        return { ok: false, error: message };
      }
      setMajors(result.majors);
      setActiveMajorId(result.activeMajorId);
      setEditingMajorId(result.activeMajorId);
      setScheduleMode(result.scheduleMode);
      setWeeklyPlans(result.weeklyPlans);
      setActiveWeeklyPlanId(result.activeWeeklyPlanId);
      setActiveWeeklyPlanIdByClassId(result.activeWeeklyPlanIdByClassId);
      setGrades(result.grades);
      setClasses(result.classes);
      setSelectedGradeId('');
      setSelectedClassId('');
      setInitialization(result.initialization);
      syncMajorStateRef(stateRef, result.majors, result.activeMajorId);
      weeklyStateRef.current = nextWeekly;
      initializationRef.current = result.initialization;
      updateExamSettings({
        ...payload,
        selectedGradeId: '',
        selectedClassId: '',
        updatedAt: saved,
      });
      clearPendingExamSync();
      pendingRef.current = false;
      setSync('saved');
    }
    try {
      await changeOwnPassword(passwordChange.currentPassword, passwordChange.newPassword);
    } catch (error) {
      const message = error instanceof Error ? error.message : '超级管理员密码修改失败';
      notify('error', message, '学校信息已保存，请重新确认当前密码');
      return { ok: false, error: `学校信息已保存，但密码修改失败：${message}` };
    }
    return { ok: true, recoveryKey: takeGeneratedRecoveryKey() || undefined };
  };

  /**
   * 刷新后恢复「向导还没走完」的状态。向导的快照与标记只在内存里，Service Worker 更新
   * 或手动刷新都会丢；丢了以后提示条不再出现、`resumeMajorWizard` 也因快照为空静默返回，
   * 用户编辑完科目就回不到确认步骤（新流程下草稿已无发布入口）。
   */
  useEffect(() => {
    const pending = readPendingWizardDraft();
    if (!pending) return;
    wizardDraftIdRef.current = pending.id;
    setWizardTargetMajorId(pending.id);
    wizardSnapshotRef.current = { mode: 'add', name: pending.name, targetGradeIds: pending.targetGradeIds };
    setWizardDraftCreated(true);
  }, []);

  /**
   * 向导第 3 步建的草稿：先记住它的 id（并落到 localStorage，供刷新后恢复），用户之后在
   * 编辑器里切换考试时提示条也不会指错；一旦这条草稿被删掉（用户在考试安排里删了它），
   * 立刻结束向导流程——否则提示条上的「下一步」会把当时正在编辑的另一场考试当成它来发布。
   */
  useEffect(() => {
    // 标记为 false 时不在这里清 ref/storage：挂起状态要活到向导真正结束（发布、取消、草稿被删），
    // 而这些路径都会显式清理；在这里清会误伤「刷新后刚恢复」的那一帧。
    if (!wizardDraftCreated) return;
    if (!wizardDraftIdRef.current) {
      if (!editingMajorId) return;
      wizardDraftIdRef.current = editingMajorId;
      const snapshot = wizardSnapshotRef.current;
      if (snapshot) {
        writePendingWizardDraft({
          id: editingMajorId,
          name: snapshot.name,
          targetGradeIds: snapshot.targetGradeIds,
        });
      }
      return;
    }
    // 快照还没载入时 majors 会是空的，先不动，否则会把挂起状态误清掉。
    if (!majors.length) return;
    if (majors.some((item) => item.id === wizardDraftIdRef.current)) return;
    wizardDraftIdRef.current = '';
    setWizardTargetMajorId('');
    wizardSnapshotRef.current = null;
    writePendingWizardDraft(null);
    setWizardDraftCreated(false);
  }, [editingMajorId, majors, wizardDraftCreated]);

  const can = (permission: string) => Boolean(adminUser && adminCan(permission, adminUser));
  const availableExamViews = examCenterViews(can);
  useEffect(() => {
    if (!ready || !adminUser || adminTab !== 'exam' || !route.examView) return;
    if (!availableExamViews.includes(route.examView)) {
      navigate(adminSectionUrl({ tab: 'exam', view: availableExamViews[0], search: location.search }), {
        replace: true,
      });
    }
  }, [ready, adminUser, adminTab, route.examView, availableExamViews, navigate, location.search]);

  // The device heartbeat advertises the current server snapshot version. The
  // classroom sync hook consumes it, but the admin exam center also needs the
  // updated schedule so its timeline does not stay on the boot snapshot.
  const appliedAdminSnapshotVersion = useRef(Math.max(getCloudSnapshot()?.updatedAt ?? 0, initial.updatedAt ?? 0));
  const adminSnapshotRefreshRef = useRef(false);
  useEffect(() => {
    if (!ready || adminTab !== 'exam') return;
    let cancelled = false;
    const refreshSnapshot = async (event: Event) => {
      const version = Number((event as CustomEvent<{ version?: unknown }>).detail?.version);
      if (!Number.isFinite(version) || version <= appliedAdminSnapshotVersion.current) return;
      if (pendingRef.current || getPendingExamSync() || editingRef.current || editorModalOpen || majorModal) return;
      if (adminSnapshotRefreshRef.current) return;
      adminSnapshotRefreshRef.current = true;
      try {
        const remote = await fetchExamsFromServer(undefined, { fresh: true });
        if (cancelled || !remote || remote.updatedAt <= appliedAdminSnapshotVersion.current) return;
        if (pendingRef.current || getPendingExamSync() || editingRef.current || editorModalOpen || majorModal) return;
        const updates: Record<string, unknown> = {
          items: remote.items,
          title: remote.title,
          majors: remote.majors,
          activeMajorId: remote.activeMajorId,
          updatedAt: remote.updatedAt,
        };
        if (remote.scheduleMode !== undefined) updates.scheduleMode = remote.scheduleMode;
        if (remote.weeklyPlans !== undefined) updates.weeklyPlans = remote.weeklyPlans;
        if (remote.activeWeeklyPlanId !== undefined) updates.activeWeeklyPlanId = remote.activeWeeklyPlanId;
        if (remote.activeWeeklyPlanIdByClassId !== undefined)
          updates.activeWeeklyPlanIdByClassId = remote.activeWeeklyPlanIdByClassId;
        if (remote.grades !== undefined) updates.grades = remote.grades;
        if (remote.classes !== undefined) updates.classes = remote.classes;
        if (remote.initialization !== undefined) updates.initialization = remote.initialization;
        if (remote.weeklyConflictPolicy !== undefined) updates.weeklyConflictPolicy = remote.weeklyConflictPolicy;
        if (remote.majorExamCreationLockEnabled !== undefined)
          updates.majorExamCreationLockEnabled = remote.majorExamCreationLockEnabled;
        if (remote.majorBatchPresets !== undefined) updates.majorBatchPresets = remote.majorBatchPresets;
        if (remote.designPolicy !== undefined) updates.designPolicy = remote.designPolicy;
        updateExamSettings(updates as never);
        if (remote.alerts) updateAlertsSettings(remote.alerts);
        const merged = getAppSettings().exam;
        const nextActiveMajorId = merged.activeMajorId || merged.majors[0]?.id || '';
        syncMajorStateRef(stateRef, merged.majors, nextActiveMajorId);
        setMajors(merged.majors);
        setActiveMajorId(nextActiveMajorId);
        setEditingMajorId((current) =>
          merged.majors.some((item) => item.id === current) ? current : nextActiveMajorId,
        );
        setScheduleMode(merged.scheduleMode);
        setWeeklyPlans(merged.weeklyPlans);
        setActiveWeeklyPlanId(merged.activeWeeklyPlanId);
        setActiveWeeklyPlanIdByClassId(merged.activeWeeklyPlanIdByClassId);
        setGrades(merged.grades);
        setClasses(merged.classes);
        setWeeklyConflictPolicy(merged.weeklyConflictPolicy);
        setInitialization(merged.initialization);
        if (remote.alerts) setAlerts(getAppSettings().alerts);
        appliedAdminSnapshotVersion.current = remote.updatedAt;
      } finally {
        adminSnapshotRefreshRef.current = false;
      }
    };
    const onCloudVersion = (event: Event) => void refreshSnapshot(event);
    window.addEventListener(CLOUD_VERSION_EVENT, onCloudVersion);
    return () => {
      cancelled = true;
      window.removeEventListener(CLOUD_VERSION_EVENT, onCloudVersion);
    };
  }, [
    ready,
    adminTab,
    editorModalOpen,
    majorModal,
    setMajors,
    setActiveMajorId,
    setEditingMajorId,
    setScheduleMode,
    setWeeklyPlans,
    setActiveWeeklyPlanId,
    setActiveWeeklyPlanIdByClassId,
    setGrades,
    setClasses,
    setWeeklyConflictPolicy,
    setInitialization,
    setAlerts,
    stateRef,
  ]);

  if (!ready || !adminUser)
    return <LoadingState kind="auth" title="正在获取权限" message="正在确认你的后台管理范围…" />;

  const backToAdmin = () => {
    setDeniedModule('');
    navigate('/admin', { replace: true });
  };
  /**
   * 深链到没有权限的板块（`/admin/devices` 或旧 `?tab=devices`）时保留「无权访问」提示，
   * 不静默改到别的页。强制改密例外：那条路径由 URL 规范化改成「用户与权限」。
   */
  const deniedTab =
    route.explicit && !adminUser.mustChangePassword && adminTab !== 'users' && !canAccessAdminTab(adminTab, can)
      ? adminTab
      : null;
  const deniedLabel = deniedModule || (deniedTab ? ADMIN_TAB_LABELS[deniedTab] : '');
  if (deniedLabel) return <AccessDenied moduleName={deniedLabel} onBack={backToAdmin} />;

  const isOwnQuickTemporaryMajor = (major: MajorExam) => isOwnQuickTemporaryMajorCheck(major, adminUser?.id);
  const canEndQuickTemporaryMajorInScope = (major: MajorExam) =>
    isQuickTemporaryMajorFullyInScope(
      major,
      (classId) => visibleClasses.some((item) => item.id === classId),
      (gradeId) => visibleGrades.some((item) => item.id === gradeId),
    );
  // 已归档的考试是只读历史（T-284-01）：即便有编辑权限也不给编辑，需先取消归档。
  const canEditActiveMajor =
    activeMajor?.archivedAt == null &&
    (can('major.edit') || (can('major.quick_create') && isOwnQuickTemporaryMajor(activeMajor)));
  const canDeleteActiveMajor =
    can('major.delete') || (can('major.quick_create') && isOwnQuickTemporaryMajor(activeMajor));
  const canQuickPublish = can('major.create') || can('major.quick_create');
  const canEditExamRecord = (record: { source: 'regular' | 'quick'; createdBy: number | null }) =>
    can('major.edit') ||
    (can('major.quick_create') &&
      record.source === 'quick' &&
      record.createdBy != null &&
      record.createdBy === adminUser?.id);
  // 考试中心的内部板块：前三个是同一份列表的三个口径，weekly/editor 复用现有面板。
  const selectExamView = (view: ExamCenterView) => {
    setDeniedModule('');
    navigate(adminSectionUrl({ tab: 'exam', view, search: location.search }));
  };
  const examViewActive =
    adminTab === 'exam'
      ? examView && availableExamViews.includes(examView)
        ? examView
        : availableExamViews[0]
      : availableExamViews[0];
  const examListView: 'current' | 'schedule' | 'history' =
    examViewActive === 'schedule' || examViewActive === 'history' ? examViewActive : 'current';
  // 「创建考试」按类型分流到已有的创建流程：大型考试进编辑器并直接开新建向导。
  const openExamCreate = (kind: 'major' | 'quick' | 'weekly') => {
    if (kind === 'weekly') {
      selectExamView('weekly');
      return;
    }
    if (kind === 'quick') {
      setQuickMajorOpen(true);
      return;
    }
    setMajorModal({ mode: 'add', name: '', targetGradeIds: selectedGradeId ? [selectedGradeId] : [] });
    setWizardTargetMajorId('');
    setWizardDraftCreated(false);
    setMajorModalStep(0);
    setMajorError('');
  };
  // 科目时间 → 考试窗口：启用科目里最早的开始、最晚的结束。大型考试此前从不写窗口，
  // 导致「当前考试」为空、延长也用不了；向导第 3 步补上这个字段。
  const wizardTargetMajor = wizardTargetMajorId ? majors.find((major) => major.id === wizardTargetMajorId) : undefined;
  const wizardActiveMajor = wizardTargetMajor ?? activeMajor;
  const wizardItems = wizardActiveMajor?.items ?? [];
  const majorWindow = examWindowFromItems(wizardItems);
  const createDraftAndContinue = () => {
    if (majorModal?.mode !== 'add') return;
    if (wizardDraftCreated) {
      setMajorModalStep(3);
      return;
    }
    const snapshot = { ...majorModal };
    wizardSnapshotRef.current = snapshot;
    // 新一轮向导：先清掉上一次可能留下的 id/挂起记录，等这条草稿落库后再记下它的 id。
    wizardDraftIdRef.current = '';
    writePendingWizardDraft(null);
    const createdId = commitMajorModal(() => {});
    if (!createdId) return;
    setWizardTargetMajorId(createdId);
    wizardDraftIdRef.current = createdId;
    writePendingWizardDraft({
      id: createdId,
      name: snapshot.name,
      targetGradeIds: snapshot.targetGradeIds,
    });
    setWizardDraftCreated(true);
    // 第 3 步（科目与时间）不在向导里编辑：草稿已经落库，收起向导、用编辑器弹窗填科目，
    // 右下角留一条常驻提示；填完点提示里的「下一步」回到向导的「确认」步骤，再保存或发布。
    // 弹窗关掉后人还停在原视图（不再换页），提示条就在原地不动。
    setMajorModal(null);
    setMajorModalStep(3);
    setEditorModalOpen(true);
  };
  /**
   * 提示条里的「下一步」：把向导恢复到确认步骤。
   * 快照通常还在内存里；真丢了（例如恢复流程只找回了草稿 id）就用那条草稿本身的
   * 名称与适用范围重建一份——确认步骤只需要这两项加科目清单，其余来自实时数据。
   */
  const resumeMajorWizard = () => {
    const snapshot =
      wizardSnapshotRef.current ??
      (() => {
        const draft = majors.find((item) => item.id === wizardDraftIdRef.current);
        if (!draft) return null;
        return { mode: 'add' as const, name: draft.name, targetGradeIds: draft.targetGradeIds ?? [] };
      })();
    if (!snapshot) return;
    setWizardTargetMajorId(wizardDraftIdRef.current);
    wizardSnapshotRef.current = snapshot;
    setMajorError('');
    setMajorModalStep(3);
    // 告诉 hook：这次打开是「恢复」而不是「新开向导」，别把步骤打回第一步。
    keepWizardStepOnNextOpen();
    setMajorModal(snapshot);
  };
  /**
   * 编辑器弹窗底部那枚「去确认并发布」：先关掉弹窗再恢复向导，
   * 否则向导会开在弹窗之上、看起来像两层套娃。
   */
  const goToWizardConfirmFromEditor = () => {
    setEditorModalOpen(false);
    resumeMajorWizard();
  };
  /**
   * 复制/记录动作走的是记录接口，完成后记录列表会先更新，而后台编辑器使用的 majors 快照
   * 可能还没收到同一轮云端同步。编辑或删除刚复制的草稿前按需强制读一次，避免把「尚未回灌」
   * 误报成「考试已丢失」。
   */
  const refreshMajorSnapshot = async (): Promise<MajorExam[] | null> => {
    const remote = await fetchExamsFromServer(undefined, { fresh: true });
    if (!remote) return null;
    const nextActiveMajorId = remote.activeMajorId || remote.majors[0]?.id || '';
    syncMajorStateRef(stateRef, remote.majors, nextActiveMajorId);
    setMajors(remote.majors);
    setActiveMajorId(nextActiveMajorId);
    setEditingMajorId((current) => (remote.majors.some((item) => item.id === current) ? current : nextActiveMajorId));
    updateExamSettings({ majors: remote.majors, activeMajorId: nextActiveMajorId, updatedAt: remote.updatedAt });
    return remote.majors;
  };

  /**
   * 删除一条草稿。入口在考试安排的草稿行与草稿详情抽屉里——以前只有「关向导时空草稿丢弃」
   * 这一条删除路径，草稿一旦留下就只能发布或一直躺着（dev 上积的那几条就是这么来的）。
   * 删除只动快照里的这场考试并推送，教室端不受影响（草稿还没发布）。
   */
  const discardExamDraft = async (record: ExamRecordListEntry): Promise<boolean> => {
    let draft = majors.find((item) => item.id === record.id);
    if (!draft) {
      const refreshed = await refreshMajorSnapshot();
      draft = refreshed?.find((item) => item.id === record.id);
    }
    if (!draft) {
      notify('warning', `「${record.name || record.id}」已不在本地考试数据里，刷新列表后再试。`, '找不到这场草稿');
      return false;
    }
    const confirmed = await confirmDialog({
      title: '删除这场草稿',
      message: `「${draft.name || draft.id}」会从考试中心移除；它还没发布，教室端不受影响。`,
      tone: 'danger',
      confirmLabel: '删除草稿',
    });
    if (!confirmed) return false;
    // 等一次真实推送：删除必须"服务端确认过"才算数。已归档的草稿会被服务端冻结，
    // 推送成功后本地也会被回灌回来（那时 hook 已经给过提示），这里就不再报"已删除"。
    const pushed = discardDraftMajor(draft);
    if (pushed) await pushed;
    const name = draft.name || draft.id;
    if (getAppSettings().exam.majors.some((item) => item.id === draft.id)) {
      // 被冻结回灌：具体原因由 useMajorScheduleActions 的"改动没有生效"提示说明。
      return false;
    }
    const stillPending = Boolean(getPendingExamSync());
    notify(
      stillPending ? 'warning' : 'success',
      stillPending
        ? `「${name}」已从本机移除，但还没同步到服务器（离线或网络不稳）；联网后会自动同步。`
        : `草稿「${name}」已删除。`,
      stillPending ? '待同步' : '已删除草稿',
    );
    return true;
  };
  /**
   * 「考试安排」里对某一次周测做单次调整：取消本次 / 临时调课 / 冲突仍然进行。
   *
   * 一条周测行可能覆盖多个班级（每个班一份计划），所以按 planIds 一起写 overrides；
   * 每份计划有自己的科目 id，按「星期几 + 原开始时间」匹配到各自的源科目。
   * 只动 overrides，周期规则本身不变——这与周测计划里的「例外日期管理」是同一套语义。
   */
  const applyWeeklyOccurrenceAction = (input: WeeklyOccurrenceActionInput) => {
    const weekday = isoWeekdayOfDateKey(input.dateKey);
    let touched = 0;
    const nextPlans = weeklyPlans.map((plan) => {
      if (!input.planIds.includes(plan.id)) return plan;
      const item = plan.items.find((entry) => entry.weekday === weekday && entry.startTime === input.startClock);
      if (!item) return plan;
      touched += 1;
      const overrideId = genWeeklyOverrideId(item.id, input.dateKey);
      const override: WeeklyExamOverride = {
        id: overrideId,
        sourceItemId: item.id,
        date: input.dateKey,
        action: input.action === 'cancel' ? 'cancel' : 'replace',
        ...(input.action === 'reschedule'
          ? {
              startTime: input.newStart ?? item.startTime,
              endTime: input.newEnd ?? item.endTime,
              targetDate: input.targetDate,
            }
          : {}),
        ...(input.action === 'force' ? { forceRunDuringMajorExam: true } : {}),
      };
      const exists = plan.overrides.some((entry) => entry.id === overrideId);
      const overrides = exists
        ? plan.overrides.map((entry) => (entry.id === overrideId ? override : entry))
        : [...plan.overrides, override];
      return { ...plan, overrides };
    });
    if (!touched) {
      notify('warning', '找不到对应的周测科目，可能计划刚被改过；刷新列表后再试。', '无法调整这次周测');
      return;
    }
    const ownerClassId = weeklyPlans.find((plan) => input.planIds.includes(plan.id))?.classId ?? selectedClassId;
    handleSaveWeeklyPlans(nextPlans, activeWeeklyPlanId, ownerClassId, true, activeWeeklyPlanIdByClassId);
    notify(
      'success',
      input.action === 'cancel'
        ? `已取消 ${input.dateKey} 这一次周测，周期规则不变。`
        : input.action === 'force'
          ? '这次周测会在大型考试期间照常进行。'
          : `已把这次周测改到 ${input.targetDate} ${input.newStart}–${input.newEnd}。`,
      '周测已调整',
    );
  };

  /**
   * 向导第 2 步的「打开编辑器 / 去编辑器逐项调整」：不再收起向导、也不再换页，
   * 改成把编辑器弹窗叠在向导之上——关掉弹窗就回到刚才那一步，草稿与填写进度都还在。
   * （以前这里会把向导整个关掉再跳页，回来后只能靠右下角提示条找回去。）
   */
  const openMajorEditor = () => {
    setMajorError('');
    setEditorModalOpen(true);
  };
  /**
   * 关闭创建向导（A 方案）。第 1 步「创建并继续」会把草稿真正落库，所以直接关掉就会在草稿区
   * 留一条空考试——dev 上攒下的那几条 111/11/77 就是这么来的。这里只对「本次向导建出来、
   * 且还没有任何科目」的草稿追问一次：保留可下次接着填，丢弃就从草稿里删掉。
   * 有科目的草稿不打扰用户，照旧保留。
   */
  const closeMajorWizard = () => {
    // 编辑器里的「设置」复用这个弹窗，但它只是重命名设置，不是新建向导。
    // 关闭设置应回到当前分考试编辑器，不能把正在编辑的考试当成空草稿追问。
    if (majorModal?.mode !== 'add') {
      setMajorModal(null);
      setMajorError('');
      return;
    }
    const draft = wizardActiveMajor;
    const isBlankDraft = wizardDraftCreated && Boolean(draft?.id) && wizardItems.length === 0;
    const reset = () => {
      setMajorModal(null);
      setWizardDraftCreated(false);
      setWizardTargetMajorId('');
      wizardDraftIdRef.current = '';
      wizardSnapshotRef.current = null;
      writePendingWizardDraft(null);
      setMajorModalStep(0);
      setMajorError('');
    };
    if (!isBlankDraft) {
      reset();
      return;
    }
    void confirmDialog({
      title: '这场草稿还没有科目',
      message: `「${draft.name}」还没填科目时间。保留它，下次可以接着填；丢弃会把它从草稿里删掉。`,
      tone: 'warning',
      confirmLabel: '丢弃草稿',
      cancelLabel: '保留',
    }).then((discard) => {
      if (discard) discardDraftMajor(draft);
      reset();
    });
  };
  // 详情抽屉的「编辑考试」：先定位到那一场（必要时把年级切过去），再进编辑器。
  // 编辑器展示的是「当前年级范围内按 editingMajorId 命中的那一场」，少了定位这一步，
  // 用户点开的就是当前范围的第一场——也就是巡检里反馈过的「这根本不是我点的那场考试」。
  const openExamRecordEditor = async (recordId: string, recordName = '') => {
    let editMajors = majors;
    let target = resolveExamEditTarget({
      majors: editMajors,
      recordId,
      currentGradeId: selectedGradeId,
      classes: visibleClasses,
    });
    if (!target) {
      const refreshed = await refreshMajorSnapshot();
      if (refreshed) {
        editMajors = refreshed;
        target = resolveExamEditTarget({
          majors: editMajors,
          recordId,
          currentGradeId: selectedGradeId,
          classes: visibleClasses,
        });
      }
    }
    if (!target) {
      notify(
        'warning',
        `「${recordName || recordId}」已不在本地考试数据里（可能刚被删除），刷新列表后再试。`,
        '找不到这场考试',
      );
      return;
    }
    if (target.gradeId && !changeSelectedGrade(target.gradeId)) return;
    setEditingMajorId(target.majorId);
    // 已经在编辑器整页（深链打开）时就地切换那一场；其余场景叠弹窗，关掉即回到原视图，
    // 筛选与滚动位置都不会丢——以前这里会换页，回来要重新找。
    if (examViewActive !== 'editor') setEditorModalOpen(true);
  };
  // 「当前考试」态势页只带得过来考试 id 与名称，复用同一套定位逻辑，避免两处各写一份。
  const editExamFromCurrent = (majorId: string, examName: string) => openExamRecordEditor(majorId, examName);
  const finishMajorWizard = async (publish: boolean) => {
    const targetMajor = wizardActiveMajor;
    if (!targetMajor?.id) return;
    setMajorError('');
    if (!publish) {
      setMajorModal(null);
      setWizardDraftCreated(false);
      setWizardTargetMajorId('');
      wizardDraftIdRef.current = '';
      wizardSnapshotRef.current = null;
      writePendingWizardDraft(null);
      setMajorModalStep(0);
      selectExamView('schedule');
      return;
    }
    if (majorWindow.start == null || majorWindow.end == null) {
      setMajorError('科目时间不完整，无法发布');
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setMajorError('当前离线，联网后再发布');
      return;
    }
    setPublishBusy(true);
    try {
      const next = majors.map((major) =>
        major.id === targetMajor.id ? { ...major, startAt: majorWindow.start, endAt: majorWindow.end } : major,
      );
      // 先把考试窗口写进快照（服务端据此推导 start_at/end_at），再发布，避免竞态。
      commit(next, targetMajor.id, false, '更新考试窗口');
      await pushToServer(next, targetMajor.id, '更新考试窗口');
      await runExamRecordAction({ id: targetMajor.id, action: 'publish' });
      notify('success', `「${targetMajor.name}」已发布，教室大屏将在下一次同步时收到安排。`, '考试已发布');
      const todayEnd = new Date(`${getShanghaiDateKey(nowMs())}T23:59:59+08:00`).getTime();
      setMajorModal(null);
      setWizardDraftCreated(false);
      setWizardTargetMajorId('');
      wizardDraftIdRef.current = '';
      wizardSnapshotRef.current = null;
      writePendingWizardDraft(null);
      setMajorModalStep(0);
      selectExamView(majorWindow.start < todayEnd ? 'current' : 'schedule');
    } catch (error) {
      setMajorError(formatApiError(error, '发布失败'));
    } finally {
      setPublishBusy(false);
    }
  };
  const editDurationMs =
    editing?.startTime && editing?.endTime
      ? new Date(editing.endTime).getTime() - new Date(editing.startTime).getTime()
      : 0;
  const isLongEdit = Number.isFinite(editDurationMs) && editDurationMs > 6 * 60 * 60 * 1000;
  const activeMajorScopeLabel = activeMajor.targetClassIds?.length
    ? `指定 ${activeMajor.targetClassIds.length} 个班级`
    : activeMajor.targetGradeIds?.length
      ? activeMajor.targetGradeIds.map((id) => grades.find((grade) => grade.id === id)?.name || id).join('、')
      : '全校';
  // 预览与导出 PDF 时，若当前正查看某个具体班级，按该班级的选科结果实时过滤
  // 科目，而不是展示整个大型考试范围内的全部科目（修复选科结果未下发到
  // 考试安排预览的问题）。
  const majorPrintClass = selectedClassId ? visibleClasses.find((item) => item.id === selectedClassId) : undefined;
  const quickScopedMajors = orderedScopedMajors.filter(
    (major) =>
      major.temporary &&
      !major.endedAt &&
      major.items.some((item) => item.enabled && new Date(item.endTime).getTime() >= adminNow),
  );
  // This value is intentionally derived without a Hook.  AdminPage renders an
  // auth loading state before the rest of the page, so a Hook here would only
  // run on the ready render and violate React's invariant that Hook order is
  // identical across renders (React error #310).
  const weeklyCreationLock = getAppSettings().exam.majorExamCreationLockEnabled
    ? getMajorExamLock(orderedScopedMajors.flatMap((major) => major.items))
    : { locked: false, name: '', endAt: null };
  // 提示条上的考试名取向导建出来的那条草稿；草稿被删掉后提示条一并撤下。
  const wizardDraftId = wizardDraftIdRef.current;
  const wizardDraft = wizardDraftId ? majors.find((item) => item.id === wizardDraftId) : undefined;
  const wizardDraftName = wizardDraft?.name || wizardSnapshotRef.current?.name || activeMajor?.name || '新考试';
  const showWizardDraftHint = shouldShowWizardDraftHint({
    draftCreated: wizardDraftCreated,
    draftId: wizardDraftId,
    draftExists: Boolean(wizardDraft),
    // 左侧“设置”打开的是重命名弹窗，不应隐藏创建流程的回程入口。
    // 只有创建向导本身打开时才让提示条让位，避免用户无法继续到确认步骤。
    modalOpen: majorModal?.mode === 'add',
    tabIsExam: adminTab === 'exam',
  });
  /**
   * 分考试编辑器面板。同一份元素用在两处：整页兜底（深链 /admin/exam/editor）与编辑器弹窗
   * （从考试中心或向导打开）。两者互斥，不会同时挂载。
   */
  /**
   * 编辑器弹窗内部还会再开一批子弹窗（批量添加 / AI 导入 / 时间选择器 / 打印预览 / 删除确认）。
   * 它们开着时，编辑器弹窗自己的 Esc 与遮罩点击要让位，避免一次关掉两层。
   */
  const editorNestedModalOpen = Boolean(
    majorBatchAddOpen ||
    majorPrintOpen ||
    majorTimeFlowOpen ||
    deleteSelectedOpen ||
    deleteMajorOpen ||
    deleteTarget ||
    quickMajorDeleteTarget ||
    importOpen,
  );

  const majorTabPanelElement = (
    <MajorTabPanel
      grades={grades}
      selectedGradeId={selectedGradeId}
      orderedScopedMajors={orderedScopedMajors}
      activeMajor={activeMajor}
      items={items}
      can={can}
      isOwnQuickTemporaryMajor={isOwnQuickTemporaryMajor}
      setMajorModal={setMajorModal}
      setMajorError={setMajorError}
      hasScopedMajor={hasScopedMajor}
      canDeleteActiveMajor={canDeleteActiveMajor}
      majors={majors}
      setDeleteMajorOpen={setDeleteMajorOpen}
      activeMajorTrackSubjects={activeMajorTrackSubjects}
      subjectTrackModeEnabled={subjectTrackModeEnabled}
      activeMajorTrackScopedCount={activeMajorTrackScopedCount}
      activeMajorUnsetTrackClassCount={activeMajorUnsetTrackClassCount}
      quickScopedMajors={quickScopedMajors}
      adminNow={adminNow}
      visibleClasses={visibleClasses}
      canEndQuickTemporaryMajorInScope={canEndQuickTemporaryMajorInScope}
      extendQuickMajor={extendQuickMajor}
      endQuickMajor={endQuickMajor}
      promoteQuickMajor={promoteQuickMajor}
      setQuickMajorDeleteTarget={setQuickMajorDeleteTarget}
      canEditActiveMajor={canEditActiveMajor}
      editing={editing}
      editError={editError}
      customSubjectActive={customSubjectActive}
      setCustomSubjectActive={setCustomSubjectActive}
      setEditing={setEditing}
      setEditError={setEditError}
      majorTimeFlowAnchorRef={majorTimeFlowAnchorRef}
      openMajorStartTimeFlow={openMajorStartTimeFlow}
      isLongEdit={isLongEdit}
      longDurationConfirmed={longDurationConfirmed}
      setLongDurationConfirmed={setLongDurationConfirmed}
      commitEdit={commitEdit}
      setMajorTimeFlowOpen={setMajorTimeFlowOpen}
      setMajorTimeFlowInitialEnd={setMajorTimeFlowInitialEnd}
      setMajorBatchAddOpen={setMajorBatchAddOpen}
      majorConflictLabels={majorConflictLabels}
      selectedItemIds={selectedItemIds}
      collapsedList={collapsedList}
      setDeleteSelectedOpen={setDeleteSelectedOpen}
      openMajorImport={openMajorImport}
      setMajorPrintOpen={setMajorPrintOpen}
      setCollapsedList={setCollapsedList}
      lastDeletedExam={lastDeletedExam}
      restoreExam={restoreExam}
      majorConflictItemKeys={majorConflictItemKeys}
      setSelectedItemIds={setSelectedItemIds}
      setExamEnabled={setExamEnabled}
      setDeleteTarget={setDeleteTarget}
    />
  );
  // 向导创建草稿后，编辑器可能在年级切换状态提交前先渲染一帧；标题直接取向导目标，
  // 避免这一帧把用户误导成正在编辑原年级的考试。保存归属仍由 editingMajorId 锁定。
  const editorTitleMajor = wizardDraftCreated && wizardTargetMajor ? wizardTargetMajor : activeMajor;

  return (
    <div className="admin-page">
      <AdminDeviceSetupPrompt
        user={adminUser}
        grades={visibleGrades}
        classes={visibleClasses}
        canBind={can('device.bind')}
      />
      <Watermark />
      <AdminHeader
        adminUser={adminUser}
        sync={sync}
        online={online}
        alertsEnabled={alerts.enabled}
        canQuickPublish={canQuickPublish}
        canCreateMajor={can('major.create')}
        canBatchAdd={adminUser.roleId === 'grade_admin' && can('user.create')}
        canReadAlerts={can('alerts.read')}
        canShowSettings={
          can('settings.read') &&
          (can('settings.edit') ||
            can('weekly.edit') ||
            can('majorBatch.preset_edit') ||
            can('alerts.edit') ||
            can('initialization.run'))
        }
        canExportMajor={adminTab === 'exam' && examViewActive === 'editor' && can('major.export')}
        showInitialization={
          can('initialization.run') && (!initialization.completedAt || grades.length === 0 || classes.length === 0)
        }
        showMajorChip={hasScopedMajor && adminTab === 'exam' && examViewActive === 'editor'}
        currentDeviceBinding={currentDeviceBinding}
        adminTab={adminTab}
        activeMajorName={activeMajor.name}
        activeMajorScopeLabel={activeMajorScopeLabel}
        itemsCount={items.length}
        moreOpen={moreOpen}
        moreTriggerRef={moreTriggerRef}
        moreMenuStyle={moreMenuStyle}
        placeMoreMenu={placeMoreMenu}
        setMoreOpen={setMoreOpen}
        can={can}
        onSelectAdminTab={selectAdminTab}
        onOpenMyAccount={openMyAccount}
        onOpenBatchAdd={() => {
          navigate(adminSectionUrl({ tab: 'users', search: location.search, extra: { batch: '1' } }));
        }}
        onQuickMajorOpen={() => setQuickMajorOpen(true)}
        onAlertsOpen={() => setAlertsOpen(true)}
        onAnnounceOpen={() => setAnnounceOpen(true)}
        onWizardOpen={() => setWizardOpen(true)}
        onExportJson={exportJson}
      />
      <div className="admin-workspace">
        <AdminTabBar
          adminTab={adminTab}
          can={can}
          selectAdminTab={selectAdminTab}
          examView={examViewActive}
          onSelectExamView={selectExamView}
        />
        <div className="admin-content">
          {/* 桌面端三个板块已经在左栏里（AdminTabBar 的缩进子项）；这里只在移动端兜底。 */}
          {adminTab === 'exam' && <ExamCenterNav view={examViewActive} can={can} onSelect={selectExamView} />}
          {adminTab === 'exam' && (examViewActive === 'weekly' || examViewActive === 'editor') && (
            <AdminContextBar
              showClassPicker={examViewActive === 'weekly'}
              showScheduleMode={false}
              can={can}
              scheduleMode={scheduleMode}
              handleScheduleModeChange={handleScheduleModeChange}
              selectedGradeId={selectedGradeId}
              changeSelectedGrade={changeSelectedGrade}
              visibleGrades={visibleGrades}
              selectedClassId={selectedClassId}
              changeSelectedClass={changeSelectedClass}
              visibleClasses={visibleClasses}
            />
          )}
          <div
            key={`${adminTab}:${examViewActive}`}
            className={`admin-body admin-tab-transition${
              (['overview', 'dashboard', 'announcements', 'classes', 'devices', 'users'] as AdminTab[]).includes(
                adminTab,
              ) ||
              (adminTab === 'exam' && ['current', 'schedule', 'history'].includes(examViewActive))
                ? ' admin-body--wide'
                : ''
            }`}
          >
            <Suspense fallback={<LoadingState kind="loading" layout="panel" />}>
              {adminTab === 'overview' ? (
                <OverviewPanel
                  user={adminUser}
                  grades={visibleGrades}
                  classes={visibleClasses}
                  majors={visibleMajors}
                  weeklyPlans={visibleWeeklyPlans}
                  syncState={sync}
                  syncLabel={SYNC_META[sync].label}
                  online={online}
                  onQuickPublish={canQuickPublish ? () => setQuickMajorOpen(true) : undefined}
                />
              ) : adminTab === 'dashboard' ? (
                <DashboardPanel />
              ) : adminTab === 'exam' && examViewActive === 'weekly' ? (
                <fieldset className="admin-permission-fieldset" disabled={!can('weekly.edit')}>
                  <WeeklyPanel
                    weeklyPlans={visibleWeeklyPlans}
                    activeWeeklyPlanId={activeWeeklyPlanId}
                    activeWeeklyPlanIdByClassId={activeWeeklyPlanIdByClassId}
                    selectedGradeId={selectedGradeId}
                    selectedClassId={selectedClassId}
                    selectedClassName={visibleClasses.find((item) => item.id === selectedClassId)?.name ?? '当前班级'}
                    classOptions={visibleClasses.map((item) => ({
                      id: item.id,
                      gradeId: item.gradeId,
                      label: `${visibleGrades.find((grade) => grade.id === item.gradeId)?.name ?? '未知年级'} · ${item.name}`,
                    }))}
                    scheduleMode={scheduleMode}
                    weeklyConflictPolicy={weeklyConflictPolicy}
                    majorItems={orderedScopedMajors.flatMap((major) => major.items)}
                    majorName={orderedScopedMajors.map((major) => major.name).join('、')}
                    creationLock={weeklyCreationLock}
                    onSavePlans={handleSaveWeeklyPlans}
                    onSelectScope={(gradeId, classId) => {
                      setSelectedGradeId(gradeId);
                      setSelectedClassId(classId);
                    }}
                    allowBatchApply={can('weekly.copy') && visibleClasses.length > 1}
                  />
                </fieldset>
              ) : adminTab === 'exam' && examViewActive === 'current' ? (
                // 「当前考试」是实时态势页：只读现在，不承担创建与列表管理。
                <CurrentExamPanel
                  majors={visibleMajors}
                  weeklyPlans={visibleWeeklyPlans}
                  grades={visibleGrades}
                  classes={visibleClasses}
                  scheduleMode={scheduleMode}
                  weeklyConflictPolicy={weeklyConflictPolicy}
                  activeWeeklyPlanId={activeWeeklyPlanId}
                  activeWeeklyPlanIdByClassId={activeWeeklyPlanIdByClassId}
                  subjectTrackModeEnabled={subjectTrackModeEnabled}
                  syncLabel={SYNC_META[sync].label}
                  syncTone={sync === 'saved' ? 'ok' : sync === 'loading' || sync === 'saving' ? 'busy' : 'warn'}
                  online={online}
                  can={can}
                  onEditExam={editExamFromCurrent}
                  onGoSchedule={() => selectExamView('schedule')}
                />
              ) : adminTab === 'exam' && examViewActive !== 'editor' ? (
                <ExamRecordsPanel
                  grades={visibleGrades}
                  classes={visibleClasses}
                  preset={examListView}
                  can={can}
                  onCreate={openExamCreate}
                  weeklyPlans={visibleWeeklyPlans}
                  weeklyPlanIdByClassId={activeWeeklyPlanIdByClassId}
                  onOpenWeeklyEditor={can('weekly.read') ? () => selectExamView('weekly') : undefined}
                  onEditRecord={
                    canEditExamRecord({ source: 'quick', createdBy: adminUser?.id ?? null })
                      ? (record) =>
                          canEditExamRecord(record) ? openExamRecordEditor(record.id, record.name) : undefined
                      : undefined
                  }
                  canEditRecord={canEditExamRecord}
                  onDeleteDraft={can('major.delete') ? discardExamDraft : undefined}
                  scheduleRevision={examScheduleRevision}
                  // 「考试安排」日程轴：本地快照 + 周测规则，用来展开场次、抑制冲突、列出科目。
                  majors={visibleMajors}
                  scheduleMode={scheduleMode}
                  weeklyConflictPolicy={weeklyConflictPolicy}
                  activeWeeklyPlanId={activeWeeklyPlanId}
                  activeWeeklyPlanIdByClassId={activeWeeklyPlanIdByClassId}
                  subjectTrackModeEnabled={subjectTrackModeEnabled}
                  onWeeklyOccurrenceAction={can('weekly.edit') ? applyWeeklyOccurrenceAction : undefined}
                />
              ) : adminTab === 'classes' ? (
                <ClassManagementPanel
                  grades={visibleGrades}
                  classes={visibleClasses}
                  weeklyPlans={visibleWeeklyPlans}
                  majors={visibleMajors}
                  onAddGrade={addGrade}
                  onRemoveGrade={removeGrade}
                  onAddClass={addClass}
                  onAddClasses={addClasses}
                  onRemoveClass={removeClass}
                  onRemoveClasses={removeClasses}
                  onUpdateClassesTrack={updateClassesTrack}
                  canManageGrades={can('school.grade_manage')}
                  canManageClasses={can('school.class_manage')}
                  canBindDevices={can('device.bind')}
                />
              ) : adminTab === 'devices' ? (
                <DeviceStatusPanel
                  canRevoke={can('device.revoke')}
                  canBind={can('device.bind')}
                  canEditDesign={hasAllScope && can('settings.edit')}
                />
              ) : adminTab === 'announcements' ? (
                <SchoolAnnouncementsPanel can={can} />
              ) : adminTab === 'users' ? (
                <UserManagementPanel
                  grades={visibleGrades}
                  classes={visibleClasses}
                  currentUser={adminUser}
                  forcePasswordChange={
                    adminUser.mustChangePassword || new URLSearchParams(location.search).get('password') === '1'
                  }
                  openBatchCreate={new URLSearchParams(location.search).get('batch') === '1'}
                />
              ) : (
                majorTabPanelElement
              )}
            </Suspense>
          </div>
        </div>
      </div>
      <AdminMobileNav adminTab={adminTab} can={can} onSelectAdminTab={selectAdminTab} onOpenMyAccount={openMyAccount} />
      {/*
        新建向导第 3 步：科目与时间在编辑器里填，弹窗先收起。这条右下角提示是回到向导
        「确认」步骤的唯一入口，所以它必须常驻——以前带「知道了」可以关掉，关掉之后
        用户就再也回不到下一步，只能去考试安排里重新找这场草稿。
        编辑器之外的考试中心板块也保留，用户顺手去查别的考试时不会丢掉回程路。
      */}
      {/*
        提醒层：永远在弹窗之上（--z-reminder），并且必须走 NoticePortal 挂到 body——
        挂在页面树里会被页面自己的层叠上下文压在弹窗下面，z-index 再高也点不到。
      */}
      {showWizardDraftHint && (
        <NoticePortal>
          <div className="admin-draft-hint" role="status" aria-live="polite">
            <div className="admin-draft-hint__body">
              <strong>「{wizardDraftName}」的科目还没填完</strong>
              <span>
                {examViewActive === 'editor'
                  ? '在编辑器里添加或修改科目与时间，编辑完成后点「下一步」继续确认并发布。'
                  : '回到「编辑考试」继续填科目与时间，或直接点「下一步」回到向导的确认步骤。'}
              </span>
            </div>
            <div className="admin-draft-hint__actions">
              <button className="admin-btn admin-btn--primary" type="button" onClick={goToWizardConfirmFromEditor}>
                下一步
              </button>
            </div>
          </div>
        </NoticePortal>
      )}
      {gradeAdminSetupPromptOpen && (
        <GradeAdminSetupPromptModal
          visibleGrades={visibleGrades}
          setGradeAdminSetupPromptOpen={setGradeAdminSetupPromptOpen}
          setAdminTab={setAdminTab}
        />
      )}
      {/*
        编辑器弹窗：考试中心的行、日程轴的行、当前考试面板、向导第 2 步都打开这一份面板。
        关掉即回到原视图（筛选与滚动位置不动）；深链 /admin/exam/editor 仍然是整页兜底，
        所以这里用 examViewActive 互斥，避免同一份面板同时挂载两次。
      */}
      {editorModalOpen && examViewActive !== 'editor' && (
        <MajorEditorModal
          title={`编辑考试 · ${editorTitleMajor?.name || '未命名考试'}`}
          hint="科目与时间改完直接关闭即可，修改会自动保存并同步到云"
          nestedModalOpen={editorNestedModalOpen}
          onClose={() => setEditorModalOpen(false)}
        >
          {majorTabPanelElement}
        </MajorEditorModal>
      )}
      {majorModal && (
        <MajorModalWizard
          majorModal={majorModal}
          setMajorModal={setMajorModal}
          majorModalStep={majorModalStep}
          setMajorModalStep={setMajorModalStep}
          majorError={majorError}
          setMajorError={setMajorError}
          visibleGrades={visibleGrades}
          hasAllScope={hasAllScope}
          backdropProps={backdropProps}
          commitMajorModal={commitMajorModal}
          setImportOpen={setImportOpen}
          items={wizardItems}
          windowStart={majorWindow.start}
          windowEnd={majorWindow.end}
          canManageItems={can('major.edit')}
          onToggleItem={setExamEnabled}
          onRemoveItem={remove}
          onOpenBatchAdd={() => setMajorBatchAddOpen(true)}
          onOpenEditor={openMajorEditor}
          onCreateAndContinue={createDraftAndContinue}
          publishBusy={publishBusy}
          onFinish={(publish) => void finishMajorWizard(publish)}
          onClose={closeMajorWizard}
          recordId={wizardActiveMajor?.id}
        />
      )}
      {quickMajorOpen && (
        <QuickMajorPublishModal
          grades={visibleGrades}
          classes={visibleClasses}
          initialGradeIds={selectedGradeId ? [selectedGradeId] : []}
          allowSchoolWide={hasAllScope}
          lockedClassName={
            adminUser.roleId === 'class_admin'
              ? visibleClasses.find((item) => item.id === selectedClassId)?.name
              : undefined
          }
          lockedClassId={adminUser.roleId === 'class_admin' ? selectedClassId : undefined}
          majors={visibleMajors}
          onClose={() => setQuickMajorOpen(false)}
          onPublish={publishQuickMajor}
        />
      )}
      {majorBatchAddOpen && hasScopedMajor && (
        <MajorBatchAddModal
          major={activeMajor}
          existingItems={items}
          classes={visibleClasses}
          onClose={() => setMajorBatchAddOpen(false)}
          onCommit={commitBatchMajorItems}
        />
      )}
      {majorPrintOpen && (
        <SchedulePrintPreview
          mode="major"
          title={activeMajor.name}
          entries={items
            .filter((item) => item.enabled)
            .filter((item) => !majorPrintClass || subjectAppliesToClass(item.name, majorPrintClass))
            .map((item) => ({
              date: item.startTime.slice(0, 10),
              name: item.name,
              startTime: item.startTime.slice(11, 16),
              endTime: item.endTime.slice(11, 16),
              note: STATUS[phase(item)].label,
            }))}
          gradeName={grades.find((grade) => grade.id === selectedGradeId)?.name || activeMajorScopeLabel}
          className={majorPrintClass ? majorPrintClass.name : '全年级'}
          onClose={() => setMajorPrintOpen(false)}
        />
      )}
      {deleteMajorOpen && (
        <DeleteMajorConfirm
          activeMajor={activeMajor}
          items={items}
          removeMajor={removeMajor}
          setDeleteMajorOpen={setDeleteMajorOpen}
          backdropProps={backdropProps}
        />
      )}
      {quickMajorDeleteTarget && (
        <DeleteQuickMajorConfirm
          quickMajorDeleteTarget={quickMajorDeleteTarget}
          removeQuickMajor={removeQuickMajor}
          setQuickMajorDeleteTarget={setQuickMajorDeleteTarget}
          backdropProps={backdropProps}
        />
      )}
      {deleteSelectedOpen && (
        <DeleteSelectedConfirm
          selectedItemIds={selectedItemIds}
          removeItems={removeItems}
          setDeleteSelectedOpen={setDeleteSelectedOpen}
          backdropProps={backdropProps}
        />
      )}
      {deleteTarget && (
        <DeleteItemConfirm
          deleteTarget={deleteTarget}
          remove={remove}
          setDeleteTarget={setDeleteTarget}
          backdropProps={backdropProps}
        />
      )}
      {alertsOpen && can('alerts.read') && (
        <AlertsSettingsModal
          alerts={alerts}
          setAlertsOpen={setAlertsOpen}
          alertsSection={alertsSection}
          setAlertsSection={setAlertsSection}
          setAlertsEnabled={setAlertsEnabled}
          setAlertsDuration={setAlertsDuration}
          updateStateCfg={updateStateCfg}
          addCustomReminder={addCustomReminder}
          updateCustomReminder={updateCustomReminder}
          removeCustomReminder={removeCustomReminder}
          resetAlerts={resetAlerts}
          can={can}
          backdropProps={backdropProps}
        />
      )}
      {announceOpen && (
        <AdminAnnounceDialog
          anns={anns}
          annLoading={annLoading}
          annError={annError}
          formatTime={fmtAnnTime}
          backdropProps={backdropProps}
          setAnnounceOpen={setAnnounceOpen}
        />
      )}
      {importOpen && hasScopedMajor && (
        <AiImportModal
          importError={importError}
          importText={importText}
          majorImportPreview={majorImportPreview}
          majorImportStep={majorImportStep}
          openImportGuide={openImportGuide}
          activeMajor={activeMajor}
          activeMajorScopeLabel={activeMajorScopeLabel}
          initialization={initialization}
          backdropProps={backdropProps}
          setImportOpen={setImportOpen}
          setOpenImportGuide={setOpenImportGuide}
          setImportError={setImportError}
          setImportText={setImportText}
          setMajorImportPreview={setMajorImportPreview}
          setMajorImportStep={setMajorImportStep}
          validateMajorImportJson={validateMajorImportJson}
          importJson={importJson}
        />
      )}
      {editing && (
        <TimeRangePickerModal
          open={majorTimeFlowOpen}
          mode="datetime"
          startValue={editing.startTime}
          endValue={editing.endTime}
          subject={editing.name || '分考试'}
          presets={MAJOR_DURATION_PRESETS}
          initialCrossDay={editing.startTime.slice(0, 10) !== editing.endTime.slice(0, 10)}
          anchorRef={majorTimeFlowAnchorRef}
          onPreviewChange={(startTime, endTime) => {
            setEditing((value) => (value ? { ...value, startTime, endTime } : value));
          }}
          onPreviewCancel={(startTime, endTime) => {
            setEditing((value) => (value ? { ...value, startTime, endTime } : value));
          }}
          onCancel={cancelMajorTimeFlow}
          onConfirm={(startTime, endTime) => {
            setLongDurationConfirmed(false);
            setEditing((value) => (value ? { ...value, startTime, endTime } : value));
            setMajorTimeFlowOpen(false);
          }}
        />
      )}
      {can('initialization.run') && (
        <InitializationWizard
          open={wizardOpen}
          onClose={() => setWizardOpen(false)}
          onComplete={completeInitialization}
          onFinalized={finalizeInitialization}
        />
      )}
      {new URLSearchParams(location.search).get('allowIncomplete') === '1' &&
        cloudReadConfirmed &&
        can('initialization.run') &&
        (!initialization.completedAt ||
          !initialization.schoolFullName ||
          grades.length === 0 ||
          classes.length === 0 ||
          recoveryConfigured === false) && (
          <NoticePortal>
            <AdminIncompletePrompt
              initialization={initialization}
              grades={grades}
              classes={classes}
              recoveryConfigured={recoveryConfigured}
              onContinue={() => setWizardOpen(true)}
              onOpenClasses={() => setAdminTab('classes')}
            />
          </NoticePortal>
        )}
    </div>
  );
}
