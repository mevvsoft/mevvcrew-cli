'use strict';
/* Usage windows of providers that expose limits only behind their API (roadmap ADE-01).
 * With the device's meter on (`crew usage on`), Crew puts one hook into each CLI the person connected; after a turn the
 * hook starts `crew usage-fetch` in the background, which asks the provider with the CLI's own credential and keeps
 * only the numbers in ~/.mevvcrew/usage/ (the pulse sends them like Claude's and Codex's). Measured on the packages:
 * - Kimi Code 2.7.2 (@moonshot-ai/kimi-code): `[[hooks]] event = "Stop"` in ~/.kimi-code/config.toml (KIMI_CODE_HOME).
 *   GET https://api.kimi.com/coding/v1/usages (api.kimi.ai for its global platform) with the CLI's OAuth access token
 *   (~/.kimi-code/credentials/kimi-code.json, only while it has not expired: Crew never refreshes it) or the api_key of
 *   its Kimi Code provider. usages.limit_5h / limit_7d / limit_month_total .used_ratio (0..1), reset_time.
 * - Mistral Vibe 3.1.3: `[[hooks]] type = "post_agent"` in ~/.vibe/hooks.toml (VIBE_HOME). Vibe has no Crew adapter,
 *   so `crew usage on` on a computer with Vibe is the opt-in. GET https://api.mistral.ai/v1/billing/budget with
 *   MISTRAL_API_KEY: the hook's environment, else the macOS keychain item ai.mistral.vibe (legacy vibe), else
 *   ~/.vibe/.env. vibe_budget.usage_percentage (0..100), reset_at: the monthly Vibe Code allowance. A key without
 *   see_org_inference_usage gets 403.
 * - Gemini CLI 0.70.0: hooks.AfterAgent in ~/.gemini/settings.json. UNDOCUMENTED ENDPOINT (belgesiz uç nokta, v1internal,
 *   may change without notice): POST https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist for the Code Assist
 *   project, then :retrieveUserQuota, with the Google login's access token (~/.gemini/oauth_creds.json, only while it is
 *   valid). The fullest model bucket (1 - remainingFraction) is the 1d line.
 * - Z.ai GLM Coding Plan and Kimi used through Claude Code (ANTHROPIC_BASE_URL at api.z.ai, open.bigmodel.cn or
 *   api.kimi.com/coding): the status line wrapper `crew usage on` already installs. The key is the one Claude Code runs
 *   with (ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY in its environment). Z.ai is an UNDOCUMENTED ENDPOINT (belgesiz uç
 *   nokta, used by Z.ai's own glm-plan-usage plugin): GET https://api.z.ai/api/monitor/usage/quota/limit with the key
 *   itself as Authorization. data.limits: the first TOKENS_LIMIT is 5h, the second 7d, TIME_LIMIT (MCP tools) 1mo.
 * Every call: 5 s, only the provider's fixed hosts, no redirect followed, at most once in 10 minutes per provider and
 * account. A 401 or 403 is kept as "izin yok" and not tried again until the next `crew usage on`. The credential is
 * read at call time and stays in memory: it is never written, logged, put into an argument or sent to Crew. Only
 * client, account, window, used_pct, resets_at and at leave the computer. `crew usage off` and `crew disconnect`
 * take every hook out again exactly. */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const files = require('./files.cjs');
const { which } = require('./detect.cjs');

const PROVIDERS = ['kimi', 'mistral', 'gemini', 'zai'];
const NAMES = { kimi: 'Kimi Code', mistral: 'Mistral Vibe', gemini: 'Gemini CLI', zai: 'Z.ai (GLM)' };
// The only hosts each provider's call may reach (a regional pair where the provider has two platforms).
const HOSTS = {
  kimi: ['api.kimi.com', 'api.kimi.ai'],
  mistral: ['api.mistral.ai'],
  gemini: ['cloudcode-pa.googleapis.com'], // belgesiz uç nokta
  zai: ['api.z.ai', 'open.bigmodel.cn'], // belgesiz uç nokta
};
const MARK = ' usage-hook ';
const BLOCK = 'mevvcrew-usage';
const EVERY_S = 600;
const TIMEOUT_MS = 5000;
const ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const KINDS = ['usage-gemini-hook', 'usage-kimi-hook', 'usage-vibe-hook'];
const KIND_OF = { gemini: 'usage-gemini-hook', kimi: 'usage-kimi-hook', mistral: 'usage-vibe-hook' };

const nowS = () => Math.floor(Date.now() / 1000);
const pct = (n) => Math.round(Math.min(1000, Math.max(0, Number(n))) * 100) / 100;
// Seconds since the epoch from seconds, milliseconds or an ISO time; null otherwise.
function epochS(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v > 1e11 ? v / 1000 : v);
  if (typeof v === 'string' && /^\d{10,13}$/.test(v)) return epochS(Number(v));
  const t = Date.parse(String(v || ''));
  return Number.isFinite(t) && t > 0 ? Math.floor(t / 1000) : null;
}
function windowKey(minutes) {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
const line = (client, account, window, used, resets, at) => ({ client, account, window, used_pct: pct(used), ...(resets ? { resets_at: resets } : {}), at });
function readJsonFile(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

const kimiHome = (ctx) => (ctx.env.KIMI_CODE_HOME ? path.resolve(ctx.env.KIMI_CODE_HOME) : path.join(ctx.home, '.kimi-code'));
const vibeHome = (ctx) => (ctx.env.VIBE_HOME ? path.resolve(ctx.env.VIBE_HOME) : path.join(ctx.home, '.vibe'));
const geminiHome = (ctx) => path.join(ctx.home, '.gemini');

/* --- the answers: numbers only --- */
function kimiLines(json, account, at) {
  const out = [];
  const u = json && json.usages;
  if (u && typeof u === 'object') {
    for (const [k, w] of [['limit_5h', '5h'], ['limit_7d', '7d'], ['limit_month_total', '1mo']]) {
      const e = u[k];
      const r = e && typeof e === 'object' ? Number(e.used_ratio) : NaN;
      if (Number.isFinite(r)) out.push(line('kimi', account, w, r * 100, epochS(e.reset_time), at));
    }
    return out;
  }
  // The older reading of the same endpoint (kimi-cli 1.x): limits[{window: {duration, timeUnit}, detail: {limit, used | remaining}}].
  for (const item of Array.isArray(json && json.limits) ? json.limits : []) {
    if (!item || typeof item !== 'object') continue;
    const d = item.detail && typeof item.detail === 'object' ? item.detail : item;
    const win = item.window && typeof item.window === 'object' ? item.window : {};
    const dur = Number(win.duration || item.duration || d.duration);
    const unit = String(win.timeUnit || item.timeUnit || d.timeUnit || '');
    const minutes = /MINUTE/.test(unit) ? dur : /HOUR/.test(unit) ? dur * 60 : /DAY/.test(unit) ? dur * 1440 : NaN;
    const limit = Number(d.limit);
    const used = d.used !== undefined ? Number(d.used) : limit - Number(d.remaining);
    if (!Number.isInteger(minutes) || minutes <= 0 || !(limit > 0) || !Number.isFinite(used)) continue;
    out.push(line('kimi', account, windowKey(minutes), (used / limit) * 100, epochS(d.reset_at || d.resetAt || d.reset_time || d.resetTime), at));
  }
  return out;
}
function mistralLines(json, account, at) {
  const b = json && json.vibe_budget;
  if (!b || typeof b !== 'object' || !Number.isFinite(Number(b.usage_percentage)) || !(Number(b.initial_budget) > 0)) return [];
  return [line('mistral', account, '1mo', Number(b.usage_percentage), epochS(b.reset_at), at)];
}
function geminiLines(json, account, at) {
  let best = null;
  for (const b of Array.isArray(json && json.buckets) ? json.buckets : []) {
    if (!b || b.remainingFraction === null || b.remainingFraction === undefined) continue;
    const rf = Number(b.remainingFraction);
    if (!Number.isFinite(rf)) continue;
    const used = (1 - rf) * 100;
    if (!best || used > best.used) best = { used, resets: epochS(b.resetTime) };
  }
  return best ? [line('gemini', account, '1d', best.used, best.resets, at)] : [];
}
function zaiLines(json, account, at) {
  const data = json && json.data && typeof json.data === 'object' ? json.data : json;
  const out = [];
  let tokens = 0;
  let time = 0;
  for (const l of Array.isArray(data && data.limits) ? data.limits : []) {
    if (!l || !Number.isFinite(Number(l.percentage))) continue;
    let w = null;
    if (l.type === 'TOKENS_LIMIT') w = ['5h', '7d'][tokens++] || null;
    else if (l.type === 'TIME_LIMIT') w = time++ === 0 ? '1mo' : null;
    if (w) out.push(line('zai', account, w, Number(l.percentage), epochS(l.nextResetTime), at));
  }
  return out;
}
const PARSE = { kimi: kimiLines, mistral: mistralLines, gemini: geminiLines, zai: zaiLines };

/* --- one call --- */
// 5 s, no redirect, and only to the provider's fixed hosts. `origin` (tests only, never from argv or env) sends the same
// path to a fake server instead. The answer's body is parsed for numbers and never printed.
async function call(client, url, { method = 'GET', headers = {}, body, origin, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  let u;
  try { u = new URL(url); } catch { return { status: 0, error: 'url' }; }
  if (u.protocol !== 'https:' || !HOSTS[client].includes(u.hostname)) return { status: 0, error: 'host' };
  if (origin) u = new URL(u.pathname + u.search, origin);
  let res;
  try {
    res = await fetchImpl(u, {
      method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) { return { status: 0, error: e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'network' }; }
  if (res.status >= 300 && res.status < 400) return { status: res.status, error: 'redirect' };
  let json = null;
  try { json = await res.json(); } catch { /* not JSON: no numbers */ }
  return { status: res.status, json };
}

/* --- the credential, read at call time, kept in memory --- */
// The string values of each TOML table: enough for base_url and api_key, never a full TOML reader.
function tomlTables(text) {
  const out = [{ name: '', values: {} }];
  for (const raw of String(text || '').split('\n')) {
    const s = raw.trim();
    const h = /^\[\[?\s*(.+?)\s*\]\]?$/.exec(s);
    if (h) { out.push({ name: h[1], values: {} }); continue; }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/.exec(s);
    if (!kv) continue;
    let v = kv[2];
    if (v.startsWith("'")) v = v.slice(1, -1); else { try { v = JSON.parse(v); } catch { continue; } }
    out[out.length - 1].values[kv[1]] = v;
  }
  return out;
}
const KIMI_BASE_RE = /^https:\/\/(api\.kimi\.(?:com|ai))\/coding(?:\/v1)?\/?$/;
function kimiCredential(ctx, now) {
  const tables = tomlTables(files.readText(path.join(kimiHome(ctx), 'config.toml')));
  const t = tables.find((x) => KIMI_BASE_RE.test(String(x.values.base_url || ''))) || tables.find((x) => /kimi-code/.test(x.name) && typeof x.values.api_key === 'string');
  const host = (t && (KIMI_BASE_RE.exec(String(t.values.base_url || '')) || [])[1]) || HOSTS.kimi[0];
  const tok = readJsonFile(path.join(kimiHome(ctx), 'credentials', 'kimi-code.json'));
  if (tok && typeof tok.access_token === 'string' && tok.access_token && Number(tok.expires_at) > now + 30) return { key: tok.access_token, host };
  if (t && typeof t.values.api_key === 'string' && t.values.api_key) return { key: t.values.api_key, host };
  return null;
}
// Z.ai or Kimi behind Claude Code: the base URL and key Claude Code runs with.
function claudeTarget(env) {
  let u;
  try { u = new URL(String(env.ANTHROPIC_BASE_URL || '')); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (HOSTS.zai.includes(u.hostname)) return { client: 'zai', host: u.hostname };
  if (HOSTS.kimi.includes(u.hostname) && u.pathname.startsWith('/coding')) return { client: 'kimi', host: u.hostname };
  return null;
}
async function mistralKey(ctx) {
  if (ctx.env.MISTRAL_API_KEY) return ctx.env.MISTRAL_API_KEY;
  if (ctx.platform === 'darwin') {
    for (const service of ['ai.mistral.vibe', 'vibe']) {
      const r = await ctx.run('security', ['find-generic-password', '-s', service, '-a', 'MISTRAL_API_KEY', '-w'], { timeoutMs: TIMEOUT_MS });
      const v = r && r.code === 0 ? String(r.stdout || '').trim() : '';
      if (v) return v;
    }
  }
  const t = files.readText(path.join(vibeHome(ctx), '.env'));
  const m = t && /^\s*(?:export\s+)?MISTRAL_API_KEY\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]*))/m.exec(t);
  return (m && (m[1] || m[2] || m[3])) || null;
}
function geminiToken(ctx, now) {
  if (ctx.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE === 'true') return null;
  const c = readJsonFile(path.join(geminiHome(ctx), 'oauth_creds.json'));
  return c && typeof c.access_token === 'string' && c.access_token && Number(c.expiry_date) > (now + 60) * 1000 ? c.access_token : null;
}
async function credential(ctx, client, via, now) {
  if (via === 'claude') {
    const t = claudeTarget(ctx.env);
    const key = ctx.env.ANTHROPIC_AUTH_TOKEN || ctx.env.ANTHROPIC_API_KEY;
    return t && t.client === client && key ? { key, host: t.host } : null;
  }
  if (client === 'kimi') return kimiCredential(ctx, now);
  if (client === 'mistral') { const key = await mistralKey(ctx); return key ? { key, host: HOSTS.mistral[0] } : null; }
  if (client === 'gemini') { const key = geminiToken(ctx, now); return key ? { key, host: HOSTS.gemini[0] } : null; }
  return null;
}

// The provider's calls for one reading: -> [reply] (the last one carries the numbers).
async function ask(ctx, client, cred, o) {
  const bearer = { Authorization: `Bearer ${cred.key}` };
  if (client === 'kimi') return [await call('kimi', `https://${cred.host}/coding/v1/usages`, { ...o, headers: bearer })];
  if (client === 'mistral') return [await call('mistral', `https://${cred.host}/v1/billing/budget`, { ...o, headers: bearer })];
  if (client === 'zai') return [await call('zai', `https://${cred.host}/api/monitor/usage/quota/limit`, { ...o, headers: { Authorization: cred.key, 'Accept-Language': 'en-US,en' } })];
  // Gemini (belgesiz uç nokta): the same two calls Gemini CLI makes for /stats.
  const project = ctx.env.GOOGLE_CLOUD_PROJECT || ctx.env.GOOGLE_CLOUD_PROJECT_ID || undefined;
  const base = `https://${cred.host}/v1internal`;
  const load = await call('gemini', `${base}:loadCodeAssist`, { ...o, method: 'POST', headers: bearer,
    body: { cloudaicompanionProject: project, metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI', duetProject: project } } });
  if (load.status !== 200) return [load];
  const p = load.json && load.json.cloudaicompanionProject;
  const id = typeof p === 'string' ? p : p && typeof p.id === 'string' ? p.id : null;
  if (!id) return [load];
  return [load, await call('gemini', `${base}:retrieveUserQuota`, { ...o, method: 'POST', headers: bearer, body: { project: id } })];
}

/* --- state per provider and account: when it was tried and how it went, never a credential --- */
const usageDir = (home) => path.join(home, '.mevvcrew', 'usage');
const stateFile = (home, client, account) => path.join(usageDir(home), `${client}-${account}.state.json`);
function loadState(home, client, account) { return readJsonFile(stateFile(home, client, account)); }
function saveState(home, client, account, s) {
  const doc = { client, account, status: s.status, ...(s.code ? { code: s.code } : {}), tried_at: s.tried_at };
  fs.mkdirSync(usageDir(home), { recursive: true, mode: 0o700 });
  const file = stateFile(home, client, account);
  fs.writeFileSync(file, JSON.stringify(doc) + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return doc;
}
function states(home) {
  let names;
  try { names = fs.readdirSync(usageDir(home)).filter((n) => /^[a-z]+-[a-z0-9][a-z0-9_-]{0,31}\.state\.json$/.test(n)).sort(); } catch { return []; }
  return names.map((n) => readJsonFile(path.join(usageDir(home), n))).filter((s) => s && PROVIDERS.includes(s.client));
}
// A 401 or 403 waits for the next `crew usage on`; anything else for 10 minutes.
function due(home, client, account, now = nowS()) {
  const s = loadState(home, client, account);
  if (!s) return true;
  if (s.status === 'denied') return false;
  return !(Number.isInteger(s.tried_at) && now - s.tried_at < EVERY_S);
}
function clearDenied(home) {
  for (const s of states(home)) if (s.status === 'denied') { try { fs.unlinkSync(stateFile(home, s.client, s.account)); } catch { /* gone */ } }
}

/** fetchOnce(ctx, client, account, {via, now, origin, fetchImpl}) -> the saved state; the numbers go to the cache. */
async function fetchOnce(ctx, client, account, { via, now = nowS(), origin, fetchImpl, timeoutMs } = {}) {
  if (!PROVIDERS.includes(client) || !ACCOUNT_RE.test(String(account))) return null;
  const cred = await credential(ctx, client, via, now);
  if (!cred) return saveState(ctx.home, client, account, { status: 'no_key', tried_at: now });
  const replies = await ask(ctx, client, cred, { origin, fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) });
  const bad = replies.find((r) => r.status !== 200);
  if (bad && (bad.status === 401 || bad.status === 403)) return saveState(ctx.home, client, account, { status: 'denied', code: bad.status, tried_at: now });
  if (bad) return saveState(ctx.home, client, account, { status: 'error', code: bad.status, tried_at: now });
  const lines = PARSE[client](replies[replies.length - 1].json, account, now);
  if (lines.length) require('./usage.cjs').writeCache(ctx.home, client, account, lines, now);
  return saveState(ctx.home, client, account, { status: lines.length ? 'ok' : 'empty', tried_at: now });
}

/** kick(ctx, client, account, {via, spawnImpl}) -> true when a background reading started. The slot is taken first,
 *  so hooks of parallel sessions start one reading. The child gets this process's environment, nothing in argv. */
function kick(ctx, client, account, { via, now = nowS(), spawnImpl = ctx.spawnImpl || spawn } = {}) {
  if (!PROVIDERS.includes(client) || !ACCOUNT_RE.test(String(account)) || !due(ctx.home, client, account, now)) return false;
  const prev = loadState(ctx.home, client, account) || {};
  saveState(ctx.home, client, account, { status: prev.status || 'pending', code: prev.code, tried_at: now });
  const cli = fs.existsSync(ctx.cli) ? ctx.cli : process.argv[1];
  const child = spawnImpl(ctx.node, [cli, 'usage-fetch', client, account, ...(via ? ['--via', via] : [])], { detached: true, stdio: 'ignore', env: ctx.env, windowsHide: true });
  if (child && typeof child.unref === 'function') child.unref();
  return true;
}
/** kickFromClaude(ctx, account): the status line wrapper's part, for Z.ai and Kimi behind Claude Code. */
function kickFromClaude(ctx, account, o = {}) {
  const t = claudeTarget(ctx.env);
  if (!t || !(ctx.env.ANTHROPIC_AUTH_TOKEN || ctx.env.ANTHROPIC_API_KEY)) return false;
  return kick(ctx, t.client, account, { ...o, via: 'claude' });
}

/* --- the hooks --- */
const hookCmd = (ctx, client, account) => `${ctx.usageHookCmd(client, account)}`;
const tomlStr = (s) => JSON.stringify(String(s));

// Gemini CLI: settings.json hooks.AfterAgent, the same {hooks: [{type: 'command', command}]} groups as Claude Code
// (timeout in milliseconds there).
const oursGroup = (g) => !!g && Array.isArray(g.hooks) && g.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(MARK));
function installGemini(ctx, account) {
  const file = path.join(geminiHome(ctx), 'settings.json');
  const existed = files.readText(file) !== null;
  let doc;
  try { doc = files.readJson(file); } catch { return { error: `${file} is not valid JSON` }; }
  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) doc.hooks = {};
  const list = (Array.isArray(doc.hooks.AfterAgent) ? doc.hooks.AfterAgent : []).filter((g) => !oursGroup(g));
  list.push({ hooks: [{ type: 'command', name: BLOCK, command: hookCmd(ctx, 'gemini', account), timeout: 10000 }] });
  doc.hooks.AfterAgent = list;
  files.writeText(file, JSON.stringify(doc, null, 2) + '\n');
  return { record: { kind: KIND_OF.gemini, client: 'gemini', file, account, created: !existed } };
}
function removeGemini(rec) {
  if (files.readText(rec.file) === null) return false;
  let doc;
  try { doc = files.readJson(rec.file); } catch { return false; }
  if (!doc.hooks || typeof doc.hooks !== 'object') return false;
  let changed = false;
  for (const ev of Object.keys(doc.hooks)) {
    if (!Array.isArray(doc.hooks[ev])) continue;
    const kept = doc.hooks[ev].filter((g) => !oursGroup(g));
    if (kept.length === doc.hooks[ev].length) continue;
    changed = true;
    if (kept.length) doc.hooks[ev] = kept; else delete doc.hooks[ev];
  }
  if (!changed) return false;
  if (!Object.keys(doc.hooks).length) delete doc.hooks;
  if (rec.created && !Object.keys(doc).length) fs.unlinkSync(rec.file);
  else files.writeText(rec.file, JSON.stringify(doc, null, 2) + '\n');
  return true;
}

// Kimi Code and Vibe: one `[[hooks]]` table in a marked block. A CLI that rewrites its file may drop the marks: then the
// `[[hooks]]` table whose command carries " usage-hook " is taken out instead.
function installToml(ctx, client, account) {
  const file = client === 'kimi' ? path.join(kimiHome(ctx), 'config.toml') : path.join(vibeHome(ctx), 'hooks.toml');
  const t = files.readText(file);
  if (t !== null && /^\s*hooks\s*=/m.test(files.withoutBlock(t, BLOCK))) return { error: `${file}: hooks = [...] is written inline; add the entry by hand` };
  const cmd = tomlStr(hookCmd(ctx, client, account));
  const body = client === 'kimi'
    ? `[[hooks]]\nevent = "Stop"\ncommand = ${cmd}\ntimeout = 10`
    : `[[hooks]]\nname = "${BLOCK}"\ntype = "post_agent"\ncommand = ${cmd}\ntimeout = 10`;
  const r = files.upsertBlock(file, BLOCK, body);
  return { record: { kind: KIND_OF[client], client, file, account, name: BLOCK, comment: '#', created: r.created } };
}
function removeToml(rec) {
  if (files.removeBlock({ file: rec.file, name: BLOCK, comment: '#', created: rec.created })) return true;
  const t = files.readText(rec.file);
  if (t === null || !t.includes(MARK.trim())) return false;
  const lines = t.split('\n');
  const keep = [];
  for (let i = 0; i < lines.length;) {
    if (/^\s*\[\[\s*hooks\s*\]\]\s*$/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !/^\s*\[/.test(lines[j])) j++;
      if (lines.slice(i, j).some((l) => /^\s*command\s*=/.test(l) && l.includes(MARK.trim()))) { i = j; continue; }
    }
    keep.push(lines[i]);
    i++;
  }
  const next = keep.join('\n').replace(/\n{3,}/g, '\n\n');
  if (next === t) return false;
  if (rec.created && !next.trim()) fs.unlinkSync(rec.file); else files.writeText(rec.file, next);
  return true;
}

function install(ctx, client, account) {
  if (client === 'gemini') return installGemini(ctx, account);
  if (client === 'kimi' || client === 'mistral') return installToml(ctx, client, account);
  return { error: 'unknown client' };
}
function undo(ctx, rec) {
  try {
    if (rec.kind === KIND_OF.gemini) return removeGemini(rec);
    if (rec.kind === KIND_OF.kimi || rec.kind === KIND_OF.mistral) return removeToml(rec);
  } catch { return false; }
  return false;
}

// Which CLIs get a hook: the ones connected through Crew (Gemini CLI, Kimi Code) and Vibe when it is on this computer.
function targets(ctx, writes) {
  const connected = (id) => (writes || []).some((w) => w.kind === 'json' && w.adapter === id);
  const out = [];
  if (connected('gemini')) out.push({ client: 'gemini', dir: geminiHome(ctx) });
  if (connected('kimi')) out.push({ client: 'kimi', dir: kimiHome(ctx) });
  if (which('vibe', { env: ctx.env, platform: ctx.platform }) || fs.existsSync(vibeHome(ctx))) out.push({ client: 'mistral', dir: vibeHome(ctx) });
  return out;
}

/** hook(ctx, client, account): what a CLI's hook runs. Starts a reading when one is due; prints nothing. */
function hook(ctx, client, account, o = {}) {
  if (!PROVIDERS.includes(client) || client === 'zai') return false;
  return kick(ctx, client, account, o);
}

module.exports = {
  PROVIDERS, NAMES, HOSTS, MARK, KINDS, KIND_OF, EVERY_S, TIMEOUT_MS,
  kimiLines, mistralLines, geminiLines, zaiLines, windowKey, epochS, tomlTables,
  call, credential, claudeTarget, fetchOnce, kick, kickFromClaude, hook, due, states, loadState, clearDenied,
  install, undo, targets, kimiHome, vibeHome, geminiHome,
};
