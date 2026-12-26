import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  pairDeviceWithCode,
  saveDeviceBinding,
  fetchDeviceBindingOptions,
  fetchDevicePairingSettings,
  fetchCurrentDeviceBinding,
  cacheDeviceBinding,
  getCachedDeviceBinding,
  resetStaleDeviceIdentity,
  type DeviceBinding,
  type DeviceBindingStatus,
} from '../services/classBinding';
import ClassMultiPicker from './ClassMultiPicker';
import InlineSelect from './InlineSelect';
import { getAppSettings, updateExamSettings } from '../utils/appSettings';
import type { SchoolClass, SchoolGrade } from '../types/school';
import { sortedClasses, sortedGrades } from '../utils/classSettings';
import '../styles/device-pairing.css';
import { RefreshCw, Monitor } from 'lucide-react';
const EMPTY_GRADES: SchoolGrade[] = [];
const EMPTY_CLASSES: SchoolClass[] = [];

export default function DevicePairingForm({
  onPaired,
  initialGrades = EMPTY_GRADES,
  initialClasses = EMPTY_CLASSES,
  variant = 'welcome',
  onModeChange,
}: {
  onPaired: (binding: DeviceBinding) => void;
  initialGrades?: SchoolGrade[];
  initialClasses?: SchoolClass[];
  variant?: 'welcome' | 'settings';
  onModeChange?: (mode: 'code' | 'class') => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const submittedCode = useRef('');
  const active = useRef(true);
  const operation = useRef(false);
  const refreshRunning = useRef(false);
  const revision = useRef(0);
  const publishing = useRef(false);
  const [mode, setMode] = useState<'loading' | 'code' | 'class'>('loading');
  const [grades, setGrades] = useState(initialGrades);
  const [classes, setClasses] = useState(initialClasses);
  const [gradeId, setGradeId] = useState(
    () => getCachedDeviceBinding()?.gradeId || getAppSettings().exam.selectedGradeId,
  );
  const [confirmedBinding, setConfirmedBinding] = useState<DeviceBinding | null>(
    () => getCachedDeviceBinding() || null,
  );
  const confirmedRef = useRef(confirmedBinding);
  const [confirmedNames, setConfirmedNames] = useState({ gradeName: '', className: '' });
  const [syncState, setSyncState] = useState<'checking' | 'confirmed' | 'stale' | 'identity-invalid'>('checking');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [allowReplacement, setAllowReplacement] = useState(false);
  const [occupiedClassIds, setOccupiedClassIds] = useState<string[]>([]);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [choiceBusy, setChoiceBusy] = useState(false);

  const applyBinding = useCallback((binding: DeviceBinding | null, names = { gradeName: '', className: '' }) => {
    const previous = confirmedRef.current;
    confirmedRef.current = binding;
    setConfirmedBinding(binding);
    setConfirmedNames(names);
    setSyncState('confirmed');
    cacheDeviceBinding(binding);
    if (binding) {
      const selectedGradeId = binding.revoked || binding.isManagement ? '' : binding.gradeId;
      const selectedClassId = binding.revoked || binding.isManagement ? '' : binding.classId;
      const settings = getAppSettings().exam;
      if (settings.selectedGradeId !== selectedGradeId || settings.selectedClassId !== selectedClassId)
        updateExamSettings({ selectedGradeId, selectedClassId });
      const changed =
        !previous ||
        previous.gradeId !== binding.gradeId ||
        previous.classId !== binding.classId ||
        previous.revoked !== binding.revoked ||
        previous.isManagement !== binding.isManagement;
      if (changed) {
        publishing.current = true;
        try {
          window.dispatchEvent(
            new CustomEvent(binding.revoked ? 'exam-board:device-revoked' : 'exam-board:binding-updated', {
              detail: binding,
            }),
          );
        } finally {
          publishing.current = false;
        }
      }
    }
  }, []);

  const refresh = useCallback(
    async (force = false): Promise<DeviceBindingStatus | undefined> => {
      if (!force && (operation.current || refreshRunning.current || document.visibilityState === 'hidden')) return;
      const ticket = ++revision.current;
      refreshRunning.current = true;
      setRefreshing(true);
      const current = () => active.current && ticket === revision.current;
      const statusTask = (async () => {
        try {
          const status = await fetchCurrentDeviceBinding();
          if (!current()) return;
          if (status.state === 'identity-invalid') setSyncState('identity-invalid');
          else if (status.state !== 'unbound' || !confirmedRef.current?.revoked)
            applyBinding(status.binding, status.state === 'confirmed' ? status : undefined);
          return status;
        } catch {
          if (current()) setSyncState('stale');
          return undefined;
        }
      })();
      const optionsTask = (async () => {
        try {
          const settings = await fetchDevicePairingSettings();
          if (!current()) return;
          setAllowReplacement(settings.allowDirectBindingReplacement);
          setMode(settings.enabled ? 'code' : 'class');
          if (!settings.enabled) {
            const options = await fetchDeviceBindingOptions();
            if (!current()) return;
            setGrades(options.grades);
            setClasses(options.classes);
            setOccupiedClassIds(options.occupiedClassIds);
            setGradeId((value) => {
              if (options.grades.some((grade) => grade.id === value)) return value;
              return options.grades.length === 1 ? options.grades[0].id : '';
            });
          }
          setRefreshError('');
        } catch (cause) {
          if (current()) setRefreshError(cause instanceof Error ? cause.message : '无法读取设备配对设置');
        }
      })();
      const [status] = await Promise.all([statusTask, optionsTask]);
      if (current()) {
        refreshRunning.current = false;
        setRefreshing(false);
      }
      return status;
    },
    [applyBinding],
  );

  useEffect(() => {
    active.current = true;
    void refresh();
    const update = () => void refresh();
    const bindingChanged = (event: Event) => {
      if (publishing.current || operation.current) return;
      if (event.type === 'exam-board:device-revoked') {
        const revoked = { gradeId: '', classId: '', revoked: true, isManagement: false };
        confirmedRef.current = revoked;
        setConfirmedBinding(revoked);
        setConfirmedNames({ gradeName: '', className: '' });
        setSyncState('confirmed');
      }
      void refresh(true);
    };
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('exam-board:binding-updated', bindingChanged);
    window.addEventListener('exam-board:device-revoked', bindingChanged);
    return () => {
      active.current = false;
      revision.current++;
      refreshRunning.current = false;
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('exam-board:binding-updated', bindingChanged);
      window.removeEventListener('exam-board:device-revoked', bindingChanged);
    };
  }, [refresh]);
  useEffect(() => {
    if (mode !== 'loading') onModeChange?.(mode);
  }, [mode, onModeChange]);
  useEffect(() => {
    if (mode === 'code') inputRef.current?.focus();
  }, [mode]);

  const completeBinding = useCallback(
    (binding: DeviceBinding) => {
      applyBinding(binding);
      onPaired(binding);
    },
    [applyBinding, onPaired],
  );

  const submitCode = useCallback(
    async (value: string) => {
      if (operation.current || value.length !== 6 || submittedCode.current === value) return;
      submittedCode.current = value;
      operation.current = true;
      revision.current++;
      setBusy(true);
      setError('');
      try {
        const result = await pairDeviceWithCode(value);
        if (active.current) completeBinding(result.binding);
      } catch (cause) {
        if (!active.current) return;
        await refresh(true);
        if (!active.current) return;
        submittedCode.current = '';
        setError(cause instanceof Error ? cause.message : '配对失败，请重试');
        setCode('');
        requestAnimationFrame(() => inputRef.current?.focus());
      } finally {
        operation.current = false;
        if (active.current) {
          setBusy(false);
          setRefreshing(false);
          refreshRunning.current = false;
        }
      }
    },
    [completeBinding, refresh],
  );
  useEffect(() => {
    if (mode === 'code' && code.length === 6) void submitCode(code);
  }, [code, mode, submitCode]);

  const bindingLabel = confirmedBinding?.isManagement
    ? '管理设备'
    : [
        confirmedNames.gradeName || grades.find((grade) => grade.id === confirmedBinding?.gradeId)?.name,
        confirmedNames.className || classes.find((item) => item.id === confirmedBinding?.classId)?.name,
      ]
        .filter(Boolean)
        .join(' · ') || (confirmedBinding?.classId ? '班级信息待同步' : '');
  const bindSelectedClass = async (classId: string) => {
    const target = classes.find((item) => item.id === classId && item.gradeId === gradeId);
    if (operation.current || !target || (confirmedBinding?.classId === target.id && !confirmedBinding.revoked)) return;
    operation.current = true;
    revision.current++;
    setChoiceBusy(true);
    setError('');
    try {
      let result = await saveDeviceBinding(target.gradeId, target.id);
      if (!result.ok && result.code === 'DEVICE_IDENTITY_INVALID') {
        resetStaleDeviceIdentity();
        updateExamSettings({ selectedGradeId: '', selectedClassId: '' });
        confirmedRef.current = null;
        setConfirmedBinding(null);
        setConfirmedNames({ gradeName: '', className: '' });
        setSyncState('confirmed');
        result = await saveDeviceBinding(target.gradeId, target.id);
      }
      if (!active.current) return;
      if (result.ok) {
        completeBinding(result.binding);
        return;
      }
      const status = await refresh(true);
      if (!active.current) return;
      if (
        status?.state === 'confirmed' &&
        !status.binding.revoked &&
        !status.binding.isManagement &&
        status.binding.gradeId === target.gradeId &&
        status.binding.classId === target.id
      ) {
        completeBinding(status.binding);
      } else if (result.code === 'DEVICE_IDENTITY_INVALID') {
        setError('设备登记未完成，请刷新页面后重试。');
      } else if (result.uncertain && !status) {
        setError('绑定结果暂时无法确认，请刷新状态后再试。');
      } else {
        setError(result.error);
      }
    } finally {
      operation.current = false;
      if (active.current) {
        setChoiceBusy(false);
        setRefreshing(false);
        refreshRunning.current = false;
      }
    }
  };
  const bindingStatus = (
    <div className={`device-pairing__binding-status is-${syncState}`} aria-live="polite">
      <div className="device-pairing__binding-icon">
        <Monitor size={20} aria-hidden="true" />
      </div>
      <div className="device-pairing__binding-copy">
        <small>本机当前绑定</small>
        <strong>
          {syncState === 'identity-invalid'
            ? '需要重新登记本机'
            : confirmedBinding?.revoked
              ? '原绑定已被撤销'
              : bindingLabel
                ? (syncState !== 'confirmed' ? '上次确认：' : '') + bindingLabel
                : syncState === 'checking'
                  ? '正在核对本机状态…'
                  : syncState === 'stale'
                    ? '当前绑定暂时无法确认'
                    : '本机尚未绑定'}
        </strong>
        <span>
          {syncState === 'identity-invalid'
            ? '选择班级或输入配对码即可完成登记。'
            : syncState === 'stale'
              ? '暂未同步，请刷新后确认。'
              : refreshing
                ? '正在刷新状态…'
                : confirmedBinding?.revoked
                  ? '请重新绑定班级。'
                  : syncState === 'confirmed'
                    ? confirmedBinding
                      ? '已与服务器核对'
                      : '选择班级或输入配对码开始绑定'
                    : '正在连接服务器'}
        </span>
      </div>
      <button
        type="button"
        className="device-pairing__refresh"
        aria-label="刷新绑定状态"
        disabled={busy || choiceBusy || refreshing}
        onClick={() => void refresh(true)}
      >
        <RefreshCw size={16} aria-hidden="true" className={refreshing ? 'is-spinning' : ''} />
        <span>刷新状态</span>
      </button>
    </div>
  );
  const feedback = (
    <div className="device-pairing__feedback" aria-live="polite">
      {error && (
        <div role="alert" className="device-pairing__error">
          <p>{error}</p>
          <span>{bindingLabel ? `当前绑定：${bindingLabel}` : '本机尚未绑定'}</span>
        </div>
      )}
    </div>
  );
  if (mode === 'loading')
    return (
      <div className="device-pairing__loading">
        {bindingStatus}
        <p role="status">{refreshError || '正在读取配对方式…'}</p>
      </div>
    );

  if (mode === 'class') {
    const availableGrades = sortedGrades(grades);
    const options = sortedClasses(classes, gradeId).map((item) => ({
      id: item.id,
      gradeId: item.gradeId,
      gradeName: availableGrades.find((grade) => grade.id === item.gradeId)?.name ?? '',
      className: item.name,
      statusLabel:
        syncState === 'confirmed' && !confirmedBinding?.revoked && confirmedBinding?.classId === item.id
          ? '本机当前绑定'
          : occupiedClassIds.includes(item.id)
            ? allowReplacement
              ? '点击后替换旧设备'
              : '需管理员处理旧绑定'
            : '可绑定',
      statusTone:
        syncState === 'confirmed' && !confirmedBinding?.revoked && confirmedBinding?.classId === item.id
          ? ('current' as const)
          : occupiedClassIds.includes(item.id)
            ? ('occupied' as const)
            : ('available' as const),
    }));
    const chooseGrade = (value: string) => {
      setGradeId(value);
      setError('');
    };
    return (
      <div className={`device-pairing--class device-pairing--${variant}`}>
        {bindingStatus}
        <div className="device-pairing__selection">
          <div className="device-pairing__grades">
            <span className="device-pairing__step-label">1. 选择年级</span>
            {variant === 'settings' ? (
              <InlineSelect
                className="set-input"
                value={gradeId}
                ariaLabel="选择年级"
                disabled={choiceBusy}
                onChange={chooseGrade}
                options={[
                  { value: '', label: '请选择年级' },
                  ...availableGrades.map((grade) => ({ value: grade.id, label: grade.name })),
                ]}
              />
            ) : (
              <div className="device-pairing__grade-list" role="listbox" aria-label="选择年级">
                {availableGrades.map((grade) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={gradeId === grade.id}
                    className={gradeId === grade.id ? 'is-selected' : ''}
                    key={grade.id}
                    disabled={choiceBusy}
                    onClick={() => chooseGrade(grade.id)}
                  >
                    {grade.name}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="device-pairing__classes">
            <span className="device-pairing__step-label">2. 选择班级</span>
            {gradeId ? (
              <ClassMultiPicker
                options={options}
                gradeId={gradeId}
                selectedIds={
                  confirmedBinding && !confirmedBinding.revoked && !confirmedBinding.isManagement
                    ? [confirmedBinding.classId]
                    : []
                }
                onChange={(ids) => {
                  const selectedId = ids[0];
                  return selectedId ? bindSelectedClass(selectedId) : undefined;
                }}
                disabled={choiceBusy}
                single
                emptyText="当前年级没有可选择的班级"
                paginate
              />
            ) : (
              <div className="device-pairing__empty">先选择年级，再搜索或选择班级</div>
            )}
          </div>
        </div>
        <div className="device-pairing__feedback" aria-live="polite">
          {refreshError && <p className="device-pairing__sync-warning">{refreshError}</p>}
          {error && (
            <div role="alert" className="device-pairing__error">
              <p>{error}</p>
              <span>
                {syncState === 'confirmed'
                  ? bindingLabel
                    ? `当前绑定：${bindingLabel}`
                    : '本机尚未绑定'
                  : '当前绑定暂时无法确认'}
              </span>
            </div>
          )}
          {choiceBusy && <p role="status">正在绑定…</p>}
        </div>
      </div>
    );
  }

  return (
    <form
      className="device-pairing device-pairing--code"
      onKeyDown={(event) => {
        if (event.target === inputRef.current || busy || event.ctrlKey || event.metaKey || event.altKey) return;
        if (/^\d$/.test(event.key)) {
          event.preventDefault();
          submittedCode.current = '';
          setCode((value) => (value + event.key).slice(0, 6));
          setError('');
        } else if (event.key === 'Backspace' || event.key === 'Delete') {
          event.preventDefault();
          submittedCode.current = '';
          setCode((value) => (event.key === 'Delete' ? '' : value.slice(0, -1)));
          setError('');
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void submitCode(code);
      }}
    >
      {bindingStatus}
      <p>输入管理员提供的 6 位数字配对码，也可直接粘贴。</p>
      {feedback}
      <div className="device-pairing__entry">
        <div className="device-pairing__entry-copy">
          <div className="device-pairing__entry-head">
            <label htmlFor={`${id}-paste`}>设备配对码</label>
            <span aria-live="polite">{busy ? '正在验证…' : `${code.length}/6`}</span>
          </div>
          <div
            className={`device-pairing__slots${busy ? ' is-validating' : ''}`}
            aria-hidden="true"
            onClick={() => inputRef.current?.focus()}
          >
            {Array.from({ length: 6 }, (_, index) => (
              <span key={index} className={index === code.length && !busy ? 'is-current' : ''}>
                {code[index] ?? ''}
              </span>
            ))}
          </div>
        </div>
        <input
          ref={inputRef}
          id={`${id}-paste`}
          className="sr-only device-pairing__paste"
          value={code}
          onChange={(event) => {
            submittedCode.current = '';
            setCode(event.target.value.replace(/\D/g, '').slice(0, 6));
            setError('');
          }}
          onPaste={(event) => {
            event.preventDefault();
            submittedCode.current = '';
            setCode(event.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6));
            setError('');
          }}
          autoComplete="one-time-code"
          inputMode="none"
          maxLength={6}
          aria-label="输入或粘贴六位数字配对码"
          disabled={busy}
        />
        <div className="device-pairing__keypad" role="group" aria-label="数字键盘">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((digit) => (
            <button
              key={digit}
              type="button"
              disabled={busy || code.length === 6}
              onClick={() => setCode((value) => (value.length < 6 ? value + digit : value))}
            >
              {digit}
            </button>
          ))}
          <button
            type="button"
            className="device-pairing__keypad-action"
            disabled={busy || !code}
            onClick={() => {
              submittedCode.current = '';
              setCode('');
            }}
          >
            清空
          </button>
          <button
            type="button"
            disabled={busy || code.length === 6}
            onClick={() => setCode((value) => (value.length < 6 ? value + '0' : value))}
          >
            0
          </button>
          <button
            type="button"
            className="device-pairing__keypad-action"
            disabled={busy || !code}
            onClick={() => {
              submittedCode.current = '';
              setCode((value) => value.slice(0, -1));
            }}
          >
            退格
          </button>
        </div>
      </div>
      <small>按设置时长有效，成功绑定后配对码立即失效。</small>
    </form>
  );
}
