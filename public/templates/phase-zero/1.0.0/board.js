const ui = Object.fromEntries(
  Array.from(document.querySelectorAll('[id]'), (element) => [element.id, element]),
);

const phases = {
  empty: '未安排考试',
  before: '候考',
  live: '考试进行中',
  ended: '考试已结束',
};

function renderExam(exam) {
  ui.date.textContent = exam.dateText;
  ui['exam-title'].textContent = exam.masterTitle || '考试看板';
  ui.clock.textContent = exam.clock;
  ui.phase.textContent = phases[exam.phase];
  ui.subject.textContent = exam.currentName ?? '';
  ui.window.textContent = [exam.startHM, exam.endHM].filter(Boolean).join(' – ');
  ui['next-subject'].textContent = exam.nextName ?? '暂无安排';
  ui['next-start'].textContent = exam.nextName ? (exam.nextStartHM ?? '') : '';
  ui.offline.hidden = exam.online;
  ui.unsynced.hidden = exam.timeSynced;

  const before = exam.phase === 'before';
  const live = exam.phase === 'live';
  ui.timing.hidden = !before && !live;
  ui['timer-label'].textContent = before ? '距开考' : '剩余时间';
  ui.duration.textContent = before ? exam.countdownText : exam.remainingText;
  ui.progress.hidden = !live;
  ui.progress.value = exam.progressPct;
}

function connect(event) {
  const { data, ports, source } = event;
  if (
    source !== window.parent ||
    data?.type !== 'host.connect' ||
    data.protocolVersion !== 1 ||
    typeof data.sessionId !== 'string' ||
    ports.length !== 1
  ) {
    return;
  }

  window.removeEventListener('message', connect);
  const [port] = ports;
  const { sessionId, protocolVersion } = data;

  port.onmessage = ({ data: message }) => {
    if (message?.sessionId !== sessionId || message.protocolVersion !== protocolVersion) {
      return;
    }
    if (message.type === 'host.snapshot') {
      renderExam(message.snapshot.exam);
    }
    if (message.type === 'host.ping') {
      port.postMessage({
        type: 'template.pong',
        protocolVersion,
        sessionId,
        heartbeatId: message.heartbeatId,
      });
    }
  };
  port.postMessage({ type: 'template.ready', protocolVersion, sessionId });
}

window.addEventListener('message', connect);
