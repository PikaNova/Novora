import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createTemplateSnapshot } from './templateSnapshot.js';
import { createTemplateRuntime } from './templateRuntime.js';
import { isPhaseZeroManifest, PHASE_ZERO_REFERENCE, PHASE_ZERO_TEMPLATE } from './templateHostCatalog.js';
import type { ExamViewModel } from '../designs/types';
import type { TemplateExamSnapshot, TemplateRuntimeStatus, TemplateSnapshot } from '../shared/templateContracts.js';
import './template-host.css';

interface TemplateHostProps {
  vm: ExamViewModel;
  fullscreen: boolean;
  fallback: ReactNode;
}

function templateExam(vm: ExamViewModel): TemplateExamSnapshot {
  return {
    masterTitle: vm.masterTitle,
    phase: vm.phase,
    clock: vm.clock,
    dateText: vm.dateText,
    currentName: vm.currentName,
    startHM: vm.startHM,
    endHM: vm.endHM,
    progressPct: vm.progressPct,
    elapsedText: vm.elapsedText,
    remainingText: vm.remainingText,
    countdownText: vm.countdownText,
    nextName: vm.nextName,
    nextStartHM: vm.nextStartHM,
    urgency: vm.urgency,
    timeSynced: vm.timeSynced,
    online: vm.online,
  };
}

export default function TemplateHost({ vm, fullscreen, fallback }: TemplateHostProps) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const sequence = useRef(0);
  const runtime = useRef<ReturnType<typeof createTemplateRuntime>>();
  const [status, setStatus] = useState<TemplateRuntimeStatus>('starting');
  const [compatible, setCompatible] = useState(false);
  const current = useRef({ vm, fullscreen });
  const statusRef = useRef(status);
  statusRef.current = status;

  useLayoutEffect(() => {
    current.current = { vm, fullscreen };
  }, [vm, fullscreen]);

  const getSnapshot = useCallback(
    (): TemplateSnapshot =>
      createTemplateSnapshot(templateExam(current.current.vm), {
        sequence: ++sequence.current,
        emittedAt: Date.now(),
        runtime: statusRef.current === 'ready' ? 'ready' : 'starting',
        fullscreen: current.current.fullscreen,
        reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
        safeArea: { top: 50, right: 0, bottom: 0, left: 0 },
        template: PHASE_ZERO_REFERENCE,
      }),
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetch(PHASE_ZERO_TEMPLATE.manifestUrl, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error('template_manifest_unavailable');
        return response.json() as Promise<unknown>;
      })
      .then((manifest) => {
        if (!isPhaseZeroManifest(manifest)) throw new Error('template_manifest_incompatible');
        setCompatible(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('failed');
      });
    return () => controller.abort();
  }, []);

  useLayoutEffect(() => {
    if (!compatible) return;
    const session = createTemplateRuntime({
      getSnapshot,
      onStatusChange: setStatus,
    });
    runtime.current = session;
    return () => {
      session.stop();
      runtime.current = undefined;
    };
  }, [compatible, getSnapshot]);

  useEffect(() => runtime.current?.publish(), [vm, fullscreen]);

  return (
    <>
      {status !== 'failed' && compatible && (
        <iframe
          ref={iframe}
          className="exam-template-frame"
          src={PHASE_ZERO_TEMPLATE.entryUrl}
          title="教室时序模板"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          hidden={status !== 'ready'}
          onLoad={() => runtime.current?.connect(iframe.current?.contentWindow ?? null)}
        />
      )}
      <div className="exam-template-fallback" hidden={status === 'ready'}>
        {fallback}
      </div>
      {status === 'failed' && (
        <div className="exam-template-failed" role="status">
          模板无法运行，已恢复内置设计
        </div>
      )}
    </>
  );
}
