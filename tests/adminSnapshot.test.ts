import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExamPayload } from '../src/shared/examContracts.js';
import { getAppSettings, updateExamSettings } from '../src/utils/appSettings.js';
import { applyAdminSnapshot, type AdminSnapshotState } from '../src/hooks/admin/applyAdminSnapshot.js';

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  clear(): void {
    this.values.clear();
  }
  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
  get length(): number {
    return this.values.size;
  }
}

(globalThis as unknown as { localStorage: Storage }).localStorage = new MemoryStorage() as unknown as Storage;

const emptySnapshot = (): ExamPayload => ({
  items: [],
  title: '',
  majors: [],
  activeMajorId: '',
  alerts: null,
  updatedAt: 10,
});

function snapshotState(): AdminSnapshotState {
  const weeklyStateRef = {
    current: {
      scheduleMode: 'major-only' as const,
      weeklyPlans: [],
      activeWeeklyPlanId: null,
      activeWeeklyPlanIdByClassId: {},
      grades: [],
      classes: [],
      weeklyConflictPolicy: getAppSettings().exam.weeklyConflictPolicy,
    },
  };
  const stateRef = { current: { majors: [], activeMajorId: '' } };
  const noop = () => {};
  return {
    stateRef,
    weeklyStateRef,
    setMajors: noop,
    setActiveMajorId: noop,
    setEditingMajorId: noop,
    setScheduleMode: noop,
    setWeeklyPlans: noop,
    setActiveWeeklyPlanId: noop,
    setActiveWeeklyPlanIdByClassId: noop,
    setGrades: noop,
    setClasses: noop,
    setSelectedGradeId: noop,
    setSelectedClassId: noop,
    setWeeklyConflictPolicy: noop,
    setInitialization: noop,
    setAlerts: noop,
  } as unknown as AdminSnapshotState;
}

test('boot snapshot with no majors preserves the local legacy exam; later snapshots can clear majors', () => {
  localStorage.clear();
  updateExamSettings({
    majors: [{ id: 'local-major', name: '本地考试', items: [], order: 0 }],
    activeMajorId: 'local-major',
  });
  const state = snapshotState();

  applyAdminSnapshot(emptySnapshot(), state, { preserveEmptyMajors: true });
  assert.equal(getAppSettings().exam.majors[0]?.id, 'local-major');
  assert.equal(state.stateRef.current.majors[0]?.id, 'local-major');

  applyAdminSnapshot(emptySnapshot(), state);
  assert.deepEqual(getAppSettings().exam.majors, []);
  assert.deepEqual(state.stateRef.current.majors, []);
});
