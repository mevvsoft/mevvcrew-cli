'use strict';
/* herdr panes as agent sessions (roadmap AGT-09). herdr is a terminal multiplexer for coding agents: it knows which
 * agent runs in which pane and whether it is idle, working, blocked (an approval or a question waits), done or
 * unknown. With this device's switch on (`crew herdr on`, or CREW_PULSE_HERDR=1 in the pulse's environment), the
 * pulse runs the read-only `herdr agent list` once a minute and sends one line per agent pane: the pane id, the agent
 * kind, its state and the herdr name. Never the pane title, the working directory, the screen or the session id:
 * those can hold code or customer text. herdr missing, its server stopped or odd output: null, the pulse goes on.
 * Off by default. The server shows the lines only with its own switch (CREW_HERDR_SESSIONS=1). */
const fs = require('node:fs');
const path = require('node:path');
const { which } = require('./detect.cjs');

const STATES = ['idle', 'working', 'blocked', 'done', 'unknown'];
// herdr agent kinds -> the client names Crew knows (the heartbeat's clients). Every other kind is 'other'.
const KIND_TO_CLIENT = { claude: 'claude', codex: 'codex', gemini: 'gemini', kimi: 'kimi', agy: 'antigravity' };
const MAX_SESSIONS = 32;
const PANE_RE = /^[A-Za-z0-9_-]{1,24}:p[0-9]{1,6}$/;
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const TIMEOUT_MS = 5000;

// The device's switch: device.json {"herdr": true} (crew herdr on) or CREW_PULSE_HERDR=1.
const enabled = (state, env = process.env) => env.CREW_PULSE_HERDR === '1' || !!(state && state.herdr === true);

// A service (launchd, systemd) runs with a bare PATH, so the usual install folders are looked at too.
function findHerdr({ env = process.env, home, platform = process.platform } = {}) {
  const own = String(env.CREW_HERDR_BIN || '');
  const runnable = (p) => { try { const st = fs.statSync(p); return st.isFile() && (platform === 'win32' || (st.mode & 0o111) !== 0); } catch { return false; } };
  if (own) return path.isAbsolute(own) && runnable(own) ? own : null;
  const onPath = which('herdr', { env, platform });
  if (onPath) return onPath;
  if (platform === 'win32') return null;
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin', ...(home ? [path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin')] : [])];
  for (const d of dirs) if (runnable(path.join(d, 'herdr'))) return path.join(d, 'herdr');
  return null;
}

// `herdr agent list` JSON -> [{source, pane, kind, client, state, name?}] sorted by pane, or null when it is not that.
function parseAgentList(text) {
  let doc;
  try { doc = JSON.parse(String(text)); } catch { return null; }
  const list = doc && doc.result && Array.isArray(doc.result.agents) ? doc.result.agents : (doc && Array.isArray(doc.agents) ? doc.agents : null);
  if (!list) return null;
  const byPane = new Map();
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const pane = String(a.pane_id || '');
    const kind = String(a.agent || '').toLowerCase();
    if (!PANE_RE.test(pane) || !NAME_RE.test(kind) || byPane.has(pane)) continue;
    const state = STATES.includes(a.agent_status) ? a.agent_status : 'unknown';
    const line = { source: 'herdr', pane, kind, client: KIND_TO_CLIENT[kind] || 'other', state };
    if (typeof a.name === 'string' && NAME_RE.test(a.name)) line.name = a.name;
    byPane.set(pane, line);
  }
  return [...byPane.values()].sort((x, y) => (x.pane < y.pane ? -1 : x.pane > y.pane ? 1 : 0)).slice(0, MAX_SESSIONS);
}

// One read. `run(cmd, args, opts)` resolves {code, stdout}. Returns {sessions} or {error} (never throws).
async function readSessions({ run, env = process.env, home, platform = process.platform } = {}) {
  const bin = findHerdr({ env, home, platform });
  if (!bin) return { error: 'herdr_not_found' };
  let r;
  try { r = await run(bin, ['agent', 'list'], { timeoutMs: TIMEOUT_MS }); } catch { return { error: 'herdr_failed' }; }
  if (!r || r.code !== 0) return { error: r && r.code === 124 ? 'herdr_timeout' : 'herdr_unavailable' };
  const sessions = parseAgentList(r.stdout);
  return sessions ? { sessions, bin } : { error: 'herdr_output' };
}

// crew herdr on | off | status. on/off only flip device.json's switch; status reads herdr once and shows what the
// pulse would send (pane, kind, state), nothing else.
async function command(ctx, sub) {
  const stateLib = require('./state.cjs');
  const { m, out } = ctx;
  const prev = stateLib.load(ctx.home);
  if (!prev || !prev.connected) { out(m('not_connected')); return 1; }
  if (sub === 'on' || sub === 'off') {
    stateLib.save(ctx.home, { ...prev, herdr: sub === 'on' });
    out(m(sub === 'on' ? 'herdr_on' : 'herdr_off'));
    return 0;
  }
  if (sub !== 'status') { out(m('herdr_usage')); return 2; }
  out(m(enabled(prev, ctx.env) ? 'herdr_status_on' : 'herdr_status_off'));
  const r = await readSessions({ run: ctx.run, env: ctx.env, home: ctx.home, platform: ctx.platform });
  if (r.error) { out(m('herdr_read_failed', { reason: r.error })); return 1; }
  out(m('herdr_read', { n: r.sessions.length, bin: r.bin }));
  for (const s of r.sessions) out(`  ${s.pane} ${s.kind} ${s.state}${s.name ? ' ' + s.name : ''}`);
  return 0;
}

module.exports = { STATES, KIND_TO_CLIENT, MAX_SESSIONS, PANE_RE, NAME_RE, enabled, findHerdr, parseAgentList, readSessions, command };
