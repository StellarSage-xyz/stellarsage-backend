import { ApiError } from './errors.js';

const MAX_BUFFERED = 1_000_000; // bytes; a client this far behind is not reading

// Online workers and the questions they can answer right now. In memory on purpose:
// both end with the process, and the sweeper refunds whatever was being collected.
export function createDispatcher({ maxStreams, onAnswer = () => {}, now = Date.now } = {}) {
  const workers = new Map(); // address -> stream {write, end, writableLength}
  const open = new Map(); // questionId -> collector
  let stopped = false;

  const send = (stream, event, data) => {
    if (stream.writableLength > MAX_BUFFERED) return stream.end();
    stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const questionEvent = (c) => ({
    questionId: c.id, question: c.question, options: c.options, quorumSize: c.quorumSize, expiresInMs: Math.max(0, c.deadline - now()),
  });

  return {
    onlineCount: () => workers.size,
    isFull: (address) => workers.size >= maxStreams && !workers.has(address),

    connect(address, stream) {
      const older = workers.get(address);
      if (older) {
        send(older, 'replaced', {});
        older.end();
      }
      workers.set(address, stream);
      send(stream, 'connected', { worker: address });
      for (const c of open.values()) {
        if (c.payer !== address && !c.submissions.some((s) => s.workerId === address)) send(stream, 'question', questionEvent(c));
      }
    },
    disconnect(address, stream) {
      if (workers.get(address) === stream) workers.delete(address);
    },
    notify(address, event, data) {
      const stream = workers.get(address);
      if (stream) send(stream, event, data);
    },

    // Resolves with the answers at quorum or timeout. Rejects only when the process is stopping.
    collect({ id, question, options, payer }, { quorumSize, timeoutMs }) {
      if (stopped) return Promise.reject(new Error('shutting down'));
      return new Promise((resolve, reject) => {
        const c = { id, question, options, payer, quorumSize, deadline: now() + timeoutMs, submissions: [] };
        const close = () => {
          clearTimeout(timer);
          open.delete(id);
          for (const [address, stream] of workers) if (address !== payer) send(stream, 'closed', { questionId: id });
        };
        c.finish = () => { close(); resolve(c.submissions); };
        c.abort = () => { close(); reject(new Error('shutting down')); };
        const timer = setTimeout(c.finish, timeoutMs);
        open.set(id, c);
        for (const [address, stream] of workers) if (address !== payer) send(stream, 'question', questionEvent(c));
      });
    },

    submit(questionId, workerId, answer) {
      const c = open.get(String(questionId));
      if (!c) throw new ApiError(409, 'question_closed', 'this question is closed');
      if (c.payer === workerId) throw new ApiError(403, 'own_question', 'you cannot answer your own question');
      if (c.options && !c.options.includes(answer)) throw new ApiError(400, 'invalid_option', 'answer must be one of the options');
      if (c.submissions.some((s) => s.workerId === workerId)) throw new ApiError(409, 'already_answered', 'you already answered this question');
      onAnswer({ questionId: c.id, worker: workerId, answer, createdAt: now() });
      c.submissions.push({ workerId, answer });
      if (c.submissions.length >= c.quorumSize) c.finish();
    },

    // Stops collecting and closes every stream.
    stop() {
      stopped = true;
      for (const c of [...open.values()]) c.abort();
      for (const stream of workers.values()) stream.end();
      workers.clear();
    },
  };
}
