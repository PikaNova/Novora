import { useEffect, useMemo, useRef } from 'react';
import { ArrowLeft, LayoutGrid, Maximize, Megaphone, Minimize } from 'lucide-react';
import FitText from '../components/FitText';
import { getSyncStatus } from '../utils/syncStatus';
import type { DesignProps, ExamAgendaItem } from './types';
import './OnlineSchedule.css';

/** Novora Online 的教室显示模板，适配主项目统一视图模型。 */
export default function OnlineSchedule({
  vm,
  onDismissNotification,
  onBack,
  quickMenu,
  onOpenAnnouncements,
  onSwitchDesign,
  isFullscreen,
  onToggleFullscreen,
}: DesignProps) {
  const sync = getSyncStatus(vm.online, vm.timeSynced);
  const agendaRef = useRef<HTMLOListElement>(null);
  const days = useMemo(() => groupAgenda(vm.agenda), [vm.agenda]);

  useEffect(() => {
    agendaRef.current?.querySelector('.is-focus')?.scrollIntoView({ block: 'nearest' });
  }, [vm.currentName, vm.phase]);

  const phaseLabel =
    vm.phase === 'live'
      ? '正在考试'
      : vm.phase === 'before'
        ? '即将开始'
        : vm.phase === 'ended'
          ? '考试已全部结束'
          : '暂无科目';
  const countLabel = vm.phase === 'live' ? '距离结束' : '距离开考';
  const countValue = vm.phase === 'live' ? vm.remainingText : vm.countdownText;

  return (
    <div className={`osb osb--${vm.phase} osb--${vm.urgency}`}>
      <header className="osb__top">
        <div className="osb__identity">
          <button className="osb__icon" type="button" onClick={onBack} aria-label="返回">
            <ArrowLeft />
          </button>
          <FitText as="span" className="osb__title" minScale={0.65}>
            {vm.masterTitle || 'Novora'}
          </FitText>
        </div>
        <div className="osb__actions">
          <span className={`osb__sync is-${sync.tone}`}>
            <i aria-hidden="true" />
            {sync.text}
          </span>
          <button
            className="osb__icon"
            type="button"
            onClick={onOpenAnnouncements}
            aria-label="查看公告"
            title="系统公告"
          >
            <Megaphone />
          </button>
          <button
            className="osb__icon"
            type="button"
            onClick={onSwitchDesign}
            aria-label="切换设计"
            title="切换展示设计"
          >
            <LayoutGrid />
          </button>
          <button
            className="osb__icon"
            type="button"
            data-fullscreen-toggle
            onClick={onToggleFullscreen}
            aria-label={isFullscreen ? '退出全屏' : '进入全屏'}
            title={isFullscreen ? '退出全屏' : '进入全屏'}
          >
            {isFullscreen ? <Minimize /> : <Maximize />}
          </button>
          {quickMenu}
        </div>
      </header>

      {vm.notification && (
        <div className="osb__notice" role="status">
          <span className="osb__notice-icon">{vm.notification.icon}</span>
          <strong>{vm.notification.title}</strong>
          <span>{vm.notification.message}</span>
          <button type="button" onClick={onDismissNotification} aria-label="关闭提醒">
            ×
          </button>
        </div>
      )}

      <main className="osb__body">
        <section className="osb__focus" aria-live="off">
          <p className="osb__phase">
            {vm.phase !== 'empty' && <i aria-hidden="true" />}
            {phaseLabel}
          </p>

          {vm.phase === 'empty' ? (
            <>
              <h1 className="osb__empty-title">考试安排尚未添加科目</h1>
              <p className="osb__empty-copy">请在管理后台发布考试安排</p>
            </>
          ) : vm.phase === 'ended' ? (
            <>
              <FitText className="osb__subject" minScale={0.45}>
                感谢配合
              </FitText>
              <p className="osb__range">
                最后一科 <b>{vm.currentName}</b>
                {vm.endHM && <span>{vm.endHM} 结束</span>}
              </p>
            </>
          ) : (
            <>
              <FitText className="osb__subject" minScale={0.45}>
                {vm.currentName || '未命名科目'}
              </FitText>
              <p className="osb__range">
                <b>
                  {vm.startHM || '—'} – {vm.endHM || '—'}
                </b>
                {vm.phase === 'live' && <span>已进行 {vm.elapsedText}</span>}
              </p>
              <div className="osb__countdown">
                <span>{countLabel}</span>
                <strong>{countValue}</strong>
              </div>
              {vm.phase === 'live' && (
                <div
                  className="osb__progress"
                  role="progressbar"
                  aria-label="考试进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(vm.progressPct)}
                >
                  <span style={{ transform: `scaleX(${vm.progressPct / 100})` }} />
                </div>
              )}
              {vm.nextName && (
                <p className="osb__next">
                  下一科 <b>{vm.nextName}</b> {vm.nextStartHM}
                </p>
              )}
            </>
          )}
        </section>

        <aside className="osb__agenda" aria-label="考试安排">
          <h2>考试安排</h2>
          <ol ref={agendaRef}>
            {days.map((day) => (
              <li className="osb__day" key={day.key}>
                {days.length > 1 && <p>{day.label}</p>}
                <ol>
                  {day.items.map((item) => (
                    <li key={item.id} className={`osb__agenda-item is-${item.state} ${item.focused ? 'is-focus' : ''}`}>
                      <time>
                        {item.startHM}
                        <span>{item.endHM}</span>
                      </time>
                      <span className="osb__agenda-name">{item.name}</span>
                      <span className="osb__agenda-state">
                        {item.state === 'done' ? '已结束' : item.state === 'live' ? '进行中' : ''}
                      </span>
                    </li>
                  ))}
                </ol>
              </li>
            ))}
          </ol>
        </aside>
      </main>

      <footer className="osb__footer">
        <span className="osb__clock">{vm.clock}</span>
        <span>{vm.dateText}</span>
        <span className="osb__footer-note">NOVORA DISPLAY</span>
      </footer>
    </div>
  );
}

function groupAgenda(items: ExamAgendaItem[]) {
  const days: Array<{ key: string; label: string; items: ExamAgendaItem[] }> = [];
  for (const item of items) {
    const day = days.find((candidate) => candidate.key === item.dayKey);
    if (day) day.items.push(item);
    else days.push({ key: item.dayKey, label: item.dayLabel, items: [item] });
  }
  return days;
}
