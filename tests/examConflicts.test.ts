import assert from 'node:assert/strict';
import test from 'node:test';
import { findMajorConflicts, findMajorConflictItemKeys, findMajorConflictScan } from '../src/utils/examConflicts.js';
import type { MajorExam } from '../src/types/index.js';
import type { SchoolClass } from '../src/types/school.js';

const classes: SchoolClass[] = [
  { id: 'c1', gradeId: 'g1', name: '一班', order: 0, enabled: true },
  { id: 'c2', gradeId: 'g1', name: '二班', order: 1, enabled: true },
  { id: 'c3', gradeId: 'g2', name: '三班', order: 2, enabled: true },
];

function major(
  id: string,
  name: string,
  items: Array<{
    id: string;
    startTime: string;
    endTime: string;
    targetGradeIds?: string[];
    targetClassIds?: string[];
  }>,
  targetGradeIds: string[] = [],
  options: { targetClassIds?: string[]; endedAt?: number | null; archivedAt?: number | null } = {},
): MajorExam {
  return {
    id,
    name,
    targetGradeIds,
    targetClassIds: options.targetClassIds ?? [],
    items: items.map((item) => ({
      id: item.id,
      name: 'x',
      startTime: item.startTime,
      endTime: item.endTime,
      enabled: true,
      order: 0,
      targetGradeIds: item.targetGradeIds,
      targetClassIds: item.targetClassIds,
    })),
    createdAt: 0,
    updatedAt: 0,
    endedAt: options.endedAt,
    archivedAt: options.archivedAt,
  } as unknown as MajorExam;
}

test('findMajorConflicts: reports overlapping same-grade majors', () => {
  const majors = [
    major('m1', '语文', [{ id: 'i1', startTime: '2026-08-10T09:00:00', endTime: '2026-08-10T11:00:00' }], ['g1']),
    major('m2', '数学', [{ id: 'i2', startTime: '2026-08-10T10:00:00', endTime: '2026-08-10T12:00:00' }], ['g1']),
  ];
  assert.deepEqual(findMajorConflicts(majors, classes), ['语文 / 数学']);
  const keys = findMajorConflictItemKeys(majors, classes);
  assert.equal(keys.has('m1:i1'), true);
  assert.equal(keys.has('m2:i2'), true);
});

test('findMajorConflicts: ignores non-overlapping and same-major items', () => {
  const majors = [
    major(
      'm1',
      '语文',
      [
        { id: 'i1', startTime: '2026-08-10T09:00:00', endTime: '2026-08-10T11:00:00' },
        { id: 'i2', startTime: '2026-08-10T14:00:00', endTime: '2026-08-10T16:00:00' },
      ],
      ['g1'],
    ),
  ];
  assert.deepEqual(findMajorConflicts(majors, classes), []);
});

test('findMajorConflicts: different grades do not conflict', () => {
  const majors = [
    major('m1', '语文', [{ id: 'i1', startTime: '2026-08-10T09:00:00', endTime: '2026-08-10T11:00:00' }], ['g1']),
    major('m2', '数学', [{ id: 'i2', startTime: '2026-08-10T10:00:00', endTime: '2026-08-10T12:00:00' }], ['g2']),
  ];
  assert.deepEqual(findMajorConflicts(majors, classes), []);
  assert.equal(findMajorConflictItemKeys(majors, classes).size, 0);
});

test('findMajorConflicts: excludes ended and archived majors', () => {
  const active = major(
    'm-active',
    '数学',
    [{ id: 'i-active', startTime: '2026-08-10T10:00:00', endTime: '2026-08-10T12:00:00' }],
    ['g1'],
  );
  const ended = major(
    'm-ended',
    '语文',
    [{ id: 'i-ended', startTime: '2026-08-10T09:00:00', endTime: '2026-08-10T11:00:00' }],
    ['g1'],
    { endedAt: Date.parse('2026-08-10T09:30:00') },
  );
  const archived = major(
    'm-archived',
    '英语',
    [{ id: 'i-archived', startTime: '2026-08-10T09:00:00', endTime: '2026-08-10T11:00:00' }],
    ['g1'],
    { archivedAt: Date.parse('2026-08-10T09:30:00') },
  );

  assert.deepEqual(findMajorConflicts([ended, active], classes), []);
  assert.deepEqual(findMajorConflicts([archived, active], classes), []);
  assert.equal(findMajorConflictItemKeys([ended, active], classes).size, 0);
  assert.equal(findMajorConflictItemKeys([archived, active], classes).size, 0);
});

test('findMajorConflicts: intersects each subject scope with its major scope', () => {
  const left = major(
    'm1',
    '语文',
    [
      {
        id: 'i1',
        startTime: '2026-08-10T09:00:00',
        endTime: '2026-08-10T11:00:00',
        targetClassIds: ['c1'],
      },
    ],
    ['g1'],
  );
  const right = major(
    'm2',
    '数学',
    [
      {
        id: 'i2',
        startTime: '2026-08-10T10:00:00',
        endTime: '2026-08-10T12:00:00',
        targetClassIds: ['c2'],
      },
    ],
    ['g1'],
  );
  const incompatible = major(
    'm3',
    '英语',
    [
      {
        id: 'i3',
        startTime: '2026-08-10T10:00:00',
        endTime: '2026-08-10T12:00:00',
        targetGradeIds: ['g2'],
      },
    ],
    ['g1'],
  );

  assert.deepEqual(findMajorConflicts([left, right], classes), []);
  assert.deepEqual(findMajorConflicts([left, incompatible], classes), []);
});

test('findMajorConflicts: class and grade scopes only overlap when that class belongs to the grade', () => {
  const classScoped = major(
    'm-class',
    '语文',
    [{ id: 'i-class', startTime: '2026-08-10T09:00:00', endTime: '2026-08-10T11:00:00' }],
    [],
    { targetClassIds: ['c1'] },
  );
  const gradeScoped = major(
    'm-grade',
    '数学',
    [{ id: 'i-grade', startTime: '2026-08-10T10:00:00', endTime: '2026-08-10T12:00:00' }],
    ['g2'],
  );
  assert.deepEqual(findMajorConflicts([classScoped, gradeScoped], classes), []);
  assert.deepEqual(findMajorConflicts([classScoped, { ...gradeScoped, targetGradeIds: ['g1'] }], classes), [
    '语文 / 数学',
  ]);
});

test('findMajorConflicts: reports each major pair once while retaining all conflicting items', () => {
  const left = major(
    'm1',
    '语文',
    [
      { id: 'i1', startTime: '2026-08-10T09:00:00', endTime: '2026-08-10T11:00:00' },
      { id: 'i2', startTime: '2026-08-10T09:30:00', endTime: '2026-08-10T11:30:00' },
    ],
    ['g1'],
  );
  const right = major(
    'm2',
    '数学',
    [
      { id: 'i3', startTime: '2026-08-10T10:00:00', endTime: '2026-08-10T12:00:00' },
      { id: 'i4', startTime: '2026-08-10T10:30:00', endTime: '2026-08-10T12:30:00' },
    ],
    ['g1'],
  );

  const result = findMajorConflictScan([left, right], classes);
  assert.deepEqual(result.labels, ['语文 / 数学']);
  assert.deepEqual([...result.itemKeys].sort(), ['m1:i1', 'm1:i2', 'm2:i3', 'm2:i4']);
});

test('findMajorConflicts: ignores invalid and reversed time ranges', () => {
  const left = major(
    'm1',
    '语文',
    [{ id: 'i1', startTime: '2026-08-10T11:00:00', endTime: '2026-08-10T09:00:00' }],
    ['g1'],
  );
  const right = major('m2', '数学', [{ id: 'i2', startTime: 'bad', endTime: '2026-08-10T12:00:00' }], ['g1']);

  assert.deepEqual(findMajorConflicts([left, right], classes), []);
});

test('findMajorConflicts: parses Shanghai wall times independently of a DST-observing host timezone', () => {
  const left = major(
    'm1',
    '语文',
    [{ id: 'i1', startTime: '2026-03-08T02:15:00', endTime: '2026-03-08T02:45:00' }],
    ['g1'],
  );
  const right = major(
    'm2',
    '数学',
    [{ id: 'i2', startTime: '2026-03-08T03:15:00', endTime: '2026-03-08T03:45:00' }],
    ['g1'],
  );

  assert.deepEqual(findMajorConflicts([left, right], classes), []);
});
