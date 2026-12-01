// Wire format shared with the Java client/relay (see shared-protocol PacketEncoder/PacketDecoder):
// [frameLength u32][magic u16][type u16][sequence u32][timestamp i64][payloadLength u32][payload]
// Each WebSocket binary message carries one such frame. Payloads are Jackson-compatible JSON.

export const MAGIC = 0x5556;
export const HEADER_SIZE = 20;
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

export const PacketType = Object.freeze({
  REGISTER_HOST_REQ: 0x0001,
  REGISTER_HOST_RESP: 0x0002,
  CONNECT_PARTNER_REQ: 0x0003,
  AUTH_CHALLENGE: 0x0004,
  AUTH_RESPONSE: 0x0005,
  CONSENT_PROMPT: 0x0006,
  SESSION_ACCEPTED: 0x0007,
  SESSION_REJECTED: 0x0008,
  SESSION_TERMINATE: 0x0009,
  SCREEN_METADATA: 0x0010,
  SCREEN_TILE_BATCH: 0x0011,
  QUALITY_SETTINGS: 0x0012,
  MOUSE_EVENT: 0x0020,
  KEYBOARD_EVENT: 0x0021,
  SYSTEM_ACTION: 0x0022,
  CLIPBOARD_DATA: 0x0030,
  CHAT_MESSAGE: 0x0040,
  FILE_LIST_REQ: 0x0050,
  FILE_LIST_RESP: 0x0051,
  FILE_CHUNK: 0x0052,
  FILE_ACK: 0x0053,
  HEARTBEAT_PING: 0x0090,
  HEARTBEAT_PONG: 0x0091,
});

const TYPE_NAMES = new Map(Object.entries(PacketType).map(([name, code]) => [code, name]));

export function packetTypeName(code) {
  return TYPE_NAMES.get(code) ?? `UNKNOWN_${code}`;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let sequence = 0;

export function encodePacket(type, payload) {
  if (!TYPE_NAMES.has(type)) throw new Error(`Unknown packet type ${type}`);
  let body;
  if (payload === undefined || payload === null) body = new Uint8Array(0);
  else if (payload instanceof Uint8Array) body = payload;
  else body = encoder.encode(JSON.stringify(payload));

  const buffer = new ArrayBuffer(4 + HEADER_SIZE + body.length);
  const view = new DataView(buffer);
  view.setUint32(0, HEADER_SIZE + body.length);
  view.setUint16(4, MAGIC);
  view.setUint16(6, type);
  view.setUint32(8, sequence);
  sequence = (sequence + 1) >>> 0;
  view.setBigInt64(12, BigInt(Date.now()));
  view.setUint32(20, body.length);
  new Uint8Array(buffer, 4 + HEADER_SIZE).set(body);
  return buffer;
}

/** Decodes every complete frame in the buffer. */
export function decodePackets(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packets = [];
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const frameLength = view.getUint32(offset);
    if (frameLength < HEADER_SIZE || frameLength > MAX_FRAME_BYTES) throw new Error(`Invalid frame length ${frameLength}`);
    if (offset + 4 + frameLength > bytes.length) throw new Error('Truncated frame');
    const h = offset + 4;
    const magic = view.getUint16(h);
    if (magic !== MAGIC) throw new Error(`Invalid magic 0x${magic.toString(16)}`);
    const type = view.getUint16(h + 2);
    const payloadLength = view.getUint32(h + 16);
    if (payloadLength !== frameLength - HEADER_SIZE) throw new Error('Payload length mismatch');
    packets.push({
      type,
      sequenceId: view.getUint32(h + 4),
      timestamp: Number(view.getBigInt64(h + 8)),
      payload: bytes.subarray(h + HEADER_SIZE, h + HEADER_SIZE + payloadLength),
    });
    offset += 4 + frameLength;
  }
  return packets;
}

export function decodePacket(data) {
  const [packet] = decodePackets(data);
  if (!packet) throw new Error('No packet in buffer');
  return packet;
}

export function payloadJson(packet) {
  if (!packet.payload || packet.payload.length === 0) return {};
  return JSON.parse(decoder.decode(packet.payload));
}

export function bytesToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const binary = atob(base64 ?? '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
