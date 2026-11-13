import { useId, useState } from 'react';
import type { SchoolClass, SchoolGrade } from '../types/school';
import { createDevicePairingCode } from '../services/classBinding';
import '../styles/device-pairing.css';

export default function DevicePairingCodePanel({ grades, classes }: { grades: SchoolGrade[]; classes: SchoolClass[] }) {
  const id = useId();
  const [classId, setClassId] = useState('');
  const [result, setResult] = useState<{ code: string; expiresAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  return (
    <section className="device-pairing device-pairing--admin" aria-label="配对新设备">
      <h3>配对班级考试端</h3>
      <p>生成后，把配对码交给对应教室。已有设备的班级须先撤销原绑定。</p>
      <label htmlFor={id}>目标班级</label>
      <select
        id={id}
        value={classId}
        disabled={busy}
        onChange={(event) => {
          setClassId(event.target.value);
          setResult(null);
          setMessage('');
        }}
      >
        <option value="">请选择班级</option>
        {classes.map((item) => (
          <option key={item.id} value={item.id}>
            {grades.find((grade) => grade.id === item.gradeId)?.name} · {item.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={busy || !classId}
        onClick={async () => {
          const target = classes.find((item) => item.id === classId);
          if (!target) return;
          setBusy(true);
          setMessage('');
          setResult(null);
          try {
            setResult(await createDevicePairingCode(target.gradeId, target.id));
          } catch (cause) {
            setMessage(cause instanceof Error ? cause.message : '生成失败');
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? '正在生成…' : '生成一次性配对码'}
      </button>
      {result && (
        <div className="device-pairing__result">
          <label htmlFor={`${id}-code`}>配对码</label>
          <input id={`${id}-code`} readOnly value={result.code} onFocus={(event) => event.target.select()} />
          <small>
            有效至 {new Date(result.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}，仅可使用一次。
          </small>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(result.code);
                setMessage('配对码已复制');
              } catch {
                setMessage('无法自动复制，请选中配对码手动复制');
              }
            }}
          >
            复制配对码
          </button>
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
