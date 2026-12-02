'use strict';
/* End-to-end encryption, the device side (roadmap AGT-17). Session content leaves
 * this computer only as ciphertext Crew cannot open:
 * - keys: an X25519 key (agreement) and an Ed25519 key (signing). The private halves live in the OS keychain (one
 *   entry, account e2e-device); Crew gets the public halves. `crew e2e rotate` makes new ones: Crew then drops every
 *   grant and each viewer pairs again;
 * - pairing: `crew e2e pair` lists the owner's viewers that wait, each with the 6-digit safety code made from both
 *   public keys (the viewer shows the same code); a yes signs a grant for that viewer;
 * - envelopes: a random 32-byte session key encrypts content with AES-256-GCM; the session key is wrapped for each
 *   granted viewer with an ephemeral X25519 agreement + HKDF-SHA256 + AES-256-GCM. Node crypto only, no dependency.
 * Server switch CREW_E2E=1 (off: every call answers 404 and nothing changes here). */
const crypto = require('node:crypto');
const stateLib = require('./state.cjs');
const { request } = require('./http.cjs');

const ACCOUNT = 'e2e-device';
const PULSE = 'pulse';
const raw = (pub) => pub.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
const SPKI = { x25519: Buffer.from('302a300506032b656e032100', 'hex'), ed25519: Buffer.from('302a300506032b6570032100', 'hex') };
const publicKey = (kind, b64) => crypto.createPublicKey({ key: Buffer.concat([SPKI[kind], Buffer.from(b64, 'base64url')]), format: 'der', type: 'spki' });
const pkcs8 = (k) => k.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
const fromPkcs8 = (b64) => crypto.createPrivateKey({ key: Buffer.from(b64, 'base64url'), format: 'der', type: 'pkcs8' });

/** safetyCode(pubA, pubB) -> 6 digits; the same function as lib/e2e/keys.js on the server and the viewer's. */
function safetyCode(a, b) {
  const h = crypto.createHash('sha256').update([String(a), String(b)].sort().join('|')).digest();
  return String(h.readUInt32BE(0) % 1000000).padStart(6, '0');
}
const grantMessage = (ws, deviceId, viewerPub) => `crew-e2e-grant|${ws}|${deviceId}|${viewerPub}`;
// device.json keeps the Pano as {id, label} (crew connect); older states and tests keep the id alone.
const wsIdOf = (st) => (st && st.workspace && typeof st.workspace === 'object' ? String(st.workspace.id || '') : String((st && st.workspace) || ''));

function newKeys() {
  const x = crypto.generateKeyPairSync('x25519');
  const e = crypto.generateKeyPairSync('ed25519');
  return { x25519: x.privateKey, ed25519: e.privateKey, pubs: { x25519_pub: raw(x.publicKey), ed25519_pub: raw(e.publicKey) } };
}
const encode = (k) => `e2e1.${pkcs8(k.x25519)}.${pkcs8(k.ed25519)}`;
function decode(v) {
  const [, x, e] = String(v || '').split('.');
  const x25519 = fromPkcs8(x);
  const ed25519 = fromPkcs8(e);
  return { x25519, ed25519, pubs: { x25519_pub: raw(crypto.createPublicKey(x25519)), ed25519_pub: raw(crypto.createPublicKey(ed25519)) } };
}
/** deviceKeys(ctx, {rotate}) -> {x25519, ed25519, pubs, created}: from the keychain, made and stored when missing. */
async function deviceKeys(ctx, { rotate = false } = {}) {
  const have = rotate ? null : await ctx.keychain.get(ACCOUNT);
  if (have) return { ...decode(have), created: false };
  const k = newKeys();
  await ctx.keychain.set(ACCOUNT, encode(k));
  return { ...k, created: true };
}
const signGrant = (keys, ws, deviceId, viewerPub) => crypto.sign(null, Buffer.from(grantMessage(ws, deviceId, viewerPub)), keys.ed25519).toString('base64url');

/* --- envelopes --- */
/** seal(sessionKey, plaintext, aad) -> {nonce, ciphertext} (base64url; the GCM tag is the last 16 bytes of ciphertext). */
function seal(sessionKey, plaintext, aad = '') {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sessionKey, nonce);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(Buffer.from(String(plaintext), 'utf8')), c.final(), c.getAuthTag()]);
  return { nonce: nonce.toString('base64url'), ciphertext: ct.toString('base64url') };
}
/** open(sessionKey, {nonce, ciphertext}, aad) -> plaintext; throws on a wrong key or a changed byte. */
function open(sessionKey, { nonce, ciphertext }, aad = '') {
  const ct = Buffer.from(ciphertext, 'base64url');
  const d = crypto.createDecipheriv('aes-256-gcm', sessionKey, Buffer.from(nonce, 'base64url'));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(ct.subarray(ct.length - 16));
  return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString('utf8');
}
const wrapKeyOf = (shared, keyId) => Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from('crew-e2e-wrap|' + keyId), 32));
/** wrapKey(sessionKey, viewerPub, keyId) -> {epk, nonce, ct}: only that viewer's private key opens it. */
function wrapKey(sessionKey, viewerPub, keyId) {
  const eph = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicKey('x25519', viewerPub) });
  const s = seal(wrapKeyOf(shared, keyId), sessionKey.toString('base64url'), keyId);
  return { epk: raw(eph.publicKey), nonce: s.nonce, ct: s.ciphertext };
}
/** unwrapKey(wrapped, viewerPrivateKey, keyId) -> the session key (what the viewer does; here for tests and tools). */
function unwrapKey({ epk, nonce, ct }, viewerPrivate, keyId) {
  const shared = crypto.diffieHellman({ privateKey: viewerPrivate, publicKey: publicKey('x25519', epk) });
  return Buffer.from(open(wrapKeyOf(shared, keyId), { nonce, ciphertext: ct }, keyId), 'base64url');
}

/* --- crew e2e on | pair | rotate | status | off --- */
async function api(ctx, st, method, p, json) {
  const pulse = (st.agents || []).find((a) => a.tool === PULSE);
  const token = pulse ? await ctx.keychain.get(pulse.name) : null;
  if (!token) return { status: 0, body: {} };
  return request(st.url, method, p, { json, token });
}
async function upload(ctx, st, keys) {
  const r = await api(ctx, st, 'POST', '/api/e2e/device-keys', keys.pubs);
  if (r.status === 404) return 'off';
  return r.status === 200 ? 'ok' : `refused ${r.status}`;
}
async function command(ctx, sub) {
  const { m, out } = ctx;
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { out(m('not_connected')); return 1; }
  if (!['on', 'off', 'pair', 'rotate', 'status'].includes(sub)) { out(m('e2e_usage')); return 2; }
  if (sub === 'off') { st.e2e = false; stateLib.save(ctx.home, st); out(m('e2e_off')); return 0; }
  if (sub === 'status') {
    const v = await ctx.keychain.get(ACCOUNT);
    out(m(st.e2e === true ? 'e2e_status_on' : 'e2e_status_off'));
    if (v) out(`  x25519 ${decode(v).pubs.x25519_pub.slice(0, 12)}…`);
    return 0;
  }
  const keys = await deviceKeys(ctx, { rotate: sub === 'rotate' });
  const up = await upload(ctx, st, keys);
  if (up === 'off') { out(m('e2e_server_off')); return 1; }
  if (up !== 'ok') { out(m('e2e_failed', { reason: up })); return 1; }
  if (sub === 'on' || sub === 'rotate') { st.e2e = true; stateLib.save(ctx.home, st); out(m(sub === 'rotate' ? 'e2e_rotated' : 'e2e_on')); if (sub === 'on') return 0; }
  if (sub === 'rotate') return 0;
  const r = await api(ctx, st, 'GET', '/api/e2e/pending');
  const viewers = r.status === 200 ? r.body.viewers || [] : [];
  // Nobody waiting: say where the viewer is added (the page's own button text), then pair again.
  if (!viewers.length) { out(m('e2e_none_pending', { url: `${String(st.url).replace(/\/+$/, '')}/e2e` })); return 0; }
  let granted = 0;
  for (const v of viewers) {
    const code = safetyCode(keys.pubs.x25519_pub, v.x25519_pub);
    if (code !== v.safety_code) { out(m('e2e_code_mismatch', { label: v.label })); continue; }
    if (!(await ctx.ask(m('e2e_confirm', { label: v.label, code })))) continue;
    const g = await api(ctx, st, 'POST', '/api/e2e/grants', { viewer_id: v.id, sig: signGrant(keys, wsIdOf(st), st.device_id, v.x25519_pub) });
    if (g.status === 200) { granted++; out(m('e2e_paired', { label: v.label })); } else out(m('e2e_failed', { reason: `grant ${g.status}` }));
  }
  return granted || !viewers.length ? 0 : 1;
}

module.exports = { ACCOUNT, safetyCode, grantMessage, wsIdOf, newKeys, decode, deviceKeys, signGrant, seal, open, wrapKey, unwrapKey, command, publicKey, api };
