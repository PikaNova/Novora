// Synchronized from PikaNova/Novora-Themes@0d5ee0b; host integration remains owned here.
import {
  isTemplateInboundMessage,
  TEMPLATE_PROTOCOL_VERSION,
  type TemplateOutboundMessage,
  type TemplateSnapshot,
} from '../shared/templateContracts.js';

type Status = 'starting' | 'ready' | 'failed';
type PortMessage = Exclude<TemplateOutboundMessage, { type: 'host.connect' }>;
type SendMessage = PortMessage extends infer Message
  ? Message extends PortMessage
    ? Omit<Message, 'sessionId' | 'protocolVersion'>
    : never
  : never;

export function createTemplateRuntime({
  getSnapshot,
  onStatusChange,
}: {
  getSnapshot: () => TemplateSnapshot;
  onStatusChange: (status: Status) => void;
}) {
  const sessionId = crypto.randomUUID();
  const envelope = { sessionId, protocolVersion: TEMPLATE_PROTOCOL_VERSION };
  let status: Status = 'starting';
  let stopped = false;
  let port: MessagePort | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatId: string | undefined;
  let heartbeatSequence = 0;
  let rateWindowStart = performance.now();
  let inboundCount = 0;
  const startTimer = setTimeout(fail, 6000);

  function send(message: SendMessage) {
    port?.postMessage({ ...envelope, ...message });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(startTimer);
    clearInterval(heartbeatTimer);
    if (!port) return;
    send({ type: 'host.dispose' });
    port.onmessage = null;
    port.onmessageerror = null;
    port.close();
    port = undefined;
  }

  function fail() {
    if (stopped) return;
    status = 'failed';
    stop();
    onStatusChange(status);
  }

  function publish() {
    if (status !== 'ready' || stopped) return;
    const snapshot = getSnapshot();
    send({ type: 'host.snapshot', snapshot: { ...snapshot, host: { ...snapshot.host, runtime: status } } });
  }

  function receive({ data }: MessageEvent<unknown>) {
    if (stopped) return;
    const now = performance.now();
    if (now - rateWindowStart >= 1000) {
      rateWindowStart = now;
      inboundCount = 0;
    }
    if (++inboundCount > 32) {
      fail();
      return;
    }
    if (!isTemplateInboundMessage(data) || data.sessionId !== sessionId) return;
    if (data.type === 'template.ready' && status === 'starting') {
      clearTimeout(startTimer);
      status = 'ready';
      onStatusChange(status);
      publish();
      heartbeatTimer = setInterval(() => {
        if (heartbeatId !== undefined) {
          fail();
          return;
        }
        heartbeatId = String(++heartbeatSequence);
        send({ type: 'host.ping', heartbeatId });
      }, 5000);
      return;
    }
    if (status !== 'ready') return;
    if (data.type === 'template.pong' && data.heartbeatId === heartbeatId) heartbeatId = undefined;
    if (data.type === 'template.action') {
      send({
        type: 'host.action_result',
        result: { ok: false, requestId: data.requestId, action: data.action, code: 'not_allowed' },
      });
    }
  }

  function connect(target: Pick<Window, 'postMessage'> | null) {
    if (stopped) return;
    if (!target || port) {
      fail();
      return;
    }
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = receive;
    port.onmessageerror = fail;
    try {
      target.postMessage({ ...envelope, type: 'host.connect' }, '*', [channel.port2]);
    } catch {
      channel.port2.close();
      fail();
    }
  }

  return { connect, publish, stop };
}
