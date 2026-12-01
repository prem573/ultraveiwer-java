export const HELPER_HOST_NAME = 'com.cleanroom.remotedesktop.helper';

/** Request/response + event wrapper around a native messaging port to the host helper. */
export class NativeHelper {
  constructor({ hostName = HELPER_HOST_NAME, connectNative = (name) => chrome.runtime.connectNative(name), timeoutMs = 15000 } = {}) {
    this.hostName = hostName;
    this.connectNative = connectNative;
    this.timeoutMs = timeoutMs;
    this.port = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.lastError = null;
  }

  get connected() {
    return this.port !== null;
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event)?.delete(fn);
  }

  emit(event, payload) {
    for (const fn of this.listeners.get(event) ?? []) {
      try {
        fn(payload);
      } catch (e) {
        console.error(`Helper listener for ${event} failed`, e);
      }
    }
  }

  connect() {
    if (this.port) return;
    const port = this.connectNative(this.hostName);
    this.port = port;
    port.onMessage.addListener((msg) => this.onMessage(msg));
    port.onDisconnect.addListener(() => {
      const err = globalThis.chrome?.runtime?.lastError?.message ?? 'Helper disconnected';
      this.lastError = err;
      if (this.port === port) this.port = null;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(err));
      }
      this.pending.clear();
      this.emit('disconnect', err);
    });
  }

  onMessage(msg) {
    if (msg?.type === 'response') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result ?? null);
      else entry.reject(new Error(msg.error || 'Helper command failed'));
      return;
    }
    if (msg?.type) this.emit(msg.type, msg.payload);
  }

  request(cmd, params = {}) {
    try {
      this.connect();
    } catch (e) {
      return Promise.reject(e);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Helper did not answer ${cmd}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.port.postMessage({ id, cmd, ...params });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  /** Fire-and-forget command (mouse/keyboard); the helper skips the reply. */
  notify(cmd, params = {}) {
    if (!this.port) return false;
    try {
      this.port.postMessage({ cmd, noReply: true, ...params });
      return true;
    } catch {
      return false;
    }
  }

  disconnect() {
    this.port?.disconnect();
    this.port = null;
  }
}
