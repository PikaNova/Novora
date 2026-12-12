import type { MutableRefObject } from 'react';
import type { AlertsSettings, MajorExam } from '../../types';
import type { ExamPayload } from '../../shared/examContracts';
import type { InitializationState } from '../../utils/settings/school';
import { getAppSettings, updateAlertsSettings, updateExamSettings } from '../../utils/appSettings';
import { syncMajorStateRef } from './adminPageUtils';
import type { WeeklyState } from './useWeeklyScheduleSync';

export type AdminSnapshotState = {
  stateRef: MutableRefObject<{ majors: MajorExam[]; activeMajorId: string }>;
  weeklyStateRef: MutableRefObject<WeeklyState>;
  setMajors: (majors: MajorExam[]) => void;
  setActiveMajorId: (id: string) => void;
  setEditingMajorId: (updater: (current: string) => string) => void;
  setScheduleMode: (mode: WeeklyState['scheduleMode']) => void;
  setWeeklyPlans: (plans: WeeklyState['weeklyPlans']) => void;
  setActiveWeeklyPlanId: (id: WeeklyState['activeWeeklyPlanId']) => void;
  setActiveWeeklyPlanIdByClassId: (value: WeeklyState['activeWeeklyPlanIdByClassId']) => void;
  setGrades: (grades: WeeklyState['grades']) => void;
  setClasses: (classes: WeeklyState['classes']) => void;
  setSelectedGradeId: (id: string) => void;
  setSelectedClassId: (id: string) => void;
  setWeeklyConflictPolicy: (policy: WeeklyState['weeklyConflictPolicy']) => void;
  setInitialization: (value: InitializationState) => void;
  setAlerts: (alerts: AlertsSettings) => void;
};

export type ApplyAdminSnapshotOptions = { preserveEmptyMajors?: boolean };

export function applyAdminSnapshot(
  remote: ExamPayload,
  state: AdminSnapshotState,
  options: ApplyAdminSnapshotOptions = {},
): void {
  const updates: Record<string, unknown> = {
    items: remote.items,
    title: remote.title,
    activeMajorId: remote.activeMajorId || undefined,
    updatedAt: remote.updatedAt,
  };
  if (!(options.preserveEmptyMajors && remote.majors.length === 0)) updates.majors = remote.majors;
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
  if (remote.alerts) updateAlertsSettings(remote.alerts as never);

  const settings = getAppSettings();
  const exam = settings.exam;
  const activeMajorId = exam.activeMajorId || exam.majors[0]?.id || '';
  syncMajorStateRef(state.stateRef, exam.majors, activeMajorId);
  state.setMajors(exam.majors);
  state.setActiveMajorId(activeMajorId);
  state.setEditingMajorId((current) => (exam.majors.some((item) => item.id === current) ? current : activeMajorId));
  state.setScheduleMode(exam.scheduleMode);
  state.setWeeklyPlans(exam.weeklyPlans);
  state.setActiveWeeklyPlanId(exam.activeWeeklyPlanId);
  state.setActiveWeeklyPlanIdByClassId(exam.activeWeeklyPlanIdByClassId);
  state.setGrades(exam.grades);
  state.setClasses(exam.classes);
  state.setSelectedGradeId(exam.selectedGradeId);
  state.setSelectedClassId(exam.selectedClassId);
  state.setWeeklyConflictPolicy(exam.weeklyConflictPolicy);
  state.setInitialization(exam.initialization);
  state.weeklyStateRef.current = {
    scheduleMode: exam.scheduleMode,
    weeklyPlans: exam.weeklyPlans,
    activeWeeklyPlanId: exam.activeWeeklyPlanId,
    activeWeeklyPlanIdByClassId: exam.activeWeeklyPlanIdByClassId,
    grades: exam.grades,
    classes: exam.classes,
    weeklyConflictPolicy: exam.weeklyConflictPolicy,
  };
  if (remote.alerts) state.setAlerts(settings.alerts);
}
