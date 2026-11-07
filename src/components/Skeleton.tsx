import { useEffect, useState, type CSSProperties } from 'react';

type SkeletonProps = {
  variant?: 'text' | 'line' | 'avatar' | 'card' | 'list' | 'table' | 'panel' | 'detail';
  rows?: number;
  columns?: 5 | 6;
  className?: string;
};

export default function Skeleton({ variant = 'line', rows = 3, columns = 6, className = '' }: SkeletonProps) {
  const classes = `skeleton skeleton--${variant}${className ? ` ${className}` : ''}`;
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = globalThis.setTimeout(() => setVisible(true), 180);
    return () => globalThis.clearTimeout(timer);
  }, []);

  if (variant === 'list') {
    return (
      <div className={classes} aria-hidden="true" data-visible={visible}>
        {Array.from({ length: rows }, (_, index) => (
          <div className="skeleton__list-row" key={index}>
            <span className="skeleton__block skeleton__block--avatar" />
            <span className="skeleton__list-copy">
              <span className="skeleton__block skeleton__block--title" />
              <span className="skeleton__block skeleton__block--line" />
            </span>
          </div>
        ))}
      </div>
    );
  }
  if (variant === 'panel') {
    return (
      <div className={classes} aria-hidden="true" data-visible={visible}>
        <span className="skeleton__block skeleton__block--title" />
        <span className="skeleton__block skeleton__block--line skeleton__block--wide" />
        <span className="skeleton__block skeleton__block--line" />
        <span className="skeleton__block skeleton__block--line skeleton__block--short" />
      </div>
    );
  }
  if (variant === 'table') {
    return (
      <div
        className={classes}
        aria-hidden="true"
        data-visible={visible}
        style={{ '--skeleton-columns': columns } as CSSProperties}
      >
        <div className="skeleton__table-row is-head">
          {Array.from({ length: columns }, (_, index) => (
            <span className="skeleton__block" key={index} />
          ))}
        </div>
        {Array.from({ length: rows }, (_, index) => (
          <div className="skeleton__table-row" key={index}>
            {Array.from({ length: columns }, (_, cell) => (
              <span className={`skeleton__block skeleton__table-cell skeleton__table-cell--${cell}`} key={cell} />
            ))}
          </div>
        ))}
      </div>
    );
  }
  if (variant === 'card') {
    return (
      <div className={classes} aria-hidden="true" data-visible={visible}>
        <span className="skeleton__block skeleton__block--media" />
        <span className="skeleton__block skeleton__block--title" />
        <span className="skeleton__block skeleton__block--line skeleton__block--wide" />
      </div>
    );
  }
  if (variant === 'detail') {
    return (
      <div className={classes} aria-hidden="true" data-visible={visible}>
        <span className="skeleton__block skeleton__block--title" />
        {Array.from({ length: rows }, (_, index) => (
          <span
            className="skeleton__block skeleton__block--line"
            key={index}
            style={{ '--skeleton-width': `${84 - index * 9}%` } as CSSProperties}
          />
        ))}
      </div>
    );
  }
  return <span className={classes} aria-hidden="true" data-visible={visible} />;
}
