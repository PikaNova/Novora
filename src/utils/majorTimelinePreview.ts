import type { ExamItem } from '../types/index.js';
import { isTimeOverlap } from './scheduleConflict.js';
import { getShanghaiDateKey } from './weeklySchedule.js';
import { parseZonedTime } from './zonedTime.js';

export function buildMajorTimelinePreview(items: ExamItem[]) {
  const rows = items.map((item, index) => {
    const start = parseZonedTime(item.startTime);
    const end = parseZonedTime(item.endTime);
    return {
      item,
      index,
      start,
      end,
      incomplete: !Number.isFinite(start) || !Number.isFinite(end) || end <= start,
      overlap: false,
    };
  });
  const valid = rows.filter((row) => !row.incomplete);
  for (let i = 0; i < valid.length; i += 1) {
    for (let j = i + 1; j < valid.length; j += 1) {
      if (
        valid[i].item.enabled &&
        valid[j].item.enabled &&
        isTimeOverlap(valid[i].start, valid[i].end, valid[j].start, valid[j].end)
      ) {
        valid[i].overlap = true;
        valid[j].overlap = true;
      }
    }
  }
  rows.sort(
    (a, b) =>
      (Number.isFinite(a.start) ? a.start : Infinity) - (Number.isFinite(b.start) ? b.start : Infinity) ||
      a.index - b.index,
  );
  const groups: Array<{ date: string; rows: typeof rows }> = [];
  for (const row of rows) {
    const date = Number.isFinite(row.start) ? getShanghaiDateKey(row.start) : '未安排日期';
    let group = groups.find((entry) => entry.date === date);
    if (!group) {
      group = { date, rows: [] };
      groups.push(group);
    }
    group.rows.push(row);
  }
  return {
    groups,
    start: valid.length ? Math.min(...valid.map((row) => row.start)) : null,
    end: valid.length ? Math.max(...valid.map((row) => row.end)) : null,
  };
}
