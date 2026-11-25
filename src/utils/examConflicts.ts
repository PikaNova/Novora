// 大型考试冲突检测：时间重叠 + 年级/班级适用范围重叠（复用仪表盘原有判定，供多处展示）。
import type { ExamItem, MajorExam } from '../types';
import type { SchoolClass } from '../types/school';
import { parseZonedTime } from './zonedTime.js';

export type MajorConflictScan = { labels: string[]; itemKeys: Set<string> };
type ConflictEntry = { major: MajorExam; item: ExamItem };

function intersects(left: string[], right: string[]): boolean {
  return !left.length || !right.length || left.some((id) => right.includes(id));
}

function restrictIds(majorIds: string[] | undefined, itemIds: string[] | undefined): string[] | null {
  if (!itemIds?.length) return majorIds ?? [];
  if (!majorIds?.length) return itemIds;
  const intersection = itemIds.filter((id) => majorIds.includes(id));
  return intersection.length ? intersection : null;
}

function appliesToClass(major: MajorExam, item: ExamItem, schoolClass: SchoolClass): boolean {
  const gradeIds = restrictIds(major.targetGradeIds, item.targetGradeIds);
  const classIds = restrictIds(major.targetClassIds, item.targetClassIds);
  return (
    gradeIds !== null &&
    classIds !== null &&
    (!gradeIds.length || gradeIds.includes(schoolClass.gradeId)) &&
    (!classIds.length || classIds.includes(schoolClass.id))
  );
}

function scopesOverlap(left: ConflictEntry, right: ConflictEntry, classes?: SchoolClass[]): boolean {
  if (classes?.length) {
    return classes.some(
      (schoolClass) =>
        schoolClass.enabled !== false &&
        appliesToClass(left.major, left.item, schoolClass) &&
        appliesToClass(right.major, right.item, schoolClass),
    );
  }

  // Without class metadata, reject only provably disjoint grade/class sets.
  const leftGrades = restrictIds(left.major.targetGradeIds, left.item.targetGradeIds);
  const rightGrades = restrictIds(right.major.targetGradeIds, right.item.targetGradeIds);
  const leftClasses = restrictIds(left.major.targetClassIds, left.item.targetClassIds);
  const rightClasses = restrictIds(right.major.targetClassIds, right.item.targetClassIds);
  return (
    leftGrades !== null &&
    rightGrades !== null &&
    leftClasses !== null &&
    rightClasses !== null &&
    intersects(leftGrades, rightGrades) &&
    intersects(leftClasses, rightClasses)
  );
}

function scanConflicts(majors: MajorExam[], classes?: SchoolClass[]): MajorConflictScan {
  const items = majors
    .filter((major) => major.endedAt == null && major.archivedAt == null)
    .flatMap((major) => major.items.filter((item) => item.enabled).map((item) => ({ major, item })));
  const labels: string[] = [];
  const itemKeys = new Set<string>();
  const labelSet = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const left = items[index];
    for (let rightIndex = index + 1; rightIndex < items.length; rightIndex += 1) {
      const right = items[rightIndex];
      if (left.major.id === right.major.id) continue;
      const leftStart = parseZonedTime(left.item.startTime);
      const leftEnd = parseZonedTime(left.item.endTime);
      const rightStart = parseZonedTime(right.item.startTime);
      const rightEnd = parseZonedTime(right.item.endTime);
      const timeOverlap =
        Number.isFinite(leftStart) &&
        Number.isFinite(leftEnd) &&
        Number.isFinite(rightStart) &&
        Number.isFinite(rightEnd) &&
        leftStart < leftEnd &&
        rightStart < rightEnd &&
        leftStart < rightEnd &&
        leftEnd > rightStart;
      if (!timeOverlap) continue;
      if (scopesOverlap(left, right, classes)) {
        const label = `${left.major.name} / ${right.major.name}`;
        if (!labelSet.has(label)) {
          labelSet.add(label);
          labels.push(label);
        }
        itemKeys.add(`${left.major.id}:${left.item.id}`);
        itemKeys.add(`${right.major.id}:${right.item.id}`);
      }
    }
  }
  return { labels, itemKeys };
}

export function findMajorConflictScan(majors: MajorExam[], classes?: SchoolClass[]): MajorConflictScan {
  return scanConflicts(majors, classes);
}

/** 返回冲突组标签列表，如 ["语文 / 数学"]（用于顶部横幅）。 */
export function findMajorConflicts(majors: MajorExam[], classes?: SchoolClass[]): string[] {
  return findMajorConflictScan(majors, classes).labels;
}

/** 返回参与冲突的「majorId:itemId」键集合（用于列表行级高亮/角标）。 */
export function findMajorConflictItemKeys(majors: MajorExam[], classes?: SchoolClass[]): Set<string> {
  return findMajorConflictScan(majors, classes).itemKeys;
}
