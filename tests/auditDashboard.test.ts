import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import './helpers/browserGlobals.js';
import InlineSelect from '../src/components/InlineSelect.js';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react-dom') return { url: 'data:text/javascript,export const createPortal = (children) => children', shortCircuit: true };
    if (specifier.endsWith('/touch-datetime-picker.js'))
      return nextResolve(specifier.replace(/\.js$/, '/index.js'), context);
    return nextResolve(specifier, context);
  },
});
const { default: AuditDashboard } = await import('../src/components/settings/AuditDashboard.js');

test('audit dashboard filters results and displays change details', async (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {} },
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {} } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    requests.push(new URL(String(url), 'http://localhost'));
    return Response.json({
      ok: true,
      logs: [
        {
          id: 1,
          userId: 2,
          username: 'admin',
          action: 'exam-data.grade.edit',
          resourceType: 'grade',
          resourceId: 'g1',
          gradeId: '',
          classId: '',
          detail: { oldName: '原名称', newName: '新名称' },
          result: 'success',
          createdAt: 1700000000000,
        },
      ],
      nextCursor: requests.at(-1)?.searchParams.has('cursor') ? null : '1',
    });
  });
  let renderer: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(AuditDashboard));
  });
  const root = renderer!.root;
  const selects = root.findAllByType(InlineSelect);
  const actions = selects.find((node) => node.props.ariaLabel === '筛选操作')!;
  assert.ok(actions.props.options.some((option: { value: string }) => option.value === 'exam.record.pause'));
  assert.ok(actions.props.options.some((option: { value: string }) => option.value === 'device.command.extend'));
  await act(async () => {
    selects.find((node) => node.props.ariaLabel === '筛选分类')!.props.onChange('exam');
    selects.find((node) => node.props.ariaLabel === '筛选结果')!.props.onChange('success');
    actions.props.onChange('exam.record.pause');
  });
  await act(async () => {
    root.findByType('form').props.onSubmit({ preventDefault() {} });
  });
  assert.equal(requests.at(-1)?.searchParams.get('category'), 'exam');
  await act(async () => {
    root.findAllByType('button').find((node) => node.children.includes('下一页'))!.props.onClick();
  });
  assert.equal(requests.at(-1)?.searchParams.get('cursor'), '1');
  await act(async () => {
    root.findAllByType('button').find((node) => node.children.includes('上一页'))!.props.onClick();
  });
  assert.equal(requests.at(-1)?.searchParams.get('cursor'), '');
  assert.equal(requests.at(-1)?.searchParams.get('result'), 'success');
  assert.equal(requests.at(-1)?.searchParams.get('action'), 'exam.record.pause');
  assert.equal(requests.at(-1)?.searchParams.get('limit'), '10');
  await act(async () => {
    root.findAllByType(InlineSelect).find((node) => node.props.ariaLabel === '审计日志每页条数')!.props.onChange('20');
  });
  assert.equal(requests.at(-1)?.searchParams.get('limit'), '20');
  assert.equal(requests.at(-1)?.searchParams.get('category'), 'exam');
  const action = root.findAllByType('button').find((node) => node.props.title === 'exam-data.grade.edit');
  assert.ok(action);
  await act(async () => {
    action.props.onClick();
  });
  assert.match(JSON.stringify(renderer!.toJSON()), /原名称 → 新名称/);
  act(() => renderer!.unmount());
});
