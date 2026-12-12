import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  pairDeviceWithCode,
  saveDeviceBinding,
  fetchDeviceBindingOptions,
  fetchDevicePairingSettings,
  getCachedDeviceBinding,
  setupManagedDevice,
  type DeviceBinding,
} from '../services/classBinding';
import ClassMultiPicker from './ClassMultiPicker';
import InlineSelect from './InlineSelect';
import { confirmDialog } from '../services/appDialog';
import { getAppSettings, updateExamSettings } from '../utils/appSettings';
import type { SchoolClass, SchoolGrade } from '../types/school';
import { sortedClasses, sortedGrades } from '../utils/classSettings';
import '../styles/device-pairing.css';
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
  const [mode, setMode] = useState<'loading' | 'code' | 'class'>('loading');
  const [grades, setGrades] = useState(initialGrades);
  const [classes, setClasses] = useState(initialClasses);
  const [gradeId, setGradeId] = useState(
    () => getCachedDeviceBinding()?.gradeId || getAppSettings().exam.selectedGradeId,
  );
  const [classId, setClassId] = useState(
    () => getCachedDeviceBinding()?.classId || getAppSettings().exam.selectedClassId,
  );
  const [occupiedClassIds, setOccupiedClassIds] = useState<string[]>([]);
  const [bindingClassId, setBindingClassId] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [choiceBusy, setChoiceBusy] = useState(false);

  useEffect(() => {
    if (mode !== 'loading') onModeChange?.(mode);
  }, [mode, onModeChange]);

  useEffect(() => {
    if (mode === 'code') inputRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    let active = true;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing || document.visibilityState === 'hidden') return;
      refreshing = true;
      try {
        const settings = await fetchDevicePairingSettings();
        if (!active) return;
        if (settings.enabled) {
          setMode('code');
        } else {
          const options = await fetchDeviceBindingOptions();
          if (!active) return;
          setGrades(options.grades);
          setClasses(options.classes);
          setOccupiedClassIds(options.occupiedClassIds);
          setGradeId((current) => (options.grades.some((grade) => grade.id === current) ? current : ''));
          setMode('class');
          setCode('');
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '无法读取设备配对设置');
      } finally {
        refreshing = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const submitCode = useCallback(
    async (value: string) => {
      if (busy || value.length !== 6 || submittedCode.current === value) return;
      submittedCode.current = value;
      setBusy(true);
      setError('');
      try {
        const result = await pairDeviceWithCode(value);
        onPaired(result.binding);
      } catch (cause) {
        submittedCode.current = '';
        setError(cause instanceof Error ? cause.message : '配对失败，请重试');
        setCode('');
        requestAnimationFrame(() => inputRef.current?.focus());
      } finally {
        setBusy(false);
      }
    },
    [busy, onPaired],
  );

  useEffect(() => {
    if (mode === 'code' && code.length === 6) void submitCode(code);
  }, [code, mode, submitCode]);

  const bindSelectedClass = async (classId: string) => {
    if (choiceBusy) return;
    const target = classes.find((item) => item.id === classId);
    if (!target) return;
    setChoiceBusy(true);
    setBindingClassId(classId);
    setError('');
    const replace = async () => {
      if (
        !(await confirmDialog({
          title: '该班级已绑定其他设备',
          message:
            '继续后将解除原考试端及其 ClassIsland 配对，并将当前设备设为该班级的新考试端。此操作需要登录有该班级设备绑定权限的管理员账号。',
          tone: 'warning',
          confirmLabel: '解除旧设备并绑定本机',
        }))
      )
        return false;
      const result = await setupManagedDevice({
        bindManagement: false,
        gradeId: target.gradeId,
        classId: target.id,
        replaceExisting: true,
      });
      if (result.conflict) throw new Error('班级绑定状态已变化，请刷新后重试');
      return true;
    };
    try {
      if (occupiedClassIds.includes(classId)) {
        if (!(await replace())) return;
      } else {
        const result = await saveDeviceBinding(target.gradeId, target.id);
        if (!result.ok) {
          const options = await fetchDeviceBindingOptions().catch(() => {
            throw new Error(result.error);
          });
          setOccupiedClassIds(options.occupiedClassIds);
          if (!options.occupiedClassIds.includes(classId)) throw new Error(result.error);
          if (!(await replace())) return;
        }
      }
      setClassId(target.id);
      setOccupiedClassIds((current) => current.filter((id) => id !== target.id));
      onPaired({ gradeId: target.gradeId, classId: target.id, revoked: false, isManagement: false });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '班级绑定失败');
    } finally {
      setChoiceBusy(false);
      setBindingClassId('');
    }
  };

  if (mode === 'loading')
    return (
      <div className="device-pairing__loading" role="status">
        {error || '正在读取配对方式…'}
      </div>
    );

  if (mode === 'class') {
    const availableGrades = sortedGrades(grades);
    const options = sortedClasses(classes, gradeId).map((item) => ({
      id: item.id,
      gradeId: item.gradeId,
      gradeName: availableGrades.find((grade) => grade.id === item.gradeId)?.name ?? '',
      className: item.name,
      statusLabel: occupiedClassIds.includes(item.id) ? '已绑定' : undefined,
    }));
    return (
      <div
        className={
          variant === 'settings' ? 'set-fieldset device-pairing--class' : 'welcome-class-options device-pairing--class'
        }
      >
        <div className={variant === 'settings' ? 'set-row' : 'welcome-class-step'}>
          <span className={variant === 'settings' ? 'set-label' : undefined}>
            {variant === 'settings' ? '年级' : '1. 选择年级'}
          </span>
          {variant === 'settings' ? (
            <InlineSelect
              className="set-input"
              value={gradeId}
              ariaLabel="选择年级"
              disabled={choiceBusy}
              onChange={(value) => {
                setGradeId(value);
                setClassId('');
                updateExamSettings({ selectedGradeId: value, selectedClassId: '' });
              }}
              options={[
                { value: '', label: '请选择年级' },
                ...availableGrades.map((grade) => ({ value: grade.id, label: grade.name })),
              ]}
            />
          ) : (
            <div className="welcome-class-choices" role="listbox" aria-label="选择年级">
              {availableGrades.map((grade) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={gradeId === grade.id}
                  className={gradeId === grade.id ? 'is-selected' : ''}
                  key={grade.id}
                  disabled={choiceBusy}
                  onClick={() => setGradeId(grade.id)}
                >
                  {grade.name}
                </button>
              ))}
            </div>
          )}
        </div>
        {(variant === 'settings' || gradeId) && (
          <div className={variant === 'settings' ? 'set-row set-row--picker' : 'welcome-class-step'}>
            <span className={variant === 'settings' ? 'set-label' : undefined}>
              {variant === 'settings' ? '班级' : '2. 搜索并选择班级'}
            </span>
            <ClassMultiPicker
              options={options}
              gradeId={gradeId}
              selectedIds={bindingClassId ? [bindingClassId] : variant === 'settings' && classId ? [classId] : []}
              onChange={(ids) => void bindSelectedClass(ids[0] || '')}
              disabled={!gradeId || choiceBusy}
              single
              emptyText="当前年级没有可选择的班级"
            />
          </div>
        )}
        {choiceBusy && <p role="status">正在绑定…</p>}
        {error && (
          <p role="alert" className="device-pairing__error">
            {error}
          </p>
        )}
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
      <p>输入管理员提供的 6 位数字配对码，也可直接粘贴。</p>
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
      {error && (
        <p role="alert" className="device-pairing__error">
          {error}
        </p>
      )}
    </form>
  );
}
