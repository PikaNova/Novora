import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Watermark from '../components/Watermark';
import {
  isOwnQuickTemporaryMajor as isOwnQuickTemporaryMajorCheck,
  isQuickTemporaryMajorFullyInScope,
} from '../utils/majorOwnership';
import type { MajorExam } from '../types';
import { MAJOR_ITEM_STATUS } from '../types/admin';
import type { MajorTabPanelActions, MajorTabPanelModel } from '../components/major/MajorTabPanel';
import { getAppSettings, updateExamSettings } from '../utils/appSettings';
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
import type { InitializationCompletion, InitializationPasswordChange } from '../components/InitializationWizard';
import AccessDenied from '../components/AccessDenied';
import LoadingState from '../components/LoadingState';
import NoticePortal from '../components/NoticePortal';
import { notify } from '../services/notify';
import { formatApiError } from '../services/apiError';
import { type ExamRecordListEntry } from '../services/examRecords';
import { genWeeklyOverrideId, isoWeekdayOfDateKey } from '../utils/weeklySchedule';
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
  syncMajorStateRef,
  writePendingWizardDraft,
} from '../hooks/admin/adminPageUtils';
import { findMajorConflictScan } from '../utils/examConflicts';
import { getMajorExamLock } from '../utils/majorExamLock';
import type { SyncState } from '../hooks/admin/adminPageUtils';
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
import { applyAdminSnapshot, type ApplyAdminSnapshotOptions } from '../hooks/admin/applyAdminSnapshot';
import { createAdminExamSyncCoordinator } from '../hooks/admin/adminSyncCoordinator';
import type { AdminExamSyncCoordinator } from '../hooks/admin/adminSyncCoordinator';
import { nowMs } from '../utils/timeSource';

import { AdminHeader, AdminMobileNav, SYNC_META } from '../components/admin/AdminChrome';
import { AdminTabBar } from '../components/admin/AdminTabBar';
import ExamCenterNav, { examCenterViews } from '../components/exam-center/ExamCenterNav';
import CurrentExamPanel from '../components/exam-center/CurrentExamPanel';
import { AdminContextBar } from '../components/admin/AdminContextBar';
import { AdminAnnounceDialog } from '../components/admin/AdminAnnounceDialog';
import { AdminIncompletePrompt } from '../components/admin/AdminIncompletePrompt';
import { GradeAdminSetupPromptModal } from '../components/admin/GradeAdminSetupPromptModal';
import ExamRecordsPanel from '../components/ExamRecordsPanel';

const InitializationWizard = lazy(() => import('../components/InitializationWizard'));
const SchedulePrintPreview = lazy(() => import('../components/SchedulePrintPreview'));
const QuickMajorPublishModal = lazy(() => import('../components/QuickMajorPublishModal'));
const MajorBatchAddModal = lazy(() => import('../components/MajorBatchAddModal'));
const MajorEditorModal = lazy(() => import('../components/major/MajorEditorModal'));
const MajorTabPanel = lazy(() => import('../components/major/MajorTabPanel'));
const TimeRangePickerModal = lazy(() => import('../components/TimeRangePickerModal'));
const MajorModalWizard = lazy(() =>
  import('../components/admin/MajorModalWizard').then((module) => ({ default: module.MajorModalWizard })),
);
const AlertsSettingsModal = lazy(() =>
  import('../components/admin/AlertsSettingsModal').then((module) => ({ default: module.AlertsSettingsModal })),
);
const AiImportModal = lazy(() =>
  import('../components/admin/AiImportModal').then((module) => ({ default: module.AiImportModal })),
);
const DeleteMajorConfirm = lazy(() =>
  import('../components/admin/AdminConfirmDialogs').then((module) => ({ default: module.DeleteMajorConfirm })),
);
const DeleteQuickMajorConfirm = lazy(() =>
  import('../components/admin/AdminConfirmDialogs').then((module) => ({ default: module.DeleteQuickMajorConfirm })),
);
const DeleteSelectedConfirm = lazy(() =>
  import('../components/admin/AdminConfirmDialogs').then((module) => ({ default: module.DeleteSelectedConfirm })),
);
const DeleteItemConfirm = lazy(() =>
  import('../components/admin/AdminConfirmDialogs').then((module) => ({ default: module.DeleteItemConfirm })),
);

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
  const examSyncCoordinatorRef = useRef<AdminExamSyncCoordinator | null>(null);
  if (!examSyncCoordinatorRef.current) examSyncCoordinatorRef.current = createAdminExamSyncCoordinator();
  const examSyncCoordinator = examSyncCoordinatorRef.current;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const weeklySaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitRef = useRef<(ms: MajorExam[], activeId: string, immediate?: boolean, syncLabel?: string) => void>(
    () => {},
  );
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
  const [publishBusy, setPublishBusy] = useState(false);
  const [editorPanelOpen, setEditorPanelOpen] = useState(false);
  const returnToEditorAfterSettingsRef = useRef(false);
  const wizardSettingsReturnRef = useRef<NonNullable<MajorModal> | null>(null);
  // 新建流程创建草稿后继续留在右侧编辑面板，直到确认保存或发布。
  const [wizardDraftCreated, setWizardDraftCreated] = useState(false);
  // 向导创建后的唯一编辑目标。不能从 selectedGradeId/列表首项反推，否则跨年级创建时会串场。
  const [wizardTargetMajorId, setWizardTargetMajorId] = useState('');
  /** 第 1 步建出来的那条草稿 id，用于刷新后恢复连续流程。 */
  const wizardDraftIdRef = useRef('');
  const wizardSnapshotRef = useRef<NonNullable<MajorModal> | null>(null);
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
    coordinator: examSyncCoordinator,
    pendingRef,
    examPushChainRef,
    weeklySaveTimer,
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
    coordinator: examSyncCoordinator,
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
  const { labels: majorConflictLabels, itemKeys: majorConflictItemKeys } = findMajorConflictScan(
    scopedMajors,
    visibleClasses,
  );
  // Cross-domain snapshot composition/application is delegated to the shared coordinator.
  commitRef.current = commit;

  const examItem = useExamItemActions({
    items,
    activeMajor,
    commitItems,
    editingMajorId,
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

  const openMajorModalPanel = (modal: MajorModal) => {
    setMajorModal(modal);
    if (modal) {
      returnToEditorAfterSettingsRef.current = false;
      setEditorPanelOpen(true);
    }
  };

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
    setMajorModal: openMajorModalPanel,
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

  const applyRemoteSnapshot = useCallback(
    (remote: Parameters<typeof applyAdminSnapshot>[0], options?: ApplyAdminSnapshotOptions) =>
      applyAdminSnapshot(remote, {
        stateRef,
        weeklyStateRef,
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
        setInitialization,
        setAlerts,
      }, options),
    [
      stateRef,
      weeklyStateRef,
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
      setInitialization,
      setAlerts,
    ],
  );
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
    applyRemoteSnapshot,
    pushToServer,
    pushWeeklyToServer,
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
   * 刷新后恢复尚未完成的新建流程，避免已有草稿失去确认与发布入口。
   */
  useEffect(() => {
    const pending = readPendingWizardDraft();
    if (!pending) return;
    wizardDraftIdRef.current = pending.id;
    setWizardTargetMajorId(pending.id);
    wizardSnapshotRef.current = { mode: 'add', name: pending.name, targetGradeIds: pending.targetGradeIds };
    setWizardDraftCreated(true);
    keepWizardStepOnNextOpen();
    setMajorModal({ mode: 'add', name: pending.name, targetGradeIds: pending.targetGradeIds });
    setMajorModalStep(2);
    setEditorPanelOpen(true);
  }, [keepWizardStepOnNextOpen, setMajorModal, setMajorModalStep]);

  /** 向导创建的草稿：记住 id 并写入 localStorage，供刷新后恢复连续流程。 */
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
      if (pendingRef.current || getPendingExamSync() || editingRef.current || editorPanelOpen || majorModal)
        return;
      if (adminSnapshotRefreshRef.current) return;
      adminSnapshotRefreshRef.current = true;
      try {
        const remote = await fetchExamsFromServer(undefined, { fresh: true });
        if (cancelled || !remote || remote.updatedAt <= appliedAdminSnapshotVersion.current) return;
        if (
          pendingRef.current ||
          getPendingExamSync() ||
          editingRef.current ||
          editorPanelOpen ||
          majorModal
        )
          return;
        applyAdminSnapshot(remote, {
          stateRef,
          weeklyStateRef,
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
          setInitialization,
          setAlerts,
        });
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
    route.examView,
    majorModal,
    editorPanelOpen,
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
    setSelectedGradeId,
    setSelectedClassId,
    stateRef,
    weeklyStateRef,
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
  // 编辑状态是当前页面上的侧边面板，不写进考试中心路由。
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
  // 「创建考试」按类型分流；大型考试直接在当前页面打开分步编辑面板。
  const openExamCreate = (kind: 'major' | 'quick' | 'weekly') => {
    if (kind === 'weekly') {
      selectExamView('weekly');
      return;
    }
    if (kind === 'quick') {
      setQuickMajorOpen(true);
      return;
    }
    returnToEditorAfterSettingsRef.current = false;
    wizardSettingsReturnRef.current = null;
    setEditorPanelOpen(true);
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
      setMajorModalStep(2);
      return;
    }
    const snapshot = { ...majorModal };
    wizardSnapshotRef.current = snapshot;
    // 新一轮向导：先清掉上一次可能留下的 id/挂起记录，等这条草稿落库后再记下它的 id。
    wizardDraftIdRef.current = '';
    writePendingWizardDraft(null);
    const createdId = commitMajorModal(() => {});
    if (!createdId) return;
    setMajorModal(snapshot);
    setWizardTargetMajorId(createdId);
    wizardDraftIdRef.current = createdId;
    writePendingWizardDraft({
      id: createdId,
      name: snapshot.name,
      targetGradeIds: snapshot.targetGradeIds,
    });
    setWizardDraftCreated(true);
    setMajorModalStep(2);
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

  /** 向导第 2 步在同一编辑面板内进入科目与时间。 */
  const openMajorEditor = () => {
    setMajorError('');
    setEditorPanelOpen(true);
    setMajorModalStep(2);
  };
  /**
   * 关闭创建向导（A 方案）。第 1 步「创建并继续」会把草稿真正落库，所以直接关掉就会在草稿区
   * 留一条空考试——dev 上攒下的那几条 111/11/77 就是这么来的。这里只对「本次向导建出来、
   * 且还没有任何科目」的草稿追问一次：保留可下次接着填，丢弃就从草稿里删掉。
   * 有科目的草稿不打扰用户，照旧保留。
   */
  const closeMajorWizard = () => {
    // 创建流程中的设置关闭后回到科目编辑，不结束原向导。
    const wizardSettingsReturn = wizardSettingsReturnRef.current;
    if (majorModal?.mode !== 'add' && wizardSettingsReturn) {
      wizardSettingsReturnRef.current = null;
      setMajorModal(wizardSettingsReturn);
      setMajorModalStep(2);
      setMajorError('');
      setEditorPanelOpen(true);
      return;
    }
    // 编辑器里的「设置」复用这个弹窗，但它只是重命名设置，不是新建向导。
    // 关闭设置应回到当前分考试编辑器，不能把正在编辑的考试当成空草稿追问。
    if (majorModal?.mode !== 'add') {
      setMajorModal(null);
      setMajorError('');
      if (returnToEditorAfterSettingsRef.current) {
        returnToEditorAfterSettingsRef.current = false;
        setEditorPanelOpen(true);
      }
      return;
    }
    const draft = wizardActiveMajor;
    const isBlankDraft = wizardDraftCreated && Boolean(draft?.id) && wizardItems.length === 0;
    const reset = () => {
      setMajorModal(null);
      setWizardDraftCreated(false);
      setWizardTargetMajorId('');
      wizardSettingsReturnRef.current = null;
      wizardDraftIdRef.current = '';
      wizardSnapshotRef.current = null;
      writePendingWizardDraft(null);
      setMajorModalStep(0);
      setMajorError('');
      setEditorPanelOpen(false);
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
    setEditorPanelOpen(true);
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
      wizardSettingsReturnRef.current = null;
      wizardDraftIdRef.current = '';
      wizardSnapshotRef.current = null;
      writePendingWizardDraft(null);
      setMajorModalStep(0);
      setEditorPanelOpen(false);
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
        major.id === targetMajor.id
          ? { ...major, startAt: majorWindow.start, endAt: majorWindow.end, publishedAt: nowMs() }
          : major,
      );
      // 新建考试的窗口、发布状态和记录投影一次写入，避免保存后再发第二个请求撞全局写槽。
      const pushed = commit(next, targetMajor.id, true, '保存并发布', targetMajor.id);
      if (pushed) await pushed;
      notify('success', `「${targetMajor.name}」已发布，教室大屏将在下一次同步时收到安排。`, '考试已发布');
      setMajorModal(null);
      setWizardDraftCreated(false);
      setWizardTargetMajorId('');
      wizardSettingsReturnRef.current = null;
      wizardDraftIdRef.current = '';
      wizardSnapshotRef.current = null;
      writePendingWizardDraft(null);
      setMajorModalStep(0);
      setEditorPanelOpen(false);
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
  // This value is intentionally derived without a Hook.  AdminPage renders an
  // auth loading state before the rest of the page, so a Hook here would only
  // run on the ready render and violate React's invariant that Hook order is
  // identical across renders (React error #310).
  const weeklyCreationLock = getAppSettings().exam.majorExamCreationLockEnabled
    ? getMajorExamLock(orderedScopedMajors.flatMap((major) => major.items))
    : { locked: false, name: '', endAt: null };
  /**
   * 编辑器内部还会再开一批子弹窗（批量添加 / AI 导入 / 时间选择器 / 打印预览 / 删除确认）。
   * 它们开着时，页面壳自己的 Esc 处理要让位，避免一次关掉两层。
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

  const majorTabPanelModel: MajorTabPanelModel = {
    grades,
    selectedGradeId,
    orderedScopedMajors,
    activeMajor,
    items,
    can,
    isOwnQuickTemporaryMajor,
    hasScopedMajor,
    canDeleteActiveMajor,
    majors,
    activeMajorTrackSubjects,
    subjectTrackModeEnabled,
    activeMajorTrackScopedCount,
    activeMajorUnsetTrackClassCount,
    visibleClasses,
    canEndQuickTemporaryMajorInScope,
    canEditActiveMajor,
    editing,
    editError,
    customSubjectActive,
    isLongEdit,
    longDurationConfirmed,
    majorConflictLabels,
    selectedItemIds,
    collapsedList,
    lastDeletedExam,
    majorConflictItemKeys,
  };
  const returnToWizardAfterSettings = () => {
    const wizardSettingsReturn = wizardSettingsReturnRef.current;
    if (!wizardSettingsReturn || majorModal?.mode !== 'rename') return;
    if (!majorModal.name.trim()) {
      setMajorError('请输入大型考试名称');
      return;
    }
    const targetMajorId = wizardTargetMajorId;
    if (!targetMajorId) return;
    const restoredWizard = { ...wizardSettingsReturn, name: majorModal.name, targetGradeIds: majorModal.targetGradeIds };
    const updatedMajors = majors.map((item) =>
      item.id === targetMajorId
        ? { ...item, name: restoredWizard.name.trim(), targetGradeIds: restoredWizard.targetGradeIds }
        : item,
    );
    if (!updatedMajors.some((item) => item.id === targetMajorId)) return;
    commit(updatedMajors, targetMajorId, true, `更新大型考试「${restoredWizard.name.trim()}」`);
    wizardSettingsReturnRef.current = null;
    returnToEditorAfterSettingsRef.current = false;
    setMajorModal(restoredWizard);
    setMajorModalStep(2);
    setMajorError('');
    setEditorPanelOpen(true);
  };
  const majorTabPanelActions: MajorTabPanelActions = {
    setMajorModal: (value) => {
        setMajorModal(value);
        if (value) {
          const returnToCreateWizard = wizardDraftCreated && majorModal?.mode === 'add';
          if (returnToCreateWizard && majorModal) {
            wizardSettingsReturnRef.current = { ...majorModal };
            returnToEditorAfterSettingsRef.current = false;
          } else {
            wizardSettingsReturnRef.current = null;
            returnToEditorAfterSettingsRef.current = true;
          }
          setMajorModalStep(0);
          setEditorPanelOpen(true);
        }
    },
    setMajorError,
    setDeleteMajorOpen,
    extendQuickMajor,
    endQuickMajor,
    promoteQuickMajor,
    setQuickMajorDeleteTarget,
    setCustomSubjectActive,
    setEditing,
    setEditError,
    majorTimeFlowAnchorRef,
    openMajorStartTimeFlow,
    setLongDurationConfirmed,
    commitEdit,
    setMajorTimeFlowOpen,
    setMajorTimeFlowInitialEnd,
    setMajorBatchAddOpen,
    setDeleteSelectedOpen,
    openMajorImport,
    setMajorPrintOpen,
    setCollapsedList,
    restoreExam,
    setSelectedItemIds,
    setExamEnabled,
    setDeleteTarget,
  };
  const majorTabPanelElement = (
    <Suspense fallback={<LoadingState kind="loading" layout="panel" />}>
      <MajorTabPanel
        model={majorTabPanelModel}
        actions={majorTabPanelActions}
        workspaceLayout={Boolean(editorPanelOpen || wizardDraftCreated)}
      />
    </Suspense>
  );
  const editorPageMajor = wizardDraftCreated && wizardTargetMajor ? wizardTargetMajor : activeMajor;
  const majorWizardElement = majorModal && (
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
      editorContent={majorModal.mode === 'add' && wizardDraftCreated ? majorTabPanelElement : undefined}
      isEditorSettings={returnToEditorAfterSettingsRef.current || wizardSettingsReturnRef.current !== null}
      isWizardSettings={wizardSettingsReturnRef.current !== null}
      onReturnToWizardSettings={returnToWizardAfterSettings}
      onCommitComplete={() => {
        returnToEditorAfterSettingsRef.current = false;
        setEditorPanelOpen(true);
      }}
    />
  );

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
        canExportMajor={adminTab === 'exam' && editorPanelOpen && can('major.export')}
        showInitialization={
          can('initialization.run') && (!initialization.completedAt || grades.length === 0 || classes.length === 0)
        }
        showMajorChip={hasScopedMajor && adminTab === 'exam' && editorPanelOpen}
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
          {adminTab === 'exam' && examViewActive === 'weekly' && (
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
              ) : adminTab === 'exam' ? (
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
      {gradeAdminSetupPromptOpen && (
        <GradeAdminSetupPromptModal
          visibleGrades={visibleGrades}
          setGradeAdminSetupPromptOpen={setGradeAdminSetupPromptOpen}
          setAdminTab={setAdminTab}
        />
      )}
      <Suspense fallback={<LoadingState kind="loading" layout="panel" />}>
        {majorWizardElement}
        {editorPanelOpen && !majorModal && (
        <MajorEditorModal
          title={`编辑考试 · ${editorPageMajor?.name || '未命名考试'}`}
          hint="修改会自动保存并同步到云"
          nestedModalOpen={editorNestedModalOpen}
          onClose={() => setEditorPanelOpen(false)}
        >
          {majorTabPanelElement}
        </MajorEditorModal>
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
              note: MAJOR_ITEM_STATUS[phase(item)].label,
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
      </Suspense>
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
