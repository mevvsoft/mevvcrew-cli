'use strict';
/* A headless, steerable agent session.
 * `crew launch claude --headless --project <slug> [--cwd DIR]`, started by "Bu bilgisayarda aç" when nobody is at the
 * keyboard (lib/workspaces.cjs). Claude Code runs with stream-json in and out, in the connected Claude profile, so the
 * mirror hooks report the session under the project; its permission questions go to the phone through a
 * PermissionRequest hook given in --settings for this process only. This supervisor is the only steering path (CREW_HEADLESS=1 keeps the Stop hook out): every
 * 5 seconds it asks Crew for the messages to its agent (DMs and the project thread, from people who may command it,
 * lib/session-steer.js) and writes each one in as the next user message. "dur" or "stop" ends the session; 12 hours
 * without a message too. The session's text is never logged here and never sent by this process: what the session
 * says goes only through the hooks (state, tool names, end-to-end sealed content when crew e2e is on). */
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn: nodeSpawn } = require('node:child_process');
const stateLib = require('./state.cjs');
const { request, normalizeUrl } = require('./http.cjs');

const POLL_MS = 5000;
const IDLE_END_MS = 12 * 3600 * 1000;
const STOP_WORDS = new Set(['dur', 'stop']);
const MAX_MSG = 4000;
const pidFile = (home, slug) => path.join(home, '.mevvcrew', 'headless', `${slug}.json`);

function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
/** running(home, slug) -> pid of the live supervisor of this project, or null. */
function running(home, slug) {
  try { const r = JSON.parse(fs.readFileSync(pidFile(home, slug), 'utf8')); return Number.isInteger(r.pid) && alive(r.pid) ? r.pid : null; } catch { return null; }
}

const userLine = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';

/** run(ctx, {entry, file, cwd, env, slug}) -> exit code. */
async function run(ctx, { entry, file, cwd, env, slug }) {
  const { m, out } = ctx;
  if (entry.id !== 'claude') { out(m('project_open_failed', { slug: slug || '-', reason: m('open_err_needs_screen') })); return 2; }
  const st = stateLib.load(ctx.home);
  const agent = st && st.connected ? (st.agents || []).find((a) => a.tool === 'claude' && !a.binding) : null;
  const token = agent ? await ctx.keychain.get(agent.name).catch(() => null) : null;
  if (!token) { out(m('project_open_failed', { slug: slug || '-', reason: m('open_err_not_connected') })); return 1; }
  if (slug && running(ctx.home, slug)) { out(m('project_opened', { slug, dir: cwd, how: m('open_how_headless', { name: entry.name }) })); return 0; }
  const base = normalizeUrl(st.url);
  const api = (method, p, json) => request(base, method, p, { json, token }).catch(() => null);
  // The profile crew connect wired (its hooks mirror the session); never another one.
  const rec = (st.writes || []).find((w) => w.kind === 'claude-mcp' && !w.binding);
  const childEnv = { ...env, CREW_CLIENT: 'claude', CREW_HEADLESS: '1', ...(slug ? { CREW_PROJECT: slug } : {}), ...(rec && rec.dir ? { CLAUDE_CONFIG_DIR: rec.dir } : {}) };
  const first = await api('GET', '/api/session/steer');
  let cursor = first && first.status === 200 ? Number(first.body.cursor) || 0 : 0;
  // Permission cards to the phone for this session only: a PermissionRequest hook in --settings (the profile stays as
  // it is). Claude Code runs it when it would ask; the phone answers through Crew (lib/session.cjs, metadata only).
  const perm = ctx.hookCmd ? { hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: `${ctx.hookCmd(agent.name)} --client claude --timeout 90`, timeout: 120 }] }] } } : null;
  // Permission mode default: the profile's own auto mode does not decide, the remote approval card does.
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'default', ...(perm ? ['--settings', JSON.stringify(perm)] : [])];
  const child = (ctx.spawn || nodeSpawn)(file, args,
    { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  if (slug) {
    fs.mkdirSync(path.dirname(pidFile(ctx.home, slug)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pidFile(ctx.home, slug), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
  }
  let ended = false;
  let lastMsg = Date.now();
  const end = () => { if (!ended) { ended = true; try { child.stdin.end(); } catch { /* gone */ } } };
  const send = (text) => { if (!ended) { try { child.stdin.write(userLine(text)); } catch { end(); } } };
  // The output is read and dropped: only the end of a turn matters here.
  readline.createInterface({ input: child.stdout }).on('line', () => {});
  child.stdin.on('error', () => { ended = true; });
  const exited = new Promise((resolve) => { child.on('close', (code) => resolve(code === null ? 1 : code)); child.on('error', () => resolve(1)); });
  send(m('headless_ready'));
  const q = slug ? `&project=${encodeURIComponent(slug)}` : '';
  let stop = false;
  exited.then(() => { stop = true; });
  // A stop from outside (SIGTERM, SIGINT, SIGHUP) ends the session the same way as "dur": the CLI finishes its turn hooks.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, end);
  while (!stop) {
    await new Promise((r) => setTimeout(r, Number(ctx.env && ctx.env.CREW_POLL_MS) || POLL_MS));
    if (stop) break;
    const r = await api('GET', `/api/session/steer?since_id=${cursor}${q}`);
    if (r && r.status === 200) {
      cursor = Number(r.body.cursor) || cursor;
      for (const x of (r.body.messages || []).filter((y) => y && typeof y.body === 'string' && y.body.trim())) {
        lastMsg = Date.now();
        if (STOP_WORDS.has(x.body.trim().toLowerCase())) { end(); break; }
        send(`@${x.from}: ${x.body}`.slice(0, MAX_MSG));
      }
    }
    if (Date.now() - lastMsg > IDLE_END_MS) end();
  }
  const code = await exited;
  if (slug) { try { if (JSON.parse(fs.readFileSync(pidFile(ctx.home, slug), 'utf8')).pid === process.pid) fs.unlinkSync(pidFile(ctx.home, slug)); } catch { /* gone */ } }
  return code;
}

module.exports = { run, running, userLine, pidFile, STOP_WORDS };
