import type { ExamPayload } from './payload.js';
import type { MajorExam } from '../../src/types/index.js';
import type { DesignAssignmentRule } from '../../src/types/exam.js';
import { DEFAULT_INITIALIZATION } from '../../src/utils/settings/school.js';

export function projectClassroomSnapshot(
  payload: ExamPayload,
  gradeId: string,
  classId: string,
  deviceId: string,
): ExamPayload {
  if (!gradeId || !classId) {
    return {
      ...payload,
      title: '',
      alerts: null,
      items: [],
      majors: [],
      activeMajorId: '',
      weeklyPlans: [],
      activeWeeklyPlanId: null,
      activeWeeklyPlanIdByClassId: {},
      grades: [],
      classes: [],
      designPolicy: { rules: [], updatedAt: 0 },
      majorBatchPresets: { subjectGroups: [], timeGroups: [], updatedAt: 0 },
      metadata: {},
      lifecycle: {},
      initialization: {
        ...DEFAULT_INITIALIZATION,
        completedAt: payload.initialization?.completedAt || (payload.classes.length > 0 ? 1 : 0),
      },
    };
  }
  const classMatchesMajor = (major: MajorExam) => {
    const grades = Array.isArray(major.targetGradeIds) ? major.targetGradeIds.map(String) : [];
    const classes = Array.isArray(major.targetClassIds) ? major.targetClassIds.map(String) : [];
    return (!grades.length || grades.includes(gradeId)) && (!classes.length || classes.includes(classId));
  };
  const majors = (Array.isArray(payload.majors) ? payload.majors : [])
    .map((major): MajorExam | null => {
      if (!classMatchesMajor(major)) return null;
      const items = Array.isArray(major.items)
        ? major.items.filter((rawItem) => {
            if (!rawItem || typeof rawItem !== 'object') return false;
            const item = rawItem;
            const grades = Array.isArray(item.targetGradeIds) ? item.targetGradeIds.map(String) : [];
            const classes = Array.isArray(item.targetClassIds) ? item.targetClassIds.map(String) : [];
            return (!grades.length || grades.includes(gradeId)) && (!classes.length || classes.includes(classId));
          })
        : [];
      return { ...major, targetGradeIds: [gradeId], targetClassIds: [classId], items };
    })
    .filter((major): major is MajorExam => !!major);
  const activeMajorId = majors.some((major) => major.id === payload.activeMajorId)
    ? payload.activeMajorId
    : String(majors[0]?.id ?? '');
  const activeMajor = majors.find((major) => major.id === activeMajorId);
  const designPolicy = payload.designPolicy;
  const rules =
    designPolicy && typeof designPolicy === 'object' && Array.isArray(designPolicy.rules)
      ? designPolicy.rules.filter(
          (rule: DesignAssignmentRule) =>
            (rule.scope === 'school' && rule.scopeId === 'school') ||
            (rule.scope === 'grade' && rule.scopeId === gradeId) ||
            (rule.scope === 'class' && rule.scopeId === classId) ||
            (rule.scope === 'device' && rule.scopeId === deviceId),
        )
      : [];
  return {
    ...payload,
    items: Array.isArray(activeMajor?.items) ? activeMajor.items : [],
    majors: majors as ExamPayload['majors'],
    activeMajorId,
    weeklyPlans: (payload.weeklyPlans ?? []).filter((plan) => plan.gradeId === gradeId && plan.classId === classId),
    activeWeeklyPlanIdByClassId: payload.activeWeeklyPlanIdByClassId?.[classId]
      ? { [classId]: payload.activeWeeklyPlanIdByClassId[classId] }
      : {},
    activeWeeklyPlanId: null,
    grades: (payload.grades ?? []).filter((grade) => grade.id === gradeId),
    classes: (payload.classes ?? []).filter(
      (schoolClass) => schoolClass.id === classId && schoolClass.gradeId === gradeId,
    ),
    initialization: {
      ...DEFAULT_INITIALIZATION,
      schoolName: payload.initialization?.schoolName ?? '',
      schoolFullName: payload.initialization?.schoolFullName ?? '',
      schoolLogo: payload.initialization?.schoolLogo ?? '',
      subjectTrackModeEnabled: payload.initialization?.subjectTrackModeEnabled ?? false,
    },
    designPolicy: { rules, updatedAt: designPolicy?.updatedAt ?? 0 },
    majorBatchPresets: { subjectGroups: [], timeGroups: [], updatedAt: 0 },
    metadata: {},
    lifecycle: {},
  };
}

export function projectScopedSnapshot(
  payload: ExamPayload,
  scopes: readonly { type: 'all' | 'grade' | 'class'; gradeId: string; classId: string }[],
): ExamPayload {
  const gradeIds = new Set(
    scopes.filter((scope) => scope.type === 'grade' || scope.type === 'class').map((scope) => scope.gradeId),
  );
  const classes = payload.classes.filter(
    (item) =>
      gradeIds.has(item.gradeId) &&
      scopes.some(
        (scope) =>
          (scope.type === 'grade' && scope.gradeId === item.gradeId) ||
          (scope.type === 'class' && scope.gradeId === item.gradeId && scope.classId === item.id),
      ),
  );
  const snapshots = classes.map((item) => projectClassroomSnapshot(payload, item.gradeId, item.id, ''));
  const unique = <T>(items: T[], keyOf: (item: T) => string): T[] => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const key = keyOf(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const majors = [
    ...new Map(snapshots.flatMap((snapshot) => snapshot.majors).map((major) => [major.id, major])).values(),
  ].map((major) => {
    const sameMajor = snapshots.flatMap((snapshot) => snapshot.majors).filter((item) => item.id === major.id);
    return {
      ...major,
      targetGradeIds: unique(
        sameMajor.flatMap((item) => item.targetGradeIds ?? []),
        String,
      ),
      targetClassIds: unique(
        sameMajor.flatMap((item) => item.targetClassIds ?? []),
        String,
      ),
      items: unique(
        sameMajor.flatMap((item) => item.items ?? []),
        (item) => String(item.id ?? JSON.stringify(item)),
      ),
    };
  });
  const activeMajorId = snapshots.find((snapshot) => snapshot.activeMajorId)?.activeMajorId ?? '';
  const activeMajor = majors.find((major) => major.id === activeMajorId);
  const empty = projectClassroomSnapshot(payload, '', '', '');
  const rules = unique(
    snapshots.flatMap((snapshot) => snapshot.designPolicy?.rules ?? []),
    (rule) => String(rule.id),
  );
  return {
    ...empty,
    items: activeMajor?.items ?? [],
    majors,
    activeMajorId,
    weeklyPlans: unique(
      snapshots.flatMap((snapshot) => snapshot.weeklyPlans ?? []),
      (plan) => plan.id,
    ),
    activeWeeklyPlanIdByClassId: Object.assign(
      {},
      ...snapshots.map((snapshot) => snapshot.activeWeeklyPlanIdByClassId ?? {}),
    ),
    grades: payload.grades.filter((grade) => gradeIds.has(grade.id)),
    classes,
    initialization: {
      ...DEFAULT_INITIALIZATION,
      schoolName: payload.initialization?.schoolName ?? '',
      schoolFullName: payload.initialization?.schoolFullName ?? '',
      schoolLogo: payload.initialization?.schoolLogo ?? '',
      subjectTrackModeEnabled: payload.initialization?.subjectTrackModeEnabled ?? false,
    },
    designPolicy: { rules, updatedAt: payload.designPolicy?.updatedAt ?? 0 },
  };
}
