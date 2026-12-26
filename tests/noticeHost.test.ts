import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import NoticeHost from '../src/components/NoticeHost.js';
import { dismissNotice, notify } from '../src/services/notify.js';

function setup({ animateExit = false }: { animateExit?: boolean } = {}) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const listeners = new Map<string, EventListener>();
  const timers = new Map<number, { callback: () => void; durationMs: number }>();
  let nextTimer = 0;
  let now = 1000;
  const originalNow = Date.now;
  Date.now = () => now;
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
      setTimeout(callback: () => void, durationMs: number) {
        const id = ++nextTimer;
        timers.set(id, { callback, durationMs });
        return id;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
      matchMedia() {
        return { matches: false };
      },
    },
  });
  if (animateExit) {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { documentElement: { dataset: {} } },
    });
  }
  let renderer!: TestRenderer.ReactTestRenderer;
  const render = async () => {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(NoticeHost));
    });
  };
  const cleanup = () => {
    if (renderer) act(() => renderer.unmount());
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    Date.now = originalNow;
  };
  return { render, cleanup, renderer: () => renderer, timers, advance: (ms: number) => (now += ms) };
}

test('visible notices finish their exit animation before removal', async () => {
  const host = setup({ animateExit: true });
  try {
    await host.render();
    act(() => notify('success', 'saved', undefined, { durationMs: 0 }));
    const card = host.renderer().root.findByType('article');
    act(() => card.findByProps({ 'aria-label': '关闭提醒' }).props.onClick());
    assert.match(host.renderer().root.findByType('article').props.className, /is-closing/);
    assert.equal(host.renderer().root.findAllByType('article').length, 1);
    act(() => [...host.timers.values()][0].callback());
    assert.equal(host.renderer().root.findAllByType('article').length, 0);
  } finally {
    host.cleanup();
  }
});

test('persistent notifications stay visible until dismissed and omit the countdown', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => notify('error', '设置保存失败', '备份操作失败', { durationMs: 0 }));
    const alert = host.renderer().root.findByProps({ role: 'alert' });
    assert.equal(alert.findByType('p').children.join(''), '设置保存失败');
    assert.equal(alert.findAllByProps({ className: 'notice-toast__progress' }).length, 0);
    assert.equal(host.timers.size, 0);
    act(() => alert.findByProps({ 'aria-label': '关闭提醒' }).props.onClick());
    assert.equal(host.renderer().root.findAllByProps({ role: 'alert' }).length, 0);
  } finally {
    host.cleanup();
  }
});

test('timed error, warning, and success notices get tone-colored countdowns', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => {
      notify('error', 'error');
      notify('warning', 'warning');
      notify('success', 'success');
    });
    const cards = host.renderer().root.findAllByType('article');
    assert.deepEqual(
      cards.map((card) => card.props.className),
      ['notice-toast is-error', 'notice-toast is-warning', 'notice-toast is-success'],
    );
    assert.equal(host.renderer().root.findAllByProps({ className: 'notice-toast__progress' }).length, 3);
    assert.deepEqual(
      [...host.timers.values()].map((timer) => timer.durationMs),
      [6500, 4200, 4200],
    );
  } finally {
    host.cleanup();
  }
});

test('hover pauses the remaining countdown and resumes it on leave', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => notify('warning', 'network slow'));
    const card = host.renderer().root.findByType('article');
    const timerId = [...host.timers.keys()][0];
    host.advance(1200);
    act(() => card.props.onMouseEnter());
    assert.equal(host.timers.has(timerId), false);
    act(() => card.props.onMouseLeave());
    assert.equal([...host.timers.values()][0].durationMs, 3000);
  } finally {
    host.cleanup();
  }
});

test('fifth notice waits without replacing visible notices and is shown in FIFO order', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => {
      for (let i = 1; i <= 5; i++) notify('success', `notice ${i}`, undefined, { id: `notice-${i}` });
    });
    assert.equal(host.renderer().root.findAllByType('article').length, 4);
    assert.equal(host.renderer().root.findAllByType('article')[0].findByType('p').children.join(''), 'notice 1');
    assert.match(
      host.renderer().root.findByProps({ className: 'notice-host__queued' }).children.join(''),
      /还有 1 条提醒/,
    );
    act(() => dismissNotice('notice-2'));
    assert.equal(host.renderer().root.findAllByType('article').length, 4);
    assert.equal(host.renderer().root.findAllByType('article').at(-1)?.findByType('p').children.join(''), 'notice 5');
    assert.equal(host.timers.size, 4);
  } finally {
    host.cleanup();
  }
});

test('updating a notice resets its timer and focus keeps it paused after mouse leaves', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => notify('error', 'first', undefined, { id: 'same' }));
    host.advance(1000);
    act(() => notify('error', 'updated', undefined, { id: 'same' }));
    assert.equal(host.timers.size, 1);
    assert.equal([...host.timers.values()][0].durationMs, 6500);
    const card = host.renderer().root.findByType('article');
    act(() => {
      card.props.onMouseEnter();
      card.props.onFocus();
      card.props.onMouseLeave();
    });
    assert.equal(host.timers.size, 0);
    act(() => card.props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null }));
    assert.equal([...host.timers.values()][0].durationMs, 6500);
    act(() => [...host.timers.values()][0].callback());
    assert.equal(host.renderer().root.findAllByType('article').length, 0);
  } finally {
    host.cleanup();
  }
});

test('queued notices can be updated or dismissed before they are displayed', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => {
      for (let i = 1; i <= 6; i++) notify('warning', `notice ${i}`, undefined, { id: `notice-${i}` });
      notify('warning', 'updated fifth', undefined, { id: 'notice-5' });
      dismissNotice('notice-6');
      dismissNotice('notice-1');
    });
    assert.equal(
      host.renderer().root.findAllByType('article').at(-1)?.findByType('p').children.join(''),
      'updated fifth',
    );
    assert.equal(host.renderer().root.findAllByProps({ className: 'notice-host__queued' }).length, 0);
  } finally {
    host.cleanup();
  }
});

test('batch close removes visible notices and queued notices together', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => {
      for (let i = 1; i <= 5; i++) notify('success', `notice ${i}`, undefined, { id: `batch-${i}` });
    });
    const closeAll = host.renderer().root.findByProps({ children: '全部关闭' });
    act(() => closeAll.props.onClick());
    assert.equal(host.renderer().root.findAllByType('article').length, 0);
    assert.equal(host.renderer().root.findAllByProps({ className: 'notice-host__actions' }).length, 0);
    assert.equal(host.timers.size, 0);
  } finally {
    host.cleanup();
  }
});

test('batch close covers all feedback tones and the sync status notice', async () => {
  const host = setup();
  try {
    await host.render();
    act(() => {
      notify('error', 'error');
      notify('warning', 'warning');
      notify('success', 'success');
      notify('warning', 'syncing', undefined, { id: 'sync', variant: 'queue', durationMs: 86400000 });
      notify('error', 'queued error');
    });
    const cards = host.renderer().root.findAllByType('article');
    assert.equal(cards.length, 4);
    assert.equal(host.renderer().root.findAllByProps({ className: 'notice-toast__progress' }).length, 3);
    assert.equal(host.renderer().root.findAllByProps({ className: 'notice-toast__queue-bar' }).length, 1);
    act(() => host.renderer().root.findByProps({ children: '全部关闭' }).props.onClick());
    assert.equal(host.renderer().root.findAllByType('article').length, 0);
    assert.equal(host.timers.size, 0);
    act(() => notify('success', 'later notice'));
    assert.equal(host.renderer().root.findByType('article').findByType('p').children.join(''), 'later notice');
  } finally {
    host.cleanup();
  }
});
