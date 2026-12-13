import React from 'react';

type LoadingStateKind = 'loading' | 'auth' | 'sync' | 'design';
type LoadingPhase = 'interface' | 'access' | 'sync';

const COPY: Record<LoadingStateKind, { title: string; message: string }> = {
  loading: { title: '正在载入', message: '请稍候' },
  auth: { title: '正在获取权限', message: '正在确认管理范围' },
  sync: { title: '正在同步数据', message: '正在读取云端安排' },
  design: { title: '正在载入展示设计', message: '正在进入考试大屏' },
};

const PHASE_OF: Record<LoadingStateKind, LoadingPhase> = {
  loading: 'interface',
  auth: 'access',
  sync: 'sync',
  design: 'sync',
};

export default function LoadingState({
  kind = 'loading',
  title,
  message,
  layout = 'viewport',
}: {
  kind?: LoadingStateKind;
  title?: string;
  message?: string;
  layout?: 'viewport' | 'panel';
}) {
  const copy = COPY[kind];
  const phase = PHASE_OF[kind];
  const copyKey = `${kind}-${title || copy.title}-${message || copy.message}`;

  return (
    <main
      className={`loading-state loading-state--${kind} loading-state--${layout} loading-state--phase-${phase}`}
      aria-live="polite"
      role="status"
    >
      <section className="loading-state__stage">
        <section className="loading-state__app-frame" aria-hidden="true">
          <div className="loading-state__topbar">
            <span className="loading-state__topbar-brand">
              <i />
              Novora
            </span>
            <span className="loading-state__topbar-actions">
              <i />
              <i />
              <i />
            </span>
          </div>

          <aside className="loading-state__sidebar">
            <i className="loading-state__nav-line loading-state__nav-line--active" />
            <i className="loading-state__nav-line" />
            <i className="loading-state__nav-line" />
            <i className="loading-state__nav-line" />
          </aside>

          <div className="loading-state__app-content">
            <div className="loading-state__content-heading">
              <i className="loading-state__heading-line" />
              <i className="loading-state__heading-chip" />
            </div>
            <div className="loading-state__content-grid">
              <i className="loading-state__content-block loading-state__content-block--primary" />
              <i className="loading-state__content-block" />
            </div>
            <div className="loading-state__data-list">
              <i className="loading-state__data-row" />
              <i className="loading-state__data-row" />
              <i className="loading-state__data-row" />
              <i className="loading-state__data-row" />
            </div>
          </div>

          <span className="loading-state__access-boundary" />
          <span className="loading-state__access-tag">权限范围</span>
          <span className="loading-state__scan-beam" />
        </section>

        <div className="loading-state__copy" key={copyKey}>
          <h1>
            {title || copy.title}
            <span aria-hidden="true">...</span>
          </h1>
          <p>{message || copy.message}</p>
        </div>

        <div className="loading-state__phase-map" aria-hidden="true">
          <span className="loading-state__phase loading-state__phase--interface">界面</span>
          <span className="loading-state__phase loading-state__phase--access">权限</span>
          <span className="loading-state__phase loading-state__phase--sync">数据</span>
          <i className="loading-state__phase-runner" />
        </div>
      </section>
    </main>
  );
}
