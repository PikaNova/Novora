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
              <h4>{group.date}</h4>
              <ol>
                {group.rows.map(({ item, start: rowStart, end: rowEnd, incomplete, overlap }, index) => (
                  <li key={`${item.id}:${index}`}>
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
