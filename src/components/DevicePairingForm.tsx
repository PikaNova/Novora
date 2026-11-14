import { useId, useRef, useState } from 'react';
import { pairDeviceWithCode, type DeviceBinding } from '../services/classBinding';
import '../styles/device-pairing.css';

export default function DevicePairingForm({ onPaired }: { onPaired: (binding: DeviceBinding) => void }) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const appendDigit = (digit: string) => setCode((current) => (current.length < 6 ? current + digit : current));
  return (
    <form
      className="device-pairing"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || code.length !== 6) return;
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
      <div className="device-pairing__entry">
        <div className="device-pairing__entry-head">
          <label htmlFor={`${id}-paste`}>输入 6 位配对码</label>
          <span aria-live="polite">{code.length}/6</span>
        </div>
        <div className="device-pairing__slots" aria-hidden="true" onClick={() => inputRef.current?.focus()}>
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} className={index === code.length ? 'is-current' : ''}>
              {code[index] ?? ''}
            </span>
          ))}
        </div>
        <input
          ref={inputRef}
          id={`${id}-paste`}
          className="sr-only device-pairing__paste"
          value={code}
          onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
          onPaste={(event) => {
            event.preventDefault();
            setCode(event.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6));
          }}
          pattern="[0-9]{6}"
          autoComplete="one-time-code"
          inputMode="none"
          maxLength={6}
          aria-label="输入或粘贴六位数字配对码"
          disabled={busy}
          aria-describedby={`${id}-help`}
        />
        <div className="device-pairing__keypad" role="group" aria-label="数字键盘">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((digit) => (
            <button
              key={digit}
              type="button"
              disabled={busy || code.length === 6}
              onClick={() => appendDigit(String(digit))}
            >
              {digit}
            </button>
          ))}
          <button
            type="button"
            className="device-pairing__keypad-action"
            disabled={busy || !code}
            onClick={() => setCode('')}
          >
            清空
          </button>
          <button type="button" disabled={busy || code.length === 6} onClick={() => appendDigit('0')}>
            0
          </button>
          <button
            type="button"
            className="device-pairing__keypad-action"
            disabled={busy || !code}
            onClick={() => setCode((current) => current.slice(0, -1))}
          >
            退格
          </button>
        </div>
      </div>
      <small id={`${id}-help`}>10 分钟内有效，使用一次后失效。更换设备前请管理员先撤销原绑定。</small>
      {error && (
        <p role="alert" className="device-pairing__error">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy || code.length !== 6}>
        {busy ? '正在配对…' : '配对本机'}
      </button>
    </form>
  );
}
