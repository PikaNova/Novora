import React, { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

const COLLAPSE_DURATION_MS = 240;

export default function SettingsCollapsibleCard({
  storageKey,
  title,
  icon,
  badge,
  danger = false,
  defaultOpen = false,
  children,
}: {
  storageKey: string;
  title: string;
  icon?: ReactNode;
  badge?: string;
  danger?: boolean;
  /** 存储里没有用户偏好时的初始展开状态；数据到达后才确定时可配合自动展开。 */
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored === '1') return true;
      if (stored === '0') return false;
    } catch {
      /* 忽略存储异常 */
    }
    return defaultOpen;
  });
  const [rendered, setRendered] = useState(open);
  const closeTimerRef = useRef<number | null>(null);
  const setExpanded = useCallback((next: boolean) => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
    if (next) setRendered(true);
    setOpen(next);
    if (!next) {
      closeTimerRef.current = window.setTimeout(() => {
        setRendered(false);
        closeTimerRef.current = null;
      }, COLLAPSE_DURATION_MS);
    }
  }, []);
  // 需要「首次进入就展开」的场景（例如平台凭据尚未配置）时，展开条件要等数据加载后才成立，
  // 因此这里补一次自动展开；用户手动收起过（存了 '0'）就不再打扰。
  useEffect(() => {
    if (!defaultOpen) return;
    try {
      if (localStorage.getItem(storageKey) === '0') return;
    } catch {
      /* 忽略存储异常 */
    }
    setExpanded(true);
  }, [defaultOpen, storageKey, setExpanded]);
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, open ? '1' : '0');
    } catch {
      /* 忽略存储异常 */
    }
  }, [open, storageKey]);
  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    },
    [],
  );

  return (
    <section className={'set-card set-collapse' + (danger ? ' set-collapse--danger' : '')}>
      <button type="button" className="set-collapse__toggle" aria-expanded={open} onClick={() => setExpanded(!open)}>
        <span className="set-collapse__label">
          {icon}
          <span className="set-collapse__title">{title}</span>
          {badge ? <em className="set-collapse__badge">{badge}</em> : null}
        </span>
        <ChevronDown size={17} className={'set-collapse__chevron' + (open ? ' is-open' : '')} aria-hidden="true" />
      </button>
      <div className={`set-collapse__reveal${open ? ' is-open' : ''}`} aria-hidden={!open}>
        <div className="set-collapse__reveal-inner">
          {rendered && <div className="set-collapse__body">{children}</div>}
        </div>
      </div>
    </section>
  );
}
