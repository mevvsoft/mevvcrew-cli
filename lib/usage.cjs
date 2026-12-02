'use strict';
/* Usage windows per provider and account (roadmap ADE-01). The CLIs already know how full their
 * subscription windows are; Crew reads what they write on this computer and never asks a provider:
 * - Claude Code gives its status line command `rate_limits.five_hour` and `rate_limits.seven_day` on stdin
 *   (used_percentage, resets_at; measured in 2.1.328). `crew usage on` wraps the connected Claude profile's
 *   statusLine with `crew usage-statusline <account>`: the wrapper keeps the numbers in ~/.mevvcrew/usage/ and prints
 *   the user's own status line from the same stdin (or a short one when there was none). `crew usage off` and
 *   `crew disconnect` put the old statusLine back exactly.
 * - Codex writes `rate_limits.primary|secondary` (used_percent, window_minutes, resets_at) into its session log
 *   (<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl; measured in 0.155). Only the tail of the newest files is read.
 * - Kimi Code, Mistral Vibe, Gemini CLI and Z.ai (GLM) keep it only behind their API: `crew usage on` hooks the CLIs
 *   connected through Crew, and Claude Code's status line wrapper covers Z.ai and Kimi behind Claude Code
 *   (lib/usage-providers.cjs). They write the same cache files.
 * The account is the local profile's folder name (default for ~/.claude, ~/.codex, ~/.gemini, ~/.kimi-code, ~/.vibe),
 * never an e-mail or an id. With the device's switch on (device.json usage, or CREW_PULSE_USAGE=1) the pulse sends the
 * lines: client, account, window, used_pct, resets_at, at. Nothing else. */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const files = require('./files.cjs');
const stateLib = require('./state.cjs');

const MARK = ' usage-statusline ';
const MAX_LINES = 16;
const KEEP_S = 8 * 24 * 3600;
const MAX_FILES = 20;
const TAIL_BYTES = 512 * 1024;
const ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WINDOW_RE = /^[a-z0-9_]{1,16}$/;
const DEFAULT_DIRS = new Set(['claude', 'codex', 'gemini', 'kimi-code', 'vibe']);
// Clients whose numbers come from the cache files (Claude's status line wrapper and the provider hooks).
const CACHED = ['claude', 'kimi', 'mistral', 'gemini', 'zai'];
// What a device reads after crew CLI 0.1.18, by client id: the landing lists exactly these (test/usage-windows.test.cjs).
const READS = { claude: 'Claude Code', codex: 'Codex', kimi: 'Kimi Code', gemini: 'Gemini CLI', zai: 'Z.ai (GLM)', mistral: 'Mistral Vibe' };

const enabled = (state, env = process.env) => env.CREW_PULSE_USAGE === '1' || !!(state && state.usage === true);
const nowS = () => Math.floor(Date.now() / 1000);
const pct = (n) => Math.round(Math.min(1000, Math.max(0, Number(n))) * 100) / 100;

/** accountOf(dir) -> the local profile's name: default for ~/.claude, ~/.codex or none, else the folder name. */
function accountOf(dir) {
  const base = path.basename(String(dir || '')).toLowerCase().replace(/^\.+/, '');
  if (!base || DEFAULT_DIRS.has(base)) return 'default';
  const slug = base.replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 32);
  return ACCOUNT_RE.test(slug) && !base.includes('@') ? slug : 'default';
}

/** parseStatusInput(text) -> [{window, used_pct, resets_at?}] from Claude Code's status line JSON, [] otherwise. */
function parseStatusInput(text) {
  let doc;
  try { doc = JSON.parse(String(text)); } catch { return []; }
  const rl = doc && typeof doc === 'object' ? doc.rate_limits : null;
  if (!rl || typeof rl !== 'object') return [];
  const out = [];
  for (const [key, window] of [['five_hour', '5h'], ['seven_day', '7d']]) {
    const w = rl[key];
    if (!w || typeof w.used_percentage !== 'number' || !Number.isFinite(w.used_percentage)) continue;
    out.push({ window, used_pct: pct(w.used_percentage), ...(Number.isInteger(w.resets_at) && w.resets_at > 0 ? { resets_at: w.resets_at } : {}) });
  }
  return out;
}

/* --- the cache of the status line wrapper: numbers only, 0600 --- */
const cacheDir = (home) => path.join(home, '.mevvcrew', 'usage');
function writeCache(home, client, account, windows, at = nowS()) {
  if (!ACCOUNT_RE.test(account) || !windows.length) return false;
  fs.mkdirSync(cacheDir(home), { recursive: true, mode: 0o700 });
  const file = path.join(cacheDir(home), `${client}-${account}.json`);
  const clean = windows.filter((w) => WINDOW_RE.test(w.window)).map((w) => ({ window: w.window, used_pct: pct(w.used_pct), ...(w.resets_at ? { resets_at: w.resets_at } : {}) }));
  fs.writeFileSync(file, JSON.stringify({ client, account, at, windows: clean }) + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return true;
}
function readCache(home, now = nowS()) {
  let names;
  try { names = fs.readdirSync(cacheDir(home)).filter((n) => /^[a-z]+-[a-z0-9][a-z0-9_-]{0,31}\.json$/.test(n) && CACHED.includes(n.split('-')[0])); } catch { return []; }
  const out = [];
  for (const n of names.sort()) {
    let c;
    try { c = JSON.parse(fs.readFileSync(path.join(cacheDir(home), n), 'utf8')); } catch { continue; }
    if (!c || c.client !== n.split('-')[0] || !ACCOUNT_RE.test(String(c.account)) || !Number.isInteger(c.at) || now - c.at > KEEP_S) continue;
    for (const w of Array.isArray(c.windows) ? c.windows : []) {
      if (!WINDOW_RE.test(String(w.window)) || typeof w.used_pct !== 'number') continue;
      out.push({ client: c.client, account: c.account, window: w.window, used_pct: pct(w.used_pct), ...(Number.isInteger(w.resets_at) ? { resets_at: w.resets_at } : {}), at: c.at });
    }
  }
  return out;
}

/* --- Codex: the last rate_limits of the newest session logs --- */
const windowOf = (minutes) => (minutes === 300 ? '5h' : minutes === 10080 ? '7d' : `${minutes}m`);
function newestLogs(dir, now) {
  const root = path.join(dir, 'sessions');
  const list = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
  const found = [];
  for (const y of list(root).filter((x) => /^\d{4}$/.test(x))) {
    for (const m of list(path.join(root, y)).filter((x) => /^\d{2}$/.test(x))) {
      for (const d of list(path.join(root, y, m)).filter((x) => /^\d{2}$/.test(x))) {
        for (const f of list(path.join(root, y, m, d)).filter((x) => /^rollout-.*\.jsonl$/.test(x))) {
          const file = path.join(root, y, m, d, f);
          let st;
          try { st = fs.statSync(file); } catch { continue; }
          if (now - st.mtimeMs / 1000 <= KEEP_S) found.push({ file, mtime: st.mtimeMs / 1000, size: st.size });
        }
      }
      if (found.length >= MAX_FILES * 3) break;
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_FILES);
}
function tail(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const n = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}
/** codexLines({dir, account, now}) -> the windows of the newest Codex session that has them, [] when none. */
function codexLines({ dir, account = 'default', now = nowS() }) {
  for (const log of newestLogs(dir, now)) {
    let text;
    try { text = tail(log.file, log.size); } catch { continue; }
    const rows = text.split('\n').reverse();
    for (const row of rows) {
      if (!row.includes('"rate_limits"')) continue;
      let o;
      try { o = JSON.parse(row); } catch { continue; }
      const p = o && o.payload;
      const rl = p && p.type === 'token_count' ? p.rate_limits : null;
      if (!rl || (!rl.primary && !rl.secondary)) continue;
      const parsed = Date.parse(o.timestamp);
      const at = Number.isFinite(parsed) ? Math.floor(parsed / 1000) : Math.floor(log.mtime);
      if (now - at > KEEP_S) return [];
      const out = [];
      for (const w of [rl.primary, rl.secondary]) {
        if (!w || typeof w.used_percent !== 'number' || !Number.isInteger(w.window_minutes) || w.window_minutes <= 0) continue;
        const resets = Number.isInteger(w.resets_at) ? w.resets_at : Number.isFinite(w.resets_in_seconds) ? at + Math.round(w.resets_in_seconds) : null;
        out.push({ client: 'codex', account, window: windowOf(w.window_minutes), used_pct: pct(w.used_percent), ...(resets ? { resets_at: resets } : {}), at });
      }
      if (out.length) return out;
    }
  }
  return [];
}

/** readUsage({home, env, now}) -> every line to send, at most 16. */
function readUsage({ home, env = process.env, now = nowS() }) {
  const codexDir = env.CODEX_HOME || path.join(home, '.codex');
  return [...readCache(home, now), ...codexLines({ dir: codexDir, account: accountOf(codexDir), now })].slice(0, MAX_LINES);
}

/* --- the Claude profile's statusLine --- */
const ours = (sl) => !!sl && typeof sl === 'object' && typeof sl.command === 'string' && sl.command.includes(MARK);
function wrapStatusLine(file, command, account) {
  const existed = files.readText(file) !== null;
  let doc;
  try { doc = files.readJson(file); } catch { return { error: 'settings.json is not valid JSON' }; }
  const prev = doc.statusLine && !ours(doc.statusLine) ? doc.statusLine : null;
  doc.statusLine = { type: 'command', command, ...(prev && prev.padding !== undefined ? { padding: prev.padding } : {}) };
  files.writeText(file, JSON.stringify(doc, null, 2) + '\n');
  return { record: { kind: 'claude-statusline', file, account, created: !existed, prev } };
}
/** restoreStatusLine(record) -> true when the user's statusLine is back (or ours is gone). */
function restoreStatusLine(rec) {
  if (!rec || files.readText(rec.file) === null) return false;
  let doc;
  try { doc = files.readJson(rec.file); } catch { return false; }
  if (!ours(doc.statusLine)) return false;
  if (rec.prev) doc.statusLine = rec.prev; else delete doc.statusLine;
  if (rec.created && !Object.keys(doc).length) { fs.unlinkSync(rec.file); return true; }
  files.writeText(rec.file, JSON.stringify(doc, null, 2) + '\n');
  return true;
}

/** statusline(ctx, account, stdinText) -> what Claude Code shows: the user's own line, else a short one. */
function statusline(ctx, account, stdinText, { now = nowS() } = {}) {
  if (!ACCOUNT_RE.test(String(account))) return '';
  const windows = parseStatusInput(stdinText);
  try { if (windows.length) writeCache(ctx.home, 'claude', account, windows, now); } catch { /* the line still shows */ }
  // Z.ai or Kimi behind Claude Code: a reading in the background, at most every 10 minutes (lib/usage-providers.cjs).
  try { require('./usage-providers.cjs').kickFromClaude(ctx, account, { now }); } catch { /* the line still shows */ }
  const st = stateLib.load(ctx.home);
  const rec = st && (st.writes || []).find((w) => w.kind === 'claude-statusline' && w.account === account);
  const own = rec && rec.prev && rec.prev.type === 'command' && typeof rec.prev.command === 'string' ? rec.prev.command : null;
  if (own) {
    const r = spawnSync(own, { shell: true, input: String(stdinText), encoding: 'utf8', timeout: 5000, env: ctx.env, windowsHide: true });
    return String(r.stdout || '').replace(/\n$/, '');
  }
  return windows.map((w) => `${w.window} %${Math.round(w.used_pct)}`).join(' · ');
}

/** crew usage on | off | status */
async function command(ctx, sub) {
  const { m, out } = ctx;
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { out(m('not_connected')); return 1; }
  if (!['on', 'off', 'status'].includes(sub)) { out(m('usage_usage')); return 2; }
  const providers = require('./usage-providers.cjs');
  if (sub === 'status') {
    out(m(enabled(st, ctx.env) ? 'usage_status_on' : 'usage_status_off'));
    for (const l of readUsage({ home: ctx.home, env: ctx.env })) out(`  ${l.client} ${l.account} ${l.window} %${Math.round(l.used_pct)}`);
    for (const w of (st.writes || []).filter((x) => providers.KINDS.includes(x.kind))) out(m('usage_hook_status', { client: providers.NAMES[w.client], file: w.file }));
    for (const s of providers.states(ctx.home)) if (s.status !== 'ok' && s.status !== 'pending') out(`  ${s.client} ${s.account}: ${m('usage_state_' + s.status, { code: s.code || '-' })}`);
    return 0;
  }
  st.writes = (st.writes || []).filter((w) => {
    if (w.kind === 'claude-statusline') { restoreStatusLine(w); return false; }
    if (providers.KINDS.includes(w.kind)) { providers.undo(ctx, w); return false; }
    return true;
  });
  if (sub === 'off') { st.usage = false; stateLib.save(ctx.home, st); out(m('usage_off')); return 0; }
  const claudeRec = st.writes.find((w) => w.kind === 'claude-mcp');
  if (claudeRec) {
    const account = accountOf(claudeRec.dir);
    const r = wrapStatusLine(path.join(claudeRec.dir, 'settings.json'), ctx.usageCmd(account), account);
    if (r.error) { out(m('usage_failed', { reason: r.error })); return 1; }
    st.writes.push(r.record);
  }
  // The CLIs that keep their usage behind the provider's API get one hook each; a 401 or 403 is tried again now.
  const notes = [];
  for (const t of providers.targets(ctx, st.writes)) {
    const r = providers.install(ctx, t.client, accountOf(t.dir));
    if (r.record) { st.writes.push(r.record); notes.push(m('usage_hook_on', { client: providers.NAMES[t.client], file: r.record.file })); }
    else notes.push(m('usage_hook_skipped', { client: providers.NAMES[t.client], reason: r.error }));
  }
  providers.clearDenied(ctx.home);
  st.usage = true;
  stateLib.save(ctx.home, st);
  out(m('usage_on'));
  for (const n of notes) out(n);
  return 0;
}

/** rewireHooks(ctx, prev, writes): a re-connect and crew update put the provider hooks back, pointing at this copy. */
function rewireHooks(ctx, prev, writes) {
  const providers = require('./usage-providers.cjs');
  const had = new Set(((prev && prev.writes) || []).filter((w) => providers.KINDS.includes(w.kind)).map((w) => w.client));
  if (!had.size) return;
  for (const t of providers.targets(ctx, writes)) {
    if (!had.has(t.client)) continue;
    const r = providers.install(ctx, t.client, accountOf(t.dir));
    if (r.record) writes.push(r.record);
  }
}

module.exports = { MARK, READS, enabled, accountOf, parseStatusInput, writeCache, readCache, codexLines, readUsage, wrapStatusLine, restoreStatusLine, statusline, command, rewireHooks };
