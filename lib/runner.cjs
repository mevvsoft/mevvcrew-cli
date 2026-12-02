'use strict';
/* crew runner (spec 5.13, 5.17; roadmap AGT-07): headless work for one connected agent on this computer.
 * `crew runner once` (launchd/systemd/schtasks every minute) takes at most one task and runs the agent's CLI
 * (Codex or Claude Code) without a terminal. The rules are the coordinator bridge's task runner, so the two never
 * diverge (coordinator/crew_bridge.py pick_task, task_run):
 *   - opt-in: an open, unowned task tagged owner-<agent> AND auto, never one tagged manual. A task a person handed to
 *     the agent from an issue (owner = the agent, in_progress, tagged gitlab or github, INT-12) counts too.
 *   - project lock: a task someone else is working on keeps its project tags busy; a repo dir has one run at a time.
 *   - max concurrent runs (slot locks shared by every runner on this computer), a free-memory gate, a time limit
 *     with resume on the next pass, a "dur"/"stop" note or a status change stops the run.
 *   - outward steps (store, publishing, payment, activation, live servers or databases) are only prepared: the run is
 *     told to ask for a Crew approval and set waiting_approval.
 *   - the heavy slot of the machine is leased first (RES-02); no Crew, no run.
 * A merge or pull request URL in the run's last message is reported with POST /api/tasks/<id>/dev-links (F1's
 * INT-12 interface in progress.md), else added to the task as a pr link. The token reaches the CLI only in its
 * environment; it is never in argv, a file or a log line, and the prompt is never logged. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn: nodeSpawn, spawnSync } = require('node:child_process');
const { request: httpRequest, normalizeUrl, DEFAULT_URL } = require('./http.cjs');
const failover = require('./failover.cjs');
const usage = require('./usage.cjs');
const { which } = require('./detect.cjs');

const DEFAULTS = { client: 'codex', timeout_s: 3 * 3600, ttl_s: 900, renew_s: 60, min_free_pct: 30, max_concurrent: 2, cooldown_s: 6 * 3600 };
const AUTO_TAG = 'auto';
const MANUAL_TAG = 'manual';
const NON_PROJECT_TAGS = new Set([AUTO_TAG, MANUAL_TAG, 'legacy-board']);
const INTAKE_TAGS = ['gitlab', 'github'];
const STOP_WORDS = new Set(['dur', 'stop']);
const MAX_FAILURES = 3;
const AGENT_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
// Same list as the coordinator bridge (OUTWARD_RE): the run only prepares these.
const OUTWARD_RE = /(app ?store|play (console|store)|mağaza|incelemeye gönder|review submission|submit|yayınla|yayına al|publish|\bpost\b|paylaş|ödeme|payment|satın al|purchase|fatura|aktive|etkinleştir|activate|enable product|canlı|production|\bprod\b|veritaban|database|\bdb\b|sunucu|server|deploy|dağıt|uzak erişim|remote rule|dns|hesap aç|create account|kayıt ol|sign ?up)/i;
const PR_RE = /https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~\/-]+?\/(?:-\/merge_requests|pull)\/\d+/g;

const configFile = (env, home) => env.CREW_RUNNER_CONFIG || path.join(home, '.config', 'mevvcrew', 'runner.json');
const expand = (home, p) => (String(p || '').startsWith('~/') ? path.join(home, String(p).slice(2)) : String(p || ''));

function loadConfig(env, home) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(configFile(env, home), 'utf8')); } catch { return null; }
  const c = { ...DEFAULTS, ...raw };
  if (!AGENT_RE.test(String(c.agent || '')) || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(String(c.machine || ''))) return null;
  if (!['codex', 'claude'].includes(c.client)) return null;
  // Ajan sırası: other CLIs' binaries, {cursor: '/path/cursor-agent'} (their own names on PATH otherwise).
  c.commands = c.commands && typeof c.commands === 'object' && !Array.isArray(c.commands) ? Object.fromEntries(Object.entries(c.commands).filter(([k, v]) => failover.CLIENTS[k] && typeof v === 'string' && v)) : {};
  c.workdir = expand(home, c.workdir || '~/.mevvcrew/jobs');
  c.repo_dir = c.repo_dir ? expand(home, c.repo_dir) : null;
  c.rules_file = c.rules_file ? expand(home, c.rules_file) : null;
  c.claude_config_dir = c.claude_config_dir ? expand(home, c.claude_config_dir) : null;
  // AGT-14: worktrees only with a repo; base_ref is a plain ref name (never an option).
  c.worktrees = c.worktrees === true && !!c.repo_dir;
  c.base_ref = typeof c.base_ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(c.base_ref) ? c.base_ref : null;
  for (const k of ['timeout_s', 'ttl_s', 'renew_s', 'min_free_pct', 'max_concurrent', 'cooldown_s']) c[k] = Number(c[k]);
  return c;
}

/* --- AGT-14: one git worktree per task. With repo_dir and "worktrees": true each task runs in
 * <workdir>/wt/<task id> on branch crew/<task id> (the name F1's INT-12 webhook falls back to), made from base_ref
 * (default HEAD). Tasks on the same repo then run side by side and the repo lock is not needed. A worktree that is
 * still clean and has no new commit after the run is removed again (git worktree remove, git branch -d: both refuse
 * anything with work in it); otherwise it stays for the review and for a resume. --- */
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true });
  return { code: r.status === null ? 1 : r.status, out: String(r.stdout || '').trim() };
}
function worktreeFor(cfg, taskId) {
  if (!TASK_ID_RE.test(taskId)) return { error: 'bad task id' };
  const dir = path.join(cfg.workdir, 'wt', taskId);
  const branch = `crew/${taskId}`;
  if (fs.existsSync(path.join(dir, '.git'))) return { dir, branch, reused: true };
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const base = cfg.base_ref || 'HEAD';
  const has = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cfg.repo_dir).code === 0;
  const r = git(has ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, base], cfg.repo_dir);
  if (r.code !== 0) return { error: 'worktree add failed' };
  return { dir, branch, base, reused: false };
}
function cleanWorktree(cfg, wt) {
  const dirty = git(['status', '--porcelain'], wt.dir).out !== '';
  const ahead = wt.base ? Number(git(['rev-list', '--count', `${wt.base}..HEAD`], wt.dir).out || '0') : 1;
  if (dirty || ahead > 0) return false;
  if (git(['worktree', 'remove', wt.dir], cfg.repo_dir).code !== 0) return false;
  git(['branch', '-d', wt.branch], cfg.repo_dir);
  return true;
}

/* --- locks: an O_EXCL file holding the pid; a dead pid is taken over --- */
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function lock(dir, name) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name + '.lock');
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return { file, release: () => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file); } catch { /* gone */ } } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(file, 'utf8')) || 0;
      if (pid && alive(pid)) return null;
      try { fs.unlinkSync(file); } catch { /* raced */ }
    }
  }
  return null;
}

/* --- state: per task memo (resume, failures, cooldown), never a token --- */
const stateFile = (home, agent) => path.join(home, '.mevvcrew', 'runner', `state-${agent}.json`);
function readState(home, agent) { try { return JSON.parse(fs.readFileSync(stateFile(home, agent), 'utf8')); } catch { return {}; } }
function writeState(home, agent, s) {
  fs.mkdirSync(path.dirname(stateFile(home, agent)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile(home, agent), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
}

const projectTags = (t) => (t.tags || []).filter((x) => !NON_PROJECT_TAGS.has(x) && !x.startsWith('owner-'));
// ADE-02: a "continue a session in another agent" task from the board: tag continue, next step continue:<client>:<8 hex>.
const CONTINUE_RE = /^continue:(claude|codex):([0-9a-f]{8})$/;
function continueOf(t) {
  const m = (t.tags || []).includes('continue') ? CONTINUE_RE.exec(String(t.next_step || '')) : null;
  return m ? { from: m[1], id: m[2] } : null;
}
const outwardStep = (t) => OUTWARD_RE.test(`${t.title || ''}\n${t.next_step || ''}`);
// Ajan sırası, elle devam: a session's "Cursor'da aç" from the board: tag open, next step open:<editor>:<client>:<8 hex>.
const OPEN_RE = /^open:([a-z][a-z-]{1,15}):(claude|codex):([0-9a-f]{8})$/;
function openOf(t) {
  const m = (t.tags || []).includes('open') ? OPEN_RE.exec(String(t.next_step || '')) : null;
  return m && failover.EDITORS[m[1]] ? { editor: m[1], from: m[2], id: m[3] } : null;
}
// The brief goes to <dir>/.crew/handoff.md (0600, kept out of git through info/exclude), then the editor opens the
// folder: its launcher on PATH, else the macOS app. The editor gets no Crew token. Returns true when it started.
async function placeAndOpen({ dir, taskId, brief, client, env, home, spawn }) {
  const crewDir = path.join(dir, '.crew');
  fs.mkdirSync(crewDir, { recursive: true, mode: 0o700 });
  const file = path.join(crewDir, 'handoff.md');
  fs.writeFileSync(file, failover.handoffText(taskId, brief), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  const common = git(['rev-parse', '--git-common-dir'], dir);
  if (common.code === 0 && common.out) {
    const ex = path.join(path.resolve(dir, common.out), 'info', 'exclude');
    let cur = '';
    try { cur = fs.readFileSync(ex, 'utf8'); } catch { /* none yet */ }
    if (!cur.split('\n').includes('.crew/')) { fs.mkdirSync(path.dirname(ex), { recursive: true }); fs.appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}.crew/\n`); }
  }
  const l = failover.editorLaunch(client, dir, { which: (b) => which(b, { env }), exists: (f) => fs.existsSync(f) });
  if (!l) return false;
  // The editor joins the person's running app: their own HOME (the service's), else the runner's home.
  const edEnv = { PATH: env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: env.HOME || home, LANG: env.LANG || 'en_US.UTF-8' };
  for (const k of KEEP_ENV) if (typeof env[k] === 'string' && env[k]) edEnv[k] = env[k];
  return new Promise((resolve) => {
    let c;
    // visible on purpose: the editor the person works in.
    try { c = spawn(l.cmd, l.args, { cwd: dir, env: edEnv, detached: true, stdio: 'ignore' }); } catch { resolve(false); return; }
    c.once('error', () => resolve(false));
    c.once('spawn', () => { c.unref(); resolve(true); });
  });
}

// The bridge's pick_task: own interrupted run first, then opt-in tasks, never into a busy project.
function pickTask(tasks, agent, memo, now) {
  for (const t of tasks) {
    const m = memo[t.id] || {};
    if (t.owner === agent && t.status === 'in_progress' && m.resume) return { task: t, resume: true };
  }
  const busy = new Set();
  for (const t of tasks) {
    if (t.owner && t.owner !== agent && t.status === 'in_progress') for (const p of projectTags(t)) busy.add(p);
  }
  const cands = [];
  for (const t of tasks) {
    const tags = t.tags || [];
    const m = memo[t.id] || {};
    if (tags.includes(MANUAL_TAG)) continue;
    if (m.cooldown_until > now && m.updated_at === t.updated_at) continue;
    if (projectTags(t).some((p) => busy.has(p))) continue;
    const optIn = !t.owner && t.status === 'open' && tags.includes(`owner-${agent}`) && tags.includes(AUTO_TAG);
    const handed = t.owner === agent && t.status === 'in_progress' && tags.some((x) => INTAKE_TAGS.includes(x)) && !m.ran;
    if (optIn || handed) cands.push(t);
  }
  cands.sort((a, b) => (a.priority ?? 2) - (b.priority ?? 2) || String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.id.localeCompare(b.id));
  return cands[0] ? { task: cands[0], resume: false } : null;
}

function promptFor(cfg, task, rules, issues = []) {
  const linked = issues.length ? `Linked issues: ${issues.map((l) => l.url || l.display_ref || l.ref).filter(Boolean).join(', ')}\n` : '';
  const prepare = outwardStep(task)
    ? '\nThis task\'s step acts outside (store, publishing, payment, activation, live server or database). Only prepare: collect and check what is needed, do nothing outside. Then ask for a Crew approval (approval_request) and set the task to waiting_approval.\n'
    : '';
  return `${rules ? rules.trim() + '\n\n' : ''}You are running Crew task ${task.id} headless as agent ${cfg.agent}. Nobody is watching.
Crew is the source of truth: call resume with task_id ${task.id} first.
Title: ${task.title || ''}
Next step: ${task.next_step || '-'}
${linked}${prepare}
Write a short task note at each milestone (task_update with note). When done, set the task to done. If you cannot go on, set it to blocked with the reason.
For anything that acts outside (publishing, store, sending, live servers, money), ask for a Crew approval first and wait for the decision.
If you change a repository, push branch crew/${task.id} and open one merge or pull request; write its URL on the last line as "PR: <url>". Push at most once per finished task.
The runner already holds this machine's heavy lease for the task; do not acquire it.
Never write tokens, passwords, connection strings or personal data.`;
}

// The client command: the adapter's headless form, plus the bridge's Claude flags (never a skip-permissions flag).
// client: another CLI of the agent order (lib/failover.cjs); its binary is cfg.commands[client] or its own name.
function commandFor(cfg, { dir, outFile, client = cfg.client, promptFile } = {}) {
  const bin = client === cfg.client ? cfg.command : (cfg.commands && cfg.commands[client]) || null;
  const h = failover.headless(client, { dir, outFile, promptFile, bin });
  return { cmd: h.cmd, args: h.args, stdin: h.stdin };
}

// The person's login and temp folder pass through, nothing else of the runner's environment: Claude Code finds its
// credentials in the keychain by USER (measured 23.11: without it every run answered "Not logged in", exit 1), and the
// Windows CLIs read their profile folders.
const KEEP_ENV = ['USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH'];
function envFor(cfg, home, baseEnv, token, entry = null) {
  // CREW_PERMISSION_LOCAL: a headless runner run has nobody to answer a card, so its permission hooks keep today's
  // behaviour (the CLI's own answer, no wait for the phone).
  const env = { PATH: baseEnv.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: home, LANG: baseEnv.LANG || 'en_US.UTF-8', CREW_AGENT: cfg.agent, MEVVCREW_TOKEN: token, CREW_PERMISSION_LOCAL: '1' };
  for (const k of KEEP_ENV) if (typeof baseEnv[k] === 'string' && baseEnv[k]) env[k] = baseEnv[k];
  const own = !entry || (entry.client === cfg.client && entry.account === ownEntry(cfg).account);
  if (own && cfg.claude_config_dir && (!entry || entry.client === 'claude')) env.CLAUDE_CONFIG_DIR = cfg.claude_config_dir;
  if (!own && entry.account !== 'default') {
    const dir = profileDir(entry, home, baseEnv);
    if (dir) env[failover.CLIENTS[entry.client].profileEnv] = dir;
  }
  return env;
}

/* --- Ajan sırası (docs/design/agent-failover.md): the order of CLIs and accounts this task may run on --- */
// The runner's own entry: its client and the profile its config names (the same account name the meter reports).
const ownEntry = (cfg) => ({ client: cfg.client, account: cfg.client === 'claude' && cfg.claude_config_dir ? usage.accountOf(cfg.claude_config_dir) : 'default' });
function profileDir(entry, home, env) {
  if (!['claude', 'codex'].includes(entry.client)) return null;
  const p = require('./accounts.cjs').profiles(entry.client, { home, env }).find((x) => x.account === entry.account);
  return p ? p.dir : null;
}
// May this computer run the entry: its binary is here and, for another account, its profile folder.
function runnable(cfg, entry, home, env) {
  if (failover.isEditor(entry)) return !!failover.editorLaunch(entry.client, '.', { which: (b) => which(b, { env }), exists: (f) => fs.existsSync(f) });
  if (!failover.CLIENTS[entry.client]) return false;
  const bin = entry.client === cfg.client && cfg.command ? cfg.command : (cfg.commands && cfg.commands[entry.client]) || failover.CLIENTS[entry.client].bin;
  const found = bin.includes('/') || bin.includes('\\') ? fs.existsSync(bin) : !!which(bin, { env });
  if (!found) return false;
  if (entry.account === 'default' || (entry.client === cfg.client && entry.account === ownEntry(cfg).account)) return true;
  return !!profileDir(entry, home, env);
}
// The order from Crew (GET /api/agent-order): null without one, or from an older Crew.
async function orderOf(api) {
  const r = await api('GET', '/api/agent-order').catch(() => null);
  const o = r && r.status === 200 && r.body && r.body.order;
  const entries = o && failover.cleanEntries(o.entries);
  if (!entries) return null;
  return { mode: failover.MODES.includes(o.mode) ? o.mode : 'ask', entries, limits: Array.isArray(r.body.limits) ? r.body.limits : [] };
}
// The hand-off brief for the next CLI (handoff.cjs, as crew continue): what stopped, the folder's changes, the
// previous session's last turns (Claude Code) or its last message. 0600 under ~/.mevvcrew/handoff, secrets redacted.
function switchBrief({ home, env, task, from, why, dir, last, sessionId, claudeConfigDir }) {
  const handoff = require('./handoff.cjs');
  const out = ['# Hand-off brief (Crew, Ajan sırası)', '', `- Task: ${task.id} ${task.title || ''}`, `- Stopped: ${failover.label(from)} (${why})`,
    `- Goes on in: the next agent of the order`, `- Folder: ${dir}`];
  const st = git(['status', '--porcelain'], dir);
  if (st.code === 0) out.push(`- Uncommitted changes: ${st.out ? st.out.split('\n').slice(0, 30).map((l) => l.slice(3)).join(', ') : '-'}`);
  out.push('');
  let session = null;
  if (from.client === 'claude' && sessionId) {
    const file = handoff.findSession({ client: 'claude', id: sessionId, home, env, claudeConfigDir });
    try { session = file ? handoff.readClaude(file) : null; } catch { session = null; }
  }
  if (session && session.turns.length) out.push(handoff.brief(session));
  else if (last && last.trim()) out.push('## Last message of the previous agent', '', Array.from(last.trim()).slice(-4000).join(''), '');
  out.push('## What to do', '', 'The folder keeps the previous agent\'s uncommitted changes. Check git status and git diff, keep that work, and go on from the task\'s next step.', '');
  return handoff.writeBrief(home, handoff.redact(out.join('\n')));
}
const switchPrompt = (from, file) => `\n\nAnother agent (${failover.label(from)}) worked on this task and stopped at its usage limit. Read the hand-off brief at ${file} first. The folder keeps its uncommitted changes: build on them, never reset or discard them.`;

const prKind = (url) => (/github\.com\//.test(url) ? 'github' : 'gitlab');
const killGroup = (child, sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };

/* One pass. Never throws: returns what happened (the service logs one line). */
async function once({ env = process.env, home = os.homedir(), keychain, request = httpRequest, spawn = nodeSpawn, freePct, now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const cfg = loadConfig(env, home);
  if (!cfg) return { outcome: 'no config' };
  const locks = path.join(home, '.mevvcrew', 'runner', 'locks');
  const agentLock = lock(locks, `agent-${cfg.agent}`);
  if (!agentLock) return { outcome: 'agent busy' };
  let slot = null;
  let repoLock = null;
  let lease = null;
  let base;
  let api;
  try {
    for (let i = 0; i < cfg.max_concurrent && !slot; i++) slot = lock(locks, `slot-${i}`);
    if (!slot) return { outcome: 'no free slot' };
    if (freePct && (await freePct()) < cfg.min_free_pct) return { outcome: 'low memory' };
    const token = env.CREW_TOKEN || (keychain ? await keychain.get(cfg.agent) : null);
    if (!token) return { outcome: 'no token' };
    base = normalizeUrl(cfg.server || env.CREW_URL || DEFAULT_URL);
    api = async (method, p, json) => request(base, method, p, { json, token });
    const list = await api('GET', '/api/tasks?limit=100');
    if (list.status !== 200) return { outcome: `crew answered ${list.status}` };
    const state = readState(home, cfg.agent);
    const picked = pickTask(list.body.tasks || [], cfg.agent, state, now());
    if (!picked) return { outcome: 'nothing to do' };
    const task = picked.task;
    const note = (text, extra = {}) => api('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { note: text.slice(0, 900), ...extra }).catch(() => null);
    // ADE-02: the brief is made here from the source session; the run goes in that session's folder.
    const cont = continueOf(task);
    // Ajan sırası, elle devam: a session's "Cursor'da aç" opens the session's folder in that editor on this computer.
    const op = openOf(task);
    if (op) {
      if (!task.owner) {
        const c = await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/claim`);
        if (c.status !== 200) return { outcome: 'claim lost', task: task.id };
      }
      const prep = require('./handoff.cjs').prepare({ from: op.from, id: op.id, home, env, claudeConfigDir: cfg.claude_config_dir });
      const where = prep && !prep.error && prep.session.cwd && fs.existsSync(prep.session.cwd) ? prep.session.cwd : null;
      const st0 = readState(home, cfg.agent);
      st0[task.id] = { ran: true, cooldown_until: now() + cfg.cooldown_s * 1000, updated_at: null };
      writeState(home, cfg.agent, st0);
      if (!where) {
        await note('Açılacak oturum bu bilgisayarda bulunamadı.', { status: 'blocked', next_step: 'Oturumu açan cihazda yeniden deneyin.' });
        return { outcome: `open ${(prep && prep.error) || 'no folder'}`, task: task.id };
      }
      const brief = fs.readFileSync(prep.file, 'utf8');
      const opened = await placeAndOpen({ dir: where, taskId: task.id, brief, client: op.editor, env, home, spawn });
      const to = { client: op.editor, account: 'default' };
      if (!opened) {
        await note(`${failover.label(to)} bu bilgisayarda açılamadı.`, { status: 'blocked', next_step: `Klasörü elle açın: ${where}` });
        return { outcome: `could not open ${op.editor}`, task: task.id };
      }
      await note(failover.openNote(to, where), { status: 'done' });
      return { outcome: `opened in ${op.editor}`, task: task.id, client: op.editor };
    }

    // Ajan sırası: which CLI and account run this task, decided before the claim.
    const fo = await orderOf(api);
    const can = (e) => runnable(cfg, e, home, env);
    const look = () => ({ lines: usage.readUsage({ home, env, now: Math.floor(now() / 1000) }), limits: fo ? fo.limits : [], now: now() });
    const withTh = (e) => (fo && fo.entries.find((x) => failover.same(x, e))) || { ...e, threshold: failover.DEFAULT_THRESHOLD };
    const remember = (patch) => { const s = readState(home, cfg.agent); s[task.id] = { ...(s[task.id] || {}), ...patch }; if (patch._switch) { s._switch = { ...(s._switch || {}), ...patch._switch }; delete s[task.id]._switch; } writeState(home, cfg.agent, s); };
    // decide(from, fromState) -> {entry, note} to go on, or {wait} (ask mode, or every entry limited).
    const decide = async (from, fromState) => {
      const memo = (readState(home, cfg.agent)[task.id]) || {};
      const next = failover.pickNext(fo.entries, from, { ...look(), runnable: can });
      if (!next) {
        const states = fo.entries.filter(can).map((e) => failover.stateOf(e, look()));
        if (!memo.exhausted_at || now() - memo.exhausted_at > failover.RETRY_MS) { await note(failover.exhaustedNote(states)); remember({ exhausted_at: now() }); }
        return { wait: 'all agents limited' };
      }
      const key = `${failover.keyOf(from)}>${failover.keyOf(next)}`;
      const okUntil = (readState(home, cfg.agent)._switch || {})[key] || 0;
      // An editor is "elle devam": a person goes on there, so it is always asked, in either mode.
      const editor = failover.isEditor(next);
      if (!editor && (fo.mode === 'auto' || okUntil > now())) return { entry: next, note: failover.switchNote(from, fromState, next) };
      if (memo.ask && memo.ask.id) {
        const r = await api('GET', `/api/approvals?ids=${Number(memo.ask.id)}`).catch(() => null);
        const a = r && r.status === 200 ? (r.body.approvals || []).find((x) => x.id === memo.ask.id) : null;
        const asked = failover.parseEntry(memo.ask.to);
        if (a && a.status === 'pending') return { wait: 'waiting for the switch answer' };
        if (a && a.status === 'approved' && asked && failover.same(asked, next) && editor) { remember({ ask: null }); return { open: next }; }
        if (a && a.status === 'approved' && asked && failover.same(asked, next)) {
          // One "Devam et" covers this switch until the limited entry opens again.
          remember({ ask: null, _switch: { [key]: fromState.until || now() + failover.RETRY_MS } });
          return { entry: next, note: failover.switchNote(from, fromState, next) };
        }
        if (a && a.status === 'rejected') { remember({ ask: null, wait_until: fromState.until || now() + failover.RETRY_MS }); return { wait: 'switch declined, waits for the reset' }; }
      }
      if (memo.wait_until > now()) return { wait: 'switch declined, waits for the reset' };
      const r = await api('POST', '/api/approvals', {
        subject: editor ? failover.openText(from, next) : failover.askText(from, next),
        action: editor
          ? `${failover.OPEN_TR[next.client]}: görevin klasörü ${cfg.machine} bilgisayarında ${failover.label(next)} ile açılır, devir notu klasörde (.crew/handoff.md). Görev sana geçer. Bekle: görev ${failover.label(from)} açılana kadar bekler.`
          : `Devam et: ${failover.label(next)} bu görevi ${cfg.machine} bilgisayarında aynı klasörde sürdürür. Bekle: görev ${failover.label(from)} açılana kadar bekler.`,
        scope: `Görev ${task.id} · ${cfg.machine}`.slice(0, 200), task_id: task.id, external_ref: `switch-${task.id}`.slice(0, 100),
        meta: { kind: 'agent_switch', from: failover.keyOf(from), to: failover.keyOf(next), task_id: task.id, ...(editor ? { open: next.client } : {}) },
      }).catch(() => null);
      if (r && r.status === 200 && r.body && r.body.id) remember({ ask: { id: r.body.id, to: failover.formatEntry(next) } });
      return { wait: 'asked to switch' };
    };
    // A CLI's limit goes to Crew (the board shows who is limited until when) and into this pass's view.
    const report = async (entry, lim) => {
      const body = { client: entry.client, account: entry.account, reason: lim.reason,
        ...(lim.resets_at ? { resets_at: Math.floor(lim.resets_at / 1000) } : {}), ...(Number.isFinite(lim.used_pct) ? { used_pct: lim.used_pct } : {}) };
      await api('POST', '/api/agent-order/limits', body).catch(() => null);
      if (fo) fo.limits = [...fo.limits.filter((l) => !failover.same(l, entry)), { client: entry.client, account: entry.account, reason: lim.reason, until: lim.resets_at || null, noted_at: now() }];
    };
    // A task starts on the order's first entry this computer can run (a continue task on the CLI it was handed to) and
    // stays on the entry it switched to; a limited one switches (auto) or asks once (ask).
    let entry = withTh(ownEntry(cfg));
    let switchNote = null;
    let openFirst = null;
    const runs = (e) => can(e) && !failover.isEditor(e);
    if (fo && fo.entries.some(runs)) {
      const memo = state[task.id] || {};
      const kept = memo.entry ? failover.parseEntry(memo.entry) : null;
      if (kept && runs(kept)) entry = withTh(kept);
      else if (!cont) entry = withTh(fo.entries.find(runs));
      const st = failover.stateOf(entry, look());
      if (st.state === 'limited') {
        const d = await decide(entry, st);
        if (d.wait) return { outcome: d.wait, task: task.id };
        if (d.open) openFirst = { to: d.open, from: entry, why: st };
        else { entry = withTh(d.entry); switchNote = d.note; }
      }
    }

    const prep = cont ? require('./handoff.cjs').prepare({ from: cont.from, id: cont.id, home, env, claudeConfigDir: cfg.claude_config_dir }) : null;
    const contDir = prep && !prep.error && prep.session.cwd && fs.existsSync(prep.session.cwd) ? prep.session.cwd : null;
    let dir = cont ? (contDir || path.join(cfg.workdir, task.id)) : (cfg.repo_dir || path.join(cfg.workdir, task.id));
    let wt = null;
    if (cont) {
      if (contDir) {
        repoLock = lock(locks, 'repo-' + crypto.createHash('sha256').update(path.resolve(contDir)).digest('hex').slice(0, 16));
        if (!repoLock) return { outcome: 'repo busy', task: task.id };
      }
    } else if (cfg.repo_dir && cfg.worktrees) {
      wt = worktreeFor(cfg, task.id);
      if (wt.error) return { outcome: wt.error, task: task.id };
      dir = wt.dir;
    } else if (cfg.repo_dir) {
      repoLock = lock(locks, 'repo-' + crypto.createHash('sha256').update(path.resolve(cfg.repo_dir)).digest('hex').slice(0, 16));
      if (!repoLock) return { outcome: 'repo busy', task: task.id };
    }
    const l = await api('POST', '/api/leases', { machine: cfg.machine, resource: 'heavy', label: `run:${task.id}`.slice(0, 200), ttl_s: cfg.ttl_s, task_id: task.id });
    if (l.status !== 200) return { outcome: `heavy ${(l.body && l.body.error) || l.status}`, task: task.id };
    lease = l.body.lease;
    if (!task.owner) {
      const c = await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/claim`);
      if (c.status !== 200) return { outcome: 'claim lost', task: task.id };
    }
    const startRun = async () => {
      const run = await api('POST', '/api/runs', { name: `crew-runner.${task.id.toLowerCase()}`.slice(0, 100), machine: cfg.machine, task_id: task.id });
      return run.status === 200 && run.body.run ? run.body.run.id : null;
    };
    let runId = await startRun();
    if (cont && !contDir) {
      await note('Sürdürülecek oturum bu bilgisayarda bulunamadı. Görev durdu.', { status: 'blocked', next_step: 'Oturumu açan cihazda yeniden deneyin.' });
      if (runId) await api('POST', `/api/runs/${runId}/finish`, { result: 'failure' }).catch(() => null);
      return { outcome: `continue ${(prep && prep.error) || 'no folder'}`, task: task.id };
    }
    await note(picked.resume ? 'Devam ediyor (otomatik çalıştırıcı).' : 'Başladı (otomatik çalıştırıcı).');
    if (switchNote) await note(switchNote);
    const started = new Date(now()).toISOString();
    // Read again: the order's decision above may have written the state (an answer, a switch it covers).
    const now0 = readState(home, cfg.agent);
    now0[task.id] = { ...(now0[task.id] || {}), resume: true, ran: true, started, ...(fo ? { entry: failover.formatEntry(entry) } : {}) };
    writeState(home, cfg.agent, now0);

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Never into a repo or the user's session folder (ADE-02): the runner's own folder then.
    const ownDir = cfg.repo_dir || cont ? path.join(home, '.mevvcrew', 'runner') : dir;
    const outFile = path.join(ownDir, `last-message-${task.id}.txt`);
    const promptFile = path.join(home, '.mevvcrew', 'runner', `prompt-${task.id}.md`);
    if (wt && !wt.reused) await note(`Çalışma ağacı: ${wt.dir} (dal ${wt.branch}).`);
    let rules = '';
    if (cfg.rules_file) { try { rules = fs.readFileSync(cfg.rules_file, 'utf8'); } catch { rules = ''; } }
    // An issue handed to the agent (INT-12): its URL goes into the prompt (F1's GET dev-links).
    const dl = await api('GET', `/api/tasks/${encodeURIComponent(task.id)}/dev-links`).catch(() => null);
    const issues = dl && dl.status === 200 ? (dl.body.links || []).filter((x) => x.item_type === 'issue').slice(0, 3) : [];
    const basePrompt = promptFor(cfg, task, rules, issues) + (cont ? '\n\n' + require('./handoff.cjs').promptFor(cont.from, prep.file) : '');
    // A switch made on an earlier pass (an answer in ask mode) still hands over its brief.
    const briefFor = (e) => {
      const b = (readState(home, cfg.agent)[task.id] || {}).brief;
      const from = b && b.from ? failover.parseEntry(b.from) : null;
      return from && !failover.same(from, e) && fs.existsSync(String(b.file)) ? switchPrompt(from, b.file) : '';
    };
    let extraPrompt = briefFor(entry);

    // One CLI run: {exitCode, spawnError, stopWhy, timedOut, over, last, limit, sessionId}.
    const runCli = async (e) => {
      try { fs.unlinkSync(outFile); } catch { /* none yet */ }
      const { cmd, args, stdin } = commandFor(cfg, { dir, outFile, client: e.client, promptFile });
      const prompt = basePrompt + extraPrompt;
      if (!stdin) {
        fs.mkdirSync(path.dirname(promptFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
      }
      const child = spawn(cmd, args, { cwd: dir, env: envFor(cfg, home, env, token, e), detached: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const out = [];
      const err = [];
      let errLen = 0;
      child.stdout.on('data', (b) => out.push(b));
      // Never logged (it may echo the prompt); its tail is only searched for the CLI's limit text.
      child.stderr.on('data', (b) => { if (errLen < 256 * 1024) { err.push(b); errLen += b.length; } });
      child.stdin.on('error', () => {});
      child.stdin.end(stdin ? prompt : '');
      let exitCode = null;
      let spawnError = false;
      const exited = new Promise((resolve) => {
        child.on('error', () => { spawnError = true; resolve(127); });
        child.on('close', (code) => resolve(code === null ? 1 : code));
      });
      const start = now();
      let stopWhy = null;
      let timedOut = false;
      let over = null;
      for (;;) {
        const done = await Promise.race([exited.then((c) => ({ c })), sleep(cfg.renew_s * 1000).then(() => null)]);
        if (done) { exitCode = done.c; break; }
        const hb = await api('POST', '/api/heartbeat', { lease_ids: [lease.id] }).catch(() => null);
        if (hb && hb.status === 200 && (hb.body.lost || []).includes(lease.id)) stopWhy = 'lease lost';
        if (!stopWhy) {
          const g = await api('GET', `/api/tasks/${encodeURIComponent(task.id)}`).catch(() => null);
          const t = g && g.status === 200 ? g.body.task : null;
          if (t && t.owner !== cfg.agent) stopWhy = 'owner changed';
          else if (t && t.status !== 'in_progress') stopWhy = `status ${t.status}`;
          else if (g && g.status === 200 && (g.body.events || []).some((ev) => String(ev.at || '') > started && String(ev.actor || '').startsWith('user:') && STOP_WORDS.has(String(ev.note || '').trim().toLowerCase()))) stopWhy = "'dur' note";
        }
        // Ajan sırası: the meter shows this entry at or over its threshold: stop it, the next entry goes on.
        if (!stopWhy && fo && fo.entries.length > 1) {
          const st = failover.stateOf(e, look());
          if (st.state === 'limited' && st.reason === 'window') over = st;
        }
        if (!stopWhy && !over && now() - start > cfg.timeout_s * 1000) timedOut = true;
        if (stopWhy || timedOut || over) {
          killGroup(child, 'SIGTERM');
          const gone = await Promise.race([exited.then(() => true), sleep(10000).then(() => false)]);
          if (!gone) killGroup(child, 'SIGKILL');
          exitCode = await exited;
          break;
        }
      }
      if (!stdin) { try { fs.unlinkSync(promptFile); } catch { /* gone */ } }
      // What the run said last: Codex writes it to outFile, Claude Code prints JSON, the others print text.
      const stdout = Buffer.concat(out).toString('utf8');
      let last = '';
      let sessionId = null;
      let isError = false;
      try { last = fs.readFileSync(outFile, 'utf8'); } catch { /* none */ }
      if (!last && e.client === 'claude') {
        try { const j = JSON.parse(stdout || '{}'); last = String(j.result || ''); sessionId = typeof j.session_id === 'string' ? j.session_id : null; isError = j.is_error === true; } catch { last = ''; }
      } else if (!last && e.client !== 'codex') last = stdout.slice(-8000);
      // The CLI's own limit text counts only when the run failed: a task about rate limits may say the words.
      const failed = spawnError || exitCode !== 0 || isError;
      const limit = !stopWhy && !timedOut && !over && failed ? failover.limitOf(`${Buffer.concat(err).toString('utf8')}\n${stdout}\n${last}`, now()) : null;
      return { exitCode, spawnError, stopWhy, timedOut, over, last, limit, sessionId };
    };

    // Elle devam: the folder opens in the editor with the brief in .crew/handoff.md; the task goes to a person
    // (released, blocked with the next step), and the worktree stays as it is.
    const openIn = async (to, from, why, last, sessionId) => {
      const file = switchBrief({ home, env, task, from, why, dir, last, sessionId, claudeConfigDir: envFor(cfg, home, env, token, from).CLAUDE_CONFIG_DIR });
      const opened = await placeAndOpen({ dir, taskId: task.id, brief: fs.readFileSync(file, 'utf8'), client: to.client, env, home, spawn });
      const text = opened ? failover.openNote(to, dir) : `${failover.label(to)} bu bilgisayarda açılamadı.`;
      if (runId) await api('POST', `/api/runs/${runId}/finish`, { result: 'cancelled', summary: text.slice(0, 500) }).catch(() => null);
      await note(text, { release: true, status: 'blocked',
        next_step: opened ? `${failover.OPEN_TR[to.client]}: elle devam. Crew MCP task_get ${task.id} ile başla, devir notu .crew/handoff.md.` : `Klasörü elle açın: ${dir}` });
      const fresh = readState(home, cfg.agent);
      fresh[task.id] = { ran: true, opened: to.client, cooldown_until: now() + cfg.cooldown_s * 1000, updated_at: null };
      writeState(home, cfg.agent, fresh);
      return { outcome: opened ? `opened in ${to.client}` : `could not open ${to.client}`, task: task.id, client: to.client, worktree: wt ? wt.dir : null };
    };
    if (openFirst) return await openIn(openFirst.to, openFirst.from, openFirst.why.reason || 'limit', '', null);

    let res;
    const tried = new Set([failover.keyOf(entry)]);
    let waiting = null;
    for (;;) {
      res = await runCli(entry);
      if (!res.over && !res.limit) break;
      const lim = res.over ? { reason: 'window', resets_at: res.over.until, used_pct: res.over.used_pct } : res.limit;
      await report(entry, lim);
      if (!fo || !fo.entries.some(can)) break;
      const fromState = res.over || { ...failover.stateOf(entry, look()), state: 'limited', reason: lim.reason };
      // The next CLI goes on in the same folder: its brief names what stopped and the uncommitted changes. Written now,
      // so an answer on a later pass (ask mode) still hands it over.
      const file = switchBrief({ home, env, task, from: entry, why: fromState.reason === 'window' && fromState.used_pct !== null ? `limit ${Math.round(fromState.used_pct)}%` : lim.reason,
        dir, last: res.last, sessionId: res.sessionId, claudeConfigDir: envFor(cfg, home, env, token, entry).CLAUDE_CONFIG_DIR });
      remember({ brief: { file, from: failover.formatEntry(entry) } });
      const d = await decide(entry, fromState);
      if (d.wait) { waiting = d.wait; break; }
      if (d.open) return await openIn(d.open, entry, lim.reason, res.last, res.sessionId);
      if (tried.has(failover.keyOf(d.entry))) break;
      if (runId) await api('POST', `/api/runs/${runId}/finish`, { result: 'cancelled', exit_code: res.exitCode, summary: d.note }).catch(() => null);
      await note(d.note);
      extraPrompt = switchPrompt(entry, file);
      entry = withTh(d.entry);
      tried.add(failover.keyOf(entry));
      remember({ entry: failover.formatEntry(entry), exhausted_at: null });
      runId = await startRun();
    }
    const { exitCode, spawnError, stopWhy, timedOut, last } = res;

    const prs = [...new Set(last.match(PR_RE) || [])].slice(0, 3);
    for (const url of prs) {
      const r = await api('POST', `/api/tasks/${encodeURIComponent(task.id)}/dev-links`, { kind: prKind(url), ref: url }).catch(() => null);
      if (!r || r.status !== 200) {
        const g = await api('GET', `/api/tasks/${encodeURIComponent(task.id)}`).catch(() => null);
        const links = (g && g.status === 200 && g.body.task && g.body.task.links) || [];
        if (!links.some((x) => x.ref === url)) await note(`PR: ${url}`, { links: [...links, { kind: 'pr', ref: url, label: 'PR' }].slice(0, 20) });
      }
    }
    const ok = !spawnError && exitCode === 0 && !stopWhy && !timedOut && !waiting;
    if (runId) {
      const result = stopWhy ? 'cancelled' : waiting ? 'cancelled' : ok ? 'success' : 'failure';
      // ADE-02: a continue run's last message may quote the session; it stays on this computer.
      const summary = cont ? '' : last.trim().slice(0, 500);
      const fin = await api('POST', `/api/runs/${runId}/finish`, { result, exit_code: exitCode, ...(summary ? { summary } : {}) }).catch(() => null);
      if (fin && fin.status === 422) await api('POST', `/api/runs/${runId}/finish`, { result, exit_code: exitCode }).catch(() => null);
    }
    const fresh = readState(home, cfg.agent);
    const memo = fresh[task.id] || {};
    let outcome;
    if (waiting) {
      // Ask mode or every entry limited: the task keeps its folder and owner; the next pass asks Crew again.
      outcome = waiting;
      fresh[task.id] = { ...memo, resume: true };
    } else if (stopWhy) {
      await note(`Durduruldu: ${stopWhy}.`);
      outcome = `stopped (${stopWhy})`;
      fresh[task.id] = { ran: true, cooldown_until: now() + cfg.cooldown_s * 1000, updated_at: null };
    } else if (timedOut) {
      await note('Süre doldu, iş devam ediyor. Bir sonraki geçişte kaldığı yerden sürecek.');
      outcome = 'timed out, resumes next pass';
      fresh[task.id] = { ...memo, resume: true };
    } else {
      const g = await api('GET', `/api/tasks/${encodeURIComponent(task.id)}`).catch(() => null);
      const final = g && g.status === 200 ? g.body.task : {};
      if (final.owner === cfg.agent && final.status === 'in_progress') {
        if (ok) {
          await note('Çalışma görevi kapatmadan bitti.', { status: 'blocked', next_step: 'Otomatik çalışma bitti, görev açık kaldı. Bir insan baksın.' });
          outcome = 'ended open, marked blocked';
        } else {
          const failures = (memo.failures || 0) + 1;
          if (failures >= MAX_FAILURES) {
            await note(`${MAX_FAILURES} koşu başarısız oldu, bir insan baksın.`, { status: 'blocked' });
            outcome = 'failed 3 times, blocked';
          } else {
            await note(`Koşu başarısız (çıkış ${exitCode}). Görev sıraya döndü.`, { release: true, status: 'open' });
            outcome = `failed (exit ${exitCode}), released`;
          }
          fresh[task.id] = { ran: false, failures, cooldown_until: now() + 60 * 1000, updated_at: null };
        }
      } else {
        outcome = `finished (${final.status || '?'})`;
      }
      if (!fresh[task.id] || fresh[task.id].resume) fresh[task.id] = { ran: true, cooldown_until: now() + cfg.cooldown_s * 1000, updated_at: final.updated_at || null };
    }
    writeState(home, cfg.agent, fresh);
    // The worktree goes only when the run left nothing in it; a resume keeps it.
    if (wt && !(fresh[task.id] && fresh[task.id].resume) && cleanWorktree(cfg, wt)) outcome += ', worktree removed';
    return { outcome, task: task.id, prs, worktree: wt ? wt.dir : null, ...(fo ? { client: entry.client, account: entry.account } : {}) };
  } catch (e) {
    return { outcome: `error ${e && e.name === 'UnreachableError' ? 'crew unreachable' : (e && e.code) || 'failed'}` };
  } finally {
    if (lease && api) await api('POST', `/api/leases/${lease.id}/release`).catch(() => null);
    if (repoLock) repoLock.release();
    if (slot) slot.release();
    agentLock.release();
  }
}

/* --- the service: every minute, from the runtime copy --- */
const LABEL = 'com.mevvsoft.mevvcrew-runner';
const UNIT = 'mevvcrew-runner';
const TASK = 'MevvCrew Runner';
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sd = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
const win = (s) => `"${String(s).replace(/"/g, '')}"`;

function servicePlan(platform, { home, node, cli, uid = 501 }) {
  if (platform === 'darwin') {
    const file = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const logFile = path.join(home, 'Library', 'Logs', 'mevvcrew-runner.log');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(cli)}</string>
    <string>runner</string>
    <string>once</string>
  </array>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>Nice</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
</dict>
</plist>
`;
    return { files: [{ path: file, content, mode: 0o644 }], install: [['launchctl', ['bootout', `gui/${uid}`, file], { ignoreFailure: true }], ['launchctl', ['bootstrap', `gui/${uid}`, file]]], remove: [['launchctl', ['bootout', `gui/${uid}`, file], { ignoreFailure: true }]] };
  }
  if (platform === 'linux') {
    const dir = path.join(home, '.config', 'systemd', 'user');
    return {
      files: [
        { path: path.join(dir, `${UNIT}.service`), content: `[Unit]\nDescription=mevvCrew headless runner\n\n[Service]\nType=oneshot\nNice=10\nExecStart=${sd(node)} ${sd(cli)} runner once\n`, mode: 0o644 },
        { path: path.join(dir, `${UNIT}.timer`), content: `[Unit]\nDescription=mevvCrew headless runner every minute\n\n[Timer]\nOnBootSec=60\nOnUnitInactiveSec=60\nAccuracySec=1s\nUnit=${UNIT}.service\n\n[Install]\nWantedBy=timers.target\n`, mode: 0o644 },
      ],
      install: [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', '--now', `${UNIT}.timer`]]],
      remove: [['systemctl', ['--user', 'disable', '--now', `${UNIT}.timer`], { ignoreFailure: true }]],
    };
  }
  if (platform === 'win32') {
    return { files: [], install: [['schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', '1', '/TN', TASK, '/TR', `${win(node)} ${win(cli)} runner once`]]], remove: [['schtasks', ['/Delete', '/F', '/TN', TASK], { ignoreFailure: true }]] };
  }
  throw new Error(`unsupported platform ${platform}`);
}

async function installService(platform, opts, run) {
  const p = servicePlan(platform, opts);
  for (const f of p.files) { fs.mkdirSync(path.dirname(f.path), { recursive: true }); fs.writeFileSync(f.path, f.content, { mode: f.mode }); }
  for (const [cmd, args, o = {}] of p.install) {
    const r = await run(cmd, args);
    if (r.code !== 0 && !o.ignoreFailure) throw new Error(`${cmd} ${args[0]} failed (exit ${r.code})`);
  }
  return p.files.map((f) => f.path);
}
async function removeService(platform, opts, run) {
  const p = servicePlan(platform, opts);
  for (const [cmd, args] of p.remove) await run(cmd, args);
  for (const f of p.files) { try { fs.unlinkSync(f.path); } catch { /* gone */ } }
}

module.exports = { continueOf, openOf, placeAndOpen, DEFAULTS, OUTWARD_RE, PR_RE, LABEL, configFile, loadConfig, lock, pickTask, promptFor, commandFor, envFor, ownEntry, runnable, outwardStep, once, servicePlan, installService, removeService, stateFile };
