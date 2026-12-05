// Encryption that runs on each person's device. The server only ever sees
// what comes out of these functions, never the keys.
//
// Each care circle has one random 256-bit key. Care data is encrypted with
// AES-GCM before upload. Invite links carry the key wrapped with a secret
// that sits after the # in the link, which browsers never send to a server.

const enc = new TextEncoder(), dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;

export const toB64 = bytes => {
  let s = ''; const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const fromB64 = s => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
};
const rand = n => globalThis.crypto.getRandomValues(new Uint8Array(n));

// ---- circle keys ----
export const newCircleKey = () => subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
export const exportKey = async key => toB64(await subtle.exportKey('raw', key));
export const importKey = b64 => subtle.importKey('raw', fromB64(b64), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);

// The circle id is bound into every ciphertext, so one circle's data can't be
// swapped into another circle by the server.
export async function encryptJSON(key, data, circleId = '') {
  const iv = rand(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('cc1:' + circleId) }, key, enc.encode(JSON.stringify(data)));
  return { iv: toB64(iv), ciphertext: toB64(ct) };
}
export async function decryptJSON(key, { iv, ciphertext }, circleId = '') {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv), additionalData: enc.encode('cc1:' + circleId) }, key, fromB64(ciphertext));
  return JSON.parse(dec.decode(pt));
}

// Files (document vault): bound to the circle and the document id so a blob can't be swapped for another.
export async function encryptBytes(key, bytes, circleId, docId) {
  const iv = rand(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('cc1doc:' + circleId + ':' + docId) }, key, bytes);
  return { iv: toB64(iv), ciphertext: toB64(ct) };
}
export async function decryptBytes(key, { iv, ciphertext }, circleId, docId) {
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv), additionalData: enc.encode('cc1doc:' + circleId + ':' + docId) }, key, fromB64(ciphertext)));
}

// ---- invites ----
async function inviteWrapKey(secret) {
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('porchlight invite v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
// Returns what to send the server (wrappedKey, wrapIv) and the secret for the link.
export async function makeInvite(circleKey) {
  const secret = rand(32), iv = rand(12);
  const wrapped = await subtle.encrypt({ name: 'AES-GCM', iv }, await inviteWrapKey(secret), await subtle.exportKey('raw', circleKey));
  return { secret: toB64(secret), wrappedKey: toB64(wrapped), wrapIv: toB64(iv) };
}
export async function openInvite(secretB64, wrappedKey, wrapIv) {
  const raw = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(wrapIv) }, await inviteWrapKey(fromB64(secretB64)), fromB64(wrappedKey));
  return subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}
export const inviteLink = (origin, inviteId, secret) => `${origin}/join#${inviteId}.${secret}`;
export function parseInviteLink(link) {
  const frag = String(link).split('#')[1] || '';
  const [inviteId, secret] = frag.split('.');
  if (!inviteId || !secret) throw new Error('That invite link looks incomplete');
  return { inviteId, secret };
}

// ---- recovery code ----
// The circle key written out for people to keep somewhere safe, e.g.
// "K7QM-2XTA-...". Letters that look alike (I, L, O, U) are left out.
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export async function recoveryCode(key) {
  const raw = new Uint8Array(await subtle.exportKey('raw', key));
  const check = new Uint8Array(await subtle.digest('SHA-256', raw))[0];
  const bytes = [...raw, check];
  let bits = 0, val = 0, out = '';
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += ALPHA[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits) out += ALPHA[(val << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}
export async function keyFromRecoveryCode(code) {
  const clean = code.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  let bits = 0, val = 0; const bytes = [];
  for (const ch of clean) {
    const v = ALPHA.indexOf(ch); if (v < 0) throw new Error('That recovery code has a typo');
    val = (val << 5) | v; bits += 5;
    if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  if (bytes.length < 33) throw new Error('That recovery code is too short');
  const raw = new Uint8Array(bytes.slice(0, 32));
  const check = new Uint8Array(await subtle.digest('SHA-256', raw))[0];
  if (check !== bytes[32]) throw new Error('That recovery code has a typo');
  return subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

// ---- keeping keys on this device (browser only) ----
// Keys are stored in IndexedDB on this device. A new device gets the key from
// a fresh invite link or the recovery code.
function idb() {
  return new Promise((ok, fail) => {
    const r = indexedDB.open('porchlight-keys', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error);
  });
}
async function tx(mode, fn) {
  const db = await idb();
  return new Promise((ok, fail) => {
    const t = db.transaction('keys', mode), req = fn(t.objectStore('keys'));
    t.oncomplete = () => ok(req?.result); t.onerror = () => fail(t.error);
  });
}
export const keyStore = {
  get: circleId => tx('readonly', s => s.get(circleId)),
  put: (circleId, key) => tx('readwrite', s => s.put(key, circleId)),
  remove: circleId => tx('readwrite', s => s.delete(circleId)),
};
