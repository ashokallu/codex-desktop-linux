// Minimal Chrome DevTools Protocol client for the --remote-debugging-pipe
// transport: NUL-terminated JSON frames on the browser's fd 3 (input) and fd 4
// (output). It opens no socket and no port. The broker names every method it
// sends; nothing from the agent is forwarded to the browser.

export const CDP_FRAME_LIMIT_BYTES = 16 * 1024 * 1024;
export const CDP_REQUEST_TIMEOUT_MS = 15_000;

export class CdpRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CdpRefusal';
    this.code = code;
  }
}

export function encodeCdpFrame(message) {
  return Buffer.from(`${JSON.stringify(message)}\0`, 'utf8');
}

export function createCdpPipeClient({
  writable, readable,
  requestTimeoutMs = CDP_REQUEST_TIMEOUT_MS,
  frameLimitBytes = CDP_FRAME_LIMIT_BYTES,
} = {}) {
  if (!writable || !readable || typeof writable.write !== 'function' || typeof readable.on !== 'function') {
    throw new CdpRefusal('CDP_PIPE_INVALID', 'CDP client needs a writable and a readable pipe');
  }
  const pending = new Map();
  const listeners = new Set();
  let nextId = 1;
  let buffered = Buffer.alloc(0);
  let closed = false;

  function failAll(error) {
    if (closed) return;
    closed = true;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      pending.delete(id);
    }
  }

  function dispatch(frame) {
    let message;
    try {
      message = JSON.parse(frame.toString('utf8'));
    } catch {
      failAll(new CdpRefusal('CDP_FRAME_INVALID', 'browser sent a malformed protocol frame'));
      return;
    }
    if (message === null || typeof message !== 'object') return;
    if (Number.isSafeInteger(message.id) && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new CdpRefusal('CDP_COMMAND_FAILED', `browser rejected ${entry.method}`));
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method === 'string') {
      for (const listener of listeners) listener(message);
    }
  }

  readable.on('data', (chunk) => {
    if (closed) return;
    buffered = Buffer.concat([buffered, chunk]);
    let end = buffered.indexOf(0);
    while (end !== -1) {
      const frame = buffered.subarray(0, end);
      buffered = buffered.subarray(end + 1);
      if (frame.length > frameLimitBytes) {
        failAll(new CdpRefusal('CDP_FRAME_TOO_LARGE', 'browser protocol frame exceeds the broker limit'));
        return;
      }
      dispatch(frame);
      if (closed) return;
      end = buffered.indexOf(0);
    }
    if (buffered.length > frameLimitBytes) {
      failAll(new CdpRefusal('CDP_FRAME_TOO_LARGE', 'browser protocol frame exceeds the broker limit'));
    }
  });
  readable.on('error', () => failAll(new CdpRefusal('CDP_PIPE_FAILED', 'browser protocol pipe failed')));
  readable.on('close', () => failAll(new CdpRefusal('CDP_PIPE_CLOSED', 'browser protocol pipe closed')));
  writable.on('error', () => failAll(new CdpRefusal('CDP_PIPE_FAILED', 'browser protocol pipe failed')));

  function send(method, params = {}, sessionId = undefined) {
    if (closed) return Promise.reject(new CdpRefusal('CDP_PIPE_CLOSED', 'browser protocol pipe is closed'));
    if (typeof method !== 'string' || !/^[A-Za-z]+\.[A-Za-z]+$/u.test(method)) {
      return Promise.reject(new CdpRefusal('CDP_METHOD_INVALID', 'browser method name is invalid'));
    }
    const id = nextId;
    nextId += 1;
    const message = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CdpRefusal('CDP_TIMEOUT', `browser did not answer ${method} in time`));
      }, requestTimeoutMs);
      timer.unref?.();
      pending.set(id, { method, resolve, reject, timer });
      writable.write(encodeCdpFrame(message), (error) => {
        if (error) failAll(new CdpRefusal('CDP_PIPE_FAILED', 'browser protocol pipe failed'));
      });
    });
  }

  function onEvent(listener) {
    if (typeof listener !== 'function') throw new CdpRefusal('CDP_LISTENER_INVALID', 'event listener must be a function');
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function close() {
    failAll(new CdpRefusal('CDP_PIPE_CLOSED', 'browser protocol pipe was closed by the broker'));
    listeners.clear();
  }

  return { send, onEvent, close, get closed() { return closed; } };
}
