import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import type { SchoolClass, SchoolGrade } from '../types/school';
import type { DevicePairingCodeInfo } from '../shared/devicePairing';
import { createDevicePairingCodes, fetchDevicePairingCodes } from '../services/classBinding';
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState('');
  const [now, setNow] = useState(nowMs());

  useEffect(() => subscribeClock(() => setNow(nowMs())), []);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const refreshing = useRef(false);
  const mounted = useRef(true);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (refreshing.current || document.visibilityState === 'hidden') return;
    refreshing.current = true;
    const requestGeneration = generation.current;
    try {
      const list = await fetchDevicePairingCodes();
      if (!mounted.current) return;
      setEnabled(list.enabled);
      if (generation.current === requestGeneration)
        setCodes((current) =>
          list.codes.map((item) => ({ ...item, code: current.find((entry) => entry.id === item.id)?.code })),
        );
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '配对码状态刷新失败');
    } finally {
      refreshing.current = false;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    window.addEventListener('focus', refresh);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);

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

  return (
    <section className="device-code-manager" aria-labelledby="device-code-manager-title">
      <header className="device-code-manager__heading">
        <div>
          <h3 id="device-code-manager-title">设备配对码</h3>
          <p>按班级批量生成；明文仅在生成后显示，离开本页后无法再次查看。</p>
        </div>
        <button
          type="button"
          className="admin-btn"
          onClick={() => void refresh()}
          title="刷新配对码状态"
          aria-label="刷新配对码状态"
        >
          <RefreshCw size={15} />
        </button>
      </header>
      {enabled === false && <p>配对码已关闭，教室端可直接选择班级绑定。在系统设置中开启后，可在此批量生成。</p>}
      <fieldset disabled={!enabled || busy} className="device-code-manager__fieldset">
        <div className="device-code-manager__selector">
          <label>
            <span>年级</span>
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
                  <strong>
                    {gradeName} · {className}
                  </strong>
                  <span>{statusLabels[item.status]}</span>
                </div>
                {item.code ? (
                  <div className="device-code-row__code" aria-label={`配对码 ${item.code}`}>
                    {item.code.split('').map((digit, index) => (
                      <span key={`${item.id}-${index}`}>{digit}</span>
                    ))}
                  </div>
                ) : (
                  <span className="device-code-row__hidden">明文仅在生成时显示</span>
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
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
