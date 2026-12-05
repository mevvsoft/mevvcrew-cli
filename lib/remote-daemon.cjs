'use strict';
/* Persistent Sub-Second Remote Daemon (Crew 1:1 Zero-Laptop Remote Control).
 *   crew daemon run      run long-poll daemon in foreground (managed by launchd or `crew daemon start`)
 *   crew daemon start    start detached background daemon logging to ~/.mevvcrew/daemon.log
 *   crew daemon stop     stop running daemon cleanly via PID file
 *   crew daemon status   show live status, PID, LaunchAgent state, detected engines, linked projects
 *   crew daemon install  install macOS LaunchAgent com.mevvsoft.crew.daemon (KeepAlive + RunAtLoad)
 *   crew daemon uninstall  remove macOS LaunchAgent
 *
 * Loop behavior:
 *   - Sends initial heartbeat POST /api/device/state with daemon_online: true and detected engines.
 *   - Long-polls GET /api/device/actions/poll?device_id=<id>&wait=25 (wakes <200ms on queued actions).
 *   - On 404/405 (older server), cleanly falls back to calling pulseOnce() every 5s.
 *   - Dispatches `session_send` and `session_cancel` to RemoteSessionManager and delegates `link`,
 *     `open`, `fix`, `ship_autopilot` to workspaces.runAction; acknowledges via POST /api/device/actions/<id>/ack.
 *   - Refreshes POST /api/device/state every 45s so Crew UI always knows the Mac daemon is live. */
const fs = require('node:fs');
const path = require('node:path');
const { spawn: nodeSpawn } = require('node:child_process');
const stateLib = require('./state.cjs');
const workspaces = require('./workspaces.cjs');
const { request, normalizeUrl } = require('./http.cjs');
const { which: defaultWhich } = require('./detect.cjs');
const { RemoteSessionManager, detectEngines } = require('./remote-session.cjs');

const DAEMON_LABEL = 'com.mevvsoft.crew.daemon';
const HEARTBEAT_MS = 45 * 1000;
const LONG_POLL_WAIT_S = 25;
const FALLBACK_POLL_MS = 5 * 1000;
const LONG_POLL_RETRY_AFTER_MS = 60 * 1000;

const pidFile = (home) => path.join(home, '.mevvcrew', 'daemon.pid');
const logFile = (home) => path.join(home, '.mevvcrew', 'daemon.log');
const plistFile = (home) => path.join(home, 'Library', 'LaunchAgents', `${DAEMON_LABEL}.plist`);

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readPid(home) {
  try {
    const raw = fs.readFileSync(pidFile(home), 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const obj = JSON.parse(raw);
      return Number.isInteger(obj.pid) ? obj.pid : null;
    }
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function writePid(home, pid = process.pid) {
  const file = pidFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ pid, started_at: new Date().toISOString() }) + '\n', { mode: 0o600 });
}

function clearPid(home, expectedPid = process.pid) {
  try {
    const cur = readPid(home);
    if (cur === null || cur === expectedPid) fs.unlinkSync(pidFile(home));
  } catch { /* gone */ }
}

function parseActionPayload(action) {
  if (!action || typeof action !== 'object') return {};
  if (action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)) return action.payload;
  if (typeof action.payload === 'string' && action.payload.trim()) {
    try {
      const parsed = JSON.parse(action.payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* ignore invalid JSON */ }
  }
  return {};
}

function launchAgentPlist({ node, cli, home }) {
  const log = logFile(home);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${DAEMON_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(cli)}</string>
    <string>daemon</string>
    <string>run</string>
  </array>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

class RemoteDaemon {
  constructor(opts = {}) {
    this.ctx = opts.ctx;
    this.st = opts.state || stateLib.load(opts.ctx.home);
    this.baseUrl = opts.baseUrl || (this.st && this.st.url ? normalizeUrl(this.st.url) : null);
    this.deviceId = opts.deviceId || (this.st && (this.st.device_id || this.st.local_id || this.st.machine)) || '';
    this.deviceApi = opts.deviceApi || null;
    this.sessionApi = opts.sessionApi || null;
    this.sessionApiForClient = opts.sessionApiForClient || null;
    this.manager = opts.manager || null;
    this.pulseOnceFn = opts.pulseOnceFn || null;
    this.runWorkspaceAction = opts.runWorkspaceAction || ((ctx, st, a, rd) => workspaces.runAction(ctx, st, a, rd));
    this.heartbeatMs = opts.heartbeatMs !== undefined ? opts.heartbeatMs : HEARTBEAT_MS;
    this.waitS = opts.waitS !== undefined ? opts.waitS : LONG_POLL_WAIT_S;
    this.fallbackMs = opts.fallbackMs !== undefined ? opts.fallbackMs : FALLBACK_POLL_MS;
    this.longPollRetryAfterMs = opts.longPollRetryAfterMs !== undefined ? opts.longPollRetryAfterMs : LONG_POLL_RETRY_AFTER_MS;
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now || (() => Date.now());
    this.which = opts.which || defaultWhich;
    this.log = opts.log || ((msg) => { if (this.ctx && this.ctx.out) this.ctx.out(`${new Date().toISOString()} crew daemon: ${msg}`); });

    this.stopped = false;
    this.longPollSupported = true;
    this._longPollDisabledAt = 0;
    this._lastHeartbeatAt = 0;
    this._heartbeatLogged = false;
    this._pollConnectedLogged = false;
    this._lastReadiness = {};
    this._inFlight = new Set();
  }

  detectedEngines() {
    const env = { ...(this.ctx.env || {}), PATH: workspaces.userPath(this.ctx) };
    return detectEngines({ env, platform: this.ctx.platform, which: this.which });
  }

  async sendHeartbeat({ daemonOnline = true } = {}) {
    if (typeof this.deviceApi !== 'function') return null;
    let rd = {};
    try { rd = await workspaces.readiness(this.ctx); } catch { rd = {}; }
    this._lastReadiness = rd;
    let agents = [];
    try { agents = workspaces.agentsHere(this.ctx); } catch { agents = []; }
    const engines = this.detectedEngines();
    const consent = this.st && this.st.actions_consent
      ? (this.st.actions_consent.allowed === true ? 'allowed' : this.st.actions_consent.allowed === false ? 'refused' : 'asked')
      : 'unasked';
    const body = {
      daemon_online: Boolean(daemonOnline),
      engines,
      readiness: rd,
      agents,
      linked: workspaces.linkedSlugs(this.ctx.home),
      consent,
    };
    const r = await this.deviceApi('POST', '/api/device/state', body);
    this._lastHeartbeatAt = this.now();
    if (r && r.status === 200) {
      if (!this._heartbeatLogged) {
        this._heartbeatLogged = true;
        this.log(`POST /api/device/state HTTP 200 (daemon_online=${Boolean(daemonOnline)})`);
      }
      if (r.body && Array.isArray(r.body.actions) && r.body.actions.length) {
        for (const a of r.body.actions.slice(0, 10)) {
          this._dispatchInBackground(a);
        }
      }
    } else {
      this._heartbeatLogged = false;
      this.log(`POST /api/device/state HTTP ${r && r.status ? r.status : 'network_error'}`);
    }
    return r;
  }

  async ackAction(actionId, result = {}) {
    if (typeof this.deviceApi !== 'function' || actionId === undefined || actionId === null) return null;
    const id = encodeURIComponent(String(actionId));
    const payload = {
      status: result.status || 'done',
      ...(result.code ? { code: result.code } : {}),
      ...(result.agent ? { agent: result.agent } : {}),
      ...(result.note ? { note: result.note } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(Number.isInteger(result.pid) ? { pid: result.pid } : {}),
      ...(result.log_path ? { log_path: result.log_path } : {}),
    };
    const r = await this.deviceApi('POST', `/api/device/actions/${id}/ack`, payload);
    if (r && (r.status === 404 || r.status === 405)) {
      return this.deviceApi('POST', `/api/device/actions/${id}`, payload);
    }
    return r;
  }

  async dispatchAction(action) {
    if (!action || typeof action !== 'object') return { status: 'failed', code: 'bad_action' };
    const payload = parseActionPayload(action);
    const kind = String(action.kind || '');
    let res;
    try {
      if (kind === 'session_send') {
        const sendArgs = {
          conversation_id: payload.conversation_id !== undefined ? payload.conversation_id : action.conversation_id,
          project: payload.project || payload.slug || action.project || action.slug || '',
          client: payload.client || payload.engine || payload.agent || action.client || action.agent || 'claude',
          session_key: payload.session_key || action.session_key || undefined,
          prompt: payload.prompt !== undefined ? payload.prompt : (payload.text !== undefined ? payload.text : (payload.message || '')),
          permission_mode: payload.permission_mode || action.permission_mode || undefined,
        };
        const r = await this.manager.send(sendArgs);
        res = r && r.ok
          ? { status: 'done', code: r.code || 'done', ...(r.sessionId ? { note: `session=${r.sessionId}` } : {}) }
          : { status: 'failed', code: (r && r.code) || 'send_failed', error: (r && r.error) || undefined, note: (r && r.error) || undefined };
      } else if (kind === 'session_cancel') {
        const cancelArgs = {
          conversation_id: payload.conversation_id !== undefined ? payload.conversation_id : action.conversation_id,
          session_key: payload.session_key || action.session_key || undefined,
        };
        const r = await this.manager.cancel(cancelArgs);
        res = { status: 'done', code: r && r.cancelled ? 'cancelled' : 'not_running' };
      } else {
        const w = await this.runWorkspaceAction(this.ctx, this.st, action, this._lastReadiness || {});
        res = w || { status: 'failed', code: 'error' };
      }
    } catch (err) {
      res = { status: 'failed', code: 'error', error: err && err.message ? err.message : 'error', note: err && err.message ? err.message : 'error' };
    }
    await this.ackAction(action.id, res);
    const errSuffix = res.status === 'failed' && res.error ? ` (${String(res.error).replace(/\s+/g, ' ').slice(0, 180)})` : '';
    this.log(`action ${action.id} (${kind}) -> ${res.status} ${res.code || ''}${errSuffix}`);
    return res;
  }

  _dispatchInBackground(action) {
    const p = this.dispatchAction(action).catch((err) => {
      this.log(`action ${action && action.id} error: ${err && err.message ? err.message : err}`);
    });
    this._inFlight.add(p);
    p.finally(() => this._inFlight.delete(p));
    return p;
  }

  async pollOnce() {
    if (this.now() - this._lastHeartbeatAt >= this.heartbeatMs) {
      await this.sendHeartbeat({ daemonOnline: true }).catch((e) => this.log(`heartbeat ${e.message}`));
    }

    if (!this.longPollSupported && this.now() - this._longPollDisabledAt >= this.longPollRetryAfterMs) {
      this.longPollSupported = true;
    }

    if (this.longPollSupported && typeof this.deviceApi === 'function') {
      const qs = `device_id=${encodeURIComponent(String(this.deviceId))}&wait=${encodeURIComponent(String(this.waitS))}`;
      const r = await this.deviceApi('GET', `/api/device/actions/poll?${qs}`, undefined, { timeoutMs: (this.waitS + 10) * 1000 });
      if (r && (r.status === 404 || r.status === 405)) {
        this.longPollSupported = false;
        this._longPollDisabledAt = this.now();
        this.log('actions/poll not available (404/405); falling back to 5s pulse loop');
      } else if (r && r.status === 200 && r.body) {
        if (!this._pollConnectedLogged) {
          this._pollConnectedLogged = true;
          this.log('GET /api/device/actions/poll HTTP 200');
        }
        const actions = Array.isArray(r.body.actions)
          ? r.body.actions
          : (r.body.action ? [r.body.action] : (Array.isArray(r.body) ? r.body : []));
        for (const a of actions) {
          if (a && a.kind === 'session_send') {
            this._dispatchInBackground(a);
          } else if (a) {
            await this.dispatchAction(a);
          }
        }
        return { mode: 'long_poll', count: actions.length };
      } else if (r && r.status === 204) {
        if (!this._pollConnectedLogged) {
          this._pollConnectedLogged = true;
          this.log('GET /api/device/actions/poll HTTP 204');
        }
        return { mode: 'long_poll', count: 0 };
      } else {
        this._pollConnectedLogged = false;
        this.log(`GET /api/device/actions/poll HTTP ${r && r.status ? r.status : 'network_error'}`);
        // Transient network / 5xx error: wait briefly so we don't tight-spin.
        await this.sleep(Math.min(this.fallbackMs, 3000));
        return { mode: 'retry', count: 0 };
      }
    }

    // Fallback path for older servers without /api/device/actions/poll.
    if (typeof this.pulseOnceFn === 'function') {
      await this.pulseOnceFn(this.ctx).catch((e) => this.log(`pulse fallback ${e.message}`));
    }
    await this.sleep(this.fallbackMs);
    return { mode: 'fallback', count: 0 };
  }

  async runLoop({ maxIterations = Infinity } = {}) {
    await this.sendHeartbeat({ daemonOnline: true }).catch((e) => this.log(`initial heartbeat ${e.message}`));
    let iter = 0;
    while (!this.stopped && iter < maxIterations) {
      iter++;
      await this.pollOnce().catch((e) => this.log(`poll error ${e.message}`));
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    await this.sendHeartbeat({ daemonOnline: false }).catch(() => {});
    if (this.manager && typeof this.manager.shutdown === 'function') {
      await this.manager.shutdown().catch(() => {});
    }
    await Promise.allSettled([...this._inFlight]);
  }
}

async function resolveDaemonApis(ctx, st) {
  const base = normalizeUrl(st.url);
  const agents = Array.isArray(st.agents) ? st.agents : [];
  const pulseAgent = agents.find((a) => a.tool === 'pulse') || agents[0] || null;
  const deviceToken = pulseAgent ? await ctx.keychain.get(pulseAgent.name).catch(() => null) : null;

  const nonPulse = agents.filter((a) => a.tool !== 'pulse');
  const tokenByTool = new Map();
  const agentNameByTool = new Map();
  let defaultSessionToken = null;
  let defaultSessionAgent = null;

  for (const a of nonPulse) {
    const t = await ctx.keychain.get(a.name).catch(() => null);
    if (!t) continue;
    if (!defaultSessionToken) {
      defaultSessionToken = t;
      defaultSessionAgent = a.name;
    }
    if (a.tool && !tokenByTool.has(a.tool)) {
      tokenByTool.set(a.tool, t);
      agentNameByTool.set(a.tool, a.name);
    }
  }

  const effectiveDeviceToken = deviceToken || defaultSessionToken;
  const effectiveDefaultSession = defaultSessionToken || deviceToken;
  if (!effectiveDeviceToken) return null;

  const makeApi = (tok) => (method, p, json, extra = {}) => request(base, method, p, { json, token: tok, ...extra }).catch(() => null);
  const deviceApi = makeApi(effectiveDeviceToken);
  const defaultApi = makeApi(effectiveDefaultSession);
  const apiByClient = (client) => {
    const t = tokenByTool.get(client);
    return t ? makeApi(t) : defaultApi;
  };
  const agentNameFor = (client) => agentNameByTool.get(client) || defaultSessionAgent || (pulseAgent && pulseAgent.name) || 'claude';
  const claudeWrite = (st.writes || []).find((w) => w.kind === 'claude-mcp' && !w.binding);

  return {
    base,
    deviceApi,
    defaultApi,
    apiByClient,
    agentNameFor,
    claudeConfigDir: claudeWrite && claudeWrite.dir ? claudeWrite.dir : null,
  };
}

async function runForeground(ctx) {
  const st = stateLib.selectPano(ctx.home, (ctx.opts && ctx.opts.pano) || (ctx.env && ctx.env.CREW_PANO) || null);
  if (!st || !st.connected) {
    ctx.err('crew daemon: not connected. Run `crew connect` first.');
    return 1;
  }
  const apis = await resolveDaemonApis(ctx, st);
  if (!apis) {
    ctx.err('crew daemon: no agent token found in keychain.');
    return 1;
  }

  const fullEnv = { ...(ctx.env || {}), PATH: workspaces.userPath(ctx) };
  const manager = new RemoteSessionManager({
    home: ctx.home,
    api: apis.defaultApi,
    apiForClient: apis.apiByClient,
    env: fullEnv,
    platform: ctx.platform,
    hookCmd: ctx.hookCmd,
    claudeConfigDir: apis.claudeConfigDir,
    agentNameFor: apis.agentNameFor,
    mcpServersFor: (engine) => {
      if (!ctx.bridgeEntry) return [];
      const agent = apis.agentNameFor(engine);
      const entry = ctx.bridgeEntry(agent);
      return [{ name: 'mevvcrew', command: entry.command, args: entry.args, env: [] }];
    },
    machine: st.machine || null,
    log: (msg) => ctx.out(`${new Date().toISOString()} crew daemon: ${msg}`),
  });

  const daemon = new RemoteDaemon({
    ctx,
    state: st,
    baseUrl: apis.base,
    deviceApi: apis.deviceApi,
    sessionApi: apis.defaultApi,
    sessionApiForClient: apis.apiByClient,
    manager,
    pulseOnceFn: (c) => require('./connect.cjs').pulseOnce(c),
  });

  writePid(ctx.home, process.pid);
  const onSignal = () => {
    daemon.stop().catch(() => {});
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    ctx.out(`${new Date().toISOString()} crew daemon: online (pid=${process.pid}, engines=${daemon.detectedEngines().join(',') || 'none'})`);
    await daemon.runLoop();
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await daemon.stop().catch(() => {});
    clearPid(ctx.home, process.pid);
  }
  return 0;
}

async function startBackground(ctx) {
  const existing = readPid(ctx.home);
  if (existing && pidAlive(existing)) {
    ctx.out(`crew daemon: already running (pid ${existing})`);
    return 0;
  }
  const cliPath = fs.existsSync(ctx.cli) ? ctx.cli : path.join(__dirname, '..', 'cli.cjs');
  const log = logFile(ctx.home);
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(log, 'a', 0o600);
  try { fs.chmodSync(log, 0o600); } catch { /* windows */ }
  const child = (ctx.spawnImpl || nodeSpawn)(ctx.node, [cliPath, 'daemon', 'run'], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...(ctx.env || {}), PATH: workspaces.userPath(ctx) },
    windowsHide: true,
  });
  try { fs.closeSync(fd); } catch { /* ignore */ }
  return new Promise((resolve) => {
    child.once('error', (err) => {
      ctx.err(`crew daemon: failed to start (${err && err.message ? err.message : 'spawn_error'})`);
      resolve(1);
    });
    child.once('spawn', () => {
      child.unref();
      ctx.out(`crew daemon: started (pid ${child.pid}, log ${log})`);
      resolve(0);
    });
  });
}

async function stopDaemon(ctx) {
  const pid = readPid(ctx.home);
  if (!pid || !pidAlive(pid)) {
    clearPid(ctx.home, pid);
    ctx.out('crew daemon: not running');
    return 0;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  for (let i = 0; i < 30; i++) {
    if (!pidAlive(pid)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  clearPid(ctx.home, pid);
  ctx.out(`crew daemon: stopped (pid ${pid})`);
  return 0;
}

async function installDaemon(ctx) {
  if (ctx.platform !== 'darwin') {
    ctx.err('crew daemon install: LaunchAgent installation is currently supported on macOS (darwin). Use `crew daemon start` on other platforms.');
    return 2;
  }
  const cliPath = fs.existsSync(ctx.cli) ? ctx.cli : path.join(__dirname, '..', 'cli.cjs');
  const plist = plistFile(ctx.home);
  const log = logFile(ctx.home);
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  fs.writeFileSync(plist, launchAgentPlist({ node: ctx.node, cli: cliPath, home: ctx.home }), { mode: 0o644 });

  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  await ctx.run('launchctl', ['bootout', `gui/${uid}`, plist]).catch(() => ({ code: 0 }));
  const r = await ctx.run('launchctl', ['bootstrap', `gui/${uid}`, plist]);
  if (r.code !== 0) {
    ctx.err(`crew daemon install: launchctl bootstrap failed (exit ${r.code}): ${r.stderr || ''}`);
    return 1;
  }
  ctx.out(`crew daemon: installed LaunchAgent ${DAEMON_LABEL} (${plist})`);
  ctx.out(`crew daemon: logs -> ${log}`);
  return 0;
}

async function uninstallDaemon(ctx) {
  const plist = plistFile(ctx.home);
  if (ctx.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    await ctx.run('launchctl', ['bootout', `gui/${uid}`, plist]).catch(() => ({ code: 0 }));
  }
  try { fs.unlinkSync(plist); } catch { /* gone */ }
  await stopDaemon(ctx);
  ctx.out(`crew daemon: uninstalled ${DAEMON_LABEL}`);
  return 0;
}

function statusDaemon(ctx) {
  const pid = readPid(ctx.home);
  const running = Boolean(pid && pidAlive(pid));
  const plist = plistFile(ctx.home);
  const installed = fs.existsSync(plist);
  const env = { ...(ctx.env || {}), PATH: workspaces.userPath(ctx) };
  const engines = detectEngines({ env, platform: ctx.platform });
  const linked = workspaces.linkedSlugs(ctx.home);
  const info = {
    running,
    pid: running ? pid : null,
    label: DAEMON_LABEL,
    installed,
    plist: installed ? plist : null,
    log: logFile(ctx.home),
    engines,
    linked_projects: linked,
  };
  if (ctx.opts && ctx.opts.json) {
    ctx.out(JSON.stringify(info, null, 2));
  } else {
    ctx.out(`crew daemon: ${running ? `running (pid ${pid})` : 'stopped'}`);
    ctx.out(`  launchd: ${installed ? `installed (${plist})` : 'not installed'}`);
    ctx.out(`  engines: ${engines.length ? engines.join(', ') : 'none'}`);
    ctx.out(`  linked:  ${linked.length ? linked.join(', ') : 'none'}`);
    ctx.out(`  log:     ${info.log}`);
  }
  return running ? 0 : 1;
}

async function daemonCommand(ctx, sub) {
  if (sub === 'run') return runForeground(ctx);
  if (sub === 'start') return startBackground(ctx);
  if (sub === 'stop') return stopDaemon(ctx);
  if (sub === 'status') return statusDaemon(ctx);
  if (sub === 'install') return installDaemon(ctx);
  if (sub === 'uninstall') return uninstallDaemon(ctx);
  ctx.err('usage: crew daemon run | start | stop | status | install | uninstall');
  return 2;
}

module.exports = {
  DAEMON_LABEL,
  HEARTBEAT_MS,
  LONG_POLL_WAIT_S,
  FALLBACK_POLL_MS,
  pidFile,
  logFile,
  plistFile,
  readPid,
  writePid,
  clearPid,
  pidAlive,
  launchAgentPlist,
  RemoteDaemon,
  daemonCommand,
  statusDaemon,
  installDaemon,
  uninstallDaemon,
};
