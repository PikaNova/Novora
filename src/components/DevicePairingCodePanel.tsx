import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import type { SchoolClass, SchoolGrade } from '../types/school';
import type { DevicePairingCodeInfo } from '../shared/devicePairing';
import { createDevicePairingCodes, fetchDevicePairingCodes, manageDevicePairingCodes } from '../services/classBinding';
import { confirmDialog } from '../services/appDialog';
import { nowMs, subscribeClock } from '../utils/timeSource';
import ClassMultiPicker from './ClassMultiPicker';
import InlineSelect from './InlineSelect';
import { sortedClasses, sortedGrades } from '../utils/classSettings';
import '../styles/device-pairing.css';

const statusLabels: Record<DevicePairingCodeInfo['status'], string> = {
  pending: '等待绑定',
  used: '已使用',
  bound: '班级已绑定',
  expired: '已过期',
  disabled: '已停用',
};

export default function DevicePairingCodePanel({ grades, classes }: { grades: SchoolGrade[]; classes: SchoolClass[] }) {
  const orderedGrades = useMemo(() => sortedGrades(grades), [grades]);
  const [gradeId, setGradeId] = useState(orderedGrades[0]?.id ?? '');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [codes, setCodes] = useState<DevicePairingCodeInfo[]>([]);
  const [selectedCodeIds, setSelectedCodeIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState('');
  const [now, setNow] = useState(nowMs());

  useEffect(() => subscribeClock(() => setNow(nowMs())), []);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const refreshing = useRef(false);
  const mounted = useRef(true);
  const generation = useRef(0);

  const refresh = useCallback(async (force = false) => {
    if ((!force && refreshing.current) || document.visibilityState === 'hidden') return;
    refreshing.current = true;
    const requestGeneration = generation.current;
    try {
      const list = await fetchDevicePairingCodes();
      if (!mounted.current) return;
      setEnabled(list.enabled);
      if (generation.current === requestGeneration) {
        setCodes(list.codes);
        setSelectedCodeIds((current) => current.filter((id) => list.codes.some((item) => item.id === id)));
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '配对码状态刷新失败');
    } finally {
      refreshing.current = false;
    }
  }, []);

  useEffect(() => {
    if (enabled === false) return undefined;
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, refresh]);

  const visibleClasses = sortedClasses(classes, gradeId);
  const options = visibleClasses.map((item) => ({
    id: item.id,
    gradeId: item.gradeId,
    gradeName: orderedGrades.find((grade) => grade.id === item.gradeId)?.name ?? '',
    className: item.name,
  }));

  const generate = async () => {
    if (!enabled || !selectedIds.length || selectedIds.length > 100 || busy) return;
    generation.current += 1;
    setBusy(true);
    setError('');
    try {
      const created = await createDevicePairingCodes(selectedIds);
      setCodes((current) => [...created, ...current.filter((item) => !created.some((next) => next.id === item.id))]);
      setSelectedIds([]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '批量生成配对码失败');
    } finally {
      setBusy(false);
    }
  };

  const manage = async (ids: string[], operation: 'enable' | 'disable' | 'delete') => {
    if (busy || !ids.length || ids.length > 100) return;
    if (
      operation === 'delete' &&
      !(await confirmDialog({
        title: `删除 ${ids.length} 条配对码`,
        message: '未使用的配对码将立即失效，已绑定设备不受影响。',
        tone: 'danger',
        confirmLabel: '删除',
      }))
    )
      return;
    generation.current += 1;
    setBusy(true);
    setError('');
    try {
      await manageDevicePairingCodes(ids, operation);
      generation.current += 1;
      setSelectedCodeIds((current) => current.filter((id) => !ids.includes(id)));
      await refresh(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '配对码操作失败');
    } finally {
      setBusy(false);
    }
  };
  const selectedCodes = codes.filter((item) => selectedCodeIds.includes(item.id));
  const canEnableSelected =
    enabled &&
    selectedCodes.length > 0 &&
    selectedCodes.every((item) => item.disabled && !item.consumedAt && item.expiresAt > now);
  const canDisableSelected =
    selectedCodes.length > 0 &&
    selectedCodes.every((item) => !item.disabled && !item.consumedAt && item.expiresAt > now);

  if (enabled !== true) return null;

  return (
    <section className="device-code-manager" aria-labelledby="device-code-manager-title">
      <header className="device-code-manager__heading">
        <div>
          <h3 id="device-code-manager-title">设备配对码</h3>
          <p>按班级批量生成，刷新后仍可查看配对码；支持单独或批量管理。</p>
        </div>
        <button
          type="button"
          className="admin-btn"
          onClick={() => void refresh()}
          title="刷新配对码状态"
          aria-label="刷新配对码状态"
          disabled={busy}
        >
          <RefreshCw size={15} />
        </button>
      </header>
      <fieldset disabled={!enabled || busy} className="device-code-manager__fieldset">
        <div className="device-code-manager__selector">
          <label>
            <span>筛选年级</span>
            <InlineSelect
              className="set-input"
              value={gradeId}
              ariaLabel="筛选年级"
              onChange={(value) => {
                setGradeId(value);
                setSelectedIds([]);
              }}
              options={[
                { value: '', label: '全部年级' },
                ...orderedGrades.map((item) => ({ value: item.id, label: item.name })),
              ]}
            />
          </label>
          <div className="device-code-manager__classes">
            <ClassMultiPicker
              options={
                gradeId
                  ? options
                  : classes.map((item) => ({
                      id: item.id,
                      gradeId: item.gradeId,
                      gradeName: orderedGrades.find((grade) => grade.id === item.gradeId)?.name ?? '',
                      className: item.name,
                    }))
              }
              gradeId={gradeId || undefined}
              selectedIds={selectedIds}
              onChange={setSelectedIds}
              noun="班级"
            />
          </div>
        </div>
        <div className="device-code-manager__actions">
          <span>{selectedIds.length ? `已选择 ${selectedIds.length} 个班级` : '选择班级以生成配对码'}</span>
          <button
            type="button"
            className="admin-btn admin-btn--primary"
            disabled={!enabled || !selectedIds.length || selectedIds.length > 100 || busy}
            onClick={() => void generate()}
          >
            {busy ? '正在生成…' : `批量生成${selectedIds.length ? `（${selectedIds.length}）` : ''}`}
          </button>
        </div>
      </fieldset>
      {selectedIds.length > 100 && <p role="alert">每次最多生成 100 个配对码，请减少选择。</p>}
      {error && (
        <p className="device-code-manager__error" role="alert">
          {error}
        </p>
      )}
      {codes.length > 0 && (
        <div className="device-code-manager__batch">
          <label className="admin-check">
            <input
              type="checkbox"
              disabled={busy}
              checked={codes.length > 0 && codes.every((item) => selectedCodeIds.includes(item.id))}
              onChange={(event) => setSelectedCodeIds(event.target.checked ? codes.map((item) => item.id) : [])}
            />
            全选
          </label>
          <span>已选择 {selectedCodeIds.length} 条</span>
          <button
            type="button"
            className="admin-btn"
            disabled={busy || selectedCodeIds.length > 100 || !canEnableSelected}
            onClick={() => void manage(selectedCodeIds, 'enable')}
          >
            批量启用
          </button>
          <button
            type="button"
            className="admin-btn"
            disabled={busy || selectedCodeIds.length > 100 || !canDisableSelected}
            onClick={() => void manage(selectedCodeIds, 'disable')}
          >
            批量停用
          </button>
          <button
            type="button"
            className="admin-btn admin-btn--danger"
            disabled={busy || !selectedCodeIds.length || selectedCodeIds.length > 100}
            onClick={() => void manage(selectedCodeIds, 'delete')}
          >
            批量删除
          </button>
          {selectedCodeIds.length > 100 && <span role="alert">每次最多操作 100 条</span>}
        </div>
      )}
      <div className="device-code-manager__list" aria-live="polite">
        {!codes.length ? (
          <p className="device-code-manager__empty">还没有配对码记录</p>
        ) : (
          codes.map((stored) => {
            const item =
              stored.status === 'pending' && stored.expiresAt <= now
                ? { ...stored, status: 'expired' as const }
                : stored;
            const gradeName = orderedGrades.find((grade) => grade.id === item.gradeId)?.name ?? '年级';
            const className = classes.find((schoolClass) => schoolClass.id === item.classId)?.name ?? '班级';
            const remaining = Math.max(0, Math.ceil((item.expiresAt - now) / 60_000));
            return (
              <article className={`device-code-row is-${item.status}`} key={item.id}>
                <div className="device-code-row__class">
                  <label className="device-code-row__select admin-check">
                    <input
                      type="checkbox"
                      aria-label={`选择${gradeName}${className}配对码`}
                      disabled={busy}
                      checked={selectedCodeIds.includes(item.id)}
                      onChange={(event) =>
                        setSelectedCodeIds((current) =>
                          event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id),
                        )
                      }
                    />
                    <strong>
                      {gradeName} · {className}
                    </strong>
                  </label>
                  <span>{statusLabels[item.status]}</span>
                </div>
                {item.code ? (
                  <div className="device-code-row__code" aria-label={`配对码 ${item.code}`}>
                    {item.code.split('').map((digit, index) => (
                      <span key={`${item.id}-${index}`}>{digit}</span>
                    ))}
                  </div>
                ) : (
                  <span className="device-code-row__hidden">旧码无法恢复明文，请重新生成</span>
                )}
                <div className="device-code-row__meta">
                  <span>
                    {item.status === 'pending'
                      ? `剩余约 ${remaining} 分钟`
                      : item.consumedAt
                        ? `使用于 ${new Date(item.consumedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
                        : `生成于 ${new Date(item.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}`}
                  </span>
                  {item.code && (
                    <button
                      type="button"
                      className="device-code-row__copy"
                      title="复制配对码"
                      aria-label="复制配对码"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(item.code!);
                          setCopiedId(item.id);
                          window.setTimeout(() => {
                            if (mounted.current) setCopiedId('');
                          }, 1600);
                        } catch {
                          setError('复制失败，请手动记录配对码');
                        }
                      }}
                    >
                      {copiedId === item.id ? <Check size={15} /> : <Copy size={15} />}
                    </button>
                  )}
                </div>
                <div className="device-code-row__actions">
                  <button
                    type="button"
                    className="admin-btn"
                    disabled={
                      busy || !!item.consumedAt || item.expiresAt <= now || (item.disabled === true && !enabled)
                    }
                    onClick={() => void manage([item.id], item.disabled ? 'enable' : 'disable')}
                  >
                    {item.disabled ? '启用' : '停用'}
                  </button>
                  <button
                    type="button"
                    className="admin-btn admin-btn--danger"
                    disabled={busy}
                    onClick={() => void manage([item.id], 'delete')}
                  >
                    删除
                  </button>
                </div>
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
