'use strict';
/* ADE-09: the mirrored session reaches the person's phone and browser, end-to-end encrypted (AGT-17).
 * With `crew e2e on` and at least one granted viewer, the session hook seals what the session says and does:
 *   prompt (UserPromptSubmit), reply (Stop), tool and its input (PostToolUse), cut to 16000 characters each.
 * - Viewers: GET /api/e2e/grants with the device's pulse token; only grants this device's own Ed25519 key signed are
 *   kept, so Crew cannot add a viewer. Read again at most once a minute; a changed set (a revoke, a new pairing) makes a
 *   new random session key wrapped only for the viewers of that moment (X25519 + HKDF-SHA256 + AES-256-GCM, e2e.cjs).
 * - Envelopes: {session_ref: session.<8>, seq, key_id, nonce, ciphertext}, AAD "<ref>|<seq>", via any device agent.
 * - The session key lives in the session file (~/.mevvcrew/sessions, 0600) and goes with SessionEnd.
 * Nothing here ever sends plaintext. Any error: nothing is sent and the session goes on. */
const crypto = require('node:crypto');
const e2e = require('./e2e.cjs');

const REFRESH_MS = 60 * 1000;
const MAX_TEXT = 16000;
const cut = (v) => { const t = String(v === undefined || v === null ? '' : v); return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT - 1) + '…' : t; };

// The grants this device signed itself: [{viewer_id, x25519_pub}].
function ownGrants(keys, wsId, deviceId, grants) {
  const pub = crypto.createPublicKey(keys.ed25519);
  return (Array.isArray(grants) ? grants : []).filter((g) => {
    try { return crypto.verify(null, Buffer.from(e2e.grantMessage(wsId, deviceId, g.x25519_pub)), pub, Buffer.from(String(g.sig), 'base64url')); } catch { return false; }
  }).map((g) => ({ viewer_id: Number(g.viewer_id), x25519_pub: g.x25519_pub }));
}

/** ready(ctx, st, s, {api, now}) -> the session's key state {key, key_id, viewers, seq} or null (off, no viewer, error).
 *  api(method, path, json) is the session agent's; the grants are read with the pulse token. */
async function ready(ctx, st, s, { api, now = Date.now() }) {
  if (!st || st.e2e !== true || !st.device_id) return null;
  const cur = s.e2e || null;
  if (cur && now - (cur.checked_at || 0) < REFRESH_MS) return cur.key && cur.viewers.length ? cur : null;
  const rawKeys = await ctx.keychain.get(e2e.ACCOUNT).catch(() => null);
  if (!rawKeys) return null;
  let keys;
  try { keys = e2e.decode(rawKeys); } catch { return null; }
  const r = await e2e.api(ctx, st, 'GET', '/api/e2e/grants').catch(() => null);
  if (!r || r.status !== 200) { if (cur) cur.checked_at = now; return cur && cur.key && cur.viewers.length ? cur : null; }
  const ade11 = r.body && typeof r.body.ade11 === 'boolean' ? r.body.ade11 : ((ctx.env || {}).CREW_ADE11 !== '0');
  const good = ownGrants(keys, e2e.wsIdOf(st), st.device_id, r.body && r.body.grants);
  const ids = good.map((g) => g.viewer_id).sort((a, b) => a - b);
  const seq = cur ? Number(cur.seq) || 0 : 0;
  if (cur && cur.key && JSON.stringify(cur.viewers) === JSON.stringify(ids)) { cur.checked_at = now; cur.ade11 = ade11; return ids.length ? cur : null; }
  if (!ids.length) { s.e2e = { viewers: [], checked_at: now, seq, ade11 }; return null; }
  const key = crypto.randomBytes(32);
  const keyId = crypto.randomBytes(12).toString('base64url');
  const wrapped = good.map((g) => ({ viewer_id: g.viewer_id, ...e2e.wrapKey(key, g.x25519_pub, keyId) }));
  const k = await api('POST', '/api/e2e/keys', { key_id: keyId, wrapped });
  if (!k || k.status !== 200) return null;
  // Hex, so the session file never holds a token-shaped string (state.cjs refuses those).
  s.e2e = { key: key.toString('hex'), key_id: keyId, viewers: ids, checked_at: now, seq, ade11 };
  return s.e2e;
}

/** send(ctx, st, s, ref, item, {api, now}) -> true when an envelope went. item: {kind, text|tool|input, shape?, title?}. */
async function send(ctx, st, s, ref, item, opts) {
  const k = await ready(ctx, st, s, opts);
  if (!k) return false;
  const seq = (Number(k.seq) || 0) + 1;
  k.seq = seq;
  const body = { v: 1, at: new Date(opts.now || Date.now()).toISOString(), kind: item.kind };
  for (const f of ['text', 'tool', 'input', 'shape', 'title']) if (item[f] !== undefined && item[f] !== null && item[f] !== '') body[f] = cut(item[f]);
  const env = e2e.seal(Buffer.from(k.key, 'hex'), JSON.stringify(body), `${ref}|${seq}`);
  const r = await opts.api('POST', '/api/e2e/envelopes', { session_ref: ref, seq, key_id: k.key_id, ...env });
  return !!r && r.status === 200;
}

/** preparePermission(ctx, st, opts) -> fresh E2EE key state for one ADE-11 approval, or null when off / no viewers. */
async function preparePermission(ctx, st, opts) {
  const s = {};
  const k = await ready(ctx, st, s, opts);
  if (!k || !k.ade11) return null;
  return s;
}

/** sealPermission(ctx, st, prepared, approvalId, item, opts) -> true when perm.<approvalId> envelope was stored. */
async function sealPermission(ctx, st, prepared, approvalId, item, opts) {
  if (!prepared || !prepared.e2e) return false;
  const id = Number(approvalId);
  if (!Number.isInteger(id) || id <= 0) return false;
  return send(ctx, st, prepared, `perm.${id}`, { ...(item || {}), kind: 'permission' }, opts);
}

// What a tool call shows on the viewer: the command, the file and its new text, the patch, else the input as JSON.
function toolInput(input) {
  const ti = input && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (ti.command !== undefined) return String(ti.command);
  if (ti.file_path !== undefined) return [String(ti.file_path), ti.new_string !== undefined ? String(ti.new_string) : ti.content !== undefined ? String(ti.content) : ''].filter(Boolean).join('\n\n');
  try { return JSON.stringify(ti, null, 2); } catch { return ''; }
}

// The session's last answer on Stop: Codex sends it; Claude Code has it in its transcript.
function lastReply(input) {
  if (typeof input.last_assistant_message === 'string' && input.last_assistant_message) return input.last_assistant_message;
  if (typeof input.transcript_path === 'string' && input.transcript_path) {
    try {
      const turns = require('./handoff.cjs').readClaude(input.transcript_path).turns || [];
      for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === 'assistant' && turns[i].text) return turns[i].text;
    } catch { /* unreadable: nothing */ }
  }
  return '';
}

module.exports = { REFRESH_MS, MAX_TEXT, ownGrants, ready, send, preparePermission, sealPermission, toolInput, lastReply };
