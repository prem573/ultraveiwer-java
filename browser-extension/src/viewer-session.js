import { PacketType, bytesToBase64 } from './protocol.js';
import { hmacSha256Base64, normalizeId, randomId, sha256Hex } from './crypto.js';

export const FILE_CHUNK_SIZE = 64 * 1024;

export const QUALITY_PRESETS = Object.freeze({
  ultra: { mode: 'QUALITY', jpegQuality: 0.95, targetFps: 25, label: 'Ultra HD (95%)' },
  high: { mode: 'QUALITY', jpegQuality: 0.90, targetFps: 25, label: 'High Quality (90%)' },
  balanced: { mode: 'AUTO', jpegQuality: 0.75, targetFps: 25, label: 'Balanced (75%)' },
  speed: { mode: 'SPEED', jpegQuality: 0.50, targetFps: 30, label: 'Optimize Speed (50%)' },
});

/** Viewer side of a session, mirroring client-app ViewerSession. */
export class ViewerSession {
  constructor(relay) {
    this.relay = relay;
    this.listeners = new Map();
    this.partnerId = null;
    this.password = '';
    this.connected = false;
    this.viewOnly = false;
    this.metadata = null;
    this.quality = { ...QUALITY_PRESETS.high, selectedMonitor: 0 };
    this.ackWaiters = new Map();

    relay.on(PacketType.AUTH_CHALLENGE, (c) => this.onChallenge(c));
    relay.on(PacketType.SESSION_ACCEPTED, (a) => {
      this.connected = true;
      this.viewOnly = !!a.viewOnly;
      this.sendQuality(this.quality);
      this.emit('accepted', a);
    });
    relay.on(PacketType.SESSION_REJECTED, (r) => {
      this.connected = false;
      this.emit('rejected', r.reason || 'Connection rejected.');
    });
    relay.on(PacketType.SESSION_TERMINATE, (t) => this.onTerminated(t.reason || 'Session ended by host.'));
    relay.on(PacketType.SCREEN_METADATA, (m) => {
      this.metadata = m;
      this.quality.selectedMonitor = m.monitorIndex ?? 0;
      this.emit('metadata', m);
    });
    relay.on(PacketType.SCREEN_TILE_BATCH, (b) => this.emit('tiles', b));
    relay.on(PacketType.CLIPBOARD_DATA, (c) => this.emit('clipboard', c));
    relay.on(PacketType.CHAT_MESSAGE, (m) => this.emit('chat', m));
    relay.on(PacketType.FILE_LIST_RESP, (l) => this.emit('fileList', l));
    relay.on(PacketType.FILE_ACK, (ack) => {
      const key = `${ack.transferId}:${ack.chunkIndex}`;
      const waiter = this.ackWaiters.get(key);
      if (waiter) {
        this.ackWaiters.delete(key);
        waiter(ack);
      }
    });
    relay.on('close', () => {
      if (this.connected) this.onTerminated('Connection to relay lost.');
    });
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
  }

  emit(event, payload) {
    for (const fn of this.listeners.get(event) ?? []) fn(payload);
  }

  async connect(partnerId, password, viewerId = null) {
    this.partnerId = normalizeId(partnerId);
    this.password = (password ?? '').trim();
    if (!this.relay.connected) await this.relay.connect();
    this.relay.send(PacketType.CONNECT_PARTNER_REQ, { partnerId: this.partnerId, viewerId: viewerId ? normalizeId(viewerId) : null });
  }

  async onChallenge(challenge) {
    const hmacProof = await hmacSha256Base64(this.password, challenge.nonce);
    this.relay.send(PacketType.AUTH_RESPONSE, { partnerId: this.partnerId, nonce: challenge.nonce, hmacProof });
  }

  onTerminated(reason) {
    const was = this.connected;
    this.connected = false;
    for (const waiter of this.ackWaiters.values()) waiter({ status: 'CANCELLED' });
    this.ackWaiters.clear();
    if (was) this.emit('terminated', reason);
  }

  disconnect() {
    if (this.connected) {
      this.relay.send(PacketType.SESSION_TERMINATE, { reason: 'Viewer closed the session.' });
    }
    this.onTerminated('Viewer closed the session.');
    this.relay.close();
  }

  canControl() {
    return this.connected && !this.viewOnly;
  }

  sendMouse(event) {
    if (this.canControl()) this.relay.send(PacketType.MOUSE_EVENT, event);
  }

  sendKey(event) {
    if (this.canControl()) this.relay.send(PacketType.KEYBOARD_EVENT, event);
  }

  sendSystemAction(actionType) {
    if (this.canControl()) this.relay.send(PacketType.SYSTEM_ACTION, { actionType });
  }

  sendQuality(settings) {
    this.quality = { ...this.quality, ...settings };
    const { mode, jpegQuality, targetFps, selectedMonitor } = this.quality;
    if (this.connected) this.relay.send(PacketType.QUALITY_SETTINGS, { mode, jpegQuality, targetFps, selectedMonitor });
  }

  selectMonitor(index) {
    this.sendQuality({ selectedMonitor: index });
  }

  sendClipboard(text) {
    if (this.connected && text) this.relay.send(PacketType.CLIPBOARD_DATA, { text, timestamp: Date.now() });
  }

  sendChat(text) {
    const trimmed = (text ?? '').trim();
    if (!this.connected || !trimmed) return null;
    const msg = { senderId: 'viewer', senderName: 'Viewer', text: trimmed, timestamp: Date.now() };
    this.relay.send(PacketType.CHAT_MESSAGE, msg);
    return msg;
  }

  requestFileList(path) {
    if (this.connected) this.relay.send(PacketType.FILE_LIST_REQ, { path: path || null });
  }

  waitForAck(transferId, chunkIndex, timeoutMs) {
    return new Promise((resolve) => {
      const key = `${transferId}:${chunkIndex}`;
      const timer = setTimeout(() => {
        this.ackWaiters.delete(key);
        resolve({ status: 'TIMEOUT' });
      }, timeoutMs);
      this.ackWaiters.set(key, (ack) => {
        clearTimeout(timer);
        resolve(ack);
      });
    });
  }

  /** Uploads a Blob/File to a directory on the host, one acknowledged 64 KB chunk at a time. */
  async sendFile(file, targetPath, onProgress = () => {}, { ackTimeoutMs = 20000, maxRetries = 3 } = {}) {
    if (!this.connected) throw new Error('Not connected');
    const transferId = randomId();
    const totalChunks = Math.max(1, Math.ceil(file.size / FILE_CHUNK_SIZE));
    for (let index = 0; index < totalChunks; index++) {
      const slice = file.slice(index * FILE_CHUNK_SIZE, (index + 1) * FILE_CHUNK_SIZE);
      const data = new Uint8Array(await slice.arrayBuffer());
      const chunk = {
        transferId, targetPath, chunkIndex: index, totalChunks,
        data: bytesToBase64(data), sha256: await sha256Hex(data), fileName: file.name,
      };
      let attempt = 0;
      for (;;) {
        const ackPromise = this.waitForAck(transferId, index, ackTimeoutMs);
        this.relay.send(PacketType.FILE_CHUNK, chunk);
        const ack = await ackPromise;
        if (ack.status === 'OK') break;
        if (ack.status === 'CANCELLED' || ++attempt > maxRetries) {
          throw new Error(`Transfer of ${file.name} failed at chunk ${index + 1}/${totalChunks} (${ack.status})`);
        }
      }
      onProgress((index + 1) / totalChunks);
    }
    return transferId;
  }
}
