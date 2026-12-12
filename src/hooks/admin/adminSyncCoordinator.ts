import type { MajorExam } from '../../types';
import type { ScheduleMode, WeeklyPlan, WeeklyConflictPolicy } from '../../types/exam';
import type { SchoolClass, SchoolGrade } from '../../types/school';
import type { ExamSavePayload } from '../../shared/examContracts';
import { normalizeConflictPolicy, updateAlertsSettings, updateExamSettings } from '../../utils/appSettings';

export type WeeklyState = {
  scheduleMode: ScheduleMode;
  weeklyPlans: WeeklyPlan[];
  activeWeeklyPlanId: string | null;
  activeWeeklyPlanIdByClassId: Record<string, string | null>;
  grades: SchoolGrade[];
  classes: SchoolClass[];
  weeklyConflictPolicy: WeeklyConflictPolicy;
};

export type MajorSyncState = { majors: MajorExam[]; activeMajorId: string };

type MajorPort = {
  getState: () => MajorSyncState;
  buildPayload: (state: MajorSyncState, weekly: WeeklyState) => ExamSavePayload;
  applyMerged: (payload: ExamSavePayload) => void;
};

type WeeklyPort = {
  getState: () => WeeklyState;
  applyMerged: (payload: ExamSavePayload) => void;
};

export type AdminExamSyncCoordinator = {
  registerMajorPort: (port: MajorPort) => void;
  registerWeeklyPort: (port: WeeklyPort) => void;
  getMajorState: () => MajorSyncState;
  getWeeklyState: () => WeeklyState;
  buildPayload: (weeklyOverride?: WeeklyState) => ExamSavePayload;
  applyMergedSnapshot: (payload: ExamSavePayload, updatedAt: number) => void;
};

export function createAdminExamSyncCoordinator(): AdminExamSyncCoordinator {
  let major: MajorPort | null = null;
  let weekly: WeeklyPort | null = null;
  const requireMajor = () => {
    if (!major) throw new Error('Admin exam sync coordinator is not initialized');
    return major;
  };
  const requireWeekly = () => {
    if (!weekly) throw new Error('Admin weekly sync coordinator is not initialized');
    return weekly;
  };
  return {
    registerMajorPort: (port) => {
      major = port;
    },
    registerWeeklyPort: (port) => {
      weekly = port;
    },
    getMajorState: () => requireMajor().getState(),
    getWeeklyState: () => requireWeekly().getState(),
    buildPayload: (weeklyOverride) => {
      const weeklyState = weeklyOverride ?? requireWeekly().getState();
      return requireMajor().buildPayload(requireMajor().getState(), weeklyState);
    },
    applyMergedSnapshot: (payload, updatedAt) => {
      requireMajor().applyMerged(payload);
      requireWeekly().applyMerged(payload);
      updateExamSettings({
        ...payload,
        weeklyConflictPolicy: normalizeConflictPolicy(
          payload.weeklyConflictPolicy ?? requireWeekly().getState().weeklyConflictPolicy,
        ),
        updatedAt,
      });
      if (payload.alerts) updateAlertsSettings({ ...payload.alerts, updatedAt });
    },
  };
}
