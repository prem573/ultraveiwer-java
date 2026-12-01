import { PacketType } from './protocol.js';
import { generatePassword, randomHex, randomId, verifyHmac } from './crypto.js';

export const CONSENT_TIMEOUT_MS = 30000;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 60000;
// Drop screen frames while this many bytes are still queued in the WebSocket.
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

class RateLimiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.failures = new Map();
  }

  recent(key) {
    const now = Date.now();
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.failures.set(key, list);
    return list;
  }

  isAllowed(key) {
    return this.recent(key).length < this.max;
  }

  recordFailure(key) {
    this.recent(key).push(Date.now());
  }

  reset(key) {
    this.failures.delete(key);
  }
}

/**
 * Host side of a session, mirroring client-app HostAgent. Screen capture, input injection,
 * lock screen, clipboard and file system access are delegated to the native helper.
 */
export class HostAgent {
  constructor({ relayFactory, helper, consentHandler = async () => true, onChange = () => {}, onChat = () => {}, reconnectDelays = [2000, 5000, 10000, 30000] }) {
    this.relayFactory = relayFactory;
    this.helper = helper;
    this.consentHandler = consentHandler;
    this.onChange = onChange;
    this.onChat = onChat;
    this.reconnectDelays = reconnectDelays;

    this.relay = null;
    this.relayStatus = 'disconnected';
    this.relayError = null;
    this.hostId = null;
    this.preferredId = null;
    this.randomPassword = generatePassword(4);
    this.customPassword = '';
    this.requireConfirmation = false;
    this.allowRemoteControl = true;
    this.inSession = false;
    this.pendingPartnerId = null;
    this.activePartnerId = null;
    this.partnerVerified = false;
    this.pendingVerified = false;
    this.sessionStartedAt = null;
    this.viewOnly = false;
    this.nonce = null;
    this.chatLog = [];
    this.helperInfo = null;
    this.helperError = null;
    this.rateLimiter = new RateLimiter(MAX_FAILURES, FAILURE_WINDOW_MS);
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.stopped = true;
    this.droppedFrames = 0;

    helper.on('tiles', (batch) => this.forwardFrame(batch));
    helper.on('metadata', (meta) => this.inSession && this.relay?.send(PacketType.SCREEN_METADATA, meta));
    helper.on('clipboard', (data) => this.inSession && this.relay?.send(PacketType.CLIPBOARD_DATA, data));
    helper.on('disconnect', (err) => {
      this.helperError = err;
      this.helperInfo = null;
      if (this.inSession) this.endSession('Host helper stopped.', true);
      this.changed();
    });
  }

  snapshot() {
    return {
      hostId: this.hostId,
      password: this.randomPassword,
      hasCustomPassword: !!this.customPassword,
      requireConfirmation: this.requireConfirmation,
      allowRemoteControl: this.allowRemoteControl,
      relayStatus: this.relayStatus,
      relayError: this.relayError,
      relayUrl: this.relay?.url ?? null,
      inSession: this.inSession,
      activePartnerId: this.activePartnerId,
      partnerVerified: this.partnerVerified,
      pendingPartnerId: this.pendingPartnerId,
      sessionStartedAt: this.sessionStartedAt,
      viewOnly: this.viewOnly,
      chatLog: this.chatLog.slice(-200),
      helperInfo: this.helperInfo,
      helperError: this.helperError,
    };
  }

  changed() {
    this.onChange(this.snapshot());
  }

  configure({ preferredId, customPassword, requireConfirmation, allowRemoteControl } = {}) {
    if (preferredId !== undefined) this.preferredId = preferredId || null;
    if (customPassword !== undefined) this.customPassword = customPassword || '';
    if (requireConfirmation !== undefined) this.requireConfirmation = !!requireConfirmation;
    if (allowRemoteControl !== undefined) this.allowRemoteControl = !!allowRemoteControl;
    this.changed();
  }

  async checkHelper() {
    try {
      this.helperInfo = await this.helper.request('hello');
      this.helperError = this.helperInfo.captureAvailable ? null : this.helperInfo.captureError;
    } catch (e) {
      this.helperInfo = null;
      this.helperError = e.message;
    }
    this.changed();
    return this.helperInfo;
  }

  async start() {
    this.stopped = false;
    clearTimeout(this.reconnectTimer);
    if (this.relay) {
      this.relay.close();
      this.relay = null;
    }
    const relay = this.relayFactory();
    this.relay = relay;
    this.relayStatus = 'connecting';
    this.relayError = null;
    this.changed();

    relay.on(PacketType.REGISTER_HOST_RESP, (r) => this.onRegistered(r));
    relay.on(PacketType.CONNECT_PARTNER_REQ, (r) => this.onConnectRequest(r));
    relay.on(PacketType.AUTH_RESPONSE, (r) => this.onAuthResponse(r));
    relay.on(PacketType.SESSION_TERMINATE, (t) => this.endSession(t.reason || 'Viewer ended the session.', false));
    relay.on(PacketType.SESSION_REJECTED, () => this.inSession && this.endSession('Session rejected.', false));
    relay.on(PacketType.QUALITY_SETTINGS, (q) => this.inSession && this.helperCall('quality', { payload: q }));
    relay.on(PacketType.MOUSE_EVENT, (e) => this.inSession && !this.viewOnly && this.helper.notify('mouse', { payload: e }));
    relay.on(PacketType.KEYBOARD_EVENT, (e) => this.inSession && !this.viewOnly && this.helper.notify('key', { payload: e }));
    relay.on(PacketType.SYSTEM_ACTION, (a) => this.inSession && !this.viewOnly && this.helperCall('system', { payload: a }));
    relay.on(PacketType.CLIPBOARD_DATA, (c) => this.inSession && this.helperCall('setClipboard', { payload: c }));
    relay.on(PacketType.CHAT_MESSAGE, (m) => this.inSession && this.addChat(m, true));
    relay.on(PacketType.FILE_LIST_REQ, (r) => this.onFileListReq(r));
    relay.on(PacketType.FILE_CHUNK, (c) => this.onFileChunk(c));
    relay.on('close', () => this.onRelayClosed(relay));

    try {
      await relay.connect();
    } catch (e) {
      this.relayError = e.message;
      this.onRelayClosed(relay);
      return;
    }
    if (this.relay !== relay) return;
    this.reconnectAttempt = 0;
    relay.send(PacketType.REGISTER_HOST_REQ, { preferredId: this.hostId || this.preferredId || null });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    if (this.inSession) this.disconnectSession();
    this.relay?.close();
    this.relay = null;
    this.relayStatus = 'disconnected';
    this.changed();
  }

  onRelayClosed(relay) {
    if (relay !== this.relay) return;
    if (this.inSession) this.endSession('Connection to relay lost.', false);
    this.relayStatus = 'disconnected';
    this.changed();
    if (this.stopped) return;
    const delay = this.reconnectDelays[Math.min(this.reconnectAttempt++, this.reconnectDelays.length - 1)];
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.start(), delay);
  }

  onRegistered(resp) {
    if (resp.success) {
      this.hostId = resp.hostId;
      this.relayStatus = 'connected';
      this.relayError = null;
    } else {
      this.relayStatus = 'error';
      this.relayError = resp.message;
    }
    this.changed();
  }

  onConnectRequest(req) {
    if (this.inSession) {
      this.relay.send(PacketType.SESSION_REJECTED, { reason: 'Host is already in a session.' });
      return;
    }
    if (!this.allowRemoteControl) {
      this.relay.send(PacketType.SESSION_REJECTED, { reason: 'Remote control is disabled on this computer.' });
      return;
    }
    // The relay stamps viewerId; only IDs of registered connections are verified.
    this.pendingPartnerId = req.viewerId || null;
    this.pendingVerified = !!(req.viewerId && req.viewerIdVerified);
    this.nonce = randomHex(16);
    this.relay.send(PacketType.AUTH_CHALLENGE, { salt: 'salt_uv', nonce: this.nonce });
  }

  async onAuthResponse(resp) {
    if (this.inSession || !this.nonce) return;
    const partnerId = this.pendingPartnerId ?? 'unknown';
    const verified = this.pendingVerified;
    if (!this.rateLimiter.isAllowed(partnerId)) {
      this.reject('Too many failed attempts. Please wait 1 minute.');
      return;
    }
    const nonce = this.nonce;
    this.nonce = null;
    const validRandom = await verifyHmac(this.randomPassword, nonce, resp.hmacProof);
    const validCustom = !!this.customPassword && await verifyHmac(this.customPassword, nonce, resp.hmacProof);
    if (!validRandom && !validCustom) {
      this.rateLimiter.recordFailure(partnerId);
      this.reject('Wrong password.');
      return;
    }
    this.rateLimiter.reset(partnerId);

    if (this.requireConfirmation) {
      let allowed = false;
      try {
        allowed = await Promise.race([
          this.consentHandler(partnerId, verified),
          new Promise((resolve) => setTimeout(() => resolve(false), CONSENT_TIMEOUT_MS + 2000)),
        ]);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        this.reject('Host user rejected the remote control request.');
        return;
      }
    }
    await this.acceptSession(partnerId, verified);
  }

  reject(reason) {
    this.pendingPartnerId = null;
    this.relay?.send(PacketType.SESSION_REJECTED, { reason });
    this.changed();
  }

  async acceptSession(partnerId, verified = false) {
    let metadata;
    try {
      metadata = await this.helper.request('startSession', { monitor: 0, jpegQuality: 0.90, targetFps: 25, viewOnly: this.viewOnly });
    } catch (e) {
      this.helperError = e.message;
      this.reject(`Host cannot share its screen: ${e.message}`);
      return;
    }
    this.inSession = true;
    this.activePartnerId = partnerId;
    this.partnerVerified = verified;
    this.pendingPartnerId = null;
    this.sessionStartedAt = Date.now();
    this.chatLog = [];
    this.relay.send(PacketType.SESSION_ACCEPTED, { sessionId: randomId(), partnerId: this.hostId, viewOnly: this.viewOnly });
    this.relay.send(PacketType.SCREEN_METADATA, metadata);
    this.changed();
  }

  forwardFrame(batch) {
    if (!this.inSession || !this.relay) return;
    if (this.relay.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.droppedFrames++;
      // Ask for a full repaint once the socket drains so skipped tiles are not lost.
      if (!this.refreshPending) {
        this.refreshPending = true;
        setTimeout(() => {
          this.refreshPending = false;
          if (this.inSession) this.helperCall('refresh');
        }, 500);
      }
      return;
    }
    this.relay.send(PacketType.SCREEN_TILE_BATCH, batch);
  }

  helperCall(cmd, params) {
    return this.helper.request(cmd, params).catch((e) => {
      console.warn(`Helper ${cmd} failed: ${e.message}`);
      return null;
    });
  }

  async onFileListReq(req) {
    if (!this.inSession) return;
    const resp = await this.helperCall('listFiles', { path: req.path ?? null });
    this.relay?.send(PacketType.FILE_LIST_RESP, resp ?? { path: req.path ?? '', items: [] });
  }

  async onFileChunk(chunk) {
    if (!this.inSession) return;
    const result = await this.helperCall('fileChunk', { payload: chunk });
    const ack = result?.ack ?? { transferId: chunk.transferId, chunkIndex: chunk.chunkIndex, status: 'RETRY' };
    this.relay?.send(PacketType.FILE_ACK, ack);
  }

  addChat(msg, incoming) {
    this.chatLog.push({ ...msg, incoming });
    if (incoming) this.onChat(msg);
    this.changed();
  }

  sendChat(text) {
    const trimmed = (text ?? '').trim();
    if (!this.inSession || !trimmed) return;
    const msg = { senderId: this.hostId, senderName: 'Host', text: trimmed, timestamp: Date.now() };
    this.relay.send(PacketType.CHAT_MESSAGE, msg);
    this.addChat(msg, false);
  }

  setViewOnly(viewOnly) {
    this.viewOnly = !!viewOnly;
    this.helperCall('viewOnly', { value: this.viewOnly });
    this.changed();
  }

  regeneratePassword() {
    this.randomPassword = generatePassword(4);
    this.changed();
  }

  disconnectSession() {
    if (!this.inSession) return;
    this.relay?.send(PacketType.SESSION_TERMINATE, { reason: 'Host ended the session.' });
    this.endSession('Host ended the session.', false);
  }

  endSession(reason, notifyPeer) {
    if (!this.inSession) return;
    if (notifyPeer) this.relay?.send(PacketType.SESSION_TERMINATE, { reason });
    this.inSession = false;
    this.activePartnerId = null;
    this.sessionStartedAt = null;
    this.helperCall('stopSession');
    this.changed();
  }
}
