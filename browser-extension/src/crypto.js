// Mirrors shared-protocol AuthCryptoHelper / RandomPasswordGenerator.

const encoder = new TextEncoder();
const PASSWORD_CHARS = '23456789abcdefghijkmnpqrstuvwxyz';

function toBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** Base64(HMAC-SHA256(key, message)), identical to AuthCryptoHelper.calculateHmac. */
export async function hmacSha256Base64(key, message) {
  const keyBytes = encoder.encode(key ?? '');
  // Java rejects empty keys; use a fixed non-matching key so the proof simply fails.
  const material = keyBytes.length ? keyBytes : new Uint8Array([0]);
  const cryptoKey = await crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message ?? ''));
  return toBase64(new Uint8Array(sig));
}

export async function verifyHmac(key, message, expected) {
  if (!key || typeof expected !== 'string') return false;
  const actual = await hmacSha256Base64(key, message);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function randomInt(maxExclusive) {
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % maxExclusive;
}

export function generatePassword(length = 4) {
  let out = '';
  for (let i = 0; i < length; i++) out += PASSWORD_CHARS[randomInt(PASSWORD_CHARS.length)];
  return out;
}

export function randomHex(byteCount) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomId() {
  return crypto.randomUUID ? crypto.randomUUID() : randomHex(16);
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function normalizeId(id) {
  return String(id ?? '').replace(/\D/g, '');
}

/** Display label for a requesting viewer, flagging IDs the relay could not confirm. */
export function partnerLabel(id, verified) {
  if (!id || id === 'unknown') return 'an unidentified viewer';
  return verified ? formatId(id) : `${formatId(id)} (unverified)`;
}

/** "123456789" -> "123 456 789" */
export function formatId(id) {
  const digits = normalizeId(id);
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ').trim();
}
