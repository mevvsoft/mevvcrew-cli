'use strict';
/* Several accounts per CLI, switching without dropping the session (roadmap ADE-03). An account is a
 * local profile folder: Claude Code ~/.claude, ~/.claude-<name> (CLAUDE_CONFIG_DIR), Codex ~/.codex, ~/.codex-<name>
 * (CODEX_HOME). `crew accounts` lists them with their fullest usage window (ADE-01). `crew switch` copies a session
 * into another profile (same id, same relative path, 0600) and resumes it there: `claude --resume <id>` with that
 * CLAUDE_CONFIG_DIR, `codex resume <id>` with that CODEX_HOME. The conversation goes on under the other account's
 * window. Nothing is sent to Crew; the original file stays. */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const usage = require('./usage.cjs');
const handoff = require('./handoff.cjs');

const DIR_RE = { claude: /^\.claude(-[A-Za-z0-9_-]+)?$/, codex: /^\.codex(-[A-Za-z0-9_-]+)?$/ };
const MARKS = { claude: ['settings.json', 'projects', '.credentials.json'], codex: ['config.toml', 'sessions', 'auth.json'] };
const ID_RE = /^[0-9a-f][0-9a-f-]{7,63}$/;
const ENV_KEY = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };

const isProfile = (client, dir) => MARKS[client].some((f) => fs.existsSync(path.join(dir, f)));
function profiles(client, { home, env = process.env }) {
  const dirs = new Set();
  let names = [];
  try { names = fs.readdirSync(home); } catch { /* no home */ }
  for (const n of names) if (DIR_RE[client].test(n)) dirs.add(path.join(home, n));
  if (env[ENV_KEY[client]]) dirs.add(path.resolve(env[ENV_KEY[client]]));
  return [...dirs].filter((d) => { try { return fs.statSync(d).isDirectory() && isProfile(client, d); } catch { return false; } })
    .map((dir) => ({ client, account: usage.accountOf(dir), dir }));
}

/** listAccounts({home, env}) -> [{client, account, dir, fullest}] sorted by client and account. */
function listAccounts({ home, env = process.env, now = Math.floor(Date.now() / 1000) }) {
  const cache = usage.readCache(home, now);
  const out = [];
  for (const client of ['claude', 'codex']) {
    for (const p of profiles(client, { home, env })) {
      const lines = client === 'claude' ? cache.filter((l) => l.account === p.account) : usage.codexLines({ dir: p.dir, account: p.account, now });
      const open = lines.filter((l) => !l.resets_at || l.resets_at > now);
      out.push({ ...p, fullest: open.length ? open.reduce((a, b) => (b.used_pct > a.used_pct ? b : a)) : null });
    }
  }
  return out.sort((a, b) => (a.client + a.account).localeCompare(b.client + b.account));
}

function locate(client, id, list, { home, env }) {
  for (const p of list) {
    const file = client === 'claude'
      ? handoff.findSession({ client, id, home, env, claudeConfigDir: p.dir })
      : handoff.findSession({ client, id, home, env: { ...env, CODEX_HOME: p.dir } });
    if (file) return { profile: p, file };
  }
  return null;
}

/** crew switch --client claude|codex --session <8+ hex> --to <account> [--dry-run] */
async function switchCommand(ctx, opts = {}) {
  const { m, out } = ctx;
  const client = String(opts.client || '');
  const id = String(opts.session || '').toLowerCase();
  if (!ENV_KEY[client] || !ID_RE.test(id) || !opts.to) { out(m('switch_usage')); return 2; }
  const list = profiles(client, { home: ctx.home, env: ctx.env });
  const target = list.find((p) => p.account === String(opts.to));
  if (!target) { out(m('switch_unknown', { account: String(opts.to) })); return 1; }
  const found = locate(client, id, list, { home: ctx.home, env: ctx.env });
  if (!found) { out(m('continue_not_found', { from: handoff.CLIENTS[client], reason: 'not_found' })); return 1; }
  if (found.profile.dir === target.dir) { out(m('switch_same', { account: target.account })); return 2; }
  const rel = path.relative(found.profile.dir, found.file);
  const dest = path.join(target.dir, rel);
  const session = client === 'claude' ? handoff.readClaude(found.file) : handoff.readCodex(found.file);
  const fullId = client === 'claude' ? path.basename(found.file, '.jsonl') : session.id;
  out(m('switch_ready', { from: found.profile.account, to: target.account, id: fullId.slice(0, 8) }));
  if (opts['dry-run']) return 0;
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.copyFileSync(found.file, dest);
  fs.chmodSync(dest, 0o600);
  const args = client === 'claude' ? ['--resume', fullId] : ['resume', fullId];
  const spawn = ctx.spawn || ((cmd, a, o) => spawnSync(cmd, a, o));
  const childEnv = { ...ctx.env, [ENV_KEY[client]]: target.dir };
  // Claude Code's default profile keeps its settings and login in ~/.claude.json beside ~/.claude; with
  // CLAUDE_CONFIG_DIR=~/.claude it reads ~/.claude/.claude.json instead and starts as a fresh install.
  if (client === 'claude' && target.dir === path.join(ctx.home, '.claude')) delete childEnv.CLAUDE_CONFIG_DIR;
  const res = spawn(client, args, { cwd: session.cwd && fs.existsSync(session.cwd) ? session.cwd : (session.cwd || undefined), stdio: 'inherit', env: childEnv, windowsHide: true });
  if (res && res.error) { out(m('continue_failed', { to: handoff.CLIENTS[client], reason: res.error.code || res.error.message })); return 1; }
  return res && Number.isInteger(res.status) ? res.status : 0;
}

/** crew accounts */
async function accountsCommand(ctx) {
  for (const a of listAccounts({ home: ctx.home, env: ctx.env })) {
    ctx.out(`${a.client} ${a.account}  ${a.dir}${a.fullest ? `  ${a.fullest.window} %${Math.round(a.fullest.used_pct)}` : ''}`);
  }
  return 0;
}

module.exports = { profiles, listAccounts, switchCommand, accountsCommand };
