'use strict';
/* Project workspaces on this computer.
 *   crew project create "<title>" [--slug <slug>] [--repo <url>] [--desc <text>] [--link [folder]] [--no-repo]
 *   crew project link <slug> [folder]   writes <folder>/.crew/project (no git needed); the session hook then matches it
 *   crew project unlink [folder]        removes it
 *   crew project open <slug> [--agent id] [--headless]   the folder (linked, else ~/Crew/<slug>) with the agent in it
 *   crew project list                   the linked folders of this computer
 *   crew actions allow | deny | status  whether Crew may run the device actions below on this computer
 * The pulse (pulse()) reports what "Bu bilgisayarda aç" needs: readiness (sleep, power, FileVault, idle, lid), the agents
 * found here and the linked slugs (never a path). It takes the actions the device's owner queued and runs only this
 * allow-list: link (create or link a folder), open (a folder plus one catalog agent), fix (two fixed pmset commands
 * behind the macOS admin prompt). The first action asks once on this computer. Nothing else ever runs.
 * The folder of a project lives only here (~/.mevvcrew/workspaces.json, mode 600). */
const fs = require('node:fs');
const path = require('node:path');
const { spawn: nodeSpawn, spawnSync } = require('node:child_process');
const stateLib = require('./state.cjs');
const pm = require('./project-match.cjs');
const { request, normalizeUrl } = require('./http.cjs');
const { which } = require('./detect.cjs');

const SLUG_RE = pm.SLUG_RE;
const AGENT_RE = /^[a-z][a-z0-9-]{1,15}$/;
const KINDS = ['link', 'open', 'fix', 'ship_autopilot'];
const SHIP_AUTOPILOT_AGENTS = ['claude', 'codex', 'antigravity', 'cursor', 'windsurf', 'grok', 'opencode'];
const SHIP_AUTOPILOT_AGENT_SET = new Set(SHIP_AUTOPILOT_AGENTS);
const SPEC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const QA_URL_RE = /^https?:\/\//i;
const FIXES = { sleep_ac: ['-c', 'sleep', '0'], autorestart: ['-a', 'autorestart', '1'] };
const AWAY_IDLE_S = 600;
const CONSENT_RETRY_MS = 10 * 60 * 1000;
const PATH_TTL_MS = 24 * 3600 * 1000;
// Folders Crew never writes into: the first level below home of these names, and every hidden one.
const DENY_TOP = new Set(['Library', 'Applications', 'System']);

/* --- the user's PATH: the pulse runs under launchd with /usr/bin:/bin only --- */
const COMMON_BINS = ['.local/bin', '.npm-global/bin', '.bun/bin', '.cargo/bin', 'bin', '.claude/local', '.volta/bin'];
function userPath(ctx) {
  const env = ctx.env || {};
  const cache = path.join(ctx.home, '.mevvcrew', 'path.json');
  let found = null;
  try { const c = JSON.parse(fs.readFileSync(cache, 'utf8')); if (Date.now() - c.at < PATH_TTL_MS && typeof c.path === 'string') found = c.path; } catch { /* none */ }
  if (!found && ctx.platform !== 'win32' && !ctx.noLoginShell) {
    const shell = /^\/[A-Za-z0-9/._-]+$/.test(String(env.SHELL || '')) ? env.SHELL : '/bin/zsh';
    const r = spawnSync(shell, ['-lc', 'printf %s "$PATH"'], { encoding: 'utf8', timeout: 5000, env: { HOME: ctx.home, USER: env.USER || '', LANG: 'C' }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    if (r.status === 0 && r.stdout && r.stdout.length < 8000) {
      found = r.stdout.trim();
      try { fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 }); fs.writeFileSync(cache, JSON.stringify({ at: Date.now(), path: found }), { mode: 0o600 }); } catch { /* fine */ }
    }
  }
  const parts = [...String(found || '').split(path.delimiter), ...String(env.PATH || '').split(path.delimiter),
    ...COMMON_BINS.map((b) => path.join(ctx.home, b)), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...new Set(parts.filter(Boolean))].join(path.delimiter);
}
const withPath = (ctx) => ({ ...ctx.env, PATH: ctx.fullPath || (ctx.fullPath = userPath(ctx)) });

/* --- the folder map --- */
const mapFile = (home) => path.join(home, '.mevvcrew', 'workspaces.json');
function readMap(home) {
  try { const m = JSON.parse(fs.readFileSync(mapFile(home), 'utf8')); return m && typeof m === 'object' && !Array.isArray(m) ? m : {}; } catch { return {}; }
}
function writeMap(home, map) {
  fs.mkdirSync(path.dirname(mapFile(home)), { recursive: true, mode: 0o700 });
  const tmp = `${mapFile(home)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, mapFile(home));
}
const linkedSlugs = (home) => Object.keys(readMap(home)).filter((s) => SLUG_RE.test(s)).sort().slice(0, 200);
const defaultDir = (home, slug) => path.join(home, 'Crew', slug);

const expand = (home, p) => { const s = String(p || '').trim(); return s === '~' ? home : s.startsWith('~/') ? path.join(home, s.slice(2)) : s; };
/** safeFolder(home, raw) -> {dir} or {error}: inside home (not home itself), no hidden or system folder on the way. */
function safeFolder(home, raw) {
  const s = expand(home, raw);
  if (!s || !path.isAbsolute(s) || s.length > 400 || /[\0\n\r]/.test(s)) return { error: 'bad_folder' };
  const dir = path.resolve(s);
  const check = (d) => {
    const rel = path.relative(path.resolve(home), d);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const parts = rel.split(path.sep);
    return !DENY_TOP.has(parts[0]) && parts.every((x) => x && !x.startsWith('.'));
  };
  if (!check(dir)) return { error: 'bad_folder' };
  // An existing folder (or its nearest existing parent) must stay inside home after its links are resolved.
  let probe = dir;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  try {
    const realHome = fs.realpathSync(home);
    const rel = path.relative(realHome, fs.realpathSync(probe));
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { error: 'bad_folder' };
    const parts = rel ? rel.split(path.sep) : [];
    if ((parts.length && DENY_TOP.has(parts[0])) || parts.some((x) => x.startsWith('.'))) return { error: 'bad_folder' };
  } catch { return { error: 'bad_folder' }; }
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) return { error: 'bad_folder' };
  return { dir };
}

// .crew/project with the slug; in a git folder .crew/ goes into .git/info/exclude (never shows as a change).
function writeMarker(dir, slug) {
  fs.mkdirSync(path.join(dir, '.crew'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, '.crew', 'project'), slug + '\n', { mode: 0o644 });
  const info = pm.gitInfo(dir);
  if (!info.repo) return;
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  const common = r.status === 0 ? String(r.stdout).trim() : '';
  if (!common) return;
  const ex = path.join(common, 'info', 'exclude');
  let cur = '';
  try { cur = fs.readFileSync(ex, 'utf8'); } catch { /* none yet */ }
  if (!cur.split('\n').includes('.crew/')) { fs.mkdirSync(path.dirname(ex), { recursive: true }); fs.appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}.crew/\n`); }
}

/** link(home, slug, folder?) -> {dir, created} or {error}. Without a folder: ~/Crew/<slug>. */
function link(home, slug, folder) {
  if (!SLUG_RE.test(String(slug || ''))) return { error: 'bad_slug' };
  const f = safeFolder(home, folder || defaultDir(home, slug));
  if (f.error) return f;
  const created = !fs.existsSync(f.dir);
  fs.mkdirSync(f.dir, { recursive: true, mode: 0o755 });
  writeMarker(f.dir, slug);
  const map = readMap(home);
  for (const [k, v] of Object.entries(map)) if (v && v.dir === f.dir && k !== slug) delete map[k];
  map[slug] = { dir: f.dir, at: new Date().toISOString() };
  writeMap(home, map);
  return { dir: f.dir, created };
}

/** unlink(home, folder) -> {dir} or {error}: the folder's .crew/project and its map entry go. */
function unlink(home, folder) {
  const dir = path.resolve(expand(home, folder));
  const file = path.join(dir, '.crew', 'project');
  if (!fs.existsSync(file)) return { error: 'not_linked', dir };
  fs.unlinkSync(file);
  try { fs.rmdirSync(path.join(dir, '.crew')); } catch { /* other files in it */ }
  const map = readMap(home);
  for (const [k, v] of Object.entries(map)) if (v && path.resolve(v.dir) === dir) delete map[k];
  writeMap(home, map);
  return { dir };
}

// The folder for a project: the linked one while it exists, else ~/Crew/<slug> (made and linked now).
function folderFor(home, slug) {
  const cur = readMap(home)[slug];
  if (cur && cur.dir && fs.existsSync(cur.dir) && fs.statSync(cur.dir).isDirectory()) {
    writeMarker(cur.dir, slug);
    return { dir: cur.dir, created: false };
  }
  return link(home, slug, null);
}

/**
 * Strictly resolve an already-linked local folder for a Crew project slug.
 * PRIVACY & SAFETY WALL: Never accepts raw paths from the server and never creates folders.
 * Resolves only via ~/.mevvcrew/workspaces.json or an existing ~/Crew/<slug> with a matching .crew/project marker.
 */
function resolveLinkedProjectFolder(home, slug) {
  if (!SLUG_RE.test(String(slug || ''))) return null;
  const cur = readMap(home)[slug];
  if (cur && typeof cur.dir === 'string' && cur.dir.trim()) {
    const safe = safeFolder(home, cur.dir);
    if (!safe.error && fs.existsSync(safe.dir) && fs.statSync(safe.dir).isDirectory()) {
      return safe.dir;
    }
  }
  const def = defaultDir(home, slug);
  const safeDef = safeFolder(home, def);
  if (!safeDef.error && fs.existsSync(safeDef.dir) && fs.statSync(safeDef.dir).isDirectory()) {
    if (pm.crewFileUp(safeDef.dir, safeDef.dir) === slug) return safeDef.dir;
  }
  return null;
}

/* --- the agents of this computer: catalog CLIs on PATH and the editors --- */
/** agentsHere(ctx) -> [{id, name, kind: 'cli'|'editor', headless}]. */
function agentsHere(ctx) {
  const env = withPath(ctx);
  const launch = require('./launch.cjs');
  const failover = require('./failover.cjs');
  const reg = require('../adapters/index.cjs').registry(ctx.home);
  const out = [];
  for (const c of launch.catalog(reg)) {
    if (c.ide || ['llm', 'aichat', 'mods', 'sgpt', 'ollama'].includes(c.id)) continue;
    if (c.bins.some((b) => which(b, { env, platform: ctx.platform }))) out.push({ id: c.id, name: c.name, kind: 'cli', headless: c.id === 'claude' });
  }
  for (const [id, ed] of Object.entries(failover.EDITORS)) {
    const l = failover.editorLaunch(id, ctx.home, { which: (b) => which(b, { env, platform: ctx.platform }), exists: (f) => (ctx.exists || fs.existsSync)(f), platform: ctx.platform });
    if (l) out.push({ id, name: ed.name, kind: 'editor', headless: false });
  }
  return out.slice(0, 40);
}

/* --- readiness: sleep, power and charge, FileVault, idle, lid (macOS; the other systems report what they can) --- */
function parsePmsetCustom(text) {
  const out = {};
  let sec = null;
  for (const line of String(text).split('\n')) {
    if (/^AC Power:/.test(line)) { sec = 'ac'; continue; }
    if (/^(Battery Power|UPS Power):/.test(line)) { sec = 'battery'; continue; }
    const m = /^\s*(sleep|autorestart|womp|powernap|displaysleep)\s+(\d+)/.exec(line);
    if (m && sec) out[`${sec}_${m[1]}`] = Number(m[2]);
  }
  return out;
}
async function readiness(ctx) {
  const r = { platform: ctx.platform };
  const run = async (cmd, args) => { const x = await ctx.run(cmd, args, { timeoutMs: 5000 }); return x.code === 0 ? x.stdout : null; };
  if (ctx.platform === 'darwin') {
    const custom = await run('/usr/bin/pmset', ['-g', 'custom']);
    if (custom) {
      const p = parsePmsetCustom(custom);
      r.sleep_ac = p.ac_sleep ?? null;
      r.sleep_battery = p.battery_sleep ?? null;
      r.autorestart = p.ac_autorestart ?? null;
      r.wake_lan = p.ac_womp ?? null;
    }
    const batt = await run('/usr/bin/pmset', ['-g', 'batt']);
    if (batt) r.power = /'AC Power'/.test(batt) ? 'ac' : /'Battery Power'/.test(batt) ? 'battery' : null;
    // The charge (Cihazlar: "Şu an pilde (yüzde 29)"): " -InternalBattery-0 (id=…)	29%; discharging; …".
    const pct = batt && /\t(\d{1,3})%;/.exec(batt);
    if (pct) r.battery_pct = Math.min(100, Number(pct[1]));
    const fv = await run('/usr/bin/fdesetup', ['status']);
    if (fv) r.filevault = /FileVault is On/.test(fv) ? true : /FileVault is Off/.test(fv) ? false : null;
    const hid = await run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4']);
    const m = hid && /"HIDIdleTime" = (\d+)/.exec(hid);
    if (m) r.idle_s = Math.floor(Number(m[1]) / 1e9);
    const lid = await run('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '1']);
    const l = lid && /"AppleClamshellState" = (Yes|No)/.exec(lid);
    if (l) r.lid = l[1] === 'Yes' ? 'closed' : 'open';
  }
  r.app = appInstalled(ctx);
  // The desktop app's version: mevvcrew://open needs 0.1.3 or newer (mevvcrew-apps open.rs).
  const appPath = r.app ? (ctx.appPaths || ['/Applications/mevvCrew.app', path.join(ctx.home, 'Applications', 'mevvCrew.app')]).find((p) => fs.existsSync(p)) : null;
  if (appPath && ctx.platform === 'darwin') {
    const v = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(appPath, 'Contents', 'Info.plist')]);
    if (v && /^\d+\.\d+\.\d+$/.test(v.trim())) r.app_version = v.trim();
  }
  for (const k of Object.keys(r)) if (r[k] === null || r[k] === undefined) delete r[k];
  return r;
}
function appInstalled(ctx) {
  if (ctx.platform !== 'darwin') return false;
  return (ctx.appPaths || ['/Applications/mevvCrew.app', path.join(ctx.home, 'Applications', 'mevvCrew.app')]).some((p) => fs.existsSync(p));
}
// Nobody at the keyboard: the click came from the phone, or 10 minutes idle, or the lid is closed.
const awayNow = (rd, action) => (action && action.from === 'phone') || Number(rd.idle_s) >= AWAY_IDLE_S || rd.lid === 'closed';

/* --- starting an agent in a folder --- */
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
function detached(ctx, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let c;
    // visible on purpose: the editor or terminal the person asked for. The headless start passes windowsHide in opts.
    try { c = (ctx.spawnImpl || nodeSpawn)(cmd, args, { detached: true, stdio: 'ignore', ...opts }); } catch { resolve(false); return; }
    c.once('error', () => resolve(false));
    c.once('spawn', () => { c.unref(); resolve(true); });
  });
}

/** start(ctx, {slug, agent, headless}) -> {ok, mode, dir, name} or {ok: false, code}. */
async function start(ctx, { slug, agent, headless = false }) {
  const st = stateLib.load(ctx.home);
  if (!SLUG_RE.test(String(slug || ''))) return { ok: false, code: 'bad_slug' };
  const agents = agentsHere(ctx);
  const pick = agent ? agents.find((a) => a.id === agent) : (agents.find((a) => a.id === 'claude') || agents[0]);
  if (!pick) return { ok: false, code: 'agent_missing' };
  if (headless && !pick.headless) return { ok: false, code: 'needs_screen' };
  const f = folderFor(ctx.home, slug);
  if (f.error) return { ok: false, code: f.error };
  const env = withPath(ctx);
  const base = { dir: f.dir, name: pick.name, agent: pick.id };
  if (headless) {
    if (!st || !st.connected) return { ok: false, code: 'not_connected' };
    if (require('./headless.cjs').running(ctx.home, slug)) return { ok: true, mode: 'headless', ...base };
    const ok = await detached(ctx, ctx.node, [ctx.cli, 'launch', pick.id, '--headless', '--project', slug, '--cwd', f.dir], { cwd: f.dir, env: { ...env, CREW_PROJECT: slug }, windowsHide: true });
    return ok ? { ok: true, mode: 'headless', ...base } : { ok: false, code: 'start_failed' };
  }
  if (pick.kind === 'editor') {
    const failover = require('./failover.cjs');
    const l = failover.editorLaunch(pick.id, f.dir, { which: (b) => which(b, { env, platform: ctx.platform }), exists: (x) => (ctx.exists || fs.existsSync)(x), platform: ctx.platform });
    if (!l) return { ok: false, code: 'agent_missing' };
    const ok = await detached(ctx, l.cmd, l.args, { cwd: f.dir, env });
    return ok ? { ok: true, mode: 'editor', ...base } : { ok: false, code: 'start_failed' };
  }
  // A terminal CLI: a .command file Terminal runs (no Apple Events permission needed), `crew launch` inside it.
  // Claude Code in the profile crew connect wired (its hooks mirror the session), never the default profile by accident.
  const rec = st && (st.writes || []).find((w) => w.kind === 'claude-mcp' && !w.binding);
  const profile = pick.id === 'claude' && rec && rec.dir ? `export CLAUDE_CONFIG_DIR=${shq(rec.dir)}; ` : '';
  const line = `${profile}cd ${shq(f.dir)} && exec ${shq(ctx.node)} ${shq(ctx.cli)} launch ${pick.id} --project ${slug}`;
  if (ctx.platform === 'darwin') {
    const dir = path.join(ctx.home, '.mevvcrew', 'launch');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${slug}-${pick.id}.command`);
    fs.writeFileSync(file, `#!/bin/zsh -l\n${line}\n`, { mode: 0o700 });
    fs.chmodSync(file, 0o700);
    const ok = await detached(ctx, '/usr/bin/open', ['-a', 'Terminal', file], { env });
    return ok ? { ok: true, mode: 'terminal', ...base } : { ok: false, code: 'start_failed' };
  }
  if (ctx.platform === 'linux') {
    const term = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'].map((b) => which(b, { env, platform: ctx.platform })).find(Boolean);
    if (!term) return { ok: false, code: 'no_terminal' };
    const args = /gnome-terminal$/.test(term) ? ['--', 'sh', '-lc', line] : ['-e', 'sh', '-lc', line];
    const ok = await detached(ctx, term, args, { env });
    return ok ? { ok: true, mode: 'terminal', ...base } : { ok: false, code: 'start_failed' };
  }
  return { ok: false, code: 'no_terminal' };
}

/* --- consent: asked once on this computer --- */
async function askConsent(ctx, text) {
  const m = ctx.m;
  if (ctx.askConsent) return ctx.askConsent(text);
  if (ctx.platform === 'darwin') {
    const q = (s) => `"${String(s).replace(/["\\]/g, '')}"`;
    const script = `display dialog ${q(text)} with title "mevvCrew" buttons {${q(m('consent_deny'))}, ${q(m('consent_allow'))}} default button ${q(m('consent_allow'))} giving up after 50`;
    const r = await ctx.run('/usr/bin/osascript', ['-e', script], { timeoutMs: 60000 });
    if (r.code !== 0) return /User canceled|-128/.test(r.stderr || '') ? 'no' : 'unavailable';
    if (/gave up:true/.test(r.stdout)) return 'timeout';
    return r.stdout.includes(`button returned:${m('consent_allow')}`) ? 'yes' : 'no';
  }
  if (ctx.platform === 'linux') {
    const r = await ctx.run('zenity', ['--question', '--title=mevvCrew', `--text=${text}`, '--timeout=50'], { timeoutMs: 60000 });
    return r.code === 0 ? 'yes' : r.code === 1 ? 'no' : r.code === 5 ? 'timeout' : 'unavailable';
  }
  return 'unavailable';
}

/* --- remote ship_autopilot execution (strict allowlist + linked workspace wall) --- */
function parseActionPayload(a) {
  if (!a || typeof a !== 'object') return {};
  if (a.payload && typeof a.payload === 'object' && !Array.isArray(a.payload)) return a.payload;
  if (typeof a.payload === 'string' && a.payload.trim()) {
    try {
      const parsed = JSON.parse(a.payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* ignore invalid JSON */ }
  }
  return {};
}

function isValidQaUrl(raw) {
  if (typeof raw !== 'string') return false;
  if (!raw || raw.length > 500 || !QA_URL_RE.test(raw) || /[\s\0\r\n]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.host);
  } catch {
    return false;
  }
}

function validateShipAutopilotAction(a) {
  const payload = parseActionPayload(a);
  const rawProject = payload.project !== undefined ? payload.project
    : (payload.slug !== undefined ? payload.slug : (a.slug !== undefined ? a.slug : a.project));
  const project = typeof rawProject === 'string' ? rawProject.trim() : '';
  if (!SLUG_RE.test(project)) {
    return { ok: false, status: 'refused', code: 'bad_slug', note: 'Invalid or missing project slug' };
  }
  const rawSpec = payload.spec_id !== undefined ? payload.spec_id : a.spec_id;
  if (typeof rawSpec !== 'string' || !SPEC_ID_RE.test(rawSpec)) {
    return { ok: false, status: 'refused', code: 'bad_spec_id', note: 'Invalid or missing spec_id' };
  }
  const rawCoder = payload.coder !== undefined ? payload.coder : (a.coder !== undefined ? a.coder : 'claude');
  if (typeof rawCoder !== 'string' || !SHIP_AUTOPILOT_AGENT_SET.has(rawCoder)) {
    return { ok: false, status: 'refused', code: 'bad_coder', note: 'Unsupported coder CLI' };
  }
  const defaultReviewer = rawCoder === 'codex' ? 'claude' : 'codex';
  const rawReviewer = payload.reviewer !== undefined ? payload.reviewer : (a.reviewer !== undefined ? a.reviewer : defaultReviewer);
  if (typeof rawReviewer !== 'string' || !SHIP_AUTOPILOT_AGENT_SET.has(rawReviewer)) {
    return { ok: false, status: 'refused', code: 'bad_reviewer', note: 'Unsupported reviewer CLI' };
  }
  const rawQaUrl = payload.qa_url !== undefined ? payload.qa_url : a.qa_url;
  let qaUrl = null;
  if (rawQaUrl !== undefined && rawQaUrl !== null && rawQaUrl !== '') {
    if (!isValidQaUrl(rawQaUrl)) {
      return { ok: false, status: 'refused', code: 'bad_qa_url', note: 'Invalid qa_url (must start with http:// or https://)' };
    }
    qaUrl = rawQaUrl;
  }
  return { ok: true, project, specId: rawSpec, coder: rawCoder, reviewer: rawReviewer, qaUrl };
}

function resolveCrewBin(ctx, env) {
  if (ctx && typeof ctx.crewBin === 'string' && ctx.crewBin.trim()) return ctx.crewBin.trim();
  const onPath = which('crew', { env, platform: ctx && ctx.platform });
  if (onPath) return onPath;
  if (ctx && typeof ctx.cli === 'string' && fs.existsSync(ctx.cli)) return ctx.cli;
  const localCli = path.join(__dirname, '..', 'cli.cjs');
  if (fs.existsSync(localCli)) return localCli;
  return 'crew';
}

function buildShipAutopilotArgv(crewBin, { specId, folder, coder, reviewer, qaUrl = null }) {
  return [
    crewBin,
    'ship',
    'autopilot',
    '--spec', specId,
    '--repo', folder,
    '--coder', coder,
    '--reviewer', reviewer,
    ...(qaUrl ? ['--qa-url', qaUrl] : []),
  ];
}

function spawnDetachedLogged(spawnFn, cmd, args, opts, fdToClose) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(cmd, args, opts);
    } catch (err) {
      resolve({ ok: false, error: err && err.message ? err.message : 'spawn_error' });
      return;
    } finally {
      if (typeof fdToClose === 'number') {
        try { fs.closeSync(fdToClose); } catch { /* already closed */ }
      }
    }
    if (!child) {
      resolve({ ok: false, error: 'spawn_returned_null' });
      return;
    }
    if (typeof child.once !== 'function') {
      if (typeof child.unref === 'function') child.unref();
      resolve({ ok: true, pid: Number.isInteger(child.pid) ? child.pid : null });
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once('error', (err) => finish({ ok: false, error: err && err.message ? err.message : 'spawn_error' }));
    child.once('spawn', () => {
      if (typeof child.unref === 'function') child.unref();
      finish({ ok: true, pid: Number.isInteger(child.pid) ? child.pid : null });
    });
  });
}

async function startShipAutopilot(ctx, params, { spawnFn = null, now = Date.now } = {}) {
  const folder = resolveLinkedProjectFolder(ctx.home, params.project);
  if (!folder) {
    return {
      ok: false,
      status: 'failed',
      code: 'project_not_linked_on_device',
      note: `project_not_linked_on_device: project '${params.project}' is not linked on this device`,
    };
  }
  const env = withPath(ctx);
  const crewBin = resolveCrewBin(ctx, env);
  const argv = buildShipAutopilotArgv(crewBin, {
    specId: params.specId,
    folder,
    coder: params.coder,
    reviewer: params.reviewer,
    qaUrl: params.qaUrl || null,
  });
  const launchDir = path.join(ctx.home, '.mevvcrew', 'launch');
  fs.mkdirSync(launchDir, { recursive: true, mode: 0o700 });
  const ts = typeof now === 'function' ? now() : Date.now();
  const logPath = path.join(launchDir, `ship-${params.specId}-${ts}.log`);
  const fd = fs.openSync(logPath, 'a', 0o600);
  try { fs.chmodSync(logPath, 0o600); } catch { /* windows */ }
  const spawnImpl = spawnFn || ctx.spawnFn || ctx.spawnImpl || nodeSpawn;
  const spawned = await spawnDetachedLogged(
    spawnImpl,
    argv[0],
    argv.slice(1),
    {
      cwd: folder,
      env: { ...env, CREW_PROJECT: params.project },
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      shell: false,
    },
    fd,
  );
  if (!spawned.ok) {
    return {
      ok: false,
      status: 'failed',
      code: 'start_failed',
      note: `Failed to start ship autopilot: ${spawned.error || 'spawn_error'}`,
    };
  }
  return {
    ok: true,
    status: 'done',
    code: 'ship_autopilot',
    agent: params.coder,
    pid: spawned.pid,
    log_path: logPath,
    note: `pid=${spawned.pid ?? 'unknown'} log=${logPath}`,
  };
}

/* --- one device action from Crew --- */
async function runAction(ctx, st, a, rd) {
  if (!a || !KINDS.includes(a.kind)) return { status: 'refused', code: 'not_allowed' };
  let shipParams = null;
  let slug = String(a.slug || '');
  if (a.kind === 'ship_autopilot') {
    const v = validateShipAutopilotAction(a);
    if (!v.ok) return { status: v.status, code: v.code, note: v.note };
    shipParams = v;
    slug = v.project;
  } else if (a.kind !== 'fix' && !SLUG_RE.test(slug)) {
    return { status: 'refused', code: 'bad_slug' };
  }
  const consent = st.actions_consent || null;
  if (consent && consent.allowed === false) return { status: 'refused', code: 'device_refused' };
  if (!consent || consent.allowed !== true) {
    if (consent && consent.asked_at && Date.now() - Date.parse(consent.asked_at) < CONSENT_RETRY_MS) return { status: 'asked', code: 'consent_waiting' };
    const what = ctx.m(`consent_${a.kind}`, { slug: slug || '' });
    const ans = await askConsent(ctx, ctx.m('consent_text', { who: String(a.by || 'Crew').replace(/[^\p{L}\p{N}._ -]/gu, '').slice(0, 40), what }));
    if (ans === 'yes') st.actions_consent = { allowed: true, at: new Date().toISOString() };
    else if (ans === 'no') st.actions_consent = { allowed: false, at: new Date().toISOString() };
    else { st.actions_consent = { asked_at: new Date().toISOString() }; stateLib.save(ctx.home, st); return { status: 'asked', code: ans === 'timeout' ? 'consent_waiting' : 'consent_unavailable' }; }
    stateLib.save(ctx.home, st);
    if (ans !== 'yes') return { status: 'refused', code: 'device_refused' };
  }
  if (a.kind === 'ship_autopilot') {
    const r = await startShipAutopilot(ctx, shipParams, { spawnFn: ctx.spawnFn, now: ctx.now });
    return {
      status: r.status,
      code: r.code,
      ...(r.agent ? { agent: r.agent } : {}),
      ...(Number.isInteger(r.pid) ? { pid: r.pid } : {}),
      ...(r.log_path ? { log_path: r.log_path } : {}),
      ...(r.note ? { note: r.note } : {}),
    };
  }
  if (a.kind === 'link') {
    const r = link(ctx.home, a.slug, a.folder || null);
    return r.error ? { status: 'failed', code: r.error } : { status: 'done', code: r.created ? 'created' : 'linked' };
  }
  if (a.kind === 'fix' && /^perm_[a-z]{3,12}$/.test(String(a.fix))) {
    // The one-tap "Crew'e sorsun" of Cihazlar: the same as `crew permission on --client <id>` on this computer.
    const client = String(a.fix).slice(5);
    if (!require('./permission-audit.cjs').FIX_CLIENTS.includes(client)) return { status: 'refused', code: 'not_allowed' };
    const r = await require('./agent-hooks.cjs').enable(ctx, client);
    Object.assign(st, stateLib.load(ctx.home) || {});
    return r.ok ? { status: 'done', code: 'perm_on' } : { status: 'failed', code: 'perm_failed' };
  }
  if (a.kind === 'fix') {
    const args = FIXES[a.fix];
    if (!args || ctx.platform !== 'darwin') return { status: 'refused', code: 'not_allowed' };
    const script = `do shell script "/usr/bin/pmset ${args.join(' ')}" with administrator privileges`;
    const r = await ctx.run('/usr/bin/osascript', ['-e', script], { timeoutMs: 120000 });
    return r.code === 0 ? { status: 'done', code: a.fix } : { status: 'failed', code: /-128|canceled/i.test(r.stderr || '') ? 'admin_cancelled' : 'fix_failed' };
  }
  const agent = a.agent && AGENT_RE.test(String(a.agent)) ? String(a.agent) : null;
  const headless = awayNow(rd, a);
  const r = await start(ctx, { slug: a.slug, agent, headless });
  return r.ok ? { status: 'done', code: r.mode, agent: r.agent } : { status: 'failed', code: r.code };
}

/** pulse(ctx, st, token): the project index for the hooks, the device state to Crew, the queued actions. Never throws
 * past one log line; returns {refreshed, actions: [{id, status, code}]}. */
async function pulse(ctx, st, token, { log = () => {} } = {}) {
  const base = normalizeUrl(st.url);
  const out = { refreshed: 0, actions: [] };
  try { out.refreshed = await pm.refresh(ctx, st, { request, normalizeUrl }); } catch (e) { log(`index ${e.message}`); }
  let rd = {};
  try { rd = await readiness(ctx); } catch (e) { log(`readiness ${e.message}`); }
  let agents = [];
  try { agents = agentsHere(ctx); } catch (e) { log(`agents ${e.message}`); }
  // Does each connected agent's permission question reach Crew (lib/permission-audit.cjs): codes only.
  rd.permissions = require('./permission-audit.cjs').forPulse(ctx, st);
  const body = { readiness: rd, agents, linked: linkedSlugs(ctx.home), consent: st.actions_consent ? (st.actions_consent.allowed === true ? 'allowed' : st.actions_consent.allowed === false ? 'refused' : 'asked') : 'unasked' };
  const r = await request(base, 'POST', '/api/device/state', { json: body, token }).catch(() => null);
  if (!r || r.status !== 200 || !r.body) { if (r && r.status !== 404) log(`state refused ${r.status}`); return out; }
  const mode = r.body.unmatched === 'general' ? 'general' : 'off';
  if ((st.unmatched || 'off') !== mode) { st.unmatched = mode; stateLib.save(ctx.home, st); }
  for (const a of (Array.isArray(r.body.actions) ? r.body.actions : []).slice(0, 5)) {
    let res;
    try { res = await runAction(ctx, st, a, rd); } catch (e) { res = { status: 'failed', code: 'error' }; log(`action ${a && a.id} ${e.message}`); }
    out.actions.push({ id: a.id, ...res });
    await request(base, 'POST', `/api/device/actions/${Number(a.id)}`, {
      json: {
        status: res.status,
        code: res.code,
        ...(res.agent ? { agent: res.agent } : {}),
        ...(res.note ? { note: res.note } : {}),
        ...(Number.isInteger(res.pid) ? { pid: res.pid } : {}),
        ...(res.log_path ? { log_path: res.log_path } : {}),
      },
      token,
    }).catch(() => null);
  }
  return out;
}

/* --- crew project ... | crew actions ... --- */
const CREATE_TOOL_RANK = { claude: 1, codex: 2, antigravity: 3 };
function createAgentCandidates(st, opts = {}, env = {}) {
  const list = (st && Array.isArray(st.agents) ? st.agents : []).filter((a) => a && a.name && a.tool !== 'pulse');
  const rank = (a) => {
    if (a.role === 'coordinator' || a.role === 'admin' || /coord/i.test(String(a.name))) return 0;
    const base = CREATE_TOOL_RANK[a.tool] || 10;
    return a.binding ? base + 20 : base;
  };
  const sorted = [...list].sort((a, b) => rank(a) - rank(b));
  const explicit = String((opts && opts.agent) || (env && env.CREW_AGENT) || '').trim();
  if (explicit) {
    const hit = sorted.find((a) => a.name === explicit);
    const rest = sorted.filter((a) => a.name !== explicit);
    sorted.splice(0, sorted.length, hit || { name: explicit, tool: '' }, ...rest);
  }
  const seen = new Set();
  return sorted.filter((a) => !seen.has(a.name) && seen.add(a.name));
}

async function createProjectCommand(ctx, pos, opts = {}) {
  const { m, out } = ctx;
  const title = String(pos[2] || '').trim();
  if (!title) { out(m('project_create_usage')); return 2; }
  const slug = opts.slug !== undefined && opts.slug !== true ? String(opts.slug).trim() : '';
  if (slug && !SLUG_RE.test(slug)) { out(m('project_create_bad_slug', { slug })); return 2; }
  const desc = String(opts.desc || opts.description || '').trim();
  const st = stateLib.selectPano(ctx.home, opts.pano || (ctx.env && ctx.env.CREW_PANO) || null);
  if (!st || !st.connected) { out(m('not_connected')); return 1; }
  const base = normalizeUrl(opts.server || opts.url || st.url);
  const cwd = ctx.cwd || process.cwd();
  const hasLink = opts.link !== undefined && opts.link !== false;
  const linkDir = hasLink
    ? (typeof opts.link === 'string' && opts.link.trim()
      ? path.resolve(cwd, expand(ctx.home, opts.link.trim()))
      : path.resolve(cwd))
    : null;
  const detectDir = linkDir || path.resolve(cwd);
  let repoUrl = opts.repo && opts.repo !== true ? String(opts.repo).trim() : null;
  if (!repoUrl && !opts['no-repo'] && fs.existsSync(detectDir)) {
    const info = pm.gitInfo(detectDir);
    const candidate = info && info.repo && Array.isArray(info.remotes) ? info.remotes[0] : null;
    if (candidate && pm.repoKey(candidate)) repoUrl = candidate;
  }
  const payload = {
    title,
    ...(slug ? { slug } : {}),
    ...(desc ? { description: desc } : {}),
    ...(repoUrl ? { repo_url: repoUrl } : {}),
  };
  const candidates = createAgentCandidates(st, opts, ctx.env);
  let res = null;
  let usedAgent = null;
  let usedToken = null;
  let tried = 0;
  let saw403 = false;
  let saw401 = false;
  for (const agent of candidates) {
    const token = await ctx.keychain.get(agent.name).catch(() => null);
    if (!token) continue;
    tried++;
    let r;
    try {
      r = await request(base, 'POST', '/api/projects', { json: payload, token });
    } catch {
      out(m('unreachable', { url: base }));
      return 1;
    }
    if (r.status === 200 || r.status === 201) {
      res = r;
      usedAgent = agent;
      usedToken = token;
      break;
    }
    if (r.status === 403) { saw403 = true; continue; }
    if (r.status === 401) { saw401 = true; continue; }
    if (r.status === 409) {
      const existing = (r.body && r.body.slug) || slug || pm.slugOf(title) || title;
      out(m('project_create_exists', { slug: existing }));
      return 1;
    }
    const code = r.body && (r.body.error || r.body.message);
    out(m('project_create_failed', { status: r.status, reason: code ? `: ${code}` : '' }));
    return 1;
  }
  if (!res) {
    if (!tried) out(m('no_token', { name: (candidates[0] && candidates[0].name) || 'agent' }));
    else if (saw403) out(m('project_create_forbidden'));
    else if (saw401) out(m('update_revoked'));
    else out(m('project_create_failed', { status: 0, reason: '' }));
    return 1;
  }
  const proj = (res.body && res.body.project) || res.body || {};
  const createdSlug = proj.slug || slug || pm.slugOf(title);
  const createdTitle = proj.title || title;
  const createdRepo = proj.repo_url !== undefined ? proj.repo_url : repoUrl;
  const projectUrl = `${base}/projects/${createdSlug}`;
  out(m('project_created', { title: createdTitle, slug: createdSlug, url: projectUrl }));
  if (createdRepo) out(m('project_created_repo', { repo: createdRepo }));
  // Refresh the local project index so `crew mirror` sees the newly created project right away.
  const refreshed = await pm.refresh(ctx, { ...st, url: base }, { request, normalizeUrl, force: true }).catch(() => 0);
  if ((!refreshed || (usedAgent && usedAgent.binding)) && usedAgent && usedToken) {
    await pm.loadIndex({
      home: ctx.home,
      url: base,
      agent: usedAgent.name,
      api: (method, p) => request(base, method, p, { token: usedToken }).catch(() => null),
      force: true,
    }).catch(() => null);
  }
  if (hasLink) {
    const linked = link(ctx.home, createdSlug, linkDir);
    if (linked.error) {
      out(m('project_bad_folder', { dir: linkDir }));
      return 1;
    }
    out(m('project_linked', { dir: linked.dir, slug: createdSlug }));
  }
  return 0;
}

async function projectCommand(ctx, pos, opts = {}) {
  const { m, out } = ctx;
  const sub = pos[1];
  if (sub === 'create') return createProjectCommand(ctx, pos, opts);
  const st = stateLib.load(ctx.home);
  if (sub === 'list') {
    const map = readMap(ctx.home);
    const rows = Object.entries(map).filter(([k]) => SLUG_RE.test(k));
    if (!rows.length) { out(m('project_list_none')); return 0; }
    for (const [k, v] of rows) out(`${k.padEnd(24)} ${v.dir}`);
    return 0;
  }
  if (sub === 'unlink') {
    const r = unlink(ctx.home, pos[2] || process.cwd());
    if (r.error) { out(m('project_not_linked')); return 1; }
    out(m('project_unlinked', { dir: r.dir }));
    return 0;
  }
  const slug = pm.slugOf(pos[2] || '');
  if ((sub !== 'link' && sub !== 'open') || !SLUG_RE.test(slug)) { out(m('project_usage')); return 2; }
  // The slug must be a project this computer's session agent may work on (the index, fresh from Crew when it answers).
  if (st && st.connected) {
    const agent = (st.agents || []).find((a) => (a.tool === 'claude' || a.tool === 'codex') && !a.binding);
    const token = agent ? await ctx.keychain.get(agent.name).catch(() => null) : null;
    if (token) {
      const b = normalizeUrl(st.url);
      const idx = await pm.loadIndex({ home: ctx.home, url: b, agent: agent.name, api: (method, p) => request(b, method, p, { token }).catch(() => null), force: true });
      if (idx && !idx.projects.some((p) => p.slug === slug)) { out(m('project_unknown', { slug, list: idx.projects.map((p) => p.slug).join(', ') || '-' })); return 1; }
    }
  }
  if (sub === 'link') {
    const r = link(ctx.home, slug, pos[3] || process.cwd());
    if (r.error) { out(m('project_bad_folder', { dir: pos[3] || process.cwd() })); return 1; }
    out(m('project_linked', { dir: r.dir, slug }));
    return 0;
  }
  const r = await start(ctx, { slug, agent: opts.agent ? String(opts.agent) : null, headless: !!opts.headless });
  if (!r.ok) { out(m('project_open_failed', { slug, reason: m(`open_err_${r.code}`) })); return 1; }
  out(m('project_opened', { slug, dir: r.dir, how: m(`open_how_${r.mode}`, { name: r.name }) }));
  return 0;
}

function actionsCommand(ctx, sub) {
  const { m, out } = ctx;
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { out(m('not_connected')); return 1; }
  if (sub === 'allow' || sub === 'deny') {
    st.actions_consent = { allowed: sub === 'allow', at: new Date().toISOString() };
    stateLib.save(ctx.home, st);
  } else if (sub !== 'status') { out(m('actions_usage')); return 2; }
  const c = st.actions_consent;
  out(m(c && c.allowed === true ? 'actions_allowed' : c && c.allowed === false ? 'actions_denied' : 'actions_unasked'));
  return 0;
}

module.exports = {
  KINDS, SHIP_AUTOPILOT_AGENTS, SPEC_ID_RE, QA_URL_RE, FIXES, AWAY_IDLE_S,
  safeFolder, link, unlink, folderFor, resolveLinkedProjectFolder, readMap, linkedSlugs, defaultDir, agentsHere, parsePmsetCustom,
  readiness, awayNow, start, validateShipAutopilotAction, buildShipAutopilotArgv, startShipAutopilot, runAction, pulse,
  projectCommand, createProjectCommand, createAgentCandidates, actionsCommand, userPath, mapFile,
};
