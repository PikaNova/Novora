import { useEffect, useRef, useState } from 'react';
import { PWA_UPDATE_EVENT, applyPwaUpdate } from '../services/pwa';
import '../styles/pwa-update.css';

export default function PwaUpdateNotice() {
  const [available, setAvailable] = useState(false);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  useEffect(() => {
    const show = () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
      setClosing(false);
      setAvailable(true);
    };
    window.addEventListener(PWA_UPDATE_EVENT, show);
    return () => {
      window.removeEventListener(PWA_UPDATE_EVENT, show);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);
  const dismiss = () => {
    if (closing) return;
    const mode = document.documentElement.dataset.motion;
    const animate =
      mode !== 'best-performance' &&
      (mode === 'best-effects' || !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    if (!animate) {
      setAvailable(false);
      return;
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      setAvailable(false);
      setClosing(false);
      closeTimerRef.current = null;
    }, 180);
  };
  if (!available) return null;
  return (
    <div className={`pwa-update-notice${closing ? ' is-closing' : ''}`} role="status">
      <span>发现新版本，考试本地数据会保留</span>
      <button
        onClick={() => {
          void applyPwaUpdate();
        }}
      >
        立即更新
      </button>
      <button className="pwa-update-notice__later" onClick={dismiss}>
        稍后
      </button>
    </div>
  );
}
