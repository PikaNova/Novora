import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import './helpers/browserGlobals.js';

const grades = [
  { id: 'g1', name: '一年级', enabled: true, order: 0 },
  { id: 'g2', name: '二年级', enabled: true, order: 1 },
];
const classes = [
  { id: 'c1', gradeId: 'g1', name: '一班', enabled: true, order: 0 },
  { id: 'c2', gradeId: 'g2', name: '二班', enabled: true, order: 1 },
];
const state = {
  enabled: false,
  occupiedClassIds: [] as string[],
  binding: null as null | { gradeId: string; classId: string },
  directResult: null as null | { ok: false; code?: string; error: string },
  calls: [] as string[],
  settingsUpdates: [] as Array<{ selectedGradeId: string; selectedClassId: string }>,
};
Object.assign(globalThis, { __legacyPairingTest: state });
registerHooks({
  resolve(specifier, context, nextResolve) {
    const source =
      specifier.endsWith('/services/classBinding') || specifier.endsWith('/services/classBinding.js')
        ? `const s=globalThis.__legacyPairingTest;
         export const getCachedDeviceBinding=()=>s.binding;
         export const fetchDevicePairingSettings=async()=>({enabled:s.enabled});
         export const fetchDeviceBindingOptions=async()=>({grades:${JSON.stringify(grades)},classes:${JSON.stringify(classes)},occupiedClassIds:s.occupiedClassIds});
         export const saveDeviceBinding=async()=>{s.calls.push('direct');return s.directResult ?? {ok:true}};
         export const resetDeviceIdentity=()=>{s.calls.push('reset')};
         export const pairDeviceWithCode=async()=>{s.calls.push('code');return {binding:{gradeId:'g1',classId:'c1'}}};`
        : specifier.endsWith('/utils/appSettings') || specifier.endsWith('/utils/appSettings.js')
          ? `const s=globalThis.__legacyPairingTest; export const getAppSettings=()=>({exam:{selectedGradeId:'g2',selectedClassId:'c2'}}); export const updateExamSettings=(value)=>s.settingsUpdates.push(value);`
          : specifier.endsWith('/services/appDialog') || specifier.endsWith('/services/appDialog.js')
            ? `export const confirmDialog=async()=>globalThis.__legacyPairingTest.confirmed;`
            : specifier.endsWith('.css')
              ? 'export default {}'
              : null;
    return source == null
      ? nextResolve(specifier, context)
      : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});

const { default: DevicePairingForm } = await import('../src/components/DevicePairingForm.js');
const { default: ClassMultiPicker } = await import('../src/components/ClassMultiPicker.js');
const { default: InlineSelect } = await import('../src/components/InlineSelect.js');

test('legacy pairing UI: welcome grade buttons, search, occupancy, and settings selection survive the optional code feature', async () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const events = new EventTarget();
  Object.assign(globalThis, {
    window: Object.assign(events, { setInterval: () => 1, clearInterval: () => {} }),
    document: { visibilityState: 'visible' },
  });
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  let paired = 0;
  const render = async (variant: 'welcome' | 'settings') => {
    await act(async () => {
      renderer?.unmount();
      renderer = TestRenderer.create(React.createElement(DevicePairingForm, { variant, onPaired: () => paired++ }));
    });
    return renderer!.root;
  };
  try {
    let root = await render('welcome');
    const buttons = root.findAllByProps({ role: 'option' });
    assert.deepEqual(
      buttons.map((node) => node.children.join('')),
      ['一年级', '二年级'],
    );
    await act(async () => buttons[0].props.onClick());
    assert.ok(root.findByProps({ placeholder: '搜索年级或班级' }));
    assert.equal(root.findByType(ClassMultiPicker).props.gradeId, 'g1');
    await act(async () => root.findByType(ClassMultiPicker).props.onChange(['c1']));
    assert.deepEqual(state.calls, ['direct']);
    assert.equal(paired, 1);

    state.occupiedClassIds = ['c1'];
    root = await render('settings');
    assert.equal(root.findByType(InlineSelect).props.value, 'g2', 'retain the previous local grade');
    assert.deepEqual(root.findByType(ClassMultiPicker).props.selectedIds, ['c2']);
    await act(async () => root.findByType(InlineSelect).props.onChange('g1'));
    assert.deepEqual(
      root.findByType(ClassMultiPicker).props.selectedIds,
      [],
      'changing grades clears the previous class selection',
    );
    assert.deepEqual(state.settingsUpdates.at(-1), { selectedGradeId: 'g1', selectedClassId: '' });
    assert.equal(root.findByType(ClassMultiPicker).props.options[0].statusLabel, '已绑定');
    state.directResult = {
      ok: false,
      code: 'CLASS_DEVICE_EXISTS',
      error: '该班级已有考试端，请管理员先在设备管理中撤销或重新绑定。',
    };
    await act(async () => root.findByType(ClassMultiPicker).props.onChange(['c1']));
    assert.equal(state.calls.length, 2, 'direct class selection always uses the direct binding endpoint');
    assert.equal(
      root.findByProps({ role: 'alert' }).children.join(''),
      '该班级已有考试端，请管理员先在设备管理中撤销或重新绑定。',
    );
    assert.deepEqual(
      root.findByType(ClassMultiPicker).props.selectedIds,
      ['c1'],
      'binding failure keeps the selected class',
    );
    assert.equal(paired, 1, 'authorization failure must not report successful pairing');
    state.directResult = {
      ok: false,
      code: 'DEVICE_IDENTITY_INVALID',
      error: '无法验证此设备身份，请使用新设备身份或由管理员重新绑定',
    };
    await act(async () => root.findByType(ClassMultiPicker).props.onChange(['c1']));
    assert.ok(root.findByProps({ className: 'device-pairing__reset' }));
    await act(async () => root.findByProps({ className: 'device-pairing__reset' }).props.onClick());
    assert.equal(state.calls.at(-1), 'reset');
    assert.deepEqual(root.findByType(ClassMultiPicker).props.selectedIds, []);
    state.directResult = null;
    await act(async () => root.findByType(ClassMultiPicker).props.onChange(['c1']));
    assert.equal(paired, 2);

    state.enabled = true;
    await act(async () => {
      events.dispatchEvent(new Event('focus'));
    });
    assert.equal(root.findAllByType(ClassMultiPicker).length, 0);
    assert.ok(root.findByProps({ 'aria-label': '数字键盘' }));
    const input = root.findByProps({ 'aria-label': '输入或粘贴六位数字配对码' });
    await act(async () => input.props.onChange({ target: { value: '123456' } }));
    assert.equal(state.calls.at(-1), 'code');
    assert.equal(paired, 3, 'the code mode still submits automatically');
    state.enabled = false;
    await act(async () => {
      events.dispatchEvent(new Event('focus'));
    });
    assert.equal(root.findAllByProps({ 'aria-label': '数字键盘' }).length, 0);
    assert.ok(root.findByType(ClassMultiPicker));
  } finally {
    act(() => renderer?.unmount());
    Object.assign(globalThis, { window: originalWindow, document: originalDocument });
  }
});
