'use strict';
/* Unified Headless, ACP & Generic CLI Remote Session Supervisor (Crew 1:1 Zero-Laptop Remote Control).
 * Manages persistent/resumable remote sessions keyed by conversation_id (or session_key) across ALL 17+ CLIs:
 *   - claude      (Claude Code stream-json with inline PermissionRequest --settings hook & --resume)
 *   - antigravity, gemini, kimi, grok, cursor (cursor-agent/agent) (Headless ACP over stdio)
 *   - codex       (Codex CLI JSONL: `codex exec --json` / `codex exec resume <threadId> --json`)
 *   - crush, aider, opencode, devin, windsurf, zai, qwen, copilot, goose, zed, cursor (GenericCliSession)
 *
 * SECURITY / PRIVACY WALL (NON-NEGOTIABLE):
 *   Working directories are resolved EXCLUSIVELY via workspaces.resolveLinkedProjectFolder(home, project).
 *   Unlinked projects NEVER execute any subprocess; a system error turn is reported back to Crew instead.
 *   All streamed assistant/tool text is scrubbed with scrubSecrets before leaving this device. */
const path = require('node:path');
const { spawn: nodeSpawn } = require('node:child_process');
const workspaces = require('./workspaces.cjs');
const projectMatch = require('./project-match.cjs');
const structured = require('./structured.cjs');
const acp = require('./acp.cjs');
const permissionClients = require('./permission-clients.cjs');
const cliRegistry = require('./cli-registry.cjs');
const { scrubSecrets } = require('./conversation-mirror.cjs');
const { which: defaultWhich } = require('./detect.cjs');

const VERSION = (() => {
  try { return require('../package.json').version; } catch { return '0.0.0'; }
})();

const DEFAULT_FLUSH_MS = 400;
const DEFAULT_PERMISSION_TIMEOUT_S = 300;
const DEFAULT_CANCEL_KILL_MS = 1500;
const MAX_ASSISTANT_TEXT = 16000;
const MAX_TOOL_PREVIEW = 600;
const MAX_SUMMARY = 300;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

const ENGINE_SPECS = cliRegistry.CLI_REGISTRY;

function normalizeEngine(client) {
  return cliRegistry.normalizeCliId(client || 'claude');
}

/** detectEngines({ env, platform, which }) -> canonical engine ids available on PATH. */
function detectEngines({ env = process.env, platform = process.platform, which = defaultWhich } = {}) {
  return cliRegistry.detectInstalledEngines({ env, platform, which });
}

function truncateText(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function scrubAndClip(text, maxLen) {
  const scrubbed = scrubSecrets(String(text || '')).replace(/\u0000/g, '').trim();
  if (!scrubbed) return '';
  return truncateText(scrubbed, maxLen);
}

/** formatToolSummary(name, input) -> compact scrubbed label like "Bash: npm test" or "Edit: views/home.ejs". */
function formatToolSummary(name, input) {
  const tool = String(name || 'tool').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) || 'tool';
  const obj = input && typeof input === 'object' ? input : {};
  let detail = '';
  if (typeof obj.command === 'string' && obj.command.trim()) detail = obj.command;
  else if (typeof obj.cmd === 'string' && obj.cmd.trim()) detail = obj.cmd;
  else if (typeof obj.file_path === 'string' && obj.file_path.trim()) detail = obj.file_path;
  else if (typeof obj.path === 'string' && obj.path.trim()) detail = obj.path;
  else if (typeof obj.TargetFile === 'string' && obj.TargetFile.trim()) detail = obj.TargetFile;
  else if (typeof obj.pattern === 'string' && obj.pattern.trim()) detail = obj.pattern;
  else if (typeof obj.query === 'string' && obj.query.trim()) detail = obj.query;
  else if (typeof obj.url === 'string' && obj.url.trim()) detail = obj.url;
  const cleanDetail = detail ? scrubSecrets(detail).replace(/\s+/g, ' ').trim() : '';
  const combined = cleanDetail ? `${tool}: ${cleanDetail}` : tool;
  return truncateText(combined, MAX_SUMMARY);
}

function extractBlockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object' && typeof item.text === 'string') parts.push(item.text);
      else if (item && typeof item === 'object' && typeof item.content === 'string') parts.push(item.content);
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function claudeUserLine(text) {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: String(text || '') }] },
  }) + '\n';
}

/* --- Throttled text coalescer (~400ms) so streaming chunks never spam HTTP --- */
class StreamCoalescer {
  constructor({ flushMs = DEFAULT_FLUSH_MS, onFlush }) {
    this.flushMs = Math.max(0, Number(flushMs) || 0);
    this.onFlush = onFlush;
    this.buffer = '';
    this.timer = null;
    this.pending = Promise.resolve();
  }

  push(chunk) {
    const s = String(chunk || '');
    if (!s) return;
    this.buffer += s;
    if (this.flushMs === 0) {
      this.flush('active');
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush('active');
      }, this.flushMs);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    }
  }

  flush(state = 'active') {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const text = this.buffer;
    this.buffer = '';
    if (!text || !text.trim()) return this.pending;
    this.pending = this.pending.then(() => this.onFlush(text, state)).catch(() => {});
    return this.pending;
  }

  hasBuffered() {
    return Boolean(this.buffer && this.buffer.trim());
  }

  clear() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = '';
  }
}

/* --- Line reader helper for child stdout (no readline/TTY overhead) --- */
function attachJsonlReader(stream, onEvent) {
  let buf = '';
  if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
  const handleLine = (raw) => {
    const line = raw.trim();
    if (!line || line[0] !== '{') return;
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (obj && typeof obj === 'object') onEvent(obj);
  };
  stream.on('data', (chunk) => {
    buf += String(chunk);
    if (buf.length > MAX_LINE_BYTES && !buf.includes('\n')) buf = '';
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      handleLine(line);
    }
  });
  stream.on('end', () => {
    if (buf.trim()) {
      handleLine(buf);
      buf = '';
    }
  });
}

/* --- Pure event parsers (exported for direct unit testing) --- */
function parseClaudeStreamEvent(event) {
  if (!event || typeof event !== 'object') return [];
  const actions = [];
  if (event.type === 'system' && event.subtype === 'init') {
    if (typeof event.session_id === 'string' && event.session_id.trim()) {
      actions.push({ kind: 'init', session_id: event.session_id.trim() });
    }
    return actions;
  }
  if (event.type === 'stream_event' && event.event && event.event.type === 'content_block_delta') {
    const delta = event.event.delta;
    if (delta && delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
      actions.push({ kind: 'text_delta', text: delta.text });
    }
    return actions;
  }
  if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
    for (const block of event.message.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        actions.push({ kind: 'assistant_text', text: block.text });
      } else if (block.type === 'tool_use') {
        actions.push({
          kind: 'tool_use',
          id: block.id ? String(block.id) : null,
          name: String(block.name || 'tool'),
          summary: formatToolSummary(block.name, block.input),
        });
      }
    }
    return actions;
  }
  if (event.type === 'user' && event.message && Array.isArray(event.message.content)) {
    for (const block of event.message.content) {
      if (!block || typeof block !== 'object' || block.type !== 'tool_result') continue;
      const raw = extractBlockText(block.content);
      const preview = scrubAndClip(raw, MAX_TOOL_PREVIEW);
      if (preview) {
        actions.push({
          kind: 'tool_result',
          tool_use_id: block.tool_use_id ? String(block.tool_use_id) : null,
          is_error: Boolean(block.is_error),
          text: preview,
        });
      }
    }
    return actions;
  }
  if (event.type === 'result') {
    const sessionId = typeof event.session_id === 'string' && event.session_id.trim() ? event.session_id.trim() : null;
    const text = typeof event.result === 'string' ? event.result : '';
    actions.push({ kind: 'result', session_id: sessionId, text, is_error: Boolean(event.is_error) });
    return actions;
  }
  return actions;
}

function parseCodexJsonlEvent(event) {
  if (!event || typeof event !== 'object') return [];
  const actions = [];
  if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id.trim()) {
    actions.push({ kind: 'thread_started', thread_id: event.thread_id.trim() });
    return actions;
  }
  if (event.type === 'item.completed' && event.item && typeof event.item === 'object') {
    const item = event.item;
    if (item.type === 'agent_message' || (item.type === 'message' && item.role === 'assistant')) {
      const text = typeof item.text === 'string' ? item.text : extractBlockText(item.content);
      if (text && text.trim()) actions.push({ kind: 'assistant_text', text });
    } else if (item.type === 'command_execution') {
      const summary = formatToolSummary('Bash', { command: item.command || '' });
      const rawOut = typeof item.aggregated_output === 'string'
        ? item.aggregated_output
        : (typeof item.output === 'string' ? item.output : '');
      const preview = scrubAndClip(rawOut, MAX_TOOL_PREVIEW);
      actions.push({
        kind: 'command_execution',
        summary,
        text: preview ? `${summary}\n${preview}` : summary,
        exit_code: Number.isInteger(item.exit_code) ? item.exit_code : null,
      });
    } else if (item.type === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.map((c) => (c && c.path ? `${c.kind ? `${c.kind} ` : ''}${c.path}` : null)).filter(Boolean);
      const label = paths.length ? paths.join(', ') : (item.path || 'file_change');
      const summary = formatToolSummary('Edit', { file_path: label });
      actions.push({ kind: 'file_change', summary, text: summary });
    }
  }
  return actions;
}

const CLAUDE_PERMISSION_MODES = new Map([
  ['crew', 'default'],
  ['default', 'default'],
  ['manual', 'manual'],
  ['auto', 'auto'],
  ['plan', 'plan'],
  ['bypass', 'bypassPermissions'],
  ['bypasspermissions', 'bypassPermissions'],
  ['acceptedits', 'acceptEdits'],
  ['dontask', 'dontAsk'],
]);

/** mapClaudePermissionMode(mode) -> valid Claude CLI `--permission-mode` choice.
 *  Server `device_actions` sends `permission_mode: 'crew' | 'default' | 'auto' | 'bypass'`.
 *  Claude CLI rejects `'crew'` and `'bypass'` with exit code 1 unless mapped here. */
function mapClaudePermissionMode(mode) {
  const raw = String(mode || '').trim().toLowerCase();
  return CLAUDE_PERMISSION_MODES.get(raw) || 'default';
}

/* --- Engine 1: Claude Code stream-json session --- */
class ClaudeSession {
  constructor(opts) {
    this.project = opts.project;
    this.projectDir = opts.projectDir;
    this.conversationId = opts.conversationId || null;
    this.sessionKey = opts.sessionKey;
    this.agentName = opts.agentName || 'claude';
    this.permissionMode = opts.permissionMode || 'default';
    this.permissionTimeoutS = opts.permissionTimeoutS || DEFAULT_PERMISSION_TIMEOUT_S;
    this.claudeConfigDir = opts.claudeConfigDir || null;
    this.bin = opts.bin;
    this.env = opts.env || process.env;
    this.spawn = opts.spawn || nodeSpawn;
    this.hookCmd = opts.hookCmd || null;
    this.postTurn = opts.postTurn;
    this.flushMs = opts.flushMs !== undefined ? opts.flushMs : DEFAULT_FLUSH_MS;

    this.client = 'claude';
    this.claudeSessionId = opts.claudeSessionId || null;
    this.child = null;
    this.state = 'idle';
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this._turnResolve = null;
    this._lastAssistantText = '';
    this._coalescer = new StreamCoalescer({
      flushMs: this.flushMs,
      onFlush: async (text, state) => {
        const cleaned = scrubAndClip(text, MAX_ASSISTANT_TEXT);
        if (!cleaned) return;
        this._lastAssistantText = cleaned;
        await this.postTurn({ role: 'assistant', state, text: cleaned });
      },
    });
    this._eventChain = Promise.resolve();
  }

  buildSettings() {
    if (!this.hookCmd) return null;
    const parts = [
      this.hookCmd(this.agentName),
      '--client', 'claude',
      '--project', this.project,
      ...(this.conversationId ? ['--conversation', String(this.conversationId)] : []),
      '--timeout', String(this.permissionTimeoutS),
    ];
    return {
      hooks: {
        PermissionRequest: [{
          matcher: '*',
          hooks: [{
            type: 'command',
            command: parts.join(' '),
            timeout: this.permissionTimeoutS + 30,
          }],
        }],
      },
    };
  }

  buildArgs(permissionMode) {
    const mode = mapClaudePermissionMode(permissionMode || this.permissionMode);
    const settings = this.buildSettings();
    const args = [
      '-p',
      '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--permission-mode', mode,
    ];
    if (this.claudeSessionId) args.push('--resume', this.claudeSessionId);
    if (settings) args.push('--settings', JSON.stringify(settings));
    return args;
  }

  _ensureChild(permissionMode) {
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    const args = this.buildArgs(permissionMode);
    const childEnv = {
      ...this.env,
      CREW_CLIENT: 'claude',
      CREW_HEADLESS: '1',
      CREW_PROJECT: this.project,
      ...(this.claudeConfigDir ? { CLAUDE_CONFIG_DIR: this.claudeConfigDir } : {}),
    };
    const child = this.spawn(this.bin, args, {
      cwd: this.projectDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this._stderrBuf = '';
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        this._stderrBuf = (this._stderrBuf + String(chunk || '')).slice(-1200);
      });
    }
    if (child.stdin) child.stdin.on('error', () => {});
    attachJsonlReader(child.stdout, (ev) => {
      this._eventChain = this._eventChain.then(() => this._handleEvent(ev)).catch(() => {});
    });
    child.on('error', (err) => {
      this.child = null;
      this.state = 'waiting';
      this._finishTurn({ ok: false, code: 'spawn_error', error: err && err.message ? err.message : 'spawn_error' });
    });
    child.on('close', (code) => {
      const wasActive = this.state === 'active';
      const errSnippet = scrubAndClip(this._stderrBuf, 400);
      this.child = null;
      this._eventChain = this._eventChain.then(async () => {
        await this._coalescer.flush('waiting');
        if (wasActive) {
          this.state = 'waiting';
          if (code !== 0) {
            await this.postTurn({
              role: 'system',
              state: 'waiting',
              text: errSnippet ? `Claude exited with code ${code}: ${errSnippet}` : `Claude exited with code ${code}`,
            });
          }
          this._finishTurn({
            ok: code === 0,
            code: code === 0 ? 'done' : 'exited',
            exitCode: code,
            ...(code !== 0 && errSnippet ? { error: errSnippet } : {}),
          });
        }
      }).catch(() => {});
    });
  }

  async _handleEvent(ev) {
    this.lastActivityAt = Date.now();
    const actions = parseClaudeStreamEvent(ev);
    for (const act of actions) {
      if (act.kind === 'init') {
        this.claudeSessionId = act.session_id;
      } else if (act.kind === 'text_delta') {
        this._coalescer.push(act.text);
      } else if (act.kind === 'assistant_text') {
        this._coalescer.push(act.text);
      } else if (act.kind === 'tool_use') {
        await this._coalescer.flush('active');
        await this.postTurn({
          role: 'tool',
          state: 'active',
          text: act.summary,
          summary: act.summary,
        });
      } else if (act.kind === 'tool_result') {
        await this._coalescer.flush('active');
        await this.postTurn({
          role: 'tool',
          state: 'active',
          text: act.text,
          summary: truncateText(act.text, MAX_SUMMARY),
        });
      } else if (act.kind === 'result') {
        if (act.session_id) this.claudeSessionId = act.session_id;
        const resultClean = scrubAndClip(act.text, MAX_ASSISTANT_TEXT);
        if (this._coalescer.hasBuffered()) {
          const bufferedClean = scrubAndClip(this._coalescer.buffer, MAX_ASSISTANT_TEXT);
          this._coalescer.clear();
          const finalText = resultClean || bufferedClean;
          if (finalText) {
            this._lastAssistantText = finalText;
            await this.postTurn({ role: 'assistant', state: 'waiting', text: finalText });
          }
        } else if (resultClean && resultClean !== this._lastAssistantText) {
          this._lastAssistantText = resultClean;
          await this.postTurn({ role: 'assistant', state: 'waiting', text: resultClean });
        } else if (this._lastAssistantText) {
          // Ensure server transitions conversation state to 'waiting' without duplicating chat message.
          await this.postTurn({ role: 'assistant', state: 'waiting', text: this._lastAssistantText, post_to_chat: false });
        }
        this.state = 'waiting';
        this._finishTurn({ ok: !act.is_error, code: act.is_error ? 'error' : 'done', sessionId: this.claudeSessionId });
      }
    }
  }

  _finishTurn(res) {
    const fn = this._turnResolve;
    this._turnResolve = null;
    if (fn) fn(res);
  }

  async send(prompt, { permission_mode } = {}) {
    this._lastAssistantText = '';
    this._coalescer.clear();
    this.state = 'active';
    this.lastActivityAt = Date.now();
    this._ensureChild(permission_mode);
    const turnDone = new Promise((resolve) => { this._turnResolve = resolve; });
    try {
      this.child.stdin.write(claudeUserLine(prompt));
    } catch (err) {
      this.state = 'waiting';
      this._finishTurn({ ok: false, code: 'write_failed', error: err && err.message ? err.message : 'write_failed' });
    }
    return turnDone;
  }

  async cancel() {
    this._coalescer.clear();
    const hadChild = Boolean(this.child);
    if (this.child) {
      const c = this.child;
      this.child = null;
      try { c.stdin.end(); } catch { /* ignore */ }
      try { c.kill('SIGTERM'); } catch { /* ignore */ }
    }
    this.state = 'waiting';
    this._finishTurn({ ok: true, code: 'cancelled', cancelled: true });
    return { cancelled: hadChild };
  }

  async shutdown() {
    return this.cancel();
  }
}

/* --- Engine 2: Headless ACP session (antigravity / gemini, zero TTY / zero readline) --- */
class HeadlessAcpSession {
  constructor(opts) {
    this.client = opts.client;
    this.project = opts.project;
    this.projectDir = opts.projectDir;
    this.conversationId = opts.conversationId || null;
    this.sessionKey = opts.sessionKey;
    this.bin = opts.bin;
    this.args = Array.isArray(opts.args) ? opts.args : (ENGINE_SPECS[opts.client]?.acpArgs || ['acp']);
    this.env = opts.env || process.env;
    this.spawn = opts.spawn || nodeSpawn;
    this.api = opts.api;
    this.postTurn = opts.postTurn;
    this.mcpServers = Array.isArray(opts.mcpServers) ? opts.mcpServers : [];
    this.authPrefer = opts.authPrefer || (permissionClients.get(opts.client) || {}).acpAuth || null;
    this.permissionTimeoutS = opts.permissionTimeoutS || DEFAULT_PERMISSION_TIMEOUT_S;
    this.pollMs = opts.pollMs || 1500;
    this.flushMs = opts.flushMs !== undefined ? opts.flushMs : DEFAULT_FLUSH_MS;
    this.allowAlways = opts.allowAlways || structured.allowAlwaysCache;

    this.child = null;
    this.rpc = null;
    this.acpSessionId = null;
    this.state = 'idle';
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this._lastAssistantText = '';
    this._updateChain = Promise.resolve();
    this._coalescer = new StreamCoalescer({
      flushMs: this.flushMs,
      onFlush: async (text, state) => {
        const cleaned = scrubAndClip(text, MAX_ASSISTANT_TEXT);
        if (!cleaned) return;
        this._lastAssistantText = cleaned;
        await this.postTurn({ role: 'assistant', state, text: cleaned });
      },
    });
  }

  async _handlePermission(params) {
    await this._updateChain;
    await this._coalescer.flush('active');
    this.lastActivityAt = Date.now();
    const tc = (params && params.toolCall) || {};
    const nativeOptions = (Array.isArray(params && params.options) ? params.options : []).filter((o) => o && o.optionId);
    const kind = String(tc.kind || 'other').toLowerCase().replace(/[^a-z_]/g, '').slice(0, 20) || 'other';
    const tool = acp.mcpToolOf(tc) || (kind === 'execute' ? 'shell' : kind);

    // 0ms local allow_always cache hit.
    if (this.allowAlways && this.allowAlways.has(this.sessionKey, tool)) {
      const cachedId = this.allowAlways.get(this.sessionKey, tool);
      const exact = nativeOptions.find((o) => o.optionId === cachedId);
      const chosen = (exact && exact.optionId)
        || (nativeOptions.find((o) => o.kind === 'allow_always') || {}).optionId
        || acp.pickOption(nativeOptions, 'allow');
      if (chosen) return { outcome: { outcome: 'selected', optionId: chosen } };
    }

    const mappedOptions = acp.mapAcpOptions(nativeOptions);
    const body = acp.permissionMeta(this.client, params, this.projectDir, {
      project: this.project,
      conversation_id: this.conversationId || undefined,
      includeCommand: true,
      options: mappedOptions.length ? mappedOptions : undefined,
    });

    const r = await structured.askPhone(this.api, body, {
      timeoutS: this.permissionTimeoutS,
      pollMs: this.pollMs,
      sessionKey: this.sessionKey,
      tool,
      allowAlways: this.allowAlways,
    });

    // If Crew returned an explicit native ACP optionId, honor it directly.
    if (r.optionId) {
      const matched = nativeOptions.find((o) => o.optionId === r.optionId);
      if (matched) {
        if (matched.kind === 'allow_always' && this.allowAlways) {
          this.allowAlways.add(this.sessionKey, tool, matched.optionId);
        }
        return { outcome: { outcome: 'selected', optionId: matched.optionId } };
      }
    }
    if (r.decision === 'allow') {
      let chosen = null;
      if (r.allowAlways) {
        const alwaysOpt = nativeOptions.find((o) => o.kind === 'allow_always');
        chosen = alwaysOpt ? alwaysOpt.optionId : acp.pickOption(nativeOptions, 'allow');
        if (chosen && this.allowAlways) this.allowAlways.add(this.sessionKey, tool, chosen);
      } else {
        chosen = acp.pickOption(nativeOptions, 'allow');
      }
      if (chosen) return { outcome: { outcome: 'selected', optionId: chosen } };
    }
    if (r.decision === 'deny') {
      const chosen = acp.pickOption(nativeOptions, 'deny');
      if (chosen) return { outcome: { outcome: 'selected', optionId: chosen } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  async _handleUpdate(params) {
    this.lastActivityAt = Date.now();
    const u = (params && params.update) || {};
    const kind = u.sessionUpdate;
    if (kind === 'agent_message_chunk' && u.content && u.content.type === 'text') {
      this._coalescer.push(String(u.content.text || ''));
      return;
    }
    if (kind === 'tool_call') {
      await this._coalescer.flush('active');
      const summary = scrubAndClip(String(u.title || u.kind || 'tool'), MAX_SUMMARY);
      if (summary) await this.postTurn({ role: 'tool', state: 'active', text: summary, summary });
      return;
    }
    if (kind === 'tool_call_update') {
      const status = String(u.status || '').toLowerCase();
      if (status === 'failed' || status === 'completed') {
        await this._coalescer.flush('active');
        const detail = extractBlockText(u.content) || u.title || '';
        const label = detail ? `${status}: ${detail}` : `tool ${status}`;
        const preview = scrubAndClip(label, MAX_TOOL_PREVIEW);
        if (preview) await this.postTurn({ role: 'tool', state: 'active', text: preview, summary: truncateText(preview, MAX_SUMMARY) });
      }
      return;
    }
    if (kind === 'plan' && Array.isArray(u.entries) && u.entries.length) {
      await this._coalescer.flush('active');
      const lines = u.entries.slice(0, 30).map((e) => {
        const mark = e && e.status === 'completed' ? '✓' : e && e.status === 'in_progress' ? '›' : '○';
        return `${mark} ${String((e && e.content) || '').replace(/\s+/g, ' ').trim()}`;
      });
      const text = scrubAndClip(`Plan:\n${lines.join('\n')}`, MAX_TOOL_PREVIEW);
      if (text) await this.postTurn({ role: 'tool', state: 'active', text, summary: `Plan (${u.entries.length})` });
    }
  }

  async _ensureSession() {
    if (this.child && this.rpc && this.acpSessionId && !this.child.killed && this.child.exitCode === null) {
      return;
    }
    const childEnv = {
      ...this.env,
      CREW_CLIENT: this.client,
      CREW_HEADLESS: '1',
      CREW_PROJECT: this.project,
    };
    const child = this.spawn(this.bin, this.args, {
      cwd: this.projectDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    if (child.stderr) child.stderr.on('data', () => {});
    if (child.stdin) child.stdin.on('error', () => {});
    this.rpc = acp.connection(child, {
      onRequest: (method, params) => {
        if (method === 'session/request_permission') return this._handlePermission(params);
        throw acp.methodNotFound(method);
      },
      onNotification: (method, params) => {
        if (method === 'session/update') {
          this._updateChain = this._updateChain.then(() => this._handleUpdate(params)).catch(() => {});
        }
      },
      onClose: () => {
        this.child = null;
        this.rpc = null;
        this.acpSessionId = null;
        this.state = 'waiting';
      },
    });

    const init = await this.rpc.request('initialize', {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'mevvcrew', version: VERSION },
    });
    const newParams = { cwd: this.projectDir, mcpServers: this.mcpServers };
    let created;
    try {
      created = await this.rpc.request('session/new', newParams);
    } catch (e) {
      const authMethod = e && e.code === -32000 ? acp.authMethodOf(init, this.authPrefer, childEnv) : null;
      if (!authMethod) throw e;
      await this.rpc.request('authenticate', { methodId: authMethod, _meta: { headless: true } });
      created = await this.rpc.request('session/new', newParams);
    }
    if (!created || !created.sessionId) throw new Error('ACP session/new returned no sessionId');
    this.acpSessionId = created.sessionId;
  }

  async send(prompt) {
    this._lastAssistantText = '';
    this._coalescer.clear();
    this.state = 'active';
    this.lastActivityAt = Date.now();
    try {
      await this._ensureSession();
      const res = await this.rpc.request('session/prompt', {
        sessionId: this.acpSessionId,
        prompt: [{ type: 'text', text: String(prompt || '') }],
      });
      await this._updateChain;
      if (this._coalescer.hasBuffered()) {
        await this._coalescer.flush('waiting');
      } else if (this._lastAssistantText) {
        await this.postTurn({ role: 'assistant', state: 'waiting', text: this._lastAssistantText, post_to_chat: false });
      }
      this.state = 'waiting';
      return { ok: true, code: 'done', sessionId: this.acpSessionId, stopReason: res && res.stopReason ? res.stopReason : 'end_turn' };
    } catch (err) {
      await this._updateChain.catch(() => {});
      await this._coalescer.flush('waiting').catch(() => {});
      this.state = 'waiting';
      return { ok: false, code: 'acp_error', error: err && err.message ? err.message : 'acp_error' };
    }
  }

  async cancel() {
    this._coalescer.clear();
    const active = Boolean(this.child && this.rpc);
    if (this.rpc && this.acpSessionId) {
      try { this.rpc.notify('session/cancel', { sessionId: this.acpSessionId }); } catch { /* ignore */ }
    }
    this.state = 'waiting';
    return { cancelled: active };
  }

  async shutdown() {
    this._coalescer.clear();
    const c = this.child;
    this.child = null;
    this.rpc = null;
    this.acpSessionId = null;
    if (c) {
      try { c.stdin.end(); } catch { /* ignore */ }
      try { c.kill('SIGTERM'); } catch { /* ignore */ }
    }
    this.state = 'ended';
    return { cancelled: Boolean(c) };
  }
}

/* --- Engine 3: Codex CLI JSONL session --- */
class CodexSession {
  constructor(opts) {
    this.client = 'codex';
    this.project = opts.project;
    this.projectDir = opts.projectDir;
    this.conversationId = opts.conversationId || null;
    this.sessionKey = opts.sessionKey;
    this.bin = opts.bin;
    this.env = opts.env || process.env;
    this.spawn = opts.spawn || nodeSpawn;
    this.postTurn = opts.postTurn;

    this.threadId = opts.threadId || null;
    this.child = null;
    this.state = 'idle';
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this._lastAssistantText = '';
  }

  buildArgs(prompt) {
    if (this.threadId) {
      return ['exec', 'resume', this.threadId, '--json', String(prompt || '')];
    }
    return ['exec', '--json', String(prompt || '')];
  }

  async send(prompt) {
    this._lastAssistantText = '';
    this.state = 'active';
    this.lastActivityAt = Date.now();
    const args = this.buildArgs(prompt);
    const childEnv = {
      ...this.env,
      CREW_CLIENT: 'codex',
      CREW_HEADLESS: '1',
      CREW_PROJECT: this.project,
    };

    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawn(this.bin, args, {
          cwd: this.projectDir,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        this.state = 'waiting';
        resolve({ ok: false, code: 'spawn_error', error: err && err.message ? err.message : 'spawn_error' });
        return;
      }
      this.child = child;
      let chain = Promise.resolve();
      if (child.stderr) child.stderr.on('data', () => {});
      if (child.stdout) {
        attachJsonlReader(child.stdout, (ev) => {
          chain = chain.then(async () => {
            this.lastActivityAt = Date.now();
            for (const act of parseCodexJsonlEvent(ev)) {
              if (act.kind === 'thread_started') {
                this.threadId = act.thread_id;
              } else if (act.kind === 'assistant_text') {
                const cleaned = scrubAndClip(act.text, MAX_ASSISTANT_TEXT);
                if (cleaned) {
                  this._lastAssistantText = cleaned;
                  await this.postTurn({ role: 'assistant', state: 'active', text: cleaned });
                }
              } else if (act.kind === 'command_execution' || act.kind === 'file_change') {
                await this.postTurn({ role: 'tool', state: 'active', text: act.text, summary: act.summary });
              }
            }
          }).catch(() => {});
        });
      }
      child.on('error', (err) => {
        this.child = null;
        this.state = 'waiting';
        resolve({ ok: false, code: 'spawn_error', error: err && err.message ? err.message : 'spawn_error' });
      });
      child.on('close', (code) => {
        this.child = null;
        chain.then(async () => {
          if (this._lastAssistantText) {
            await this.postTurn({ role: 'assistant', state: 'waiting', text: this._lastAssistantText, post_to_chat: false });
          } else if (code !== 0) {
            await this.postTurn({ role: 'system', state: 'waiting', text: `Codex exited with code ${code}` });
          }
          this.state = 'waiting';
          resolve({ ok: code === 0, code: code === 0 ? 'done' : 'exited', exitCode: code, threadId: this.threadId });
        }).catch(() => {
          this.state = 'waiting';
          resolve({ ok: code === 0, code: code === 0 ? 'done' : 'exited', exitCode: code, threadId: this.threadId });
        });
      });
    });
  }

  async cancel() {
    const c = this.child;
    this.child = null;
    if (c) {
      try { c.kill('SIGTERM'); } catch { /* ignore */ }
    }
    this.state = 'waiting';
    return { cancelled: Boolean(c) };
  }

  async shutdown() {
    return this.cancel();
  }
}

/* --- Engine 4: GenericCliSession (crush, aider, opencode, devin, windsurf, zai, qwen, copilot, goose, zed, ...) --- */
function extractJsonOutputChunk(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || line[0] !== '{') return null;
  let obj;
  try { obj = JSON.parse(line); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.text === 'string' && obj.text) return obj.text;
  if (obj.part && typeof obj.part === 'object' && typeof obj.part.text === 'string' && obj.part.text) return obj.part.text;
  if (obj.delta && typeof obj.delta === 'string' && obj.delta) return obj.delta;
  if (obj.content && typeof obj.content === 'string' && obj.content) return obj.content;
  if (obj.message && typeof obj.message === 'object') {
    const t = extractBlockText(obj.message.content || obj.message.text);
    if (t) return t;
  }
  return '';
}

class GenericCliSession {
  constructor(opts) {
    this.client = opts.client;
    this.project = opts.project;
    this.projectDir = opts.projectDir;
    this.conversationId = opts.conversationId || null;
    this.sessionKey = opts.sessionKey;
    this.bin = opts.bin;
    this.spec = opts.spec || cliRegistry.getCliSpec(opts.client) || {};
    this.argsBuilder = opts.argsBuilder || this.spec.buildArgs || ((p) => [String(p || '')]);
    this.gateBeforeExec = opts.gateBeforeExec !== undefined ? Boolean(opts.gateBeforeExec) : Boolean(this.spec.gateBeforeExec);
    this.jsonOutput = opts.jsonOutput !== undefined ? Boolean(opts.jsonOutput) : Boolean(this.spec.jsonOutput);
    this.env = opts.env || process.env;
    this.spawn = opts.spawn || nodeSpawn;
    this.api = opts.api || null;
    this.postTurn = opts.postTurn;
    this.flushMs = opts.flushMs !== undefined ? opts.flushMs : DEFAULT_FLUSH_MS;
    this.permissionTimeoutS = opts.permissionTimeoutS || DEFAULT_PERMISSION_TIMEOUT_S;
    this.pollMs = opts.pollMs || 1500;
    this.allowAlways = opts.allowAlways || structured.allowAlwaysCache;
    this.cancelKillMs = opts.cancelKillMs !== undefined ? Number(opts.cancelKillMs) : DEFAULT_CANCEL_KILL_MS;

    this.child = null;
    this.state = 'idle';
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this._lastAssistantText = '';
    this._cancelled = false;
    this._killTimer = null;
    this._turnResolve = null;
    this._coalescer = new StreamCoalescer({
      flushMs: this.flushMs,
      onFlush: async (text, state) => {
        const cleaned = scrubAndClip(text, MAX_ASSISTANT_TEXT);
        if (!cleaned) return;
        this._lastAssistantText = cleaned;
        await this.postTurn({ role: 'assistant', state, text: cleaned });
      },
    });
  }

  buildArgs(prompt) {
    return this.argsBuilder(String(prompt || ''));
  }

  _clearKillTimer() {
    if (this._killTimer) {
      clearTimeout(this._killTimer);
      this._killTimer = null;
    }
  }

  _finishTurn(res) {
    const fn = this._turnResolve;
    this._turnResolve = null;
    if (fn) fn(res);
  }

  async send(prompt) {
    this._lastAssistantText = '';
    this._cancelled = false;
    this._coalescer.clear();
    this.state = 'active';
    this.lastActivityAt = Date.now();
    const args = this.buildArgs(prompt);

    // Pre-execution Crew approval gate (e.g. Aider with --yes-always).
    if (this.gateBeforeExec && typeof this.api === 'function') {
      const cmdPreview = `${path.basename(String(this.bin || this.client))} ${args.join(' ')}`;
      const askBody = structured.ask(this.client, {
        session_id: this.sessionKey,
        cwd: this.projectDir,
        tool_name: 'Bash',
        tool_input: { command: cmdPreview },
      }, {
        project: this.project,
        conversation_id: this.conversationId || undefined,
        includeCommand: true,
      });
      const r = await structured.askPhone(this.api, askBody, {
        timeoutS: this.permissionTimeoutS,
        pollMs: this.pollMs,
        sessionKey: this.sessionKey,
        tool: `${this.client}:exec`,
        allowAlways: this.allowAlways,
      });
      if (r.decision !== 'allow') {
        const label = cliRegistry.formatEngineLabel(this.client);
        const msg = r.decision === 'deny'
          ? `${label} çalıştırması mevvCrew onayında reddedildi.`
          : `${label} çalıştırma onayı zaman aşımına uğradı.`;
        await this.postTurn({ role: 'system', state: 'waiting', text: msg });
        this.state = 'waiting';
        return { ok: false, code: r.decision === 'deny' ? 'denied' : 'permission_timeout', error: r.message || msg };
      }
    }

    const childEnv = {
      ...this.env,
      CREW_CLIENT: this.client,
      CREW_HEADLESS: '1',
      CREW_PROJECT: this.project,
    };

    return new Promise((resolve) => {
      this._turnResolve = resolve;
      let child;
      try {
        child = this.spawn(this.bin, args, {
          cwd: this.projectDir,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        this.state = 'waiting';
        this._finishTurn({ ok: false, code: 'spawn_error', error: err && err.message ? err.message : 'spawn_error' });
        return;
      }
      this.child = child;
      let jsonBuf = '';
      let stderrBuf = '';

      const pushChunk = (raw) => {
        this.lastActivityAt = Date.now();
        const s = String(raw || '');
        if (!s) return;
        if (!this.jsonOutput) {
          this._coalescer.push(s);
          return;
        }
        jsonBuf += s;
        if (jsonBuf.length > MAX_LINE_BYTES && !jsonBuf.includes('\n')) jsonBuf = '';
        let idx;
        while ((idx = jsonBuf.indexOf('\n')) >= 0) {
          const line = jsonBuf.slice(0, idx);
          jsonBuf = jsonBuf.slice(idx + 1);
          const extracted = extractJsonOutputChunk(line);
          if (extracted === null) {
            if (line.trim()) this._coalescer.push(line + '\n');
          } else if (extracted) {
            this._coalescer.push(extracted);
          }
        }
      };

      if (child.stdout) {
        if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
        child.stdout.on('data', pushChunk);
      }
      if (child.stderr) {
        if (typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          this.lastActivityAt = Date.now();
          const s = String(chunk || '');
          if (!s) return;
          if (stderrBuf.length < MAX_ASSISTANT_TEXT) stderrBuf += s;
          if (!this.jsonOutput) this._coalescer.push(s);
        });
      }

      child.on('error', (err) => {
        this._clearKillTimer();
        this.child = null;
        this.state = 'waiting';
        this._finishTurn({ ok: false, code: 'spawn_error', error: err && err.message ? err.message : 'spawn_error' });
      });

      child.on('close', (code) => {
        this._clearKillTimer();
        const wasCancelled = this._cancelled;
        this.child = null;
        if (this.jsonOutput && jsonBuf.trim()) {
          const tail = extractJsonOutputChunk(jsonBuf);
          if (tail === null) this._coalescer.push(jsonBuf);
          else if (tail) this._coalescer.push(tail);
          jsonBuf = '';
        }
        Promise.resolve().then(async () => {
          if (wasCancelled) {
            this._coalescer.clear();
            this.state = 'waiting';
            this._finishTurn({ ok: true, code: 'cancelled', cancelled: true });
            return;
          }
          await this._coalescer.pending;
          if (this._coalescer.hasBuffered()) {
            await this._coalescer.flush('waiting');
          } else if (this._lastAssistantText) {
            await this.postTurn({ role: 'assistant', state: 'waiting', text: this._lastAssistantText, post_to_chat: false });
          } else if (code !== 0) {
            const errSnippet = scrubAndClip(stderrBuf, MAX_TOOL_PREVIEW);
            const label = cliRegistry.formatEngineLabel(this.client);
            await this.postTurn({
              role: 'system',
              state: 'waiting',
              text: errSnippet ? `${label} exited with code ${code}: ${errSnippet}` : `${label} exited with code ${code}`,
            });
          }
          this.state = 'waiting';
          this._finishTurn({ ok: code === 0, code: code === 0 ? 'done' : 'exited', exitCode: code });
        }).catch(() => {
          this.state = 'waiting';
          this._finishTurn({ ok: code === 0, code: code === 0 ? 'done' : 'exited', exitCode: code });
        });
      });
    });
  }

  async cancel() {
    this._cancelled = true;
    this._coalescer.clear();
    const c = this.child;
    this.child = null;
    this._clearKillTimer();
    if (c) {
      try { c.kill('SIGTERM'); } catch { /* ignore */ }
      if (this.cancelKillMs > 0) {
        this._killTimer = setTimeout(() => {
          this._killTimer = null;
          if (!c.killed || c.exitCode === null) {
            try { c.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }, this.cancelKillMs);
        if (typeof this._killTimer.unref === 'function') this._killTimer.unref();
      }
    }
    this.state = 'waiting';
    this._finishTurn({ ok: true, code: 'cancelled', cancelled: true });
    return { cancelled: Boolean(c) };
  }

  async shutdown() {
    return this.cancel();
  }
}

/* --- Unified RemoteSessionManager --- */
class RemoteSessionManager {
  constructor(opts = {}) {
    this.home = opts.home;
    this.api = opts.api; // (method, path, json, extraOpts?) => Promise<{status, body}|null>
    this.apiForClient = opts.apiForClient || null; // optional (client) => api
    this.spawn = opts.spawn || nodeSpawn;
    this.which = opts.which || defaultWhich;
    this.env = opts.env || process.env;
    this.platform = opts.platform || process.platform;
    this.hookCmd = opts.hookCmd || null;
    this.resolveBin = opts.resolveBin || null;
    this.claudeConfigDir = opts.claudeConfigDir || null;
    this.agentNameFor = opts.agentNameFor || null;
    this.mcpServersFor = opts.mcpServersFor || null;
    this.machine = opts.machine || null;
    this.flushMs = opts.flushMs !== undefined ? opts.flushMs : DEFAULT_FLUSH_MS;
    this.permissionTimeoutS = opts.permissionTimeoutS || DEFAULT_PERMISSION_TIMEOUT_S;
    this.pollMs = opts.pollMs || 1500;
    this.cancelKillMs = opts.cancelKillMs !== undefined ? opts.cancelKillMs : DEFAULT_CANCEL_KILL_MS;
    this.allowAlways = opts.allowAlways || new structured.AllowAlwaysCache();
    this.log = opts.log || (() => {});
    this.sessions = new Map();
  }

  _keyOf({ conversation_id, session_key, project, client }) {
    if (conversation_id !== undefined && conversation_id !== null && conversation_id !== '') {
      const cid = Number(conversation_id);
      if (Number.isFinite(cid) && cid > 0) return `conv:${cid}`;
    }
    if (session_key && String(session_key).trim()) return String(session_key).trim();
    return `${client || 'claude'}:${project || 'unknown'}`;
  }

  _apiFor(client) {
    if (typeof this.apiForClient === 'function') {
      const a = this.apiForClient(client);
      if (a) return a;
    }
    return this.api;
  }

  _binFor(engine) {
    const resolved = cliRegistry.resolveCliBin(engine, {
      env: this.env,
      platform: this.platform,
      which: this.which,
      resolveBin: this.resolveBin,
    });
    return resolved ? resolved.path : null;
  }

  _makePoster({ client, project, conversationId, sessionKey }) {
    const api = this._apiFor(client);
    return async ({ role, text, summary, state = 'active', post_to_chat }) => {
      if (typeof api !== 'function') return null;
      const scrubbedText = scrubSecrets(String(text || '')).replace(/\u0000/g, '').trim();
      if (!scrubbedText) return null;
      const body = {
        session_key: sessionKey,
        project,
        client,
        role: role || 'assistant',
        text: truncateText(scrubbedText, MAX_ASSISTANT_TEXT),
        state,
        post_to_chat: post_to_chat !== undefined ? Boolean(post_to_chat) : (role === 'assistant' || role === 'system'),
      };
      if (conversationId) body.conversation_id = conversationId;
      if (summary) body.summary = scrubAndClip(summary, MAX_SUMMARY);
      if (this.machine) body.machine = this.machine;
      return api('POST', '/api/session/turn', body).catch(() => null);
    };
  }

  /** Strictly resolves a locally linked project folder via workspaces.cjs. Never creates or accepts arbitrary paths. */
  resolveProjectDir(project) {
    if (!project || !projectMatch.SLUG_RE.test(String(project).trim())) return null;
    return workspaces.resolveLinkedProjectFolder(this.home, String(project).trim());
  }

  async send({ conversation_id, project, client = 'claude', session_key, prompt, permission_mode, agent_name } = {}) {
    const engine = normalizeEngine(client);
    const convNum = conversation_id !== undefined && conversation_id !== null && conversation_id !== '' ? Number(conversation_id) : null;
    const conversationId = convNum !== null && Number.isFinite(convNum) && convNum > 0 ? convNum : null;
    const slug = String(project || '').trim();
    const effectiveSessionKey = String(session_key || '').trim() || `remote:${engine || client || 'agent'}:${conversationId || slug || 'default'}`;

    // PRIVACY / SECURITY WALL: strictly require a locally linked Crew project folder.
    const projectDir = this.resolveProjectDir(slug);
    const postTurn = this._makePoster({ client: engine || String(client || 'other'), project: slug, conversationId, sessionKey: effectiveSessionKey });

    if (!projectDir) {
      await postTurn({
        role: 'system',
        state: 'waiting',
        text: `Proje '${slug || '-'}' bu bilgisayarda bağlı değil. Yerel çalışma klasörünü bağlamak için: crew project link ${slug || '<slug>'} <klasör>`,
      });
      return { ok: false, code: 'project_not_linked_on_device', error: `Project '${slug}' is not linked on this device` };
    }

    if (!engine) {
      await postTurn({
        role: 'system',
        state: 'waiting',
        text: `Desteklenmeyen motor: ${String(client || '')}`,
      });
      return { ok: false, code: 'unsupported_engine', error: `Unsupported engine: ${client}` };
    }

    const spec = cliRegistry.getCliSpec(engine);
    const bin = this._binFor(engine);
    if (!bin) {
      const binsLabel = (spec.bins || [spec.bin]).join(' / ');
      await postTurn({
        role: 'system',
        state: 'waiting',
        text: `${binsLabel} CLI bu bilgisayarda PATH üzerinde bulunamadı.`,
      });
      return { ok: false, code: 'engine_missing', error: `Engine binary '${spec.bin}' not found on PATH` };
    }

    const key = this._keyOf({ conversation_id: conversationId, session_key: effectiveSessionKey, project: slug, client: engine });
    let session = this.sessions.get(key);
    if (session && (session.client !== engine || session.project !== slug)) {
      await session.shutdown().catch(() => {});
      this.sessions.delete(key);
      session = null;
    }

    if (!session) {
      const api = this._apiFor(engine);
      const resolvedAgent = agent_name || (typeof this.agentNameFor === 'function' ? this.agentNameFor(engine) : null) || engine;
      const proto = cliRegistry.protocolFor(spec, bin);
      if (proto === 'claude-stream') {
        session = new ClaudeSession({
          project: slug,
          projectDir,
          conversationId,
          sessionKey: effectiveSessionKey,
          agentName: resolvedAgent,
          permissionMode: permission_mode || 'default',
          permissionTimeoutS: this.permissionTimeoutS,
          claudeConfigDir: this.claudeConfigDir,
          bin,
          env: this.env,
          spawn: this.spawn,
          hookCmd: this.hookCmd,
          postTurn,
          flushMs: this.flushMs,
        });
      } else if (proto === 'acp') {
        const mcpServers = typeof this.mcpServersFor === 'function' ? this.mcpServersFor(engine) : [];
        session = new HeadlessAcpSession({
          client: engine,
          project: slug,
          projectDir,
          conversationId,
          sessionKey: effectiveSessionKey,
          bin,
          args: spec.acpArgs || ['acp'],
          env: this.env,
          spawn: this.spawn,
          api,
          postTurn,
          mcpServers,
          permissionTimeoutS: this.permissionTimeoutS,
          pollMs: this.pollMs,
          flushMs: this.flushMs,
          allowAlways: this.allowAlways,
        });
      } else if (proto === 'codex-jsonl') {
        session = new CodexSession({
          project: slug,
          projectDir,
          conversationId,
          sessionKey: effectiveSessionKey,
          bin,
          env: this.env,
          spawn: this.spawn,
          postTurn,
        });
      } else {
        session = new GenericCliSession({
          client: engine,
          project: slug,
          projectDir,
          conversationId,
          sessionKey: effectiveSessionKey,
          bin,
          spec,
          env: this.env,
          spawn: this.spawn,
          api,
          postTurn,
          flushMs: this.flushMs,
          permissionTimeoutS: this.permissionTimeoutS,
          pollMs: this.pollMs,
          allowAlways: this.allowAlways,
          cancelKillMs: this.cancelKillMs,
        });
      }
      this.sessions.set(key, session);
    }

    return session.send(String(prompt || ''), { permission_mode });
  }

  async cancel({ conversation_id, session_key } = {}) {
    let targetKey = null;
    if (conversation_id !== undefined && conversation_id !== null && conversation_id !== '') {
      const cid = Number(conversation_id);
      if (Number.isFinite(cid) && cid > 0 && this.sessions.has(`conv:${cid}`)) {
        targetKey = `conv:${cid}`;
      }
    }
    if (!targetKey && session_key && this.sessions.has(String(session_key).trim())) {
      targetKey = String(session_key).trim();
    }
    if (!targetKey) {
      for (const [k, s] of this.sessions.entries()) {
        if ((conversation_id != null && Number(s.conversationId) === Number(conversation_id))
          || (session_key && s.sessionKey === String(session_key).trim())) {
          targetKey = k;
          break;
        }
      }
    }
    if (!targetKey) return { ok: true, cancelled: false };
    const session = this.sessions.get(targetKey);
    const res = await session.cancel();
    return { ok: true, cancelled: Boolean(res && res.cancelled) };
  }

  listActive() {
    const out = [];
    for (const [key, s] of this.sessions.entries()) {
      out.push({
        key,
        conversation_id: s.conversationId || null,
        session_key: s.sessionKey,
        project: s.project,
        client: s.client,
        state: s.state,
        session_id: s.claudeSessionId || s.acpSessionId || s.threadId || null,
        started_at: s.startedAt,
        last_activity_at: s.lastActivityAt,
      });
    }
    return out;
  }

  async shutdown() {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(entries.map((s) => s.shutdown().catch(() => {})));
  }
}

module.exports = {
  ENGINE_SPECS,
  DEFAULT_FLUSH_MS,
  DEFAULT_PERMISSION_TIMEOUT_S,
  MAX_TOOL_PREVIEW,
  normalizeEngine,
  detectEngines,
  formatToolSummary,
  mapClaudePermissionMode,
  claudeUserLine,
  StreamCoalescer,
  parseClaudeStreamEvent,
  parseCodexJsonlEvent,
  ClaudeSession,
  HeadlessAcpSession,
  CodexSession,
  GenericCliSession,
  RemoteSessionManager,
};
