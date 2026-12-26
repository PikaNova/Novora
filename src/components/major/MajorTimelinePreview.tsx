import type { ExamItem } from '../../types';
import { formatClockHm } from '../../utils/examCenterStatus';
import { getShanghaiDateKey } from '../../utils/weeklySchedule';
import { buildMajorTimelinePreview } from '../../utils/majorTimelinePreview';
import '../../styles/major-timeline-preview.css';

export default function MajorTimelinePreview({ items }: { items: ExamItem[] }) {
  const { groups, start, end } = buildMajorTimelinePreview(items);
  const dateTime = (time: number) => `${getShanghaiDateKey(time)} ${formatClockHm(time)}`;
  return (
    <section className="major-timeline" aria-label="按时间预览">
      <header className="major-timeline__header">
        <h3>按时间预览</h3>
        <span>考试窗口：{start != null && end != null ? `${dateTime(start)} — ${dateTime(end)}` : '暂无完整时间'}</span>
      </header>
      {groups.length === 0 ? (
        <p className="major-timeline__empty">暂无科目安排</p>
      ) : (
        <div className="major-timeline__groups">
          {groups.map((group) => (
            <section className="major-timeline__day" key={group.date}>
              <header className="major-timeline__day-head">
                <h4>{group.date}</h4>
                <span>{group.rows.length} 科</span>
              </header>
              {(() => {
                const validRows = group.rows.filter(
                  (row) => Number.isFinite(row.start) && Number.isFinite(row.end) && row.end > row.start,
                );
                if (!validRows.length) return null;
                const from = Math.floor(Math.min(...validRows.map((row) => row.start)) / 3_600_000) * 3_600_000;
                const to = Math.max(
                  from + 3_600_000,
                  Math.ceil(Math.max(...validRows.map((row) => row.end)) / 3_600_000) * 3_600_000,
                );
                const span = to - from;
                const step = Math.max(1, Math.ceil(span / 3_600_000 / 6)) * 3_600_000;
                const ticks: number[] = [];
                for (let tick = from; tick <= to; tick += step) ticks.push(tick);
                return (
                  <div className="major-timeline__rail" aria-label={`${group.date} 时间轨`}>
                    <div className="major-timeline__rail-track">
                      {validRows.map((row, index) => (
                        <span
                          className={`major-timeline__rail-block${row.overlap ? ' is-overlap' : ''}`}
                          key={`${row.item.id}:${row.start}:${row.end}:${index}`}
                          style={{
                            left: `${((row.start - from) / span) * 100}%`,
                            width: `${Math.max(1.5, ((row.end - row.start) / span) * 100)}%`,
                          }}
                          title={`${row.item.name || '未命名科目'} ${formatClockHm(row.start)}-${formatClockHm(row.end)}`}
                        >
                          {row.item.name || '未命名科目'}
                        </span>
                      ))}
                    </div>
                    <div className="major-timeline__rail-ticks" aria-hidden="true">
                      {ticks.map((tick) => (
                        <span key={tick} style={{ left: `${((tick - from) / span) * 100}%` }}>
                          {formatClockHm(tick)}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })()}
              <ol>
                {group.rows.map(({ item, start: rowStart, end: rowEnd, incomplete, overlap }, index) => (
                  <li key={`${item.id}:${rowStart}:${rowEnd}:${index}`}>
                    <div className="major-timeline__time">
                      {Number.isFinite(rowStart) ? formatClockHm(rowStart) : '--:--'} —{' '}
                      {Number.isFinite(rowEnd) ? formatClockHm(rowEnd) : '--:--'}
                      {Number.isFinite(rowStart) &&
                        Number.isFinite(rowEnd) &&
                        getShanghaiDateKey(rowStart) !== getShanghaiDateKey(rowEnd) && (
                          <small>结束于 {getShanghaiDateKey(rowEnd)}</small>
                        )}
                    </div>
                    <div className="major-timeline__detail">
                      <strong>{item.name || '未命名科目'}</strong>
                      <span className={item.enabled ? 'major-timeline__enabled' : 'major-timeline__disabled'}>
                        {item.enabled ? '已启用' : '已停用'}
                      </span>
                      {incomplete && <span className="major-timeline__warning">时间缺失或无效</span>}
                      {overlap && <span className="major-timeline__warning">时间重叠</span>}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}
