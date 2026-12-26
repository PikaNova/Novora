import React, { useEffect, useMemo, useState } from 'react';
import { Check, LockKeyhole, Search, Smartphone, Star, X } from 'lucide-react';
import { DESIGNS, getDesign } from '../designs/registry';
import type { DesignTheme } from '../designs/types';
import { useIsMobile } from '../hooks/useIsMobile';
import { confirmDialog } from '../services/appDialog';
import '../styles/design-switcher.css';

interface Props {
  open: boolean;
  onClose: () => void;
  currentId: string;
  onSelect: (id: string) => void;
  managed?: boolean;
}

const tags: Record<string, string> = {
  'command-deck': '远距离',
  'online-schedule': '日程',
  blackboard: '教室',
  emergency: '高对比',
  'clean-focus': '日常',
  editorial: '投影',
  'sunrise-schedule': '明亮',
  'palette-dashboard': '数据',
  'orbit-focus': '聚焦',
  'peach-task-board': '轻松',
  'poster-grid': '海报',
  'ice-columns': '分栏',
  'neon-quartz': '暗场',
  'cinema-redline': '暗场',
};
const groups: Array<{ theme: DesignTheme; title: string }> = [
  { theme: 'light', title: '亮色设计' },
  { theme: 'dark', title: '暗色设计' },
];

export default function DesignSwitcher({ open, onClose, currentId, onSelect, managed = false }: Props) {
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('exam_design_favorites') || '[]');
    } catch {
      return [];
    }
  });
  const [previewId, setPreviewId] = useState(currentId);
  const [query, setQuery] = useState('');
  const [showFavorites, setShowFavorites] = useState(false);
  const mobile = useIsMobile();
  const previewDesign = getDesign(previewId);
  const hasChanges = previewDesign.id !== currentId;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleDesigns = useMemo(
    () =>
      DESIGNS.filter((design) => {
        const matchesQuery =
          !normalizedQuery ||
          `${design.name} ${design.description} ${tags[design.id] || ''}`.toLocaleLowerCase().includes(normalizedQuery);
        return matchesQuery && (!showFavorites || favorites.includes(design.id));
      }),
    [favorites, normalizedQuery, showFavorites],
  );

  useEffect(() => {
    if (open) setPreviewId(currentId);
  }, [currentId, open]);

  const toggleFavorite = (id: string) => {
    const next = favorites.includes(id) ? favorites.filter((value) => value !== id) : [...favorites, id];
    setFavorites(next);
    localStorage.setItem('exam_design_favorites', JSON.stringify(next));
  };

  const applyPreview = async () => {
    if (!hasChanges || managed) {
      onClose();
      return;
    }
    if (mobile && !previewDesign.mobileReady) {
      const confirmed = await confirmDialog({
        title: '设计尚未适配手机',
        message: `“${previewDesign.name}”在手机上可能显示不全。\n建议在电脑端查看完整效果。`,
        tone: 'warning',
        confirmLabel: '仍然切换',
      });
      if (!confirmed) return;
    }
    onSelect(previewDesign.id);
    onClose();
  };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        const index = DESIGNS.findIndex((design) => design.id === previewId);
        setPreviewId(DESIGNS[(index + 1) % DESIGNS.length].id);
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        const index = DESIGNS.findIndex((design) => design.id === previewId);
        setPreviewId(DESIGNS[(index + DESIGNS.length - 1) % DESIGNS.length].id);
      }
      if (event.key === 'Enter') void applyPreview();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [applyPreview, onClose, open, previewId]);

  if (!open) return null;
  return (
    <div className="dsw-overlay" role="dialog" aria-modal="true" aria-label="展示设计切换" onClick={onClose}>
      <div className="dsw-window" onClick={(event) => event.stopPropagation()}>
        <header className="dsw-window__bar">
          <div className="dsw-window__heading">
            <b>选择展示设计</b>
            <span>{DESIGNS.length} 套内置设计</span>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭">
            <X />
          </button>
        </header>
        <main className="dsw-window__body">
          <aside className="dsw-browser" aria-label="设计列表">
            <div className="dsw-browser__top">
              <label className="dsw-search">
                <Search aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索设计或场景"
                  aria-label="搜索设计或场景"
                />
              </label>
              <div className="dsw-filter" aria-label="设计筛选">
                <button
                  type="button"
                  className={!showFavorites ? 'is-selected' : ''}
                  aria-pressed={!showFavorites}
                  onClick={() => setShowFavorites(false)}
                >
                  全部设计
                </button>
                <button
                  type="button"
                  className={showFavorites ? 'is-selected' : ''}
                  aria-pressed={showFavorites}
                  onClick={() => setShowFavorites(true)}
                >
                  <Star aria-hidden="true" /> 收藏
                </button>
              </div>
            </div>
            <div className="dsw-browser__list">
              {groups.map((group) => {
                const list = visibleDesigns.filter((design) => design.theme === group.theme);
                if (list.length === 0) return null;
                return (
                  <section className={`dsw-group dsw-group--${group.theme}`} key={group.theme}>
                    <header>
                      <h2>{group.title}</h2>
                      <span>{list.length}</span>
                    </header>
                    <div className="dsw-group__list">
                      {list.map((design) => {
                        const selected = design.id === previewDesign.id;
                        const active = design.id === currentId;
                        const locked = mobile && !design.mobileReady;
                        return (
                          <div className={`dsw-card ${selected ? 'is-selected' : ''}`} key={design.id}>
                            <button
                              type="button"
                              className="dsw-card__select"
                              onClick={() => setPreviewId(design.id)}
                              aria-pressed={selected}
                              aria-label={`预览${design.name}`}
                            >
                              <span className="dsw-card__thumb">
                                <img src={design.thumb} alt="" loading="lazy" decoding="async" />
                                {selected && (
                                  <i aria-hidden="true">
                                    <Check />
                                  </i>
                                )}
                                {locked && (
                                  <span className="dsw-card__lock">
                                    <LockKeyhole aria-hidden="true" /> 电脑端最佳
                                  </span>
                                )}
                              </span>
                              <span className="dsw-card__copy">
                                <strong>{design.name}</strong>
                                <small>{tags[design.id] || '展示设计'}</small>
                              </span>
                            </button>
                            <button
                              type="button"
                              className="dsw-fav"
                              aria-label={
                                favorites.includes(design.id) ? `取消收藏${design.name}` : `收藏${design.name}`
                              }
                              aria-pressed={favorites.includes(design.id)}
                              onClick={() => toggleFavorite(design.id)}
                            >
                              <Star fill={favorites.includes(design.id) ? 'currentColor' : 'none'} />
                            </button>
                            {active && <span className="dsw-card__current">当前</span>}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
              {visibleDesigns.length === 0 && <p className="dsw-empty">没有找到匹配的设计</p>}
            </div>
          </aside>
          <section className="dsw-detail" aria-label={`${previewDesign.name}设计预览`}>
            <div className="dsw-preview-frame">
              <img
                key={previewDesign.id}
                className="dsw-preview-image"
                src={previewDesign.thumb}
                alt={`${previewDesign.name}展示效果预览`}
              />
              <span className="dsw-preview-frame__label">效果预览</span>
            </div>
            <div className="dsw-detail__content" key={previewDesign.id}>
              <div className="dsw-detail__eyebrow">
                <span>{previewDesign.theme === 'light' ? '亮色设计' : '暗色设计'}</span>
                {tags[previewDesign.id] && <span>{tags[previewDesign.id]}</span>}
                {mobile && (
                  <span className={previewDesign.mobileReady ? 'is-compatible' : 'is-limited'}>
                    <Smartphone aria-hidden="true" /> {previewDesign.mobileReady ? '手机适配' : '电脑端最佳'}
                  </span>
                )}
              </div>
              <div className="dsw-detail__title-row">
                <div>
                  <h2>{previewDesign.name}</h2>
                  <p>{previewDesign.description}</p>
                </div>
                {previewDesign.id === currentId && <span className="dsw-current-badge">当前使用</span>}
              </div>
              {managed && (
                <div className="dsw-managed-note">
                  <LockKeyhole aria-hidden="true" />
                  当前展示由学校托管。这里可以查看设计，实际使用由学校设置决定。
                </div>
              )}
            </div>
          </section>
        </main>
        <footer className="dsw-window__foot">
          <span>{managed ? '学校托管中' : '更换设计只影响展示外观，不改变考试数据'}</span>
          <div>
            <button type="button" className="dsw-cancel" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="dsw-apply"
              onClick={() => void applyPreview()}
              disabled={managed || !hasChanges}
              title={!hasChanges ? '当前已使用这套设计' : undefined}
            >
              {managed ? '学校托管中' : hasChanges ? '应用此设计' : '当前已应用'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
