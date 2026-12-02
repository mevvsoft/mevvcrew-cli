'use strict';
/* crew connect / disconnect / status / pulse once (spec 5.17).
 * connect: detect CLIs -> device code -> browser approval (none with --pair <code>) -> tokens into the OS keychain -> each CLI's MCP config ->
 * pulse service -> whoami self-test with every token read back from the keychain -> "Bağlandı: <pano>, N ajan".
 * Everything written is recorded in ~/.mevvcrew/device.json, so disconnect undoes exactly that. No token is ever
 * written to a file, put into an argument or printed. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { run: defaultRun } = require('./run.cjs');
const { createKeychain } = require('./keychain.cjs');
const { normalizeUrl, request, UnreachableError, DEFAULT_URL } = require('./http.cjs');
const flow = require('./device-flow.cjs');
const stateLib = require('./state.cjs');
const files = require('./files.cjs');
const service = require('./service.cjs');
const pulse = require('./pulse.cjs');
const herdr = require('./herdr.cjs');
const { which } = require('./detect.cjs');
const { messages } = require('./messages.cjs');
const { registry } = require('../adapters/index.cjs');
const localProfiles = require('./local-profiles.cjs');

const PKG_ROOT = path.join(__dirname, '..');
const VERSION = require('../package.json').version;
const PULSE = 'pulse';

const posixQuote = (s) => (/^[A-Za-z0-9_\/.:=@%+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
const winQuote = (s) => (/^[A-Za-z0-9_\\/.:=@%+-]+$/.test(s) ? s : `"${String(s).replace(/"/g, '')}"`);
const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

// A terminal answer: e, evet, y, yes (any case) is yes; h, n and anything else is no.
const yesNo = (answer) => /^(e|evet|y|yes)$/i.test(String(answer === undefined || answer === null ? '' : answer).trim());

// A node path that survives a brew upgrade. The pulse runs under launchd with a short PATH, so `which` can miss
// node there; the Cellar path behind process.execPath is deleted by the next upgrade (23.11.2026: an IDE tied from
// /connect got /opt/homebrew/Cellar/node/25.9.0_1/bin/node). The stable links come before that fallback.
const STABLE_NODES = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
function stableNode({ env, platform, exists = fs.existsSync, execPath = process.execPath } = {}) {
  const w = which('node', { env, platform });
  if (w) return w;
  if (platform !== 'win32') for (const p of STABLE_NODES) if (exists(p)) return p;
  return execPath;
}

// Everything a command needs, injectable for tests.
function createContext({ env = process.env, platform = process.platform, home = os.homedir(), opts = {}, run = defaultRun,
  out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n'), keychain, ask, sleep, spawnImpl, lsregister = null } = {}) {
  const m = messages(env);
  // Every program runs with this context's environment (its PATH decides which `security`, `claude`, … is used).
  const runIn = (cmd, args, o = {}) => run(cmd, args, { ...o, env: o.env || env });
  const appDir = path.join(home, '.mevvcrew', 'app', VERSION);
  // A stable node path: the PATH entry (e.g. /opt/homebrew/bin/node), not the resolved Cellar path a brew upgrade deletes.
  const node = stableNode({ env, platform });
  const cli = path.join(appDir, 'cli.cjs');
  const q = platform === 'win32' ? winQuote : posixQuote;
  const ctx = {
    env, platform, home, opts, run: runIn, out, err, m, appDir, node, cli, psQuote, spawnImpl, lsregister,
    keychain: keychain || createKeychain({ platform, run: runIn }),
    sleep,
    ask: ask || (async (question) => {
      if (!process.stdin.isTTY) return false;
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      const answer = await new Promise((res) => rl.question(question, res));
      rl.close();
      return yesNo(answer);
    }),
    helperCmd: (agent) => `${q(node)} ${q(cli)} mcp-headers ${agent}`,
    bridgeEntry: (agent) => ({ command: node, args: [cli, 'mcp-bridge', agent] }),
    // AGT-16: the Claude Code hook command of the session mirror (lib/session.cjs).
    hookCmd: (agent) => `${q(node)} ${q(cli)} session-hook ${agent}`,
    // ADE-01: the Claude Code status line wrapper (lib/usage.cjs).
    usageCmd: (account) => `${q(node)} ${q(cli)} usage-statusline ${account}`,
    // ADE-01: the hook Gemini CLI, Kimi Code and Vibe run after a turn (lib/usage-providers.cjs).
    usageHookCmd: (client, account) => `${q(node)} ${q(cli)} usage-hook ${client} ${account}`,
  };
  return ctx;
}

// Copies the package to ~/.mevvcrew/app/<version>/ so services and helpers survive an npx cache cleanup.
// The filter looks only at the path INSIDE the package: an npm -g install lives under .../node_modules/mevvcrew
// (macOS, Linux, Windows), and filtering the absolute path would skip the whole package. Nothing is wired before the copy is checked.
function installRuntime(ctx, { src = PKG_ROOT } = {}) {
  const from = fs.realpathSync(src);
  fs.mkdirSync(path.dirname(ctx.appDir), { recursive: true, mode: 0o700 });
  if (fs.existsSync(ctx.appDir) && fs.realpathSync(ctx.appDir) === from) return { kind: 'dir', path: ctx.appDir };
  const skip = (p) => {
    const rel = path.relative(from, p);
    return rel !== '' && rel.split(/[\\/]/).some((part) => part === 'node_modules' || part === '.git');
  };
  // Copy next to the target, check it, then swap: a failed copy never leaves the wired copy missing (19.11 13:40,
  // a re-run of connect from the npm -g install emptied ~/.mevvcrew/app/ under the old filter).
  const tmp = `${ctx.appDir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.cpSync(from, tmp, { recursive: true, filter: (p) => !skip(p) });
  for (const need of ['cli.cjs', path.join('lib', 'connect.cjs'), 'package.json']) {
    if (!fs.existsSync(path.join(tmp, need))) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw Object.assign(new Error(`runtime copy failed: ${need} missing`), { code: 'runtime_copy_failed' });
    }
  }
  fs.rmSync(ctx.appDir, { recursive: true, force: true });
  fs.renameSync(tmp, ctx.appDir);
  try { fs.chmodSync(ctx.cli, 0o755); } catch { /* windows */ }
  return { kind: 'dir', path: ctx.appDir };
}

async function openBrowser(ctx, url) {
  if (ctx.platform === 'darwin') return ctx.run('open', [url], { timeoutMs: 5000 });
  if (ctx.platform === 'win32') return ctx.run('rundll32', ['url.dll,FileProtocolHandler', url], { timeoutMs: 5000 });
  return ctx.run('xdg-open', [url], { timeoutMs: 5000 });
}

// Undo one recorded write. Never throws: cleanup goes on with the next record.
async function undo(ctx, reg, rec) {
  try {
    if (rec.kind === 'block') return files.removeBlock(rec);
    if (rec.kind === 'claude-mcp') return await reg.byId.get('claude').remove(ctx, rec);
    if (rec.kind === 'json') {
      const a = reg.byId.get(rec.adapter);
      if (a) return await a.remove(ctx, rec);
      const url = ctx.mcpUrl;
      return files.jsonDelete(rec, (v) => JSON.stringify(v).includes(url) || JSON.stringify(v).includes('mcp-bridge'));
    }
    if (rec.kind === 'service') return await service.remove(rec, ctx.run);
    // n8n (adapters/n8n.cjs): the credential inside n8n, deleted with the API key; the CLI way cannot delete.
    if (rec.kind === 'n8n') { const a = reg.byId.get('n8n'); return a ? await a.remove(ctx, rec) : false; }
    if (rec.kind === 'claude-hooks') return require('./session.cjs').removeHooks(rec);
    if (rec.kind === 'claude-statusline') return require('./usage.cjs').restoreStatusLine(rec);
    if (require('./usage-providers.cjs').KINDS.includes(rec.kind)) return require('./usage-providers.cjs').undo(ctx, rec);
    if (require('./agent-hooks.cjs').KINDS.includes(rec.kind)) return require('./agent-hooks.cjs').undo(ctx, rec);
    if (rec.kind === 'dir') {
      const base = path.join(ctx.home, '.mevvcrew', 'app');
      if (path.relative(base, rec.path).startsWith('..')) return false;
      fs.rmSync(rec.path, { recursive: true, force: true });
      return true;
    }
  } catch { return false; }
  return false;
}

// The runtime copy, every adapter's MCP entry and the pulse service for these agents. A re-connect (and crew update)
// first undoes what the last run wrote, then writes again. The runtime copy is refreshed by installRuntime, never
// deleted here (connect may be running from it).
async function wire(ctx, reg, agents, prev) {
  const { m, out } = ctx;
  // Writes of local-profile bindings (spec 5.21) are not the device flow's: they stay (lib/local-profiles.cjs).
  // A record of an adapter this version does not know (a newer CLI wrote it, then an older or parallel release updated
  // the computer) is kept as it is so unknown adapters are never dropped. Such a tool's agent and entry stay until a version knows it.
  const unknown = (rec) => (rec.kind === 'json' || rec.kind === 'block') && rec.adapter && !reg.byId.has(rec.adapter);
  const kept = ((prev && prev.writes) || []).filter((rec) => !rec.binding && unknown(rec));
  // n8n's credential and workflow are not undone first: the adapter writes the credential again under its id and
  // leaves the workflow (and the edits made in n8n) alone. Dropped from this connect, its credential goes.
  const n8nPrev = ((prev && prev.writes) || []).find((rec) => rec.kind === 'n8n' && !rec.binding) || null;
  ctx.n8nPrev = agents.some((a) => a.tool === 'n8n') ? n8nPrev : null;
  if (n8nPrev && !ctx.n8nPrev) await undo(ctx, reg, n8nPrev);
  // The pulse service is replaced in place, never removed first: crew update runs inside it (the pulse starts the
  // update), and on Windows a task that is deleted takes the processes it started with it. Only the launcher changes.
  const pulseAgent = agents.find((a) => a.tool === PULSE);
  const pulseOn = Boolean(pulseAgent && !ctx.opts['no-pulse']);
  const prevService = ((prev && prev.writes) || []).find((rec) => rec.kind === 'service' && !rec.binding) || null;
  const replaced = (rec) => pulseOn && rec === prevService;
  if (prev && prev.writes) for (const rec of [...prev.writes].reverse()) if (rec.kind !== 'dir' && rec.kind !== 'n8n' && !rec.binding && !unknown(rec) && !replaced(rec)) await undo(ctx, reg, rec);
  const writes = [ctx.runtimeRecord || installRuntime(ctx), ...kept];
  const methods = {};
  for (const a of agents.filter((x) => x.tool !== PULSE)) {
    const adapter = reg.byId.get(a.tool);
    if (!adapter) continue;
    const r = await adapter.install(ctx, a);
    if (r.records) writes.push(...r.records);
    // n8n out of reach this time (the pulse's update has a short PATH): what is in n8n stays recorded.
    if (r.skipped && a.tool === 'n8n' && ctx.n8nPrev) writes.push(ctx.n8nPrev);
    if (r.skipped) out(m('skipped', { tool: a.tool, reason: r.skipped }));
    else { methods[a.tool] = r.method; out(m('configured', { tool: a.tool, method: r.method })); }
    if (r.note) out(r.note);
    if (r.print) { out(m('print_hint')); out(r.print); }
  }

  // The session mirror (AGT-16) stays on across a re-connect and an update; the hook points at the new copy.
  const claudeAgent = agents.find((x) => x.tool === 'claude');
  const claudeRec = writes.find((w) => w.kind === 'claude-mcp');
  if (prev && (prev.writes || []).some((w) => w.kind === 'claude-hooks') && claudeAgent && claudeRec) {
    const r = require('./session.cjs').installHooks(path.join(claudeRec.dir, 'settings.json'), ctx.hookCmd(claudeAgent.name));
    if (r.record) writes.push(r.record);
  }
  // ADE-01: the status line wrapper stays on too (the undo above put the user's own line back first).
  if (prev && (prev.writes || []).some((w) => w.kind === 'claude-statusline') && claudeRec) {
    const usage = require('./usage.cjs');
    const account = usage.accountOf(claudeRec.dir);
    const r = usage.wrapStatusLine(path.join(claudeRec.dir, 'settings.json'), ctx.usageCmd(account), account);
    if (r.record) writes.push(r.record);
  }
  // ADE-01: and so do the hooks of Gemini CLI, Kimi Code and Vibe.
  require('./usage.cjs').rewireHooks(ctx, prev, writes);

  // ADE-05: the Codex mirror, the Codex and OpenCode permission entries and their launcher stay on too.
  require('./agent-hooks.cjs').rewire(ctx, prev, writes);
  // Ask Crew by default: each client's permission path is on unless turned off on purpose,
  // always behind the project-folder gate (lib/agent-hooks.cjs defaults()). For additional Panos, keep existing hooks intact.
  const added = ctx.skipSharedHooks ? [] : require('./agent-hooks.cjs').defaults(ctx, agents, writes);
  if (added.length) out(m('permission_defaults_on', { list: added.join(', ') }));

  // 3. Pulse service.
  if (pulseOn && !ctx.skipPulseService) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const opts = { home: ctx.home, node: ctx.node, cli: ctx.cli, uid, ...(ctx.platform === 'darwin' && ctx.lsregister ? { lsregister: ctx.lsregister } : {}), ...(ctx.platform === 'win32' ? { build: service.windowsBuild(ctx.osRelease), systemRoot: ctx.env.SystemRoot || ctx.env.SYSTEMROOT || ctx.env.windir || undefined } : {}) };
    try {
      const rec = await service.install(ctx.platform, opts, ctx.run, ctx.sleep ? { sleep: ctx.sleep } : {});
      writes.push(rec);
      // What the old entry had and the new one does not have (0.1.46 and earlier: no launcher) goes.
      for (const f of (prevService && prevService.files) || []) if (!rec.files.includes(f)) { try { fs.unlinkSync(f); } catch { /* gone */ } }
      out(m('pulse_ok', { file: ctx.platform === 'win32' ? service.TASK : rec.files[0] }));
      const legacy = service.plan(ctx.platform, opts).legacy;
      if (legacy && fs.existsSync(legacy)) out(m('pulse_legacy', { file: legacy }));
    } catch (e) {
      // The old entry was not removed: it stays recorded (with what this install wrote), so crew disconnect still finds it.
      if (prevService) writes.push(e.written ? { ...prevService, files: [...new Set([...prevService.files, ...e.written])] } : prevService);
      else if (e.written) writes.push({ kind: 'service', platform: ctx.platform, files: e.written, opts });
      out(m('pulse_failed', { reason: e.message }));
    }
  }
  return { writes, methods };
}

// The most tools one approval offers (the server's MAX_TOOLS in lib/devices.js, the pulse comes on top).
const MAX_TOOLS = 16;
const listOf = (v) => [...new Set(String(v || '').split(',').map((s) => s.trim()).filter(Boolean))];

/* Which tools this connect offers for approval (one-click setup):
 *   --tools a,b   exactly these (the old meaning: anything connected before and left out stops),
 *   --add a,b     what this computer has connected now plus these, so one IDE is added without losing the others,
 *   nothing       every CLI and IDE found on this computer plus what is connected now, offered at once.
 * The approval page shows every offered tool ticked; the person can untick one there. -> {tools, capped?} | {error} */
function planTools(ctx, reg, prev) {
  const { m } = ctx;
  const known = (list) => {
    const bad = list.find((t) => !reg.byId.has(t));
    return bad ? m('unknown_tool', { tool: bad, list: [...reg.byId.keys()].join(', ') }) : null;
  };
  const connected = ((prev && prev.connected && prev.agents) || []).filter((a) => !a.binding && a.tool !== PULSE && reg.byId.has(a.tool)).map((a) => a.tool);
  // An IDE the owner connected from the panel (a binding) keeps that agent: the device flow does not offer it again.
  const boundIde = new Set(((prev && prev.agents) || []).filter((a) => a.binding && (reg.byId.get(a.tool) || {}).ide).map((a) => a.tool));
  let tools;
  if (ctx.opts.tools) {
    tools = listOf(ctx.opts.tools);
    const e = known(tools);
    if (e) return { error: e };
  } else if (ctx.opts.add) {
    const add = listOf(ctx.opts.add);
    const e = known(add);
    if (e) return { error: e };
    tools = [...new Set([...connected, ...add])];
  } else {
    tools = [...new Set([...connected, ...reg.all.filter((a) => !boundIde.has(a.id) && a.detect(ctx)).map((a) => a.id)])];
  }
  if (tools.length <= MAX_TOOLS) return { tools };
  return { tools: tools.slice(0, MAX_TOOLS), capped: tools.slice(MAX_TOOLS) };
}

function pickServerName(wsId, allPanos, prevPano) {
  if (prevPano && prevPano.server_name) return prevPano.server_name;
  const used = new Set((allPanos || []).filter((p) => stateLib.panoIdOf(p) !== wsId).map((p) => p.server_name || 'mevvcrew'));
  if (!used.has('mevvcrew')) return 'mevvcrew';
  const slug = String(wsId || 'pano').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'pano';
  const base = `mevvcrew-${slug}`;
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) {
    const n = `${base}-${i}`;
    if (!used.has(n)) return n;
  }
}

async function connect(ctx) {
  const { m, out } = ctx;
  // The runtime copy comes first: every path connect writes (MCP helpers, the pulse service) points into it.
  try { ctx.runtimeRecord = installRuntime(ctx); } catch (e) { ctx.err(m('failed', { code: e.code || e.message })); return 2; }
  const allPanos = stateLib.listPanos(ctx.home);
  const prev = stateLib.selectPano(ctx.home, ctx.opts.pano) || allPanos[0] || stateLib.load(ctx.home);
  const url = normalizeUrl(ctx.opts.server || ctx.opts.url || (prev && prev.url) || DEFAULT_URL);
  ctx.mcpUrl = url + '/mcp';
  const reg = registry(ctx.home);
  for (const p of reg.problems) ctx.err('adapters.json: ' + p);
  const picked = planTools(ctx, reg, prev);
  if (picked.error) { ctx.err(picked.error); return 2; }
  const tools = picked.tools;
  out(tools.length ? m('detected', { list: tools.join(', ') }) : m('none_detected'));
  if (picked.capped) out(m('tools_capped', { n: MAX_TOOLS, list: picked.capped.join(', ') }));

  // The same computer keeps its local id across all Panos (server key: workspace_id + local_id).
  const localId = (prev && prev.local_id) || stateLib.newLocalId();
  if (!prev) stateLib.save(ctx.home, { version: 1, url, local_id: localId, connected: false, agents: [], writes: [] });

  // Local CLI profiles (spec 5.21): label + hash only. The approval screen asks which Pano each extra one serves.
  const reported = localProfiles.forCode(ctx, localId, tools).slice(0, 16);
  if (reported.some((p) => !p.main)) out(m('profiles_ask', { n: reported.filter((p) => !p.main).length }));
  // One-step pairing: the copied command carries a one-time pairing code (--pair); the
  // server approves this code at once for its owner and Pano. A refused one falls back to the browser approval.
  const pair = typeof ctx.opts.pair === 'string' ? ctx.opts.pair.trim() : '';
  let code;
  try {
    code = await flow.requestCode(url, { local_id: localId, hostname: os.hostname().split('.')[0], os: ctx.platform, arch: os.arch(), cli_version: VERSION, tools, profiles: reported, ...(pair ? { pair_code: pair } : {}) });
  } catch (e) {
    ctx.err(e instanceof UnreachableError ? m('unreachable', { url }) : m('failed', { code: e.code || e.message }));
    return 2;
  }
  const paired = code.pair === 'approved';
  if (paired) out(m('paired'));
  else {
    if (pair) out(m('pair_refused', { reason: code.error || code.pair || 'unknown' }));
    out(m('code', { code: code.user_code }));
    out(m('open', { url: code.verification_uri_complete }));
    out(m('compare'));
    if (!ctx.opts['no-open']) await openBrowser(ctx, code.verification_uri_complete).catch(() => {});
    out(m('waiting'));
  }

  let granted;
  try {
    granted = await flow.pollToken(url, code, { ...(ctx.sleep ? { sleep: ctx.sleep } : {}), immediate: paired });
  } catch (e) {
    if (e.code === 'access_denied') { ctx.err(m('denied')); return 1; }
    if (e.code === 'expired_token') { ctx.err(m('expired')); return 1; }
    ctx.err(m('failed', { code: e.code || e.message }));
    return 2;
  }

  const wsId = granted.workspace && granted.workspace.id ? String(granted.workspace.id) : null;
  const prevPano = (wsId && stateLib.loadPano(ctx.home, wsId))
    || (prev && stateLib.panoIdOf(prev) === wsId ? prev : null);
  const serverName = pickServerName(wsId, allPanos, prevPano);
  const hasOtherService = allPanos.some((p) => stateLib.panoIdOf(p) !== wsId && (p.writes || []).some((w) => w.kind === 'service'));
  const hasOtherHooks = allPanos.some((p) => stateLib.panoIdOf(p) !== wsId && (p.writes || []).some((w) => w.kind === 'perm-hook' || w.kind === 'codex-permission' || w.kind === 'opencode-plugin' || w.kind === 'acp-permission'));

  // 1. Tokens into the keychain, then forget them: the self-test below reads them back from there.
  const agents = granted.agents.map((a) => ({ tool: a.tool, name: a.name }));
  for (const a of granted.agents) await ctx.keychain.set(a.name, a.token);
  for (const a of granted.agents) a.token = undefined;
  // Only remove stale non-binding agents belonging to this Pano; other connected Panos keep their own tokens.
  if (prevPano) for (const old of prevPano.agents || []) if (!old.binding && !agents.some((a) => a.name === old.name)) await ctx.keychain.remove(old.name);
  out(m('keychain_ok', { n: agents.length }));

  // 2-3. MCP entries (named per Pano when additional Panos join) and the shared pulse service.
  const panoCtx = { ...ctx, serverName, skipPulseService: hasOtherService, skipSharedHooks: hasOtherHooks };
  const { writes, methods } = await wire(panoCtx, reg, agents, prevPano);

  const kept = { agents: ((prevPano && prevPano.agents) || []).filter((a) => a.binding), writes: ((prevPano && prevPano.writes) || []).filter((w) => w.binding) };
  const saved = {
    version: 1, url, local_id: localId, connected: true, cli_version: VERSION, server_name: serverName,
    workspace: granted.workspace, machine: granted.machine, device_id: granted.device_id,
    agents: [...agents, ...kept.agents], keychain: { service: ctx.keychain.service, accounts: agents.map((a) => a.name) }, methods,
    writes: [...writes, ...kept.writes], ...(prevPano && prevPano.herdr === true ? { herdr: true } : {}), ...(prevPano && prevPano.usage === true ? { usage: true } : {}),
  };
  stateLib.savePano(ctx.home, saved, { makeDefault: Boolean(ctx.opts.default) });

  // 4. Self-test: every token comes back from the keychain and answers whoami.
  let ok = 0;
  for (const a of agents) {
    const token = await ctx.keychain.get(a.name);
    let status = 'no_token';
    if (token) {
      try { status = (await request(url, 'GET', '/api/whoami', { token })).status; } catch { status = 'unreachable'; }
    }
    if (status === 200) ok++; else ctx.err(m('selftest_failed', { name: a.name, status }));
  }
  // 5. Local profiles (spec 5.21): report them, then claim the bindings the owner made for this computer.
  const st = (wsId && stateLib.loadPano(ctx.home, wsId)) || stateLib.load(ctx.home);
  const syncToken = await ctx.keychain.get((agents.find((a) => a.tool === PULSE) || agents[0] || {}).name || '');
  if (st && syncToken) {
    try {
      const r = await localProfiles.sync(ctx, st, syncToken, { reg, undo: (rec) => undo(ctx, reg, rec), force: true });
      for (const c of r.claimed) out(m('binding_ok', { label: c.label, pano: c.pano, name: c.agent }));
      out(m('profiles_reported', { n: localProfiles.discover(ctx, localId).length }));
    } catch (e) { ctx.err(m('profiles_failed', { reason: e.message })); }
  }
  out(m('connected', { pano: (granted.workspace && granted.workspace.label) || '-', n: ok }));
  return ok === agents.length ? 0 : 1;
}

async function disconnectOne(ctx, reg, prev, remaining) {
  const { m, out } = ctx;
  const url = normalizeUrl(ctx.opts.server || ctx.opts.url || prev.url || DEFAULT_URL);
  ctx.mcpUrl = url + '/mcp';
  let server = 'offline';
  for (const a of (prev.agents || []).filter((x) => !x.binding)) {
    const token = await ctx.keychain.get(a.name);
    if (!token) continue;
    let r;
    try { r = await request(url, 'POST', '/api/device/revoke', { json: {}, token }); } catch { server = 'offline'; break; }
    if (r.status === 200) { server = 'revoked'; break; }
    if (r.status === 401 || r.status === 404) server = 'already';
  }
  for (const a of (prev.agents || []).filter((x) => x.binding)) {
    const token = await ctx.keychain.get(a.name);
    if (!token) continue;
    try { await request(url, 'POST', '/api/device/revoke', { json: {}, token }); } catch { /* the panel can remove it */ }
  }
  if (server === 'offline' && !(prev.agents || []).length) server = 'already';
  const svcRec = (prev.writes || []).find((w) => w.kind === 'service');
  for (const rec of [...(prev.writes || [])].reverse()) {
    if (remaining.length && rec.kind === 'service') continue;
    await undo(ctx, reg, rec);
  }
  if (remaining.length && svcRec) {
    const keeper = remaining[0];
    if (!(keeper.writes || []).some((w) => w.kind === 'service')) {
      keeper.writes = [...(keeper.writes || []), svcRec];
      stateLib.savePano(ctx.home, keeper);
    }
  }
  for (const a of prev.agents || []) await ctx.keychain.remove(a.name);
  stateLib.removePano(ctx.home, stateLib.panoIdOf(prev));
  if (server === 'revoked') out(m('disconnected', { pano: stateLib.panoLabelOf(prev) }));
  else if (server === 'already') out(m('disconnected_already'));
  else { out(m('disconnected_offline')); return 1; }
  return 0;
}

async function disconnect(ctx) {
  const { m, out } = ctx;
  const targets = ctx.opts.pano
    ? [stateLib.loadPano(ctx.home, ctx.opts.pano)].filter(Boolean)
    : stateLib.listPanos(ctx.home);
  if (!targets.length) {
    const fallback = !ctx.opts.pano && stateLib.load(ctx.home);
    if (!fallback) { out(m('not_connected')); return 0; }
    targets.push(fallback);
  }
  const reg = registry(ctx.home);
  let code = 0;
  for (const prev of targets) {
    const pid = stateLib.panoIdOf(prev);
    const remaining = stateLib.listPanos(ctx.home).filter((p) => stateLib.panoIdOf(p) !== pid);
    const rc = await disconnectOne(ctx, reg, prev, remaining);
    if (rc !== 0) code = rc;
  }
  if (!stateLib.listPanos(ctx.home).length && !stateLib.load(ctx.home)) {
    try { fs.unlinkSync(path.join(ctx.home, '.mevvcrew', 'path.json')); } catch { /* none */ }
    for (const d of [path.join(ctx.home, '.mevvcrew', 'app'), path.join(ctx.home, '.mevvcrew', 'bin'), path.join(ctx.home, '.mevvcrew')]) { try { fs.rmdirSync(d); } catch { /* not empty or gone */ } }
  }
  return code;
}

async function status(ctx) {
  const { m, out } = ctx;
  const list = ctx.opts.pano
    ? [stateLib.loadPano(ctx.home, ctx.opts.pano)].filter(Boolean)
    : stateLib.listPanos(ctx.home);
  if (!list.length) { out(m('not_connected')); return 1; }
  for (const prev of list) {
    out(m('status_url', { url: prev.url }));
    out(m('status_pano', { pano: stateLib.panoLabelOf(prev), machine: prev.machine || '-' }));
    for (const a of prev.agents || []) out(m('status_agent', { name: a.name, tool: a.tool, kc: (await ctx.keychain.get(a.name)) ? m('yes') : m('no') }));
  }
  return 0;
}

// One heartbeat from the pulse agent for every connected Pano. Any failure logs one line and returns 0.
async function pulseOnce(ctx) {
  const stamp = () => new Date().toISOString();
  const panos = stateLib.listPanos(ctx.home);
  if (!panos.length) { ctx.out(`${stamp()} crew pulse: not connected`); return 0; }

  const firstConnected = panos[0];
  let readings = null;
  let sessions;
  let usageLines;
  // Crew's answer to the heartbeat names its newest CLI release (cli_latest): a newer one is installed within minutes.
  let latest = null;
  try {
    const stdout = async (cmd, args) => { const r = await ctx.run(cmd, args); if (r.code !== 0) throw new Error(`${cmd} exit ${r.code}`); return r.stdout; };
    if (herdr.enabled(firstConnected, ctx.env)) {
      const h = await herdr.readSessions({ run: ctx.run, env: ctx.env, home: ctx.home, platform: ctx.platform });
      if (h.error) ctx.out(`${stamp()} crew pulse: herdr ${h.error}`); else sessions = h.sessions;
    }
    const usage = require('./usage.cjs');
    if (usage.enabled(firstConnected, ctx.env)) {
      try { usageLines = usage.readUsage({ home: ctx.home, env: ctx.env }); } catch (e) { ctx.out(`${stamp()} crew pulse: usage ${e.message}`); }
    }
    readings = await pulse.readings(ctx.platform, stdout);
  } catch (e) { ctx.out(`${stamp()} crew pulse: cannot read memory (${e.message})`); }

  let updateToken = null;
  for (const prev of panos) {
    const agent = (prev.agents || []).find((a) => a.tool === PULSE);
    if (!agent) continue;
    const token = await ctx.keychain.get(agent.name);
    if (!token) { ctx.out(`${stamp()} crew pulse: no token for ${agent.name}`); continue; }
    if (!updateToken) updateToken = token;
    if (readings) {
      let body = pulse.buildHeartbeat(prev.machine, readings, { sessions, usage: usageLines });
      try {
        let r = await request(prev.url, 'POST', '/api/heartbeat', { json: body, token });
        // A Crew older than ADE-01 refuses the usage field: the pulse goes on without it.
        if (r.status === 400 && body.usage) {
          ctx.out(`${stamp()} crew pulse: usage refused by this Crew, sent without it`);
          const { usage: _u, ...rest } = body; // eslint-disable-line no-unused-vars
          body = rest;
          r = await request(prev.url, 'POST', '/api/heartbeat', { json: body, token });
        }
        // A Crew older than AGT-09 refuses the unknown field: the pulse goes on without the panes.
        if (r.status === 400 && body.sessions) {
          ctx.out(`${stamp()} crew pulse: herdr panes refused by this Crew, sent without them`);
          const { sessions: _s, ...rest } = body; // eslint-disable-line no-unused-vars
          r = await request(prev.url, 'POST', '/api/heartbeat', { json: rest, token });
        }
        if (r.status !== 200) ctx.out(`${stamp()} crew pulse: heartbeat refused ${r.status} ${(r.body && r.body.error) || ''}`);
        else if (r.body && typeof r.body.cli_latest === 'string') latest = r.body.cli_latest;
      } catch (e) { ctx.out(`${stamp()} crew pulse: ${e.message}`); }
    }
    // Local profiles (spec 5.21): a changed list is reported, a pending binding is claimed and wired.
    try {
      ctx.mcpUrl = normalizeUrl(prev.url) + '/mcp';
      const reg = registry(ctx.home);
      const r = await localProfiles.sync(ctx, prev, token, { reg, undo: (rec) => undo(ctx, reg, rec) });
      for (const c of r.claimed) ctx.out(`${stamp()} crew pulse: bound ${c.label} -> ${c.pano} (${c.agent})`);
    } catch (e) { ctx.out(`${stamp()} crew pulse: profiles ${e.message}`); }
    // Project workspaces: the hooks' project index, the device state ("Bu bilgisayarda aç") and the queued device actions.
    try {
      const w = await require('./workspaces.cjs').pulse(ctx, prev, token, { log: (s) => ctx.out(`${stamp()} crew pulse: ${s}`) });
      for (const a of w.actions) ctx.out(`${stamp()} crew pulse: action ${a.id} ${a.status} ${a.code || ''}`);
    } catch (e) { ctx.out(`${stamp()} crew pulse: workspaces ${e.message}`); }
  }
  // Automatic update: a few minutes after Crew names a newer release, else once a day (lib/update.cjs). Never crashes the pulse.
  if (updateToken) {
    try {
      const u = await require('./update.cjs').autoUpdate(ctx, { latest });
      if (u !== 'not due') ctx.out(`${stamp()} crew pulse: update ${u}`);
    } catch (e) { ctx.out(`${stamp()} crew pulse: update ${e.code || 'failed'}`); }
  }
  return 0;
}

// crew runner once | install | uninstall | status (roadmap AGT-07, lib/runner.cjs). `once` always exits 0: a service
// must never crash-loop. The config is ~/.config/mevvcrew/runner.json (CREW_RUNNER_CONFIG overrides).
async function runnerCommand(ctx, sub) {
  const runner = require('./runner.cjs');
  const stamp = () => new Date().toISOString();
  if (sub === 'once') {
    const stdout = async (cmd, args) => { const r = await ctx.run(cmd, args); if (r.code !== 0) throw new Error(`${cmd} exit ${r.code}`); return r.stdout; };
    const r = await runner.once({ env: ctx.env, home: ctx.home, keychain: ctx.keychain, freePct: async () => (await pulse.readings(ctx.platform, stdout)).free });
    ctx.out(`${stamp()} crew runner: ${r.outcome}${r.task ? ' ' + r.task : ''}`);
    return 0;
  }
  const cfg = runner.loadConfig(ctx.env, ctx.home);
  if (sub === 'status') {
    if (!cfg) { ctx.out(ctx.m('runner_no_config', { file: runner.configFile(ctx.env, ctx.home) })); return 1; }
    ctx.out(`agent ${cfg.agent} · ${cfg.client} · machine ${cfg.machine} · ${cfg.repo_dir || cfg.workdir}`);
    return 0;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (sub === 'install') {
    if (!cfg) { ctx.err(ctx.m('runner_no_config', { file: runner.configFile(ctx.env, ctx.home) })); return 2; }
    installRuntime(ctx);
    const files = await runner.installService(ctx.platform, { home: ctx.home, node: ctx.node, cli: ctx.cli, uid }, ctx.run);
    ctx.out(ctx.m('runner_installed', { file: files[0] || 'schtasks' }));
    return 0;
  }
  if (sub === 'uninstall') {
    await runner.removeService(ctx.platform, { home: ctx.home, node: ctx.node, cli: ctx.cli, uid }, ctx.run);
    ctx.out(ctx.m('runner_removed'));
    return 0;
  }
  ctx.err('usage: crew runner once | install | uninstall | status');
  return 2;
}

module.exports = { VERSION, PULSE, PKG_ROOT, MAX_TOOLS, planTools, stableNode, createContext, installRuntime, wire, undo, connect, disconnect, status, pulseOnce, runnerCommand, posixQuote, winQuote, registry, yesNo };
