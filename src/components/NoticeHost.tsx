import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, CircleX, RefreshCw, X } from 'lucide-react';
import { NOTICE_DISMISS_EVENT, NOTICE_EVENT, type NoticeTone } from '../services/notify';

type Notice = {
  id: string;
  tone: NoticeTone;
  title?: string;
  message: string;
  variant?: 'queue';
  durationMs?: number;
  updatedAt: number;
  paused?: boolean;
  remainingMs?: number;
  closing?: boolean;
};
type Timer = { timeoutId: number; startedAt: number; remainingMs: number };
const MAX_VISIBLE = 4;
const EXIT_DURATION_MS = 180;
const META = {
  error: { label: '错误提醒', Icon: CircleX },
  warning: { label: '提示', Icon: AlertTriangle },
  success: { label: '成功提醒', Icon: CheckCircle2 },
};

const defaultDuration = (tone: NoticeTone) => (tone === 'error' ? 6500 : 4200);

export default function NoticeHost() {
  const [items, setItems] = useState<Notice[]>([]);
  const itemsRef = useRef<Notice[]>([]);
  const queuedRef = useRef<Notice[]>([]);
  const timersRef = useRef(new Map<string, Timer>());
  const exitTimersRef = useRef(new Map<string, number>());
  const hoveredRef = useRef(new Set<string>());
  const focusedRef = useRef(new Set<string>());
  const revisionRef = useRef(0);
  const [, forceRender] = useState(0);

  const setVisible = (next: Notice[]) => {
    itemsRef.current = next;
    setItems(next);
  };

  const clearTimer = (id: string) => {
    const timer = timersRef.current.get(id);
    if (!timer) return;
    window.clearTimeout(timer.timeoutId);
    timersRef.current.delete(id);
  };

  const clearExitTimer = (id: string) => {
    const timer = exitTimersRef.current.get(id);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    exitTimersRef.current.delete(id);
  };

  const finalizeRemoval = (id: string, updatedAt?: number) => {
    const current = itemsRef.current.find((item) => item.id === id);
    if (!current || (updatedAt !== undefined && current.updatedAt !== updatedAt)) return;
    clearTimer(id);
    clearExitTimer(id);
    hoveredRef.current.delete(id);
    focusedRef.current.delete(id);
    const nextQueued = queuedRef.current.shift();
    setVisible(itemsRef.current.filter((item) => item.id !== id));
    if (nextQueued) {
      setVisible([...itemsRef.current, nextQueued]);
      schedule(nextQueued);
    }
  };

  const shouldAnimateExit = () => {
    if (typeof document === 'undefined') return false;
    const mode = document.documentElement.dataset.motion;
    if (mode === 'best-performance') return false;
    if (mode === 'best-effects') return true;
    return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  };

  const removeVisible = (id: string, updatedAt?: number) => {
    const current = itemsRef.current.find((item) => item.id === id);
    if (!current || current.closing || (updatedAt !== undefined && current.updatedAt !== updatedAt)) return;
    clearTimer(id);
    hoveredRef.current.delete(id);
    focusedRef.current.delete(id);
    if (!shouldAnimateExit()) {
      finalizeRemoval(id, updatedAt);
      return;
    }
    setVisible(
      itemsRef.current.map((item) =>
        item.id === id ? { ...item, closing: true, paused: true, remainingMs: undefined } : item,
      ),
    );
    const timeoutId = window.setTimeout(() => finalizeRemoval(id, updatedAt), EXIT_DURATION_MS);
    exitTimersRef.current.set(id, timeoutId);
  };

  const clearAll = () => {
    queuedRef.current = [];
    forceRender((value) => value + 1);
    for (const item of [...itemsRef.current]) removeVisible(item.id, item.updatedAt);
  };

  const schedule = (item: Notice) => {
    if (item.durationMs === 0 || item.paused || item.closing) return;
    const remainingMs = item.remainingMs ?? item.durationMs ?? defaultDuration(item.tone);
    clearTimer(item.id);
    const startedAt = Date.now();
    const timeoutId = window.setTimeout(() => removeVisible(item.id, item.updatedAt), remainingMs);
    timersRef.current.set(item.id, { timeoutId, startedAt, remainingMs });
  };

  const pause = (id: string) => {
    const item = itemsRef.current.find((value) => value.id === id);
    const timer = timersRef.current.get(id);
    if (!item || item.durationMs === 0 || item.paused || item.closing) return;
    const remainingMs = timer
      ? Math.max(0, timer.remainingMs - (Date.now() - timer.startedAt))
      : (item.durationMs ?? defaultDuration(item.tone));
    clearTimer(id);
    setVisible(itemsRef.current.map((value) => (value.id === id ? { ...value, paused: true, remainingMs } : value)));
  };

  const resume = (id: string) => {
    const item = itemsRef.current.find((value) => value.id === id);
    if (!item?.paused || item.closing || hoveredRef.current.has(id) || focusedRef.current.has(id)) return;
    const next = { ...item, paused: false };
    setVisible(itemsRef.current.map((value) => (value.id === id ? next : value)));
    schedule(next);
  };

  useEffect(() => {
    const timers = timersRef.current;
    const exitTimers = exitTimersRef.current;
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<Notice>).detail;
      if (!detail?.message || !META[detail.tone]) return;
      const updatedAt = ++revisionRef.current;
      const existing = itemsRef.current.find((item) => item.id === detail.id);
      if (existing) {
        const next = { ...existing, ...detail, updatedAt, remainingMs: undefined, paused: false, closing: false };
        clearTimer(detail.id);
        clearExitTimer(detail.id);
        setVisible(itemsRef.current.map((item) => (item.id === detail.id ? next : item)));
        schedule(next);
        return;
      }
      const queued = queuedRef.current.find((item) => item.id === detail.id);
      if (queued) {
        queuedRef.current = queuedRef.current.map((item) =>
          item.id === detail.id ? { ...item, ...detail, updatedAt } : item,
        );
        forceRender((value) => value + 1);
        return;
      }
      const next = { ...detail, updatedAt };
      if (itemsRef.current.length < MAX_VISIBLE) {
        setVisible([...itemsRef.current, next]);
        schedule(next);
      } else {
        queuedRef.current = [...queuedRef.current, next];
        forceRender((value) => value + 1);
      }
    };
    const dismiss = (event: Event) => {
      const { id } = (event as CustomEvent<{ id: string }>).detail || {};
      if (!id) return;
      queuedRef.current = queuedRef.current.filter((item) => item.id !== id);
      removeVisible(id);
      forceRender((value) => value + 1);
    };
    window.addEventListener(NOTICE_EVENT, receive);
    window.addEventListener(NOTICE_DISMISS_EVENT, dismiss);
    return () => {
      window.removeEventListener(NOTICE_EVENT, receive);
      window.removeEventListener(NOTICE_DISMISS_EVENT, dismiss);
      timers.forEach((timer) => window.clearTimeout(timer.timeoutId));
      timers.clear();
      exitTimers.forEach((timer) => window.clearTimeout(timer));
      exitTimers.clear();
    };
    // Event handlers use refs so the subscription and active timers survive renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="notice-host" aria-live="polite">
      {items.map((item) => {
        const isQueue = item.variant === 'queue';
        const { Icon, label } = isQueue ? { Icon: RefreshCw, label: '同步中' } : META[item.tone];
        const durationMs = item.durationMs ?? defaultDuration(item.tone);
        return (
          <article
            className={`notice-toast is-${item.tone}${isQueue ? ' is-queue' : ''}${item.closing ? ' is-closing' : ''}`}
            key={item.id}
            role={item.tone === 'error' ? 'alert' : 'status'}
            onMouseEnter={() => {
              hoveredRef.current.add(item.id);
              pause(item.id);
            }}
            onMouseLeave={() => {
              hoveredRef.current.delete(item.id);
              resume(item.id);
            }}
            onFocus={() => {
              focusedRef.current.add(item.id);
              pause(item.id);
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                focusedRef.current.delete(item.id);
                resume(item.id);
              }
            }}
          >
            <Icon />
            <div>
              <strong>{item.title || label}</strong>
              <p>{item.message}</p>
              {isQueue && <span className="notice-toast__queue-bar" aria-hidden="true" />}
            </div>
            <button aria-label="关闭提醒" onClick={() => removeVisible(item.id)}>
              <X />
            </button>
            {durationMs !== 0 && !isQueue && (
              <span
                key={item.updatedAt}
                className="notice-toast__progress"
                aria-hidden="true"
                style={
                  {
                    '--notice-duration': `${durationMs}ms`,
                    animationPlayState: item.paused ? 'paused' : 'running',
                  } as React.CSSProperties
                }
              />
            )}
          </article>
        );
      })}
      {items.length + queuedRef.current.length > 1 && (
        <div className="notice-host__actions">
          {queuedRef.current.length > 0 && (
            <span className="notice-host__queued">还有 {queuedRef.current.length} 条提醒等待显示</span>
          )}
          <button type="button" onClick={clearAll}>
            全部关闭
          </button>
        </div>
      )}
    </div>
  );
}
