'use strict';
/* Agent fallback order (Ajan sırası). The pure part, shared by the
 * runner, the session hook, `crew order` and the server (lib/agent-order.js requires this file):
 * - an entry is {client, account, threshold}: the agent CLI, the local profile name the usage meter reports
 *   (default, claude-work, ...) and the percent of a usage window at which the order moves on (50-100, default 90);
 * - limits come only from real signals: a meter window at or over the threshold until its reset, or the CLI's own
 *   limit text. The texts were measured in the binaries of Claude Code 2.1.329, Codex 0.171.0 and Grok Build 1.0.92
 *   (23.11); Gemini CLI's are from its docs. Headless continuing was measured with Claude Code, Codex and Cursor CLI (23.11). An unknown reset is tried again after RETRY_MS;
 * - an entry is available again when its window resets, its known reset passes, or a newer meter reading is under
 *   the threshold.
 * Times in: epoch seconds (the CLI's readings), epoch ms, a Date or an ISO string. Times out: epoch ms. */

// headless: how the runner starts it without a terminal. measured: the version a real headless run was made with.
const CLIENTS = {
  claude: { name: 'Claude Code', short: 'Claude', bin: 'claude', measured: '2.1.329', profileEnv: 'CLAUDE_CONFIG_DIR' },
  codex: { name: 'Codex', short: 'Codex', bin: 'codex', measured: '0.171.0', profileEnv: 'CODEX_HOME' },
  cursor: { name: 'Cursor CLI', short: 'Cursor', bin: 'cursor-agent', measured: '2026.11.22' },
  gemini: { name: 'Gemini CLI', short: 'Gemini', bin: 'gemini', measured: null },
  opencode: { name: 'OpenCode', short: 'OpenCode', bin: 'opencode', measured: null },
  qwen: { name: 'Qwen Code', short: 'Qwen', bin: 'qwen', measured: null },
  // Antigravity CLI 1.5.15 (measured 23.11): `agy -p` writes in the folder; Crew's MCP is allowed for the session.
  antigravity: { name: 'Antigravity CLI', short: 'Antigravity', bin: 'agy', measured: '1.5.15' },
  // Grok Build 1.0.92 (measured 23.11): `grok --no-auto-update -p <line> --allow MCPTool(mevvcrew*)` read the task file
  // and ran Crew's task_get.
  grok: { name: 'Grok Build', short: 'Grok', bin: 'grok', measured: '1.0.92' },
};
// Manual hand-off ("Elle devam") entries: editors cannot run a task headless. When the chain reaches one, Crew asks
// "Cursor'da aç"; the tap opens the task's folder in that editor with the hand-off brief in .crew/handoff.md, and the
// editor's agent starts with the Crew MCP tool task_get. bin: its launcher on PATH; app: the macOS app for `open -a`.
// measured: the version the open was measured with (23.11: the runner opened its worktree there); null: from the
// editor's docs ("belgeye göre").
const EDITORS = {
  'cursor-app': { name: 'Cursor', short: 'Cursor', bin: 'cursor', app: 'Cursor', measured: '3.31.15' },
  vscode: { name: 'VS Code', short: 'VS Code', bin: 'code', app: 'Visual Studio Code', measured: '1.147.0' },
  windsurf: { name: 'Windsurf', short: 'Windsurf', bin: 'windsurf', app: 'Windsurf', measured: null },
  zed: { name: 'Zed', short: 'Zed', bin: 'zed', app: 'Zed', measured: null },
  'antigravity-app': { name: 'Antigravity', short: 'Antigravity', bin: 'antigravity', app: 'Antigravity', measured: null },
};
// Turkish "<editor>'da aç" with its vowel harmony (the board's other languages use their locale's aorder.open_*).
const OPEN_TR = { 'cursor-app': "Cursor'da aç", vscode: "VS Code'da aç", windsurf: "Windsurf'te aç", zed: "Zed'de aç", 'antigravity-app': "Antigravity'de aç" };
const ALL = { ...CLIENTS, ...EDITORS };
const isEditor = (e) => !!e && !!EDITORS[e.client];
// Default order ranking (e.g. Claude Code -> Cursor -> Codex -> Gemini CLI).
const RANK = ['claude', 'cursor', 'codex', 'gemini', 'antigravity', 'opencode', 'qwen', 'grok', 'cursor-app', 'vscode', 'windsurf', 'zed', 'antigravity-app'];
const MODES = ['auto', 'ask'];
const ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_ENTRIES = 8;
const DEFAULT_THRESHOLD = 90;
const MIN_THRESHOLD = 50;
const RETRY_MS = 60 * 60 * 1000;

const ms = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : null;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
};
const keyOf = (e) => `${e.client}:${e.account}`;
const same = (a, b) => !!a && !!b && a.client === b.client && a.account === b.account;

/* --- entries --- */
function cleanEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const client = String(e.client || '');
  const account = e.account === undefined || e.account === null || e.account === '' ? 'default' : String(e.account);
  const threshold = e.threshold === undefined || e.threshold === null || e.threshold === '' ? DEFAULT_THRESHOLD : Number(e.threshold);
  if (!ALL[client] || !ACCOUNT_RE.test(account)) return null;
  if (EDITORS[client] && account !== 'default') return null;
  if (!Number.isInteger(threshold) || threshold < MIN_THRESHOLD || threshold > 100) return null;
  return { client, account, threshold };
}
/** cleanEntries(list) -> the entries, deduplicated, at most 8; null when one is not valid or none is left. */
function cleanEntries(list) {
  if (!Array.isArray(list) || !list.length || list.length > MAX_ENTRIES) return null;
  const out = [];
  for (const raw of list) {
    const e = cleanEntry(raw);
    if (!e) return null;
    if (!out.some((x) => same(x, e))) out.push(e);
  }
  return out;
}
/** parseEntry('claude:work@90') -> {client, account, threshold} or null. Account and threshold are optional. */
function parseEntry(text) {
  const m = /^([a-z][a-z-]{1,15})(?::([a-z0-9][a-z0-9_-]{0,31}))?(?:@(\d{2,3}))?$/.exec(String(text || '').trim());
  return m ? cleanEntry({ client: m[1], account: m[2], threshold: m[3] }) : null;
}
const formatEntry = (e) => `${e.client}:${e.account}@${e.threshold}`;
/** label(entry) -> "Claude Code" or "Claude Code (work)". short: "Claude" / "Claude (work)". */
function label(e, { short = false } = {}) {
  const c = ALL[e.client];
  const name = c ? (short ? c.short : c.name) : e.client;
  return e.account && e.account !== 'default' ? `${name} (${e.account})` : name;
}

/** defaultEntries(seen) -> the order Crew suggests from what the pulse sees: [{client, account}] in any order. Only
 *  CLIs that run headless; an editor is added by hand (Ekle). */
function defaultEntries(seen) {
  const list = [];
  for (const s of seen || []) {
    if (EDITORS[s.client]) continue;
    const e = cleanEntry({ client: s.client, account: s.account || 'default' });
    if (e && !list.some((x) => same(x, e))) list.push(e);
  }
  const rank = (e) => RANK.indexOf(e.client);
  list.sort((a, b) => rank(a) - rank(b) || (a.account === 'default' ? -1 : b.account === 'default' ? 1 : a.account.localeCompare(b.account)));
  return list.slice(0, MAX_ENTRIES);
}

/* --- the CLIs' own limit texts --- */
const LIMIT_RES = [
  // Claude Code 2.1.329 (measured in the binary): the status line and -p result texts, the API error type.
  [/you'?ve hit your (?:session |weekly |fast |opus |sonnet |fable |monthly spend )?limit/i, 'quota'],
  [/usage limit reached/i, 'quota'],
  [/you'?re out of extra usage/i, 'quota'],
  [/monthly spend limit/i, 'quota'],
  [/\brate_limit_error\b/, 'rate_limited'],
  // Codex 0.171.0 (measured in the binary) and Cursor CLI 2026.11.22 (measured live 23.11, "ActionRequiredError: You've
  // hit your usage limit"): the usage limit, out of credits, the error codes.
  [/you'?ve hit your usage limit/i, 'quota'],
  [/you'?re out of credits|workspace is out of credits/i, 'quota'],
  [/\b(?:usage_limit_reached|workspace_(?:owner|member)_usage_limit_reached|workspace_(?:owner|member)_credits_depleted)\b/, 'quota'],
  [/\brate_limit_reached\b/, 'rate_limited'],
  // Grok Build 1.0.92 (measured in the binary 23.11): the free and weekly limit, the plan's credit limit, the spending
  // cap, the API's error codes. Its "Rate limited" and "Too Many Requests" fall to the HTTP 429 line below.
  [/you hit your (?:free usage|weekly) limit/i, 'quota'],
  [/you'?ve hit (?:the credit limit for your plan|your spending cap)/i, 'quota'],
  [/\b(?:free[-_]usage[-_]exhausted|insufficient_quota)\b/, 'quota'],
  // Gemini CLI (its docs): the API's quota error.
  [/\bRESOURCE_EXHAUSTED\b|quota exceeded|exhausted your (?:daily )?quota/i, 'quota'],
  // Any CLI: an HTTP 429 or the words for it.
  [/\b429\b.{0,40}(?:too many requests|rate limit)|too many requests|rate[ -]?limit(?:ed| exceeded| reached)/i, 'rate_limited'],
];
const UNIT_MS = { s: 1000, sec: 1000, second: 1000, m: 60000, min: 60000, minute: 60000, h: 3600000, hour: 3600000, d: 86400000, day: 86400000 };
function resetOf(text, now) {
  // "Claude AI usage limit reached|1736985600": the reset in epoch seconds after the bar.
  let m = /limit reached\|(\d{10})\b/i.exec(text);
  if (m) return Number(m[1]) * 1000;
  m = /resets?_at"?\s*[:=]\s*"?(\d{10})\b/.exec(text);
  if (m) return Number(m[1]) * 1000;
  // "try again in 2 hours 5 minutes", "try again in 37s".
  m = /try again in\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (m) {
    let total = 0;
    for (const p of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
      const raw = p[2].toLowerCase();
      const u = raw.length > 1 ? raw.replace(/s$/, '') : raw;
      total += Number(p[1]) * (UNIT_MS[u] || 0);
    }
    if (total > 0) return now + total;
  }
  m = /retry-after:?\s*(\d{1,6})\b/i.exec(text);
  if (m) return now + Number(m[1]) * 1000;
  // "try again at 3:05 PM", "resets 3pm", "resets 2:30pm": the next such time on this computer's clock.
  m = /(?:try again at|resets)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (m) {
    let h = Number(m[1]) % 12;
    if (m[3].toLowerCase() === 'pm') h += 12;
    const d = new Date(now);
    d.setHours(h, Number(m[2] || 0), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return null;
}
/** limitOf(text, now) -> {reason: 'quota'|'rate_limited', resets_at: ms|null} when the text is a CLI's limit message. */
function limitOf(text, now = Date.now()) {
  const s = String(text || '').slice(-20000);
  if (!s) return null;
  const hit = LIMIT_RES.find(([re]) => re.test(s));
  return hit ? { reason: hit[1], resets_at: resetOf(s, now) } : null;
}
/** stopFailureLimit(input) -> the limit of a Claude Code StopFailure hook (error: rate_limit, billing_error, measured
 *  in 2.1.329) or of its last assistant message; null otherwise. */
function stopFailureLimit(input, now = Date.now()) {
  if (!input || typeof input !== 'object') return null;
  const text = `${input.error_details || ''}\n${input.last_assistant_message || ''}`;
  if (input.error === 'rate_limit') return { reason: 'rate_limited', resets_at: resetOf(text, now) };
  if (input.error === 'billing_error') return { reason: 'quota', resets_at: resetOf(text, now) };
  return limitOf(text, now);
}

/* --- availability --- */
/** stateOf(entry, {lines, limits, now}) -> {client, account, threshold, state, reason, until, used_pct, window, guessed}.
 *  lines: usage windows of ONE device ({client, account, window, used_pct, resets_at, at, reset?});
 *  limits: the limits a CLI reported on that device ({client, account, reason, until, noted_at}). */
function stateOf(entry, { lines = [], limits = [], now = Date.now() } = {}) {
  const e = cleanEntry(entry) || entry;
  const mine = lines.filter((l) => same(l, e));
  const open = mine.filter((l) => !l.reset && !(ms(l.resets_at) && ms(l.resets_at) <= now));
  const fullest = open.length ? open.reduce((a, b) => (Number(b.used_pct) > Number(a.used_pct) ? b : a)) : null;
  const out = { client: e.client, account: e.account, threshold: e.threshold, state: 'available', reason: null, until: null,
    used_pct: fullest ? Number(fullest.used_pct) : null, window: fullest ? fullest.window : null, guessed: false };
  const lim = limits.find((l) => same(l, e));
  if (lim) {
    const until = ms(lim.until);
    const noted = ms(lim.noted_at) || now;
    if (until) {
      if (until > now) return { ...out, state: 'limited', reason: lim.reason, until };
    } else if (noted + RETRY_MS > now) {
      const newer = mine.filter((l) => (ms(l.at) || 0) > noted);
      const cleared = newer.length && newer.every((l) => l.reset || (ms(l.resets_at) && ms(l.resets_at) <= now) || Number(l.used_pct) < e.threshold);
      if (!cleared) return { ...out, state: 'limited', reason: lim.reason, until: noted + RETRY_MS, guessed: true };
    }
  }
  const over = open.filter((l) => Number(l.used_pct) >= e.threshold);
  if (over.length) {
    const w = over.reduce((a, b) => ((ms(b.resets_at) || Infinity) > (ms(a.resets_at) || Infinity) ? b : a));
    return { ...out, state: 'limited', reason: 'window', until: ms(w.resets_at), used_pct: Number(w.used_pct), window: w.window };
  }
  return out;
}
/** pickNext(entries, from, {lines, limits, now, runnable}) -> the first available entry of the order other than from. */
function pickNext(entries, from, opts = {}) {
  const ok = opts.runnable || (() => true);
  for (const e of entries || []) {
    if (from && same(e, from)) continue;
    if (!ok(e)) continue;
    if (stateOf(e, opts).state === 'available') return e;
  }
  return null;
}
/** earliest(states) -> the limited state that opens first (a known reset before an unknown one), or null. */
function earliest(states) {
  const lim = (states || []).filter((s) => s.state === 'limited');
  if (!lim.length) return null;
  return lim.reduce((a, b) => ((b.until || Infinity) < (a.until || Infinity) ? b : a));
}

/* --- the words on the task timeline and in the question (Turkish, the team's language) --- */
const hhmm = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
function why(s) {
  if (s && s.reason === 'window' && Number.isFinite(s.used_pct)) return `limit %${Math.round(s.used_pct)}`;
  if (s && s.reason === 'rate_limited') return 'hız sınırında';
  return 'limiti doldu';
}
/** switchNote(from, fromState, to) -> "Claude limit %92, Codex ile devam edildi." */
const switchNote = (from, s, to) => `${label(from, { short: true })} ${why(s)}, ${label(to, { short: true })} ile devam edildi.`;
/** askText(from, to) -> "Claude limiti doldu, Codex ile devam edilsin mi?" */
const askText = (from, to) => `${label(from, { short: true })} limiti doldu, ${label(to, { short: true })} ile devam edilsin mi?`;
/** exhaustedNote(states) -> "Bütün ajanlar limitte. İlk açılan: Claude, 14:05." */
function exhaustedNote(states) {
  const first = earliest(states);
  if (!first || !first.until) return 'Bütün ajanlar limitte. Açılış saati bilinmiyor, görev sırada bekliyor.';
  return `Bütün ajanlar limitte. İlk açılan: ${label(first, { short: true })}, ${hhmm(first.until)}. Görev sırada bekliyor.`;
}

/* --- headless commands (the runner) --- */
/** headless(client, {dir, outFile, briefFile, bin}) -> {cmd, args, stdin}. stdin: the prompt goes on stdin; otherwise
 *  the CLI gets one short line naming briefFile (0600), so the prompt is never in argv. */
function headless(client, { dir, outFile, promptFile, bin } = {}) {
  const c = CLIENTS[client];
  if (!c) throw new Error(`no headless form for ${client}`);
  const cmd = bin || c.bin;
  const line = `Read the Crew task at ${promptFile} and do it.`;
  if (client === 'claude') return { cmd, args: ['-p', '--output-format', 'json', '--permission-mode', 'auto'], stdin: true };
  if (client === 'codex') return { cmd, args: ['exec', '-C', dir, '--sandbox', 'workspace-write', '--skip-git-repo-check', '--ephemeral', '-o', outFile, '-'], stdin: true };
  // Cursor CLI 2026.11.22 (measured 23.11): print mode stops at "Workspace Trust Required" in a new folder; --trust
  // trusts only the runner's own task folder. Never --force or --yolo: its permission rules stay.
  if (client === 'cursor') return { cmd, args: ['-p', '--trust', '--output-format', 'text', line], stdin: false };
  if (client === 'gemini') return { cmd, args: ['-p', line], stdin: false };
  if (client === 'opencode') return { cmd, args: ['run', line], stdin: false };
  // Antigravity CLI 1.5.15 (measured 23.11): headless mode denies an MCP tool it cannot ask about ("no output produced"),
  // and the task starts with Crew's MCP. The session-only setting allows Crew's server and nothing else.
  if (client === 'antigravity') return { cmd, args: ['-p', line, '--settings', JSON.stringify({ permissions: { allow: ['mcp(mevvcrew/*)'] } })], stdin: false };
  // Grok Build (docs.x.ai/build/cli/headless-scripting): -p sends one prompt; --no-auto-update keeps a scripted run
  // from updating itself; the allow rule lets Crew's own MCP server run, as for agy. Never --always-approve. crew's
  // ask rule (lib/grok-policy.cjs) beats that allow: without a person, shell commands and Crew writes are refused.
  if (client === 'grok') return { cmd, args: ['--no-auto-update', '-p', line, '--allow', 'MCPTool(mevvcrew*)'], stdin: false };
  return { cmd, args: ['-p', line], stdin: false };
}

/* --- elle devam: an editor opens the folder --- */
/** openText(from, editor) -> "Claude limiti doldu, Cursor'da açılsın mı?" */
const openText = (from, to) => `${label(from, { short: true })} limiti doldu, ${OPEN_TR[to.client].replace(/ aç$/, '')} açılsın mı?`;
/** openNote(editor, dir) -> the task note after the open. */
const openNote = (to, dir) => `${OPEN_TR[to.client].replace(/ aç$/, '')} açıldı, elle devam ediliyor: ${dir}. Devir notu: .crew/handoff.md`;
/** editorLaunch(client, dir, {which, exists, platform}) -> {cmd, args} or null: its launcher on PATH, else the app. */
function editorLaunch(client, dir, { which = () => null, exists = () => false, platform = process.platform } = {}) {
  const ed = EDITORS[client];
  if (!ed) return null;
  const bin = which(ed.bin);
  if (bin) return { cmd: bin, args: [dir] };
  if (platform === 'darwin' && exists(`/Applications/${ed.app}.app`)) return { cmd: '/usr/bin/open', args: ['-a', ed.app, dir] };
  return null;
}
/** handoffFile(taskId, briefText) -> the text of .crew/handoff.md: start with the Crew MCP task_get, then the brief. */
const handoffText = (taskId, brief) => `# Crew devir notu\n\nStart with the Crew MCP tool task_get for task ${taskId} (or resume with task_id ${taskId}), then read the brief below. Keep the folder's uncommitted changes.\n\n${brief || ''}`;

module.exports = {
  EDITORS, OPEN_TR, ALL, isEditor, openText, openNote, editorLaunch, handoffText,
  CLIENTS, RANK, MODES, ACCOUNT_RE, MAX_ENTRIES, DEFAULT_THRESHOLD, MIN_THRESHOLD, RETRY_MS,
  ms, keyOf, same, cleanEntry, cleanEntries, parseEntry, formatEntry, label, defaultEntries,
  limitOf, stopFailureLimit, stateOf, pickNext, earliest, switchNote, askText, exhaustedNote, headless, hhmm,
};
