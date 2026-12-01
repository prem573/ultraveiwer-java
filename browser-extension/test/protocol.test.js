import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PacketType, encodePacket, decodePacket, decodePackets, payloadJson, bytesToBase64, base64ToBytes, MAGIC } from '../src/protocol.js';
import { hmacSha256Base64, verifyHmac, generatePassword, formatId, normalizeId, sha256Hex } from '../src/crypto.js';
import { toAwtKeyCode } from '../src/keymap.js';

test('encodes the Java frame layout', () => {
  const buf = encodePacket(PacketType.CHAT_MESSAGE, { text: 'hi' });
  const view = new DataView(buf);
  const body = JSON.stringify({ text: 'hi' });
  assert.equal(view.getUint32(0), 20 + body.length);
  assert.equal(view.getUint16(4), MAGIC);
  assert.equal(view.getUint16(6), 0x0040);
  assert.equal(view.getUint32(20), body.length);
  const packet = decodePacket(buf);
  assert.equal(packet.type, PacketType.CHAT_MESSAGE);
  assert.deepEqual(payloadJson(packet), { text: 'hi' });
});

test('decodes several frames and rejects bad magic', () => {
  const a = new Uint8Array(encodePacket(PacketType.HEARTBEAT_PING, { timestamp: 1 }));
  const b = new Uint8Array(encodePacket(PacketType.HEARTBEAT_PONG));
  const both = new Uint8Array(a.length + b.length);
  both.set(a);
  both.set(b, a.length);
  assert.deepEqual(decodePackets(both).map((p) => p.type), [PacketType.HEARTBEAT_PING, PacketType.HEARTBEAT_PONG]);
  a[4] = 0;
  assert.throws(() => decodePacket(a), /magic/);
});

test('HMAC matches AuthCryptoHelper.calculateHmac', async () => {
  // Value produced by the Java AuthCryptoHelper for key "ab12" and message "00112233".
  assert.equal(await hmacSha256Base64('ab12', '00112233'), '/+3bnXdNIeZabKDyaBFefAj59C6FHvNzFO0lcvPHCJw=');
  assert.ok(await verifyHmac('ab12', '00112233', '/+3bnXdNIeZabKDyaBFefAj59C6FHvNzFO0lcvPHCJw='));
  assert.ok(!(await verifyHmac('ab13', '00112233', '/+3bnXdNIeZabKDyaBFefAj59C6FHvNzFO0lcvPHCJw=')));
  assert.ok(!(await verifyHmac('', '00112233', 'x')));
});

test('ids, passwords, base64, sha256 and key codes', async () => {
  assert.match(generatePassword(4), /^[2-9a-km-np-z]{4}$/);
  assert.equal(formatId('123456789'), '123 456 789');
  assert.equal(normalizeId('123 456 789'), '123456789');
  assert.deepEqual([...base64ToBytes(bytesToBase64(new Uint8Array([1, 2, 255])))], [1, 2, 255]);
  assert.equal(await sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(toAwtKeyCode('KeyA'), 65);
  assert.equal(toAwtKeyCode('Enter'), 10);
  assert.equal(toAwtKeyCode('F13'), 61440);
  assert.equal(toAwtKeyCode('Delete'), 127);
});
