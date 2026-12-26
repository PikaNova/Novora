import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import '../styles/class-picker.css';

export type ClassPickerOption = {
  id: string;
  gradeId: string;
  gradeName: string;
  className: string;
  statusLabel?: string;
  statusTone?: 'current' | 'occupied' | 'available';
};

type Props = {
  options: ClassPickerOption[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  gradeId?: string;
  disabled?: boolean;
  single?: boolean;
  showSearch?: boolean;
  emptyText?: string;
  noun?: string;
  selectionSummary?: string;
  paginate?: boolean;
};

const naturalSort = (left: ClassPickerOption, right: ClassPickerOption) =>
  left.gradeName.localeCompare(right.gradeName, 'zh-CN', { numeric: true }) ||
  left.className.localeCompare(right.className, 'zh-CN', { numeric: true });

export default function ClassMultiPicker({
  options,
  selectedIds,
  onChange,
  gradeId,
  disabled = false,
  single = false,
  showSearch = true,
  emptyText = '暂无可选择的班级',
  noun = '班级',
  selectionSummary,
  paginate = false,
}: Props) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(12);
  useEffect(() => {
    if (!paginate) return;
    const updatePageSize = () => {
      const nextSize = window.innerWidth <= 360 ? 4 : window.innerWidth <= 620 ? 6 : 12;
      setPageSize((current) => (current === nextSize ? current : nextSize));
      setPage(0);
    };
    updatePageSize();
    window.addEventListener('resize', updatePageSize);
    return () => window.removeEventListener('resize', updatePageSize);
  }, [paginate]);
  useEffect(() => setPage(0), [gradeId, query]);
  const visible = useMemo(
    () =>
      options
        .filter((item) => !gradeId || item.gradeId === gradeId)
        .filter(
          (item) =>
            !query.trim() || `${item.gradeName} ${item.className}`.toLowerCase().includes(query.trim().toLowerCase()),
        )
        .sort(naturalSort),
    [gradeId, options, query],
  );
  const pageCount = paginate ? Math.max(1, Math.ceil(visible.length / pageSize)) : 1;
  const currentPage = Math.min(page, pageCount - 1);
  const pageOptions = paginate ? visible.slice(currentPage * pageSize, (currentPage + 1) * pageSize) : visible;
  const resultKey = `${gradeId ?? 'all'}:${query.trim().toLowerCase()}:${currentPage}:${pageSize}`;
  const groups = useMemo(
    () => [...new Map(pageOptions.map((item) => [item.gradeId, { id: item.gradeId, name: item.gradeName }])).values()],
    [pageOptions],
  );
  const visibleIds = pageOptions.map((item) => item.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));
  const toggle = (id: string) =>
    onChange(
      single ? [id] : selectedIds.includes(id) ? selectedIds.filter((value) => value !== id) : [...selectedIds, id],
    );

  return (
    <div className={`class-picker${disabled ? ' is-disabled' : ''}`}>
      {(showSearch || !single) && (
        <div className={`class-picker__toolbar${showSearch ? '' : ' is-actions-only'}`}>
          {!showSearch && !single && (
            <span className="class-picker__toolbar-summary">
              {selectionSummary || `已选择 ${selectedIds.length} 个${noun}`}
            </span>
          )}
          {showSearch && (
            <label>
              <Search aria-hidden="true" />
              <input
                value={query}
                disabled={disabled}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setPage(0);
                }}
                placeholder={`搜索年级或${noun}`}
              />
            </label>
          )}
          {!single && (
            <>
              <button
                type="button"
                disabled={disabled || !visibleIds.length}
                onClick={() =>
                  onChange(
                    allVisibleSelected
                      ? selectedIds.filter((id) => !visibleIds.includes(id))
                      : [...new Set([...selectedIds, ...visibleIds])],
                  )
                }
              >
                {allVisibleSelected
                  ? paginate
                    ? '取消当前页'
                    : '取消当前结果'
                  : paginate
                    ? '全选当前页'
                    : '全选当前结果'}
              </button>
              <button type="button" disabled={disabled || !selectedIds.length} onClick={() => onChange([])}>
                清空
              </button>
            </>
          )}
        </div>
      )}
      {!single && showSearch && (
        <div className="class-picker__count">
          已选择 {selectedIds.length} 个{noun}
        </div>
      )}
      <div className="class-picker__groups" key={resultKey}>
        {!visible.length && <p>{emptyText}</p>}
        {groups.map((group) => {
          const rows = pageOptions.filter((item) => item.gradeId === group.id);
          const rowIds = rows.map((item) => item.id);
          const groupSelected = rowIds.length > 0 && rowIds.every((id) => selectedIds.includes(id));
          return (
            <section key={group.id}>
              <header>
                <strong>{group.name}</strong>
                {!single && groups.length > 1 && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      onChange(
                        groupSelected
                          ? selectedIds.filter((id) => !rowIds.includes(id))
                          : [...new Set([...selectedIds, ...rowIds])],
                      )
                    }
                  >
                    {groupSelected ? '取消全选' : `全选 ${rows.length} 个${noun}`}
                  </button>
                )}
              </header>
              <div>
                {rows.map((item) => {
                  const checked = selectedIds.includes(item.id);
                  return (
                    <button
                      type="button"
                      key={item.id}
                      title={item.statusLabel ? `${item.className} · ${item.statusLabel}` : item.className}
                      disabled={disabled}
                      className={`${checked ? 'is-selected' : ''}${item.statusLabel ? ' has-status' : ''}`}
                      aria-pressed={checked}
                      data-status={item.statusTone}
                      onClick={() => toggle(item.id)}
                    >
                      <span className="class-picker__option-label">{item.className}</span>
                      {item.statusLabel && <small className="class-picker__option-status">{item.statusLabel}</small>}
                      {checked && <Check aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
      {paginate && pageCount > 1 && (
        <nav className="class-picker__pagination" aria-label="班级分页">
          <span>
            共 {visible.length} 个班级 · 第 {currentPage + 1}/{pageCount} 页
          </span>
          <div>
            <button type="button" disabled={disabled || currentPage === 0} onClick={() => setPage(currentPage - 1)}>
              <ChevronLeft aria-hidden="true" />
              上一页
            </button>
            <button
              type="button"
              disabled={disabled || currentPage >= pageCount - 1}
              onClick={() => setPage(currentPage + 1)}
            >
              下一页
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        </nav>
      )}
    </div>
  );
}
