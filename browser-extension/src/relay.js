import { PacketType, decodePackets, encodePacket, packetTypeName, payloadJson } from './protocol.js';

/** WebSocket connection to the relay, speaking the UltraViewer packet protocol. */
export class RelayConnection {
  constructor({ host, port, path = '/relay', WebSocketImpl = globalThis.WebSocket, heartbeatMs = 20000 } = {}) {
    this.url = `ws://${host}:${port}${path}`;
    this.WebSocketImpl = WebSocketImpl;
    this.heartbeatMs = heartbeatMs;
    this.listeners = new Map();
    this.ws = null;
    this.heartbeatTimer = null;
  }

  get connected() {
    return this.ws?.readyState === 1;
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event)?.delete(fn);
  }

  emit(event, ...args) {
    for (const fn of this.listeners.get(event) ?? []) {
      try {
        fn(...args);
      } catch (e) {
        console.error(`Relay listener for ${event} failed`, e);
      }
    }
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new this.WebSocketImpl(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          reject(new Error(`Timed out connecting to ${this.url}`));
        }
      }, timeoutMs);

      ws.onopen = () => {
        clearTimeout(timer);
        settled = true;
        this.startHeartbeat();
        this.emit('open');
        resolve();
      };
      ws.onerror = () => {
        if (!settled) {
          clearTimeout(timer);
          settled = true;
          reject(new Error(`Cannot reach relay at ${this.url}`));
        }
        this.emit('error');
      };
      ws.onclose = (event) => {
        clearTimeout(timer);
        this.stopHeartbeat();
        if (this.ws === ws) this.ws = null;
        if (!settled) {
          settled = true;
          reject(new Error(`Relay closed the connection (${event.code})`));
        }
        this.emit('close', event);
      };
      ws.onmessage = (event) => {
        if (typeof event.data === 'string') return;
        let packets;
        try {
          packets = decodePackets(event.data);
        } catch (e) {
          console.warn('Dropping malformed packet', e);
          return;
        }
        for (const packet of packets) {
          let body;
          try {
            body = payloadJson(packet);
          } catch (e) {
            console.warn(`Bad JSON in ${packetTypeName(packet.type)}`, e);
            continue;
          }
          this.emit(packet.type, body, packet);
          this.emit('packet', packet.type, body);
        }
      };
    });
  }

  send(type, payload) {
    if (!this.connected) return false;
    this.ws.send(encodePacket(type, payload));
    return true;
  }

  /** Bytes queued in the socket; used for back-pressure on screen frames. */
  get bufferedAmount() {
    return this.ws?.bufferedAmount ?? 0;
  }

  startHeartbeat() {
    this.stopHeartbeat();
    if (this.heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => this.send(PacketType.HEARTBEAT_PING, { timestamp: Date.now() }), this.heartbeatMs);
    }
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  close() {
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= 1) ws.close(1000, 'closed');
  }
}
