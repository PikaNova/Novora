/** Draft values shared by the admin exam editor and its view. */
export type ExamItemDraft = {
  id?: string;
  name: string;
  startTime: string;
  endTime: string;
  enabled: boolean;
};

/** State shape for the major-exam name/scope modal. */
export type MajorModalState = {
  mode: 'add' | 'rename';
  name: string;
  targetGradeIds: string[];
  next?: 'import';
} | null;

export const MAJOR_ITEM_STATUS = {
  waiting: { label: '待考', color: '#3498db', bg: 'rgba(52,152,219,.15)' },
  ongoing: { label: '进行中', color: '#27ae60', bg: 'rgba(39,174,96,.15)' },
  ended: { label: '已结束', color: '#6c757d', bg: 'rgba(108,117,125,.15)' },
} as const;

/** Input emitted by the quick temporary-exam publisher. */
export interface QuickMajorPublishInput {
  name: string;
  targetGradeIds: string[];
  targetClassIds: string[];
  subject: string;
  startTime: string;
  durationMinutes: number;
  priorityOverSchedule: boolean;
}
