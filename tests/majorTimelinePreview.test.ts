import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMajorTimelinePreview } from '../src/utils/majorTimelinePreview.js';
import type { ExamItem } from '../src/types/index.js';

const item = (id: string, startTime: string, endTime: string, enabled = true): ExamItem => ({
  id,
  name: id,
  startTime,
  endTime,
  enabled,
  order: 0,
});

test('时间预览按上海日期分组并排序，保留跨天结束日期与窗口', () => {
  const preview = buildMajorTimelinePreview([
    item('later', '2026-11-23T09:00', '2026-11-23T10:00'),
    item('overnight', '2026-11-22T23:00', '2026-11-23T01:00'),
    item('early', '2026-11-22T08:00', '2026-11-22T09:00'),
  ]);
  assert.deepEqual(
    preview.groups.map((group) => [group.date, group.rows.map((row) => row.item.id)]),
    [
      ['2026-11-22', ['early', 'overnight']],
      ['2026-11-23', ['later']],
    ],
  );
  assert.equal(preview.start, preview.groups[0].rows[0].start);
  assert.equal(preview.end, preview.groups[1].rows[0].end);
});

test('只标记启用的真实重叠，缺失或无效时间单独提示', () => {
  const result = buildMajorTimelinePreview([
    item('a', '2026-11-22T08:00', '2026-11-22T09:00'),
    item('b', '2026-11-22T08:30', '2026-11-22T10:00'),
    item('touch', '2026-11-22T10:00', '2026-11-22T11:00'),
    item('disabled', '2026-11-22T08:00', '2026-11-22T09:00', false),
    item('missing', '', ''),
  ]);
  const rows = result.groups.flatMap((group) => group.rows);
  assert.deepEqual(
    rows.filter((row) => row.overlap).map((row) => row.item.id),
    ['a', 'b'],
  );
  assert.equal(rows.find((row) => row.item.id === 'missing')?.incomplete, true);
  assert.equal(result.groups.at(-1)?.date, '未安排日期');
});
