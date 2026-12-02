'use strict';
/* minisign (https://jedisct1.github.io/minisign/) with Node crypto only (spec 5.22: skill packs are signed with
 * Ed25519 in minisign's format, so Node can verify them without a dependency).
 *   public key: "untrusted comment: …" then base64("Ed" | key id (8) | public key (32))
 *   signature:  "untrusted comment: …" then base64(alg (2) | key id (8) | signature (64)),
 *               "trusted comment: <text>" then base64(global signature (64))
 * alg "Ed" signs the message itself, "ED" (minisign's default since 0.10) signs BLAKE2b-512(message). The global
 * signature signs signature || trusted comment, so the comment cannot be changed. The server and the CLI share this
 * file; sign() and generateKeyPair() exist for tests and local tooling, the real publisher key is never here. */
const crypto = require('node:crypto');

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_SIG_TEXT = 4096;

const b64 = (s) => {
  const t = String(s || '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return null;
  return Buffer.from(t, 'base64');
};
const keyObject = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
const hexId = (id) => Buffer.from(id).reverse().toString('hex').toUpperCase();

// Text of a minisign public key file (or just its base64 line) -> {keyId, keyIdHex, raw, key}. Throws on garbage.
function parsePublicKey(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => !l.startsWith('untrusted comment:'));
  const bin = line ? b64(line) : null;
  if (!bin || bin.length !== 42 || bin.subarray(0, 2).toString('latin1') !== 'Ed') throw new Error('not a minisign public key');
  const keyId = bin.subarray(2, 10);
  const raw = bin.subarray(10, 42);
  return { keyId, keyIdHex: hexId(keyId), raw, key: keyObject(raw), line };
}

function parseSignature(text) {
  const s = String(text || '');
  if (!s || s.length > MAX_SIG_TEXT) return null;
  const lines = s.split(/\r?\n/);
  if (lines.length < 4 || !lines[0].startsWith('untrusted comment:') || !lines[2].startsWith('trusted comment: ')) return null;
  const sig = b64(lines[1]);
  const global = b64(lines[3]);
  if (!sig || sig.length !== 74 || !global || global.length !== 64) return null;
  const alg = sig.subarray(0, 2).toString('latin1');
  if (alg !== 'Ed' && alg !== 'ED') return null;
  return { alg, keyId: sig.subarray(2, 10), signature: sig.subarray(10, 74), trusted: lines[2].slice('trusted comment: '.length), global };
}

// -> {ok: true, keyIdHex, trusted, prehashed} or {ok: false, reason}. keys: parsePublicKey() results. Never throws.
function verify(data, sigText, keys = []) {
  try {
    const p = parseSignature(sigText);
    if (!p) return { ok: false, reason: 'bad_format' };
    const k = (keys || []).find((x) => x && x.keyId && Buffer.compare(Buffer.from(x.keyId), p.keyId) === 0);
    if (!k) return { ok: false, reason: 'unknown_key' };
    const msg = p.alg === 'ED' ? crypto.createHash('blake2b512').update(data).digest() : Buffer.from(data);
    if (!crypto.verify(null, msg, k.key, p.signature)) return { ok: false, reason: 'bad_signature' };
    if (!crypto.verify(null, Buffer.concat([p.signature, Buffer.from(p.trusted, 'utf8')]), k.key, p.global)) return { ok: false, reason: 'bad_global_signature' };
    return { ok: true, keyIdHex: k.keyIdHex, trusted: p.trusted, prehashed: p.alg === 'ED' };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

/* --- tests and local tooling only --- */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  const keyId = crypto.randomBytes(8);
  const line = Buffer.concat([Buffer.from('Ed', 'latin1'), keyId, raw]).toString('base64');
  return { keyId, privateKey, publicKeyText: `untrusted comment: minisign public key ${hexId(keyId)}\n${line}\n` };
}
function sign(data, { keyId, privateKey }, { trusted = `timestamp:${Math.floor(Date.now() / 1000)}`, prehash = true } = {}) {
  const msg = prehash ? crypto.createHash('blake2b512').update(data).digest() : Buffer.from(data);
  const signature = crypto.sign(null, msg, privateKey);
  const global = crypto.sign(null, Buffer.concat([signature, Buffer.from(trusted, 'utf8')]), privateKey);
  const line = Buffer.concat([Buffer.from(prehash ? 'ED' : 'Ed', 'latin1'), keyId, signature]).toString('base64');
  return `untrusted comment: signature from minisign secret key\n${line}\ntrusted comment: ${trusted}\n${global.toString('base64')}\n`;
}

module.exports = { parsePublicKey, parseSignature, verify, generateKeyPair, sign };
