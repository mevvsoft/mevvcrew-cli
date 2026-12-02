'use strict';
/* crew as an ACP client (Agent Client Protocol, agentclientprotocol.com; roadmap ADE-05) for the agent CLIs whose only
 * permission interception point is ACP: `crew launch <cli> --acp` starts the CLI as an ACP agent over stdio
 * (newline-delimited JSON-RPC 2.0) and is the terminal it talks to. A line typed here is one session/prompt; the
 * agent's text, tool calls and plan are printed as they stream in (session/update).
 * When the agent asks for a permission (session/request_permission), the question goes to mevvCrew first with
 * metadata only (the tool kind, the folder name, counts; never the title, the command, a path or a diff): the phone's
 * answer picks the agent's own "allow once" or "reject once" option. No answer in --timeout seconds (default 90): the
 * request is taken back and the question is asked here, with the agent's own options. Without a terminal, no answer
 * means "cancelled" (the agent does not run the tool).
 * crew advertises no fs and no terminal capability, so the agent reads and writes files and runs commands itself
 * under its own rules; any other request from the agent gets "method not found". */
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const path = require('node:path');
const crypto = require('node:crypto');
const structured = require('./structured.cjs');

const PROTOCOL_VERSION = 1;
const MAX_LINE = 8 * 1024 * 1024;

/* --- JSON-RPC over the child's stdio --- */
function connection(child, { onRequest, onNotification, onClose }) {
  let next = 1;
  const pending = new Map();
  let buf = '';
  const send = (msg) => { try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); } catch { /* the agent is gone */ } };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    if (buf.length > MAX_LINE && !buf.includes('\n')) buf = '';
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; } // an agent's stray log line on stdout
      if (msg && msg.method && msg.id !== undefined) {
        Promise.resolve().then(() => onRequest(msg.method, msg.params || {}))
          .then((result) => send({ id: msg.id, result: result === undefined ? null : result }),
            (e) => send({ id: msg.id, error: { code: e && Number.isInteger(e.code) ? e.code : -32603, message: String((e && e.message) || 'error') } }));
      } else if (msg && msg.method) {
        try { onNotification(msg.method, msg.params || {}); } catch { /* a bad update is skipped */ }
      } else if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) { const e = new Error(String(msg.error.message || 'error')); e.code = msg.error.code; e.data = msg.error.data; p.reject(e); } else p.resolve(msg.result);
      }
    }
  });
  child.on('close', (code) => {
    for (const p of pending.values()) p.reject(Object.assign(new Error('agent exited'), { code: 'EXITED' }));
    pending.clear();
    onClose(code);
  });
  return {
    request: (method, params) => new Promise((resolve, reject) => { const id = next++; pending.set(id, { resolve, reject }); send({ id, method, params }); }),
    notify: (method, params) => send({ method, params }),
  };
}

const methodNotFound = (method) => Object.assign(new Error(`method not found: ${method}`), { code: -32601 });

/* --- what leaves the computer for one permission: counts only --- */
const lines = (s) => (typeof s === 'string' && s.length ? s.split('\n').length : 0);
const KIND_RE = /[^a-z_]/g;
// "mcp:<server>:<tool>" from an MCP tool call's title or raw input, else null. Names only: [A-Za-z0-9_-].
const MCP_TITLE_RE = /\bmcp(?:__|_|:)([A-Za-z0-9-]{1,40})(?:__|_|:|\/)([A-Za-z0-9_-]{1,60})\b/;
// Cursor CLI 2026.11.22 titles an MCP call "<server>-<tool>: <tool>" (measured 23.11.2026, "mevvcrew-task_get: task_get").
const CURSOR_TITLE_RE = /^([A-Za-z0-9-]{1,40})-([A-Za-z0-9_-]{1,60}): \2$/;
// Grok Build 1.0.92 (measured 23.11.2026): the title is the bare "<server>__<tool>".
const GROK_TITLE_RE = /^([A-Za-z0-9-]{1,40})__([A-Za-z0-9_-]{1,60})$/;
function mcpToolOf(tc) {
  const title = String(tc.title || '');
  const m = MCP_TITLE_RE.exec(title) || CURSOR_TITLE_RE.exec(title) || GROK_TITLE_RE.exec(title);
  if (m) return `mcp:${m[1]}:${m[2]}`;
  const raw = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
  const server = typeof raw.server === 'string' ? raw.server : typeof raw.serverName === 'string' ? raw.serverName : null;
  const name = typeof raw.tool === 'string' ? raw.tool : typeof raw.toolName === 'string' ? raw.toolName : null;
  if (server && name && /^[A-Za-z0-9-]{1,40}$/.test(server) && /^[A-Za-z0-9_-]{1,60}$/.test(name)) return `mcp:${server}:${name}`;
  return null;
}

/** mapAcpOptions(options) -> Crew meta.options array mapped from native ACP permission options. */
function mapAcpOptions(options) {
  const list = Array.isArray(options) ? options.filter((o) => o && o.optionId) : [];
  return list.map((opt) => ({
    id: String(opt.optionId),
    label: String(opt.name || opt.optionId).slice(0, 120),
    ...(opt.kind ? { description: String(opt.kind) } : {}),
    ...(opt.kind === 'allow_once' ? { recommended: true } : {}),
  }));
}

/** permissionMeta(client, params, cwd, opts?) -> the approval body (structured.ask shape) for one session/request_permission. */
function permissionMeta(client, params, cwd, opts = {}) {
  const tc = (params && params.toolCall) || {};
  const kind = String(tc.kind || 'other').toLowerCase().replace(KIND_RE, '').slice(0, 20) || 'other';
  // An MCP call names its server and tool in the title ("Run mcp_mevvcrew_task_get", agy 1.5.15): only that name
  // leaves, never the rest of the title. Without one, the ACP kind; 'other' is never shown to a person.
  const mcp = mcpToolOf(tc);
  const tool = mcp || (kind === 'execute' ? 'shell' : kind);
  const input = { session_id: String((params && params.sessionId) || ''), cwd, tool_name: tool, tool_input: {} };
  const diffs = (Array.isArray(tc.content) ? tc.content : []).filter((c) => c && c.type === 'diff');
  if (diffs.length) {
    // Shaped as an edit for structured.shapeOf: counts of lines, never the text.
    input.tool_name = 'MultiEdit';
    input.tool_input = { edits: diffs.map((d) => ({ old_string: typeof d.oldText === 'string' ? d.oldText : '', new_string: typeof d.newText === 'string' ? d.newText : '' })) };
  }
  const askOpts = { ...opts };
  if ((opts.includeCommand || opts.conversation_id) && askOpts.command === undefined && tc.title) {
    askOpts.command = String(tc.title);
  }
  if (opts.useNativeOptions && !askOpts.options) {
    const mapped = mapAcpOptions(params && params.options);
    if (mapped.length) askOpts.options = mapped;
  }
  const body = structured.ask(client, input, askOpts);
  if (diffs.length) {
    const files = new Set(diffs.map((d) => String(d.path || ''))).size;
    body.meta.change = { files, additions: diffs.reduce((n, d) => n + lines(d.newText), 0), deletions: diffs.reduce((n, d) => n + lines(d.oldText), 0) };
    body.action = `${structured.CLIENTS[client] || client} · değişiklik: ${files} dosya, +${body.meta.change.additions} −${body.meta.change.deletions}`;
    body.meta.tool = kind;
    body.subject = `Araç izni: ${kind}`;
  }
  // The ref follows the tool call, not its text (the text never leaves; the hash is keyed by the whole session id).
  body.external_ref = 'perm:' + crypto.createHash('sha256').update(`${input.session_id}|${tc.toolCallId || ''}|${kind}`).digest('hex').slice(0, 24);
  return body;
}

/** pickOption(options, decision) -> the optionId for 'allow' / 'deny' (the agent's own once-options first). */
function pickOption(options, decision) {
  const list = Array.isArray(options) ? options.filter((o) => o && o.optionId) : [];
  const order = decision === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const k of order) { const o = list.find((x) => x.kind === k); if (o) return o.optionId; }
  return null;
}

/** authMethodOf(init, prefer, env) -> the first of the agent's offered auth methods that needs no browser: prefer is
 *  [{id, env?}] from lib/permission-clients.cjs (env: the variable that must be set for it), else null. */
function authMethodOf(init, prefer, env = {}) {
  const offered = new Set(((init && init.authMethods) || []).map((x) => x && x.id).filter(Boolean));
  const hit = (Array.isArray(prefer) ? prefer : []).find((p) => p && offered.has(p.id) && (!p.env || (env && env[p.env])));
  return hit ? hit.id : null;
}

/* --- the session --- */
/** run(ctx, {client, name, bin, args, cwd, env, api, timeoutS, pollMs, input, output, prompt, mcpServers}) -> exit code.
 *  mcpServers: ACP McpServer entries for session/new ({name, command, args, env: [{name, value}]}).
 *  authPrefer: [{id, env?}] auth methods to use when session/new asks for authenticate (lib/permission-clients.cjs acpAuth).
 *  api(method, path, json) asks Crew (null: no Crew, the question is asked here). input/output: the terminal. */
async function run(ctx, o) {
  const { m } = ctx;
  const out = o.output || process.stdout;
  const input = o.input || process.stdin;
  const say = (s) => out.write(s + '\n');
  const tty = !!(o.tty !== undefined ? o.tty : input.isTTY);
  const child = (o.spawn || spawn)(o.bin, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  let closed = false;
  let exitCode = 0;
  const done = new Promise((resolve) => { child.on('error', () => { closed = true; exitCode = 1; resolve(); }); child.on('close', (c) => { closed = true; exitCode = c === null ? 1 : c; resolve(); }); });
  const rl = readline.createInterface({ input, output: tty && input.isTTY ? out : undefined, terminal: !!(tty && input.isTTY) });
  const lineQueue = [];
  const waiters = [];
  rl.on('line', (l) => { const w = waiters.shift(); if (w) w(l); else lineQueue.push(l); });
  let eof = false;
  rl.on('close', () => { eof = true; for (const w of waiters.splice(0)) w(null); });
  const readLine = (q) => {
    if (q) out.write(q);
    if (lineQueue.length) return Promise.resolve(lineQueue.shift());
    if (eof) return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  };
  let sessionId = null;
  let midText = false;
  const endText = () => { if (midText) { out.write('\n'); midText = false; } };

  async function permission(params) {
    endText();
    const tc = params.toolCall || {};
    say(m('acp_permission_asked', { title: String(tc.title || tc.kind || 'tool').replace(/\s+/g, ' ').slice(0, 200) }));
    let decision = null;
    if (o.api) {
      say(m('acp_permission_phone', { s: o.timeoutS }));
      const r = await structured.askPhone(o.api, permissionMeta(o.client, params, o.cwd), { timeoutS: o.timeoutS, pollMs: o.pollMs });
      decision = r.decision;
      if (decision) say(m(decision === 'allow' ? 'acp_permission_allowed' : 'acp_permission_denied'));
    }
    if (decision) {
      const id = pickOption(params.options, decision);
      if (id) return { outcome: { outcome: 'selected', optionId: id } };
    }
    // No answer from Crew: the agent's own options, asked here.
    const options = (Array.isArray(params.options) ? params.options : []).filter((x) => x && x.optionId);
    if (!tty || !options.length) { say(m('acp_permission_cancelled')); return { outcome: { outcome: 'cancelled' } }; }
    if (o.api) say(m('acp_permission_here'));
    options.forEach((x, i) => say(`  ${i + 1}) ${String(x.name || x.optionId).slice(0, 120)}`));
    for (;;) {
      const a = await readLine(m('acp_permission_pick', { n: options.length }));
      if (a === null) return { outcome: { outcome: 'cancelled' } };
      const k = Number(String(a).trim());
      if (Number.isInteger(k) && k >= 1 && k <= options.length) return { outcome: { outcome: 'selected', optionId: options[k - 1].optionId } };
    }
  }

  function update(params) {
    const u = (params && params.update) || {};
    const kind = u.sessionUpdate;
    if (kind === 'agent_message_chunk' && u.content && u.content.type === 'text') { out.write(String(u.content.text || '')); midText = true; return; }
    if (kind === 'tool_call') { endText(); say(`· ${String(u.title || u.kind || 'tool').replace(/\s+/g, ' ').slice(0, 200)}`); return; }
    if (kind === 'tool_call_update' && (u.status === 'failed')) { endText(); say(m('acp_tool_failed')); return; }
    if (kind === 'plan' && Array.isArray(u.entries)) {
      endText();
      say(m('acp_plan', { n: u.entries.length }));
      for (const e of u.entries.slice(0, 30)) say(`  ${e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '›' : '○'} ${String(e.content || '').replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }

  const rpc = connection(child, {
    onRequest: (method, params) => {
      if (method === 'session/request_permission') return permission(params);
      throw methodNotFound(method);
    },
    onNotification: (method, params) => { if (method === 'session/update') update(params); },
    onClose: () => { endText(); rl.close(); },
  });

  let sigints = 0;
  const onSigint = () => {
    sigints++;
    if (sigints > 1 || !sessionId) { try { child.kill(); } catch { /* gone */ } return; }
    rpc.notify('session/cancel', { sessionId });
  };
  if (tty) process.on('SIGINT', onSigint);
  try {
    let init;
    try {
      init = await rpc.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'mevvcrew', version: String(o.version || '') } });
    } catch (e) { say(m('acp_failed', { name: o.name, reason: e.message })); return 1; }
    if (init && Number(init.protocolVersion) !== PROTOCOL_VERSION) { say(m('acp_version', { name: o.name, v: String(init.protocolVersion) })); return 1; }
    try {
      // AGT-08: an ACP agent loads only the MCP servers its client names (agy 1.5.15 measured 23.11.2026: its
      // global mcp_config.json is not read in ACP mode), so crew names Crew's own bridge when this computer is connected.
      const params = { cwd: o.cwd, mcpServers: Array.isArray(o.mcpServers) ? o.mcpServers : [] };
      let s;
      try { s = await rpc.request('session/new', params); } catch (e) {
        // ACP's "auth required" (-32000): an agent that wants authenticate first (Grok Build 1.0.92 measured 23.11.2026:
        // "Authentication required", "no auth method id provided") gets a sign-in it already has, never a new one.
        const method = e.code === -32000 ? authMethodOf(init, o.authPrefer, o.env) : null;
        if (!method) throw e;
        await rpc.request('authenticate', { methodId: method, _meta: { headless: true } });
        s = await rpc.request('session/new', params);
      }
      sessionId = s && s.sessionId;
    } catch (e) {
      say(m(e.code === -32000 || /auth/i.test(e.message) ? 'acp_auth' : 'acp_failed', { name: o.name, reason: e.message }));
      return 1;
    }
    if (!sessionId) { say(m('acp_failed', { name: o.name, reason: 'no session' })); return 1; }
    say(m('acp_ready', { name: o.name }));
    const first = o.prompt ? [o.prompt] : [];
    for (;;) {
      const text = first.length ? first.shift() : await readLine(tty ? '› ' : '');
      if (text === null || closed) break;
      if (!String(text).trim()) continue;
      sigints = 0;
      try {
        const r = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: String(text) }] });
        endText();
        if (r && r.stopReason && r.stopReason !== 'end_turn') say(m('acp_stop', { reason: String(r.stopReason) }));
      } catch (e) { endText(); if (e.code === 'EXITED') break; say(m('acp_failed', { name: o.name, reason: e.message })); }
      if (o.once) break;
    }
  } finally {
    if (tty) process.removeListener('SIGINT', onSigint);
    rl.close();
    if (!closed) { try { child.stdin.end(); } catch { /* gone */ } setTimeout(() => { if (!closed) try { child.kill(); } catch { /* gone */ } }, 1500).unref(); }
  }
  await done;
  return exitCode && exitCode !== 0 && !sessionId ? exitCode : 0;
}

module.exports = { PROTOCOL_VERSION, connection, methodNotFound, mapAcpOptions, permissionMeta, mcpToolOf, pickOption, authMethodOf, run, cwdName: (c) => path.basename(String(c || '')) };
