import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import NoticeHost from '../src/components/NoticeHost.js';
import { notify } from '../src/services/notify.js';

test('persistent notifications stay visible until the user dismisses them', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const listeners = new Map<string, EventListener>();
  const timers: number[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener(type: string, listener: EventListener) {
        listeners.set(type, listener);
      },
      removeEventListener(type: string) {
        listeners.delete(type);
      },
      dispatchEvent(event: Event) {
        listeners.get(event.type)?.(event);
        return true;
      },
      setTimeout(_callback: () => void, durationMs: number) {
        timers.push(durationMs);
        return timers.length;
      },
    },
  });
  let renderer!: TestRenderer.ReactTestRenderer;
  try {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(NoticeHost));
    });
    act(() => notify('error', '设置保存失败', '备份操作失败', { durationMs: 0 }));
    const alert = renderer.root.findByProps({ role: 'alert' });
    assert.equal(alert.findByType('p').children.join(''), '设置保存失败');
    assert.deepEqual(timers, []);
    act(() => alert.findByProps({ 'aria-label': '关闭提醒' }).props.onClick());
    assert.equal(renderer.root.findAllByProps({ role: 'alert' }).length, 0);
  } finally {
    if (renderer) act(() => renderer.unmount());
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
