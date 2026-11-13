import { useId, useState } from 'react';
import { pairDeviceWithCode, type DeviceBinding } from '../services/classBinding';
import '../styles/device-pairing.css';

export default function DevicePairingForm({ onPaired }: { onPaired: (binding: DeviceBinding) => void }) {
  const id = useId();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="device-pairing"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !code.trim()) return;
        setBusy(true);
        setError('');
        try {
          const result = await pairDeviceWithCode(code);
          setCode('');
          onPaired(result.binding);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : '配对失败，请重试');
        } finally {
          setBusy(false);
        }
      }}
    >
      <p>请管理员在「设备管理」中选择班级并生成配对码，在本机输入后完成绑定。</p>
      <label htmlFor={id}>一次性配对码</label>
      <input
        id={id}
        value={code}
        onChange={(event) => setCode(event.target.value)}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={128}
        placeholder="粘贴管理员提供的配对码"
        disabled={busy}
        required
        aria-describedby={`${id}-help`}
      />
      <small id={`${id}-help`}>10 分钟内有效，使用一次后失效。更换设备前请管理员先撤销原绑定。</small>
      {error && (
        <p role="alert" className="device-pairing__error">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy || !code.trim()}>
        {busy ? '正在配对…' : '配对本机'}
      </button>
    </form>
  );
}
