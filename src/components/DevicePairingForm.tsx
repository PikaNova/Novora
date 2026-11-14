import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  pairDeviceWithCode,
  saveDeviceBinding,
  fetchDeviceBindingOptions,
  fetchDevicePairingSettings,
  type DeviceBinding,
} from '../services/classBinding';
import ClassMultiPicker from './ClassMultiPicker';
import InlineSelect from './InlineSelect';
import type { SchoolClass, SchoolGrade } from '../types/school';
import { sortedClasses, sortedGrades } from '../utils/classSettings';
import '../styles/device-pairing.css';
const EMPTY_GRADES: SchoolGrade[] = [];
const EMPTY_CLASSES: SchoolClass[] = [];

export default function DevicePairingForm({
  onPaired,
  initialGrades = EMPTY_GRADES,
  initialClasses = EMPTY_CLASSES,
}: {
  onPaired: (binding: DeviceBinding) => void;
  initialGrades?: SchoolGrade[];
  initialClasses?: SchoolClass[];
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const submittedCode = useRef('');
  const [mode, setMode] = useState<'loading' | 'code' | 'class'>('loading');
  const [grades, setGrades] = useState(initialGrades);
  const [classes, setClasses] = useState(initialClasses);
  const [gradeId, setGradeId] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [choiceBusy, setChoiceBusy] = useState(false);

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
          setError('');
          setMode('code');
        } else {
          const options = await fetchDeviceBindingOptions();
          if (!active) return;
          setGrades(options.grades);
          setClasses(options.classes);
          setError('');
          setGradeId((current) =>
            options.grades.some((grade) => grade.id === current) ? current : sortedGrades(options.grades)[0]?.id || '',
          );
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
    setError('');
    const result = await saveDeviceBinding(target.gradeId, target.id);
    setChoiceBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onPaired({ gradeId: target.gradeId, classId: target.id, revoked: false, isManagement: false });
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
    }));
    return (
      <div className="device-pairing device-pairing--legacy">
        <p>选择本机所属班级即可完成绑定。</p>
        <span>年级</span>
        <InlineSelect
          className="set-input"
          value={gradeId}
          ariaLabel="选择年级"
          disabled={choiceBusy}
          onChange={setGradeId}
          options={availableGrades.map((grade) => ({ value: grade.id, label: grade.name }))}
        />
        <ClassMultiPicker
          options={options}
          gradeId={gradeId}
          selectedIds={[]}
          onChange={(ids) => void bindSelectedClass(ids[0] || '')}
          disabled={choiceBusy}
          single
          showSearch={false}
          emptyText="当前年级没有可选择的班级"
        />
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
      onSubmit={(event) => {
        event.preventDefault();
        void submitCode(code);
      }}
    >
      <p>请管理员在班级管理中生成配对码，在本机输入后完成绑定。</p>
      <div className="device-pairing__entry">
        <div className="device-pairing__entry-head">
          <label htmlFor={`${id}-paste`}>输入 6 位配对码</label>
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
