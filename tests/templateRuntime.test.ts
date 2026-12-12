import assert from 'node:assert/strict';
import test from 'node:test';
import { createTemplateRuntime } from '../src/templates/templateRuntime.js';
import { TEMPLATE_PROTOCOL_VERSION, type TemplateSnapshot } from '../src/shared/templateContracts.js';

const snapshot = {
  protocolVersion: TEMPLATE_PROTOCOL_VERSION,
  sequence: 1,
  emittedAt: 1,
  exam: {},
  host: {},
  template: {},
} as unknown as TemplateSnapshot;

test('runtime sends the initial snapshot after handshake and rejects template actions', async () => {
  const statuses: string[] = [];
  const received: Array<Record<string, unknown>> = [];
  let templatePort: MessagePort | undefined;
  let sessionId = '';
  let messageReceived: (() => void) | undefined;
  const nextMessage = () => new Promise<void>((resolve) => (messageReceived = resolve));

  const runtime = createTemplateRuntime({
    getSnapshot: () => snapshot,
    onStatusChange: (status) => statuses.push(status),
  });

  const host = {
    postMessage(message: Record<string, unknown>, _targetOrigin: string, ports: Transferable[]) {
      sessionId = String(message.sessionId);
      templatePort = ports[0] as MessagePort;
      templatePort.onmessage = ({ data }) => {
        received.push(data as Record<string, unknown>);
        messageReceived?.();
      };
      templatePort.start();
    },
  };

  try {
    runtime.connect(host as unknown as Pick<Window, 'postMessage'>);
    templatePort?.start();
    const firstSnapshot = nextMessage();
    templatePort?.postMessage({
      type: 'template.ready',
      protocolVersion: TEMPLATE_PROTOCOL_VERSION,
      sessionId,
    });
    await firstSnapshot;

    assert.deepEqual(statuses, ['ready']);
    assert.equal(received[0]?.type, 'host.snapshot');

    const actionResult = nextMessage();
    templatePort?.postMessage({
      type: 'template.action',
      protocolVersion: TEMPLATE_PROTOCOL_VERSION,
      sessionId,
      requestId: 'request-1',
      action: 'requestFullscreen',
    });
    await actionResult;

    assert.equal(received[1]?.type, 'host.action_result');
    assert.deepEqual(received[1]?.result, {
      ok: false,
      requestId: 'request-1',
      action: 'requestFullscreen',
      code: 'not_allowed',
    });
  } finally {
    runtime.stop();
  }
});
