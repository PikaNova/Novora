import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import './helpers/browserGlobals.js';

const state = {
  binding: null as null | { gradeId: string; classId: string; revoked: boolean },
  exam: { updatedAt: 0, classes: [] as Array<{ id: string; gradeId: string }> },
  requests: [] as Array<{ bootstrap?: string; classroom?: string }>,
  resolveBootstrap: null as null | ((value: unknown) => void),
  bootstrapBindings: [] as unknown[],
};
Object.assign(globalThis, { __pairingSyncTest: state });
registerHooks({
  resolve(specifier, context, nextResolve) {
    const sources: Record<string, string> = {
      appSettings: `const s=globalThis.__pairingSyncTest;
        export const APP_SETTINGS_CHANGED_EVENT='settings'; export const APP_SETTINGS_KEY='settings';
        export const getAppSettings=()=>({exam:s.exam,alerts:{}});
        export const updateExamSettings=v=>Object.assign(s.exam,v); export const updateAlertsSettings=()=>{};`,
      classBinding: `export const getCachedDeviceBinding=()=>globalThis.__pairingSyncTest.binding;
        export const getClassBindingInstanceId=()=>'device';`,
      examService: `const s=globalThis.__pairingSyncTest;
        export const CLOUD_VERSION_EVENT='version'; export const CLOUD_CHANGE_SIGNAL_STORAGE_KEY='version';
        export const getLastExamApiError=()=>null;
        export const fetchExamsFromServer=async(bootstrap,options)=>{
          s.requests.push({bootstrap,classroom:options.classroomInstanceId});
          if(bootstrap)return await new Promise(resolve=>{s.resolveBootstrap=resolve});
          return {updatedAt:1,items:[],title:'班级考试',classes:[{id:s.binding.classId,gradeId:s.binding.gradeId}]};
        };`,
      examOutbox: `export const getPendingExamSync=()=>null; export const flushPendingExamSync=async()=>({kind:'empty'});`,
      appSchedule: `export const getResolvedExamItems=()=>[];`,
      examContracts: `export const parseExamVersion=value=>Number(value)||0;`,
      polling: `export const jitteredIntervalMs=value=>value;`,
      runtimeDisplayState: `export const setRuntimeDataAnchor=()=>{};`,
      runtimeJournal: `export const journal=()=>{};`,
      runtimeLog: `export const runtimeId=()=> 'test'; export const runtimeCategory=()=> 'sync';`,
      notify: `export const notify=()=>{};`,
    };
    const name = specifier.split('/').at(-1)?.replace(/\.js$/, '') ?? '';
    const source = sources[name];
    return source
      ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
      : nextResolve(
          specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier) ? `${specifier}.js` : specifier,
          context,
        );
  },
});
const { useExamSync } = await import('../src/hooks/useExamSync.js');

test('pairing refreshes the class snapshot immediately and ignores an older anonymous bootstrap', async () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
  });
  function Harness({ classId }: { classId?: string }) {
    useExamSync({
      bootstrapInstanceId: 'device',
      classroomInstanceId: classId ? 'device' : undefined,
      classroomBindingKey: classId,
      onBootstrapBinding: (binding) => state.bootstrapBindings.push(binding),
    });
    return null;
  }
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness));
    });
    assert.equal(state.requests[0].bootstrap, 'device');
    state.binding = { gradeId: 'g1', classId: 'c1', revoked: false };
    await act(async () => {
      renderer!.update(React.createElement(Harness, { classId: 'c1' }));
    });
    await act(async () => {
      state.resolveBootstrap!({ updatedAt: 1, items: [], classes: [], binding: null });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.deepEqual(state.bootstrapBindings, [], 'stale bootstrap cannot clear the newly paired identity');
    assert.deepEqual(state.requests[1], { bootstrap: undefined, classroom: 'device' });
    assert.deepEqual(state.exam.classes, [{ id: 'c1', gradeId: 'g1' }]);
    state.binding = { gradeId: 'g1', classId: 'c2', revoked: false };
    await act(async () => {
      renderer!.update(React.createElement(Harness, { classId: 'c2' }));
    });
    assert.deepEqual(
      state.exam.classes,
      [{ id: 'c2', gradeId: 'g1' }],
      'same device changing class refreshes at the same data version',
    );
    assert.equal(state.requests.length, 3);
  } finally {
    await act(async () => renderer?.unmount());
    Object.assign(globalThis, { window: originalWindow, document: originalDocument });
  }
});
