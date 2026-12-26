import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectClassroomSnapshot, projectScopedSnapshot } from '../api/_exams/classroomSnapshot.js';
import type { ExamPayload } from '../api/_exams/payload.js';

const payload = {
  ok: true,
  updatedAt: 42,
  title: 'School',
  items: [],
  activeMajorId: 'm1',
  majors: [
    {
      id: 'm1',
      name: 'Shared',
      items: [
        { id: 'a', name: 'Math', startTime: '2026-11-12 09:00', endTime: '2026-11-12 10:00', targetClassIds: ['c1'] },
        {
          id: 'b',
          name: 'Physics',
          startTime: '2026-11-12 09:00',
          endTime: '2026-11-12 10:00',
          targetClassIds: ['c2'],
        },
      ],
      order: 0,
    },
    { id: 'm2', name: 'Other class', items: [], order: 1, targetClassIds: ['c2'] },
  ],
  weeklyPlans: [
    {
      id: 'w1',
      gradeId: 'g1',
      classId: 'c1',
      name: 'C1',
      items: [],
      enabled: true,
      timezone: 'Asia/Shanghai',
      activeFrom: '2026-01-01',
      activeUntil: null,
      repeatEveryWeeks: 1,
      anchorDate: '2026-01-01',
      excludedDates: [],
      overrides: [],
      order: 0,
    },
    {
      id: 'w2',
      gradeId: 'g1',
      classId: 'c2',
      name: 'C2',
      items: [],
      enabled: true,
      timezone: 'Asia/Shanghai',
      activeFrom: '2026-01-01',
      activeUntil: null,
      repeatEveryWeeks: 1,
      anchorDate: '2026-01-01',
      excludedDates: [],
      overrides: [],
      order: 1,
    },
  ],
  activeWeeklyPlanId: 'global',
  activeWeeklyPlanIdByClassId: { c1: 'w1', c2: 'w2' },
  grades: [
    { id: 'g1', name: 'Grade 1', order: 0, enabled: true },
    { id: 'g2', name: 'Grade 2', order: 1, enabled: true },
  ],
  classes: [
    { id: 'c1', gradeId: 'g1', name: 'Class 1', order: 0, enabled: true },
    { id: 'c2', gradeId: 'g1', name: 'Class 2', order: 1, enabled: true },
  ],
  designPolicy: {
    rules: [
      { id: 's', scope: 'school', scopeId: 'school' },
      { id: 'g', scope: 'grade', scopeId: 'g1' },
      { id: 'c', scope: 'class', scopeId: 'c1' },
      { id: 'other', scope: 'class', scopeId: 'c2' },
      { id: 'd', scope: 'device', scopeId: 'dev1' },
      { id: 'd2', scope: 'device', scopeId: 'dev2' },
    ],
    updatedAt: 1,
  },
  initialization: {
    completedAt: 1,
    wizardVersion: 2,
    demoDataImported: false,
    province: '',
    schoolName: 'School',
    schoolFullName: 'School',
    schoolLogo: '',
    subjectTrackModeEnabled: false,
    seo: { titleSuffix: '', description: '', keywords: '', siteUrl: '' },
  },
} as unknown as ExamPayload;

test('classroom snapshot only contains the bound class projection', () => {
  const result = projectClassroomSnapshot(payload, 'g1', 'c1', 'dev1');
  assert.deepEqual(
    result.grades?.map(({ id }) => id),
    ['g1'],
  );
  assert.deepEqual(
    result.classes?.map(({ id }) => id),
    ['c1'],
  );
  assert.deepEqual(
    result.weeklyPlans?.map(({ id }) => id),
    ['w1'],
  );
  assert.deepEqual(result.activeWeeklyPlanIdByClassId, { c1: 'w1' });
  assert.equal(result.activeWeeklyPlanId, null);
  assert.deepEqual(
    result.majors.map(({ id }) => id),
    ['m1'],
  );
  assert.deepEqual(
    result.majors[0].items.map(({ id }) => id),
    ['a'],
  );
  assert.deepEqual(
    result.designPolicy?.rules.map(({ id }) => id),
    ['s', 'g', 'c', 'd'],
  );
  assert.deepEqual(result.metadata, {});
  assert.deepEqual(result.lifecycle, {});
});

test('unbound and management bootstrap projection contains no class data', () => {
  const result = projectClassroomSnapshot(payload, '', '', 'dev1');
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.majors, []);
  assert.deepEqual(result.weeklyPlans, []);
  assert.deepEqual(result.grades, []);
  assert.deepEqual(result.classes, []);
  assert.equal(result.activeWeeklyPlanId, null);
});

test('grade scope includes its classes but excludes sibling grades', () => {
  const result = projectScopedSnapshot(payload, [{ type: 'grade', gradeId: 'g1', classId: '' }]);
  assert.deepEqual(
    result.grades?.map(({ id }) => id),
    ['g1'],
  );
  assert.deepEqual(
    result.classes?.map(({ id }) => id),
    ['c1', 'c2'],
  );
  assert.deepEqual(
    result.weeklyPlans?.map(({ id }) => id),
    ['w1', 'w2'],
  );
  assert.equal(
    result.majors.some(({ id }) => id === 'm2'),
    true,
  );
  assert.deepEqual(
    result.majors.find(({ id }) => id === 'm1')?.items.map(({ id }) => id),
    ['a', 'b'],
  );
  assert.deepEqual(result.metadata, {});
  assert.deepEqual(result.lifecycle, {});
  assert.deepEqual(result.majorBatchPresets, { subjectGroups: [], timeGroups: [], updatedAt: 0 });
});

test('class scope excludes sibling class data and merges duplicate major items once', () => {
  const result = projectScopedSnapshot(payload, [
    { type: 'class', gradeId: 'g1', classId: 'c1' },
    { type: 'class', gradeId: 'g1', classId: 'c1' },
  ]);
  assert.deepEqual(
    result.classes?.map(({ id }) => id),
    ['c1'],
  );
  assert.deepEqual(
    result.weeklyPlans?.map(({ id }) => id),
    ['w1'],
  );
  assert.deepEqual(
    result.majors.find(({ id }) => id === 'm1')?.items.map(({ id }) => id),
    ['a'],
  );
  assert.deepEqual(result.majors.find(({ id }) => id === 'm1')?.targetClassIds, ['c1']);
  assert.equal(
    result.majors.some(({ id }) => id === 'm2'),
    false,
  );
  assert.deepEqual(
    result.designPolicy?.rules.map(({ id }) => id),
    ['s', 'g', 'c'],
  );
});
