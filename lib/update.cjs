'use strict';
/* crew update (spec 5.17): verifies SHA-256 and updates the local runtime copy.
 *   1. POST /api/cli/update {current} with a token of this device (from the keychain) -> {version, sha256, url}, a
 *      fresh 10-minute link signed for this device, or {up_to_date: true}.
 *   2. The archive goes to a temp file; its sha256 must equal the one Crew sent, else nothing is installed.
 *   3. `npm install -g <that local file>`, then the new version runs `crew update --finish`: it copies itself to
 *      ~/.mevvcrew/app/<version>/, rewires every MCP entry and the pulse service to that copy, removes the old copy
 *      and tells Crew the version it now runs.
 * No token is printed, put into argv or written to a file. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { normalizeUrl, request, UnreachableError, DEFAULT_URL } = require('./http.cjs');
const stateLib = require('./state.cjs');
const lib = require('./connect.cjs');
const { registry } = require('../adapters/index.cjs');
const { which } = require('./detect.cjs');

const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const TARBALL_RE = /^crew-\d{1,4}\.\d{1,4}\.\d{1,6}\.tgz$/;
const MAX_BYTES = 50 * 1024 * 1024;
const PACKAGE_NAME = require('../package.json').name;
const PACKAGE_NAMES = [...new Set([PACKAGE_NAME, 'mevvcrew', '@mevvsoft/crew'])];

function findInstalledPkg(rootDir, version) {
  if (!rootDir) return null;
  for (const name of PACKAGE_NAMES) {
    const dir = path.join(rootDir, ...name.split('/'));
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
      if (v === version) return dir;
    } catch { /* try next */ }
  }
  return null;
}

// The pulse agent first (every device has one), then the others: the first token the server accepts.
async function withDeviceToken(ctx, url, agents, fn) {
  const order = [...(agents || [])].sort((a, b) => (b.tool === lib.PULSE) - (a.tool === lib.PULSE));
  let last = null;
  for (const a of order) {
    const token = await ctx.keychain.get(a.name);
    if (!token) continue;
    last = await fn(token);
    if (last.status !== 401) return last;
  }
  return last;
}

// Streams the archive to `file` and returns its sha256. The link must point at the server crew is connected to.
async function download(base, link, file, { timeoutMs = 120000 } = {}) {
  const u = new URL(link);
  if (u.origin !== base) throw Object.assign(new Error('the download link points to another server'), { code: 'link_origin' });
  let res;
  try {
    res = await fetch(link, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new UnreachableError(e && e.name === 'TimeoutError' ? 'timeout' : 'network');
  }
  if (res.status !== 200 || !res.body) throw Object.assign(new Error(`download refused (${res.status})`), { code: 'download_' + res.status });
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'w', 0o600);
  let size = 0;
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_BYTES) throw Object.assign(new Error('download too large'), { code: 'too_large' });
      hash.update(chunk);
      fs.writeSync(fd, chunk);
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

const npmBin = (platform) => (platform === 'win32' ? 'npm.cmd' : 'npm');
// The env with dir first on PATH, under the name the env already uses (Windows: often "Path").
function withDir(env, dir, sep) {
  const key = Object.keys(env || {}).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  return { ...env, [key]: [dir, (env || {})[key] || ''].filter(Boolean).join(sep) };
}
/* -> {npm, pre, env}: run npm as ctx.run(npm, [...pre, ...args], {env}).
 * macOS, Linux: the npm next to this node (a launchd or systemd service has a bare PATH), with that folder first on PATH
 * so npm's own `#!/usr/bin/env node` finds the same node.
 * Windows: npm is npm.cmd, a batch file, and Node does not start one without a shell (EINVAL since the CVE-2024-27980
 * fix, so in every Node >= 22: crew update and the pulse's update stopped at "npm install -g failed"). npm's entry point
 * runs with this node instead, no shell and no window: <folder of node.exe>\node_modules\npm\bin\npm-cli.js, where the
 * Node installer, nvm-windows (its C:\nvm4w\nodejs link) and fnm put it; else next to the npm.cmd on PATH. Without
 * either (a Scoop or Volta shim), cmd.exe /d /c npm.cmd, hidden like every other child. */
function npmFor(ctx, { exists = ctx.exists || fs.existsSync } = {}) {
  const node = ctx.node || process.execPath;
  if (ctx.platform === 'win32') {
    const W = path.win32;
    const onPath = which('npm', { env: ctx.env, platform: 'win32' });
    for (const dir of [W.dirname(node), ...(onPath ? [W.dirname(onPath)] : [])]) {
      const cli = W.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (exists(cli)) return { npm: node, pre: [cli], env: ctx.env };
    }
    return { npm: 'cmd.exe', pre: ['/d', '/c', 'npm.cmd'], env: withDir(ctx.env, W.dirname(node), ';') };
  }
  const name = npmBin(ctx.platform);
  if (which(name, { env: ctx.env, platform: ctx.platform })) return { npm: name, pre: [], env: ctx.env };
  const dir = path.dirname(node);
  const local = path.join(dir, name);
  return { npm: exists(local) ? local : name, pre: [], env: withDir(ctx.env, dir, ':') };
}
const DAY_MS = 24 * 3600 * 1000;

// Runs the freshly installed version's `update --finish` with this terminal (a profile question may need it).
function runFinish(ctx, cli, args) {
  if (ctx.finishRunner) return ctx.finishRunner(cli, args);
  return new Promise((resolve) => {
    const child = spawn(ctx.node, [cli, 'update', '--finish', ...args], { stdio: 'inherit', env: ctx.env, windowsHide: true });
    child.on('error', () => resolve(2));
    child.on('close', (code) => resolve(code === null ? 2 : code));
  });
}

async function update(ctx) {
  const { m, out } = ctx;
  const prev = stateLib.load(ctx.home);
  if (!prev || !prev.connected) { out(m('not_connected')); return 1; }
  const url = normalizeUrl(ctx.opts.server || ctx.opts.url || prev.url || DEFAULT_URL);
  let r;
  try {
    r = await withDeviceToken(ctx, url, prev.agents, (token) => request(url, 'POST', '/api/cli/update', { json: { current: lib.VERSION }, token }));
  } catch (e) {
    ctx.err(e instanceof UnreachableError ? m('unreachable', { url }) : m('failed', { code: e.code || e.message }));
    return 2;
  }
  if (!r) { ctx.err(m('update_no_token')); return 1; }
  if (r.status === 401) { ctx.err(m('update_revoked')); return 1; }
  if (r.status === 503) { ctx.err(m('update_off')); return 1; }
  if (r.status !== 200 || !r.body) { ctx.err(m('failed', { code: (r.body && r.body.error) || r.status })); return 2; }
  const b = r.body;
  if (b.up_to_date) { out(m('update_current', { version: lib.VERSION })); return 0; }
  if (!VERSION_RE.test(String(b.version)) || !SHA_RE.test(String(b.sha256)) || !TARBALL_RE.test(String(b.file)) || typeof b.url !== 'string') {
    ctx.err(m('failed', { code: 'bad_answer' }));
    return 2;
  }
  out(m('update_found', { from: lib.VERSION, to: b.version }));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mevvcrew-update-'));
  const file = path.join(tmp, b.file);
  try {
    let got;
    try { got = await download(url, b.url, file); } catch (e) {
      ctx.err(e instanceof UnreachableError ? m('unreachable', { url }) : m('failed', { code: e.code || e.message }));
      return 2;
    }
    if (got !== b.sha256) { ctx.err(m('update_sha_mismatch', { want: b.sha256, got })); return 1; }
    out(m('update_sha_ok', { sha: b.sha256 }));
    const { npm, pre, env: npmEnv } = npmFor(ctx);
    const inst = await ctx.run(npm, [...pre, 'install', '-g', file], { timeoutMs: 10 * 60 * 1000, env: npmEnv });
    if (inst.code !== 0) { ctx.err(m('update_npm_failed', { code: inst.code })); return 2; }
    const root = await ctx.run(npm, [...pre, 'root', '-g'], { timeoutMs: 60 * 1000, env: npmEnv });
    const pkgDir = root.code === 0 ? findInstalledPkg(String(root.stdout || '').trim(), b.version) : null;
    if (!pkgDir) { ctx.err(m('update_not_found', { version: b.version })); return 2; }
    const args = ctx.opts.server || ctx.opts.url ? ['--server', url] : [];
    return await runFinish(ctx, path.join(pkgDir, 'cli.cjs'), args);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Runs in the NEW version: runtime copy, MCP entries and pulse service move to ~/.mevvcrew/app/<this version>/.
async function finish(ctx) {
  const { m, out } = ctx;
  const prev = stateLib.load(ctx.home);
  if (!prev || !prev.connected) { out(m('not_connected')); return 1; }
  const url = normalizeUrl(ctx.opts.server || ctx.opts.url || prev.url || DEFAULT_URL);
  ctx.mcpUrl = url + '/mcp';
  const reg = registry(ctx.home);
  // The Claude Code profile chosen at connect stays the same (no question again).
  const claudeRec = (prev.writes || []).find((w) => w.kind === 'claude-mcp' && !w.binding);
  if (claudeRec && !ctx.opts['claude-config-dir']) ctx.opts['claude-config-dir'] = claudeRec.dir;
  if (!(prev.writes || []).some((w) => w.kind === 'service')) ctx.opts['no-pulse'] = true;
  // Agents of local-profile bindings (spec 5.21) keep their own config dirs: re-wired below to the new runtime copy.
  const agents = (prev.agents || []).filter((a) => !a.binding);
  let writes;
  let methods;
  try {
    ({ writes, methods } = await lib.wire(ctx, reg, agents, prev));
    writes.push(...(await require('./local-profiles.cjs').rewire(ctx, prev, reg, (rec) => lib.undo(ctx, reg, rec))));
    // The headless runner (AGT-07) moves to the new copy too, when it is installed.
    const runner = require('./runner.cjs');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const plan = ctx.platform === 'win32' ? null : runner.servicePlan(ctx.platform, { home: ctx.home, node: ctx.node, cli: ctx.cli, uid });
    if (plan && fs.existsSync(plan.files[0].path)) await runner.installService(ctx.platform, { home: ctx.home, node: ctx.node, cli: ctx.cli, uid }, ctx.run);
  } catch (e) {
    // The old copy is still in ~/.mevvcrew/app: whatever was not re-wired keeps running it. Crew is told.
    try { await withDeviceToken(ctx, url, agents, (token) => request(url, 'POST', '/api/cli/installed', { json: { version: prev.cli_version || lib.VERSION, error: 'finish_failed' }, token })); } catch { /* offline */ }
    ctx.err(m('failed', { code: e.code || e.message }));
    return 2;
  }
  // A pulse entry that could not move to this copy (wire kept the old record) may still run the old one: that copy
  // stays, recorded, until an update moves the pulse. Without it the pulse would stop, and with it every later update.
  const pulseRec = writes.find((w) => w.kind === 'service' && !w.binding);
  const pulseDir = pulseRec && pulseRec.opts && pulseRec.opts.cli ? path.resolve(path.dirname(pulseRec.opts.cli)) : null;
  const inUse = (rec) => pulseDir !== null && pulseDir === path.resolve(rec.path);
  for (const rec of prev.writes || []) {
    if (rec.kind !== 'dir' || path.resolve(rec.path) === path.resolve(ctx.appDir)) continue;
    if (inUse(rec)) writes.push(rec); else await lib.undo(ctx, reg, rec);
  }
  stateLib.save(ctx.home, { ...prev, url, cli_version: lib.VERSION, methods, writes });
  try {
    await withDeviceToken(ctx, url, agents, (token) => request(url, 'POST', '/api/cli/installed', { json: { version: lib.VERSION }, token }));
  } catch { /* the panel shows the new version at the next update */ }
  out(m('update_done', { version: lib.VERSION }));
  return 0;
}

// a > b for x.y.z versions.
function newer(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
// A release Crew named is fetched 1 to 5 minutes later, at random: the devices of a release do not all come at once.
const PROMPT_MIN_MS = 60 * 1000;
const PROMPT_SPREAD_MS = 4 * 60 * 1000;

/* Automatic update from the pulse: Crew's heartbeat answer names its
 * newest release (cli_latest). A newer one is fetched 1-5 minutes later, once per release; without that, at most once a
 * day. The same sha256 check and the same token rules as `crew update`. A device can opt out (Cihazlar or `crew update
 * --auto off`): Crew then answers auto_off and sends no link. On any failure the old version keeps running and the pulse
 * tells Crew what failed; that release is tried again by the daily check only.
 * The finish re-wires the runtime copy, the MCP entries and the pulse's launcher (the service itself stays, see
 * lib/service.cjs). macOS: it runs detached in its own session, because launchd ends the pulse's process group when the
 * pulse exits. Windows and Linux: the pulse waits for it, because Task Scheduler's job and systemd's cgroup end what the
 * pulse leaves behind (a detached child stays in both), and the next pulse is not started while this one runs. */
async function autoUpdate(ctx, { now = Date.now(), spawnFinish, latest = null, random = Math.random } = {}) {
  const prev = stateLib.load(ctx.home);
  if (!prev || !prev.connected) return 'not connected';
  const au = prev.auto_update || {};
  const last = Date.parse(au.checked_at || '') || 0;
  const offered = VERSION_RE.test(String(latest || '')) && newer(latest, lib.VERSION) ? String(latest) : null;
  if (now - last < DAY_MS) {
    if (!offered || au.tried === offered) return 'not due';
    const dueAt = au.pending === offered ? Date.parse(au.due_at || '') : NaN;
    if (!Number.isFinite(dueAt)) {
      const at = now + PROMPT_MIN_MS + Math.floor(random() * PROMPT_SPREAD_MS);
      stateLib.save(ctx.home, { ...prev, auto_update: { ...au, pending: offered, due_at: new Date(at).toISOString() } });
      return `${offered} in ${Math.round((at - now) / 1000)} s`;
    }
    if (now < dueAt) return 'not due';
  }
  const tried = offered || au.tried;
  stateLib.save(ctx.home, { ...prev, auto_update: { checked_at: new Date(now).toISOString(), ...(tried ? { tried } : {}) } });
  const url = normalizeUrl(prev.url || DEFAULT_URL);
  const report = async (error) => {
    try { await withDeviceToken(ctx, url, prev.agents, (token) => request(url, 'POST', '/api/cli/installed', { json: { version: lib.VERSION, error }, token })); } catch { /* offline */ }
    return `failed (${error})`;
  };
  let r;
  try {
    r = await withDeviceToken(ctx, url, prev.agents, (token) => request(url, 'POST', '/api/cli/update', { json: { current: lib.VERSION, auto: true }, token }));
  } catch { return 'unreachable'; }
  if (!r || r.status !== 200 || !r.body) return `no update (${r ? r.status : 'no token'})`;
  const b = r.body;
  if (b.auto_off) return 'off';
  if (b.up_to_date) return 'up to date';
  if (!VERSION_RE.test(String(b.version)) || !SHA_RE.test(String(b.sha256)) || !TARBALL_RE.test(String(b.file)) || typeof b.url !== 'string') return report('bad_answer');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mevvcrew-update-'));
  try {
    let got;
    try { got = await download(url, b.url, path.join(tmp, b.file)); } catch { return report('download_failed'); }
    if (got !== b.sha256) return report('sha_mismatch');
    const { npm, pre, env } = npmFor(ctx);
    const inst = await ctx.run(npm, [...pre, 'install', '-g', path.join(tmp, b.file)], { timeoutMs: 10 * 60 * 1000, env });
    if (inst.code !== 0) return report('npm_failed');
    const root = await ctx.run(npm, [...pre, 'root', '-g'], { timeoutMs: 60 * 1000, env });
    const pkgDir = root.code === 0 ? findInstalledPkg(String(root.stdout || '').trim(), b.version) : null;
    if (!pkgDir) return report('not_installed');
    const args = [path.join(pkgDir, 'cli.cjs'), 'update', '--finish', '--auto-run'];
    const wait = ctx.platform !== 'darwin';
    if (spawnFinish) {
      const code = await spawnFinish(ctx.node, args, env, { wait });
      if (!wait) return `updating to ${b.version}`;
      return code === 0 ? `updated to ${b.version}` : report('finish_failed');
    }
    if (!wait) {
      const child = spawn(ctx.node, args, { detached: true, stdio: 'ignore', env, windowsHide: true });
      child.unref();
      return `updating to ${b.version}`;
    }
    const code = await new Promise((resolve) => {
      let child;
      try { child = spawn(ctx.node, args, { stdio: 'ignore', env, windowsHide: true }); } catch { resolve(127); return; }
      child.on('error', () => resolve(127));
      child.on('close', (c) => resolve(c === null ? 1 : c));
    });
    return code === 0 ? `updated to ${b.version}` : report('finish_failed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// crew update --auto on|off: the device's own switch, kept on Crew (Cihazlar shows the same).
async function setAuto(ctx, value) {
  const { m, out } = ctx;
  if (!['on', 'off'].includes(value)) { ctx.err('usage: crew update --auto on|off'); return 2; }
  const prev = stateLib.load(ctx.home);
  if (!prev || !prev.connected) { out(m('not_connected')); return 1; }
  const url = normalizeUrl(ctx.opts.server || ctx.opts.url || prev.url || DEFAULT_URL);
  let r;
  try { r = await withDeviceToken(ctx, url, prev.agents, (token) => request(url, 'POST', '/api/cli/auto', { json: { enabled: value === 'on' }, token })); } catch {
    ctx.err(m('unreachable', { url }));
    return 2;
  }
  if (!r || r.status !== 200) { ctx.err(m('failed', { code: (r && r.body && r.body.error) || (r ? r.status : 'no_token') })); return 1; }
  out(m(value === 'on' ? 'update_auto_on' : 'update_auto_off'));
  return 0;
}

module.exports = { update, finish, autoUpdate, setAuto, download, withDeviceToken, npmFor, newer, PROMPT_MIN_MS, PROMPT_SPREAD_MS };
