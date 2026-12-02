'use strict';
/* Structured approval, plan and diff for CLIs beyond Claude Code (roadmap ADE-05; NOTIF-10 path).
 * A hook event of Codex or OpenCode becomes one of four shapes: command, diff, plan or tool. Only its metadata
 * leaves this computer (session content leaves the device only end-to-end encrypted):
 *   - the tool name, the folder's base name, the first 8 characters of the session id;
 *   - a diff as counts (files, added and removed lines), a plan as counts (steps, done, in progress).
 * Never the command, the patch, the file names or the plan's text.
 * The phone's answer comes back through the same approval as NOTIF-10 (meta.kind tool_permission), printed in the
 * client's own decision format:
 *   - Codex PermissionRequest (OpenAI Codex docs, hooks, read 20.11.2026):
 *     {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}, deny with "message";
 *     no output = Codex shows its own approval prompt. tool_input.command holds the command (Bash) or the patch
 *     (apply_patch). Plans come as the update_plan tool on PostToolUse.
 *   - OpenCode permission "evaluate" hook (OpenCode docs, server plugins, read 20.11.2026): the plugin sets
 *     event.effect to "allow" or "deny" and event.message; it gets {effect, message} from here.
 * No answer in time: the request is taken back and nothing is decided (the client asks on the computer). */
const crypto = require('node:crypto');
const path = require('node:path');
const e2eSend = require('./e2e-send.cjs');
const { scrubSecrets } = require('./conversation-mirror.cjs');

// Display names: the three of ADE-05's first step, then every CLI crew launch & cli-registry know (ADE-08).
const CLIENTS = { claude: 'Claude Code', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
for (const c of require('./launch.cjs').CATALOG) if (!CLIENTS[c.id]) CLIENTS[c.id] = c.name;
const cliRegistry = require('./cli-registry.cjs');
for (const spec of cliRegistry.CLI_LIST) if (!CLIENTS[spec.id]) CLIENTS[spec.id] = spec.label;
const TOOL_RE = /[^A-Za-z0-9_.:-]/g;
const toolOf = (v) => String(v || 'tool').replace(TOOL_RE, '').slice(0, 60) || 'tool';
const int = (n) => (Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1e7) : 0);
const lines = (s) => (typeof s === 'string' && s.length ? s.split('\n').length : 0);

const MAX_COMMAND_LEN = 400;
const DEFAULT_OPTIONS = [
  { id: 'allow', label: 'İzin ver', recommended: true },
  { id: 'allow_always', label: 'Bu oturumda hep izin ver' },
  { id: 'deny', label: 'Reddet' },
];

/* --- Per-process allow_always memory cache (keyed by session_key + tool) --- */
class AllowAlwaysCache {
  constructor() {
    this._rules = new Map();
  }

  keyOf(sessionKey, tool) {
    const s = String(sessionKey || '').trim();
    const t = toolOf(tool);
    return s && t ? `${s}::${t}` : '';
  }

  has(sessionKey, tool) {
    const k = this.keyOf(sessionKey, tool);
    return Boolean(k && this._rules.has(k));
  }

  get(sessionKey, tool) {
    const k = this.keyOf(sessionKey, tool);
    return k ? (this._rules.get(k) || null) : null;
  }

  add(sessionKey, tool, optionId = 'allow_always') {
    const k = this.keyOf(sessionKey, tool);
    if (k) this._rules.set(k, String(optionId || 'allow_always'));
  }

  clear(sessionKey = null) {
    if (!sessionKey) {
      this._rules.clear();
      return;
    }
    const prefix = `${String(sessionKey).trim()}::`;
    for (const k of this._rules.keys()) {
      if (k.startsWith(prefix)) this._rules.delete(k);
    }
  }
}

const allowAlwaysCache = new AllowAlwaysCache();

function scrubAndTruncate(raw, maxLen = MAX_COMMAND_LEN) {
  if (raw === undefined || raw === null) return '';
  const cleaned = scrubSecrets(String(raw)).replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

/** redactedCommandOf(input, maxLen) -> scrubbed, truncated command or target string for inline permission cards. */
function redactedCommandOf(input = {}, maxLen = MAX_COMMAND_LEN) {
  const ti = input && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const info = input && input.tool_info && typeof input.tool_info === 'object' ? input.tool_info : {};
  let raw = '';
  if (typeof ti.command === 'string' && ti.command.trim()) raw = ti.command;
  else if (typeof ti.CommandLine === 'string' && ti.CommandLine.trim()) raw = ti.CommandLine;
  else if (typeof ti.command_line === 'string' && ti.command_line.trim()) raw = ti.command_line;
  else if (typeof ti.cmd === 'string' && ti.cmd.trim()) raw = ti.cmd;
  else if (typeof info.command_line === 'string' && info.command_line.trim()) raw = info.command_line;
  else if (typeof info.command === 'string' && info.command.trim()) raw = info.command;
  else if (typeof ti.file_path === 'string' && ti.file_path.trim()) raw = ti.file_path;
  else if (typeof ti.filePath === 'string' && ti.filePath.trim()) raw = ti.filePath;
  else if (typeof ti.path === 'string' && ti.path.trim()) raw = ti.path;
  else if (typeof ti.Path === 'string' && ti.Path.trim()) raw = ti.Path;
  else if (typeof ti.TargetFile === 'string' && ti.TargetFile.trim()) raw = ti.TargetFile;
  else if (typeof info.file_path === 'string' && info.file_path.trim()) raw = info.file_path;
  else if (typeof ti.url === 'string' && ti.url.trim()) raw = ti.url;
  else if (typeof ti.pattern === 'string' && ti.pattern.trim()) raw = ti.pattern;
  else if (typeof ti.query === 'string' && ti.query.trim()) raw = ti.query;
  else if (typeof input.command === 'string' && input.command.trim()) raw = input.command;
  else if (typeof input.title === 'string' && input.title.trim()) raw = input.title;
  else if (Object.keys(ti).length) {
    try { raw = JSON.stringify(ti); } catch { raw = ''; }
  }
  return scrubAndTruncate(raw, maxLen);
}

/** patchStat(text) -> {files, additions, deletions} of a Codex apply_patch body ("*** Begin Patch" format) or a
 *  unified diff; null when the text is neither. */
function patchStat(text) {
  const t = String(text || '');
  const begin = t.indexOf('*** Begin Patch');
  if (begin >= 0) {
    const end = t.indexOf('*** End Patch', begin);
    const body = t.slice(begin, end >= 0 ? end : undefined).split('\n').slice(1);
    let files = 0; let add = 0; let del = 0;
    for (const l of body) {
      if (/^\*\*\* (Add|Update|Delete) File: /.test(l)) files++;
      else if (l.startsWith('***')) continue;
      else if (l.startsWith('+')) add++;
      else if (l.startsWith('-')) del++;
    }
    return { files, additions: add, deletions: del };
  }
  if (/^(diff --git |--- |@@ )/m.test(t)) {
    let files = 0; let add = 0; let del = 0;
    for (const l of t.split('\n')) {
      if (l.startsWith('diff --git ')) files++;
      else if (l.startsWith('+++ ') || l.startsWith('--- ')) continue;
      else if (l.startsWith('+')) add++;
      else if (l.startsWith('-')) del++;
    }
    return { files: files || 1, additions: add, deletions: del };
  }
  return null;
}

/** planStat(steps) -> {steps, done, active} from [{status}] (Codex update_plan, Claude Code TodoWrite). */
function planStat(list) {
  const items = Array.isArray(list) ? list.filter((x) => x && typeof x === 'object') : [];
  return { steps: items.length, done: items.filter((x) => x.status === 'completed').length, active: items.filter((x) => x.status === 'in_progress').length };
}

/** shapeOf(client, input) -> {kind: 'command'|'diff'|'plan'|'tool', tool, change?, plan?} from a hook's tool_name and
 *  tool_input. Counts only; nothing of the text is kept. */
function shapeOf(client, input = {}) {
  const tool = toolOf(input.tool_name);
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (tool === 'apply_patch') {
    const c = patchStat(ti.command !== undefined ? ti.command : ti.patch !== undefined ? ti.patch : ti.input);
    return c ? { kind: 'diff', tool, change: c } : { kind: 'tool', tool };
  }
  if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' || tool === 'edit_file' || tool === 'write_file' || tool === 'replace_file_content' || tool === 'multi_replace_file_content' || tool === 'pre_write_code') {
    const edits = tool === 'MultiEdit' && Array.isArray(ti.edits)
      ? ti.edits
      : (tool === 'Write' || tool === 'write_file'
        ? [{ new_string: ti.content !== undefined ? ti.content : ti.CodeContent }]
        : [{ new_string: ti.new_string !== undefined ? ti.new_string : ti.ReplacementContent, old_string: ti.old_string !== undefined ? ti.old_string : ti.TargetContent }]);
    const change = { files: 1, additions: 0, deletions: 0 };
    for (const e of edits) { change.additions += lines(e && e.new_string); change.deletions += lines(e && e.old_string); }
    return { kind: 'diff', tool, change };
  }
  if (tool === 'update_plan') return { kind: 'plan', tool, plan: planStat(ti.plan) };
  if (tool === 'TodoWrite') return { kind: 'plan', tool, plan: planStat(ti.todos) };
  if (tool === 'ExitPlanMode') {
    const steps = String(ti.plan || '').split('\n').filter((l) => /^\s*(?:\d+[.)]|[-*])\s+\S/.test(l)).length;
    return { kind: 'plan', tool, plan: { steps, done: 0, active: 0 } };
  }
  if (tool === 'Bash' || tool === 'bash' || tool === 'shell' || tool === 'local_shell' || tool === 'run_command' || tool === 'run_shell_command' || tool === 'beforeShellExecution' || tool === 'pre_run_command') return { kind: 'command', tool };
  return { kind: 'tool', tool };
}

/** label(client, shape) -> one short Turkish line for the team: "Codex · değişiklik: 3 dosya, +40 −12". */
function label(client, s) {
  const who = CLIENTS[client] || 'Ajan';
  if (s.kind === 'diff') return `${who} · değişiklik: ${int(s.change.files)} dosya, +${int(s.change.additions)} −${int(s.change.deletions)}`;
  if (s.kind === 'plan') return `${who} · plan: ${int(s.plan.steps)} adım, ${int(s.plan.done)} bitti`;
  if (s.kind === 'command') return `${who} · komut çalıştırma`;
  // The panel words it in the reader's language from meta.tool (lib/tool-words.js); this line is the fallback.
  const m = /^mcp:([^:]+):(.+)$/.exec(s.tool);
  if (m) return `${who} · ${m[1]} aracı: ${m[2]}`;
  return `${who} · ${s.tool === 'other' || s.tool === 'tool' ? 'araç (adı bildirilmedi)' : s.tool}`;
}

/** ask(client, input, opts?) -> the approval request body.
 *  opts: { project?, conversation_id?, options?, command?, includeCommand? }.
 *  Legacy 2-arg calls remain metadata-only (no command text leaves the device). */
function ask(client, input = {}, opts = {}) {
  const s = shapeOf(client, input);
  const dir = path.basename(String(input.cwd || '')) || '-';
  const sid = String(input.session_id || '');
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  // Keyed by the whole session id (Crew sees 8 characters of it), so the hash cannot be matched to a guessed command.
  const ref = 'perm:' + crypto.createHash('sha256').update(`${sid}|${s.tool}|${JSON.stringify(ti)}`).digest('hex').slice(0, 24);
  const meta = {
    kind: 'tool_permission',
    tool: s.tool,
    session: sid.slice(0, 8),
    source: client,
    client,
    shape: s.kind,
    options: Array.isArray(opts.options) && opts.options.length
      ? opts.options.map((o) => ({ ...o }))
      : DEFAULT_OPTIONS.map((o) => ({ ...o })),
  };
  if (opts.project && typeof opts.project === 'string' && opts.project.trim()) {
    meta.project = opts.project.trim();
  }
  if (opts.conversation_id !== undefined && opts.conversation_id !== null && opts.conversation_id !== '') {
    const cid = Number(opts.conversation_id);
    if (Number.isFinite(cid) && cid > 0) meta.conversation_id = cid;
  }
  if (opts.command !== undefined && opts.command !== null) {
    const cmd = scrubAndTruncate(opts.command, MAX_COMMAND_LEN);
    if (cmd) meta.command = cmd;
  } else if (opts.includeCommand || meta.conversation_id) {
    const cmd = redactedCommandOf(input, MAX_COMMAND_LEN);
    if (cmd) meta.command = cmd;
  }
  if (s.change) meta.change = { files: int(s.change.files), additions: int(s.change.additions), deletions: int(s.change.deletions) };
  if (s.plan) meta.plan = { steps: int(s.plan.steps), done: int(s.plan.done), active: int(s.plan.active) };
  return { subject: `Araç izni: ${s.tool === 'other' || s.tool === 'tool' ? 'adı bildirilmedi' : s.tool}`.slice(0, 200), action: label(client, s).slice(0, 300), scope: dir.replace(/\s+/g, ' ').slice(0, 200), external_ref: ref, meta };
}

/** answer(client, decision, message, opts?) -> what the client reads on stdout ('' = no decision). */
function answer(client, decision, message, opts = {}) {
  if (!decision) return '';
  const c = String(client || 'claude').toLowerCase();
  const ev = String((opts && opts.event) || '');
  const denyReason = message || 'Denied in mevvCrew';
  if (c === 'opencode') return JSON.stringify({ effect: decision, ...(decision === 'deny' ? { message: message || 'Denied from mevvCrew.' } : {}) });
  if (c === 'cursor') {
    return decision === 'allow'
      ? JSON.stringify({ permission: 'allow' })
      : JSON.stringify({ permission: 'deny', userMessage: denyReason });
  }
  if (c === 'antigravity' || c === 'gemini') {
    return decision === 'allow'
      ? JSON.stringify({ decision: 'allow' })
      : JSON.stringify({ decision: 'deny', reason: denyReason });
  }
  if (c === 'windsurf') {
    if (ev === 'pre_run_command' || ev === 'pre_write_code' || ev === 'PreToolUse') {
      return decision === 'allow'
        ? JSON.stringify({ decision: 'allow' })
        : JSON.stringify({ decision: 'deny', reason: denyReason });
    }
    // Devin Desktop PermissionRequest documents {"decision": "approve"|"block"} and also reads Claude Code's form.
    return JSON.stringify({ decision: decision === 'allow' ? 'approve' : 'block', ...(decision === 'deny' ? { reason: message || 'Denied from mevvCrew.' } : {}), hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: message || 'Denied from mevvCrew.' } } });
  }
  if (c === 'devin' || c === 'kimi' || c === 'zai' || c === 'crush' || c === 'grok' || c === 'copilot' || c === 'goose' || ev === 'PreToolUse' || ev === 'BeforeTool') {
    return decision === 'allow'
      ? JSON.stringify({ decision: 'allow' })
      : JSON.stringify({ decision: 'deny', reason: denyReason });
  }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: message || 'Denied from mevvCrew.' } } });
}

/** permissionDetail(client, input) -> full command, diff or plan text to seal inside an ADE-11 E2EE envelope (never sent unencrypted). */
function permissionDetail(client, input = {}) {
  const tool = toolOf(input.tool_name);
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const prefixLines = (sign, s) => String(s || '').split('\n').map((l) => sign + l).join('\n');
  if (tool === 'apply_patch') {
    const raw = ti.command !== undefined ? ti.command : ti.patch !== undefined ? ti.patch : ti.input;
    return raw !== undefined ? String(raw) : JSON.stringify(ti, null, 2);
  }
  if (tool === 'Edit' || tool === 'MultiEdit') {
    const file = ti.file_path !== undefined ? String(ti.file_path) : '';
    const edits = tool === 'MultiEdit' && Array.isArray(ti.edits) ? ti.edits : [ti];
    const parts = [];
    if (file) parts.push(`--- ${file}\n+++ ${file}`);
    for (const e of edits) {
      if (!e || typeof e !== 'object') continue;
      if (e.old_string !== undefined) parts.push(prefixLines('-', e.old_string));
      if (e.new_string !== undefined) parts.push(prefixLines('+', e.new_string));
    }
    return parts.join('\n') || JSON.stringify(ti, null, 2);
  }
  if (tool === 'Write') return [ti.file_path !== undefined ? String(ti.file_path) : '', ti.content !== undefined ? String(ti.content) : ''].filter(Boolean).join('\n\n') || JSON.stringify(ti, null, 2);
  if (tool === 'update_plan' && Array.isArray(ti.plan)) return ti.plan.map((x) => `[${(x && x.status) || 'pending'}] ${(x && (x.step || x.title)) || ''}`).join('\n');
  if (tool === 'TodoWrite' && Array.isArray(ti.todos)) return ti.todos.map((x) => `[${(x && x.status) || 'pending'}] ${(x && (x.content || x.title)) || ''}`).join('\n');
  if (tool === 'ExitPlanMode' && ti.plan !== undefined) return String(ti.plan);
  if (ti.command !== undefined) return String(ti.command);
  if (ti.file_path !== undefined) return [String(ti.file_path), ti.new_string !== undefined ? String(ti.new_string) : ti.content !== undefined ? String(ti.content) : ''].filter(Boolean).join('\n\n');
  if (ti.url !== undefined) return String(ti.url);
  try { return JSON.stringify(ti, null, 2); } catch { return ''; }
}

/** permissionEnvelope(client, input) -> the ADE-11 E2EE envelope item for one tool permission request. */
function permissionEnvelope(client, input = {}) {
  const s = shapeOf(client, input);
  const dir = path.basename(String(input.cwd || '')) || '-';
  return {
    kind: 'permission',
    tool: s.tool,
    shape: s.kind,
    title: `${s.tool} · ${dir}`.slice(0, 300),
    input: permissionDetail(client, input),
  };
}

/** parseApprovalDecision(a) -> {done, decision, allowAlways, optionId, message} from a Crew approval record. */
function parseApprovalDecision(a) {
  if (!a || typeof a !== 'object') return { done: false, decision: null, allowAlways: false, optionId: null, message: null };
  const status = String(a.status || '').toLowerCase();
  if (!status || status === 'pending') return { done: false, decision: null, allowAlways: false, optionId: null, message: null };
  const meta = a.meta && typeof a.meta === 'object' ? a.meta : {};
  const rawChosen = a.chosen_option || meta.chosen_option || null;
  const chosenId = rawChosen && typeof rawChosen === 'object' ? (rawChosen.id || null) : rawChosen;
  const optionId = a.option_id || a.selected_option || chosenId
    || meta.option_id || meta.selected_option || null;
  const optStr = optionId ? String(optionId) : '';
  const allowAlways = optStr === 'allow_always' || a.allow_always === true || meta.allow_always === true;
  if (status === 'approved') {
    return { done: true, decision: 'allow', allowAlways, optionId: optStr || null, message: null };
  }
  if (status === 'rejected') {
    const message = a.decision_note ? `Denied from mevvCrew: ${a.decision_note}` : 'Denied from mevvCrew.';
    return { done: true, decision: 'deny', allowAlways: false, optionId: optStr || null, message };
  }
  return { done: true, decision: null, allowAlways: false, optionId: optStr || null, message: null };
}

/** waitForApproval(api, id, opts) -> {decision: 'allow'|'deny'|null, message, allowAlways, optionId, approval?, timedOut?, usedLongPoll?}.
 *  Tries fast HTTP long-poll GET /api/approvals/<id>/wait?wait=25 first; falls back cleanly to 1.5s polling on 404/405. */
async function waitForApproval(api, id, {
  timeoutS = 300,
  waitS = 25,
  pollMs = 1500,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
} = {}) {
  const cappedTimeoutS = Math.max(1, Math.min(3600, Number(timeoutS) || 300));
  const cappedWaitS = Math.max(1, Math.min(60, Number(waitS) || 25));
  const until = now() + cappedTimeoutS * 1000;
  let longPollSupported = true;
  let usedLongPoll = false;
  const encodedId = encodeURIComponent(String(id));

  for (;;) {
    if (longPollSupported) {
      const remMs = until - now();
      if (remMs <= 0) break;
      const reqWaitS = Math.max(1, Math.min(cappedWaitS, Math.ceil(remMs / 1000)));
      const started = now();
      const g = await api('GET', `/api/approvals/${encodedId}/wait?wait=${reqWaitS}`, undefined, { timeoutMs: (reqWaitS + 10) * 1000 });
      if (g && (g.status === 404 || g.status === 405)) {
        longPollSupported = false;
        // Fall through immediately to legacy polling without sleeping.
      } else {
        if (g && g.status === 204) {
          usedLongPoll = true;
          if (now() >= until) break;
          if (now() - started < 100) await sleep(Math.min(pollMs, 250));
          continue;
        }
        if (g && g.status === 200 && g.body) {
          usedLongPoll = true;
          const a = g.body.approval || (Array.isArray(g.body.approvals) ? g.body.approvals.find((x) => x && String(x.id) === String(id)) : g.body);
          const parsed = parseApprovalDecision(a);
          if (parsed.done) return { ...parsed, approval: a, usedLongPoll };
          if (now() >= until) break;
          if (now() - started < 100) await sleep(Math.min(pollMs, 250));
          continue;
        }
        // Network failure or unexpected transient status: brief backoff and retry.
        if (now() + pollMs > until) break;
        await sleep(Math.min(pollMs, 1000));
        continue;
      }
    }

    const g = await api('GET', `/api/approvals?ids=${encodedId}`);
    const a = g && g.status === 200 && g.body ? (g.body.approvals || []).find((x) => x && String(x.id) === String(id)) : null;
    const parsed = parseApprovalDecision(a);
    if (parsed.done) return { ...parsed, approval: a, usedLongPoll };
    if (now() + pollMs > until) break;
    await sleep(pollMs);
  }
  return { decision: null, allowAlways: false, optionId: null, message: null, approval: null, timedOut: true, usedLongPoll };
}

/** askPhone(api, body, {timeoutS, pollMs, waitS, sleep, now, e2e, sessionKey, tool, allowAlways}) ->
 *  {decision: 'allow'|'deny'|null, message, allowAlways?, optionId?, cached?, approvalId?}.
 *  api(method, path, json, extraOpts?) -> {status, body}|null. Never throws: a refusal or an error is "no decision". */
async function askPhone(api, body, {
  timeoutS = 90,
  pollMs = 1500,
  waitS = 25,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  e2e = null,
  sessionKey = null,
  tool = null,
  allowAlways = allowAlwaysCache,
} = {}) {
  const none = { decision: null, message: null, allowAlways: false, optionId: null };
  const effectiveTool = tool || (body && body.meta && body.meta.tool) || null;
  if (allowAlways && sessionKey && effectiveTool && allowAlways.has(sessionKey, effectiveTool)) {
    return {
      decision: 'allow',
      message: null,
      allowAlways: true,
      optionId: allowAlways.get(sessionKey, effectiveTool) || 'allow_always',
      cached: true,
    };
  }
  let prep = null;
  let postBody = body;
  if (e2e && e2e.st && e2e.st.e2e === true && e2e.item) {
    try { prep = await e2eSend.preparePermission(e2e.ctx, e2e.st, { api, now: now() }); } catch { prep = null; }
    if (prep && postBody) {
      postBody = { ...postBody, meta: { ...(postBody.meta || {}), ade11: true } };
      delete postBody.preview_body;
      delete postBody.preview_title;
    }
  }
  const r = await api('POST', '/api/approvals', postBody);
  if (!r || r.status < 200 || r.status >= 300 || !r.body || !r.body.approval) return none;
  const id = r.body.approval.id;
  if (prep && e2e && e2e.item) {
    try { await e2eSend.sealPermission(e2e.ctx, e2e.st, prep, id, e2e.item, { api, now: now() }); } catch { /* never blocks approval */ }
  }
  const res = await waitForApproval(api, id, { timeoutS, waitS, pollMs, sleep, now });
  if (res.decision === 'allow' && res.allowAlways && allowAlways && sessionKey && effectiveTool) {
    allowAlways.add(sessionKey, effectiveTool, res.optionId || 'allow_always');
  }
  if (res.timedOut) {
    await api('POST', `/api/approvals/${id}/withdraw`, {});
    return { ...none, approvalId: id };
  }
  return {
    decision: res.decision,
    message: res.message || null,
    allowAlways: !!res.allowAlways,
    optionId: res.optionId || null,
    approvalId: id,
  };
}

module.exports = {
  CLIENTS,
  DEFAULT_OPTIONS,
  MAX_COMMAND_LEN,
  AllowAlwaysCache,
  allowAlwaysCache,
  patchStat,
  planStat,
  shapeOf,
  label,
  redactedCommandOf,
  ask,
  answer,
  permissionDetail,
  permissionEnvelope,
  parseApprovalDecision,
  waitForApproval,
  askPhone,
};
