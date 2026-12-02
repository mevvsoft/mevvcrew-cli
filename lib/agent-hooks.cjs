'use strict';
/* Hooks of CLIs beyond Claude Code (roadmap ADE-05; AGT-16 mirror, NOTIF-10 path).
 * - Codex (OpenAI Codex docs, hooks, read 20.11.2026; Codex CLI 0.155.1 measured, lib/codex-toml.cjs): hooks live in
 *   $CODEX_HOME/config.toml ([[hooks.<Event>]] tables) or $CODEX_HOME/hooks.json (the same {"hooks": {"<Event>":
 *   [{"matcher", "hooks": [{"type": "command", "command", "timeout"}]}]}} shape as Claude Code's settings.json); both in
 *   one folder load with a startup warning. crew writes where the person's hooks already are: config.toml when it has
 *   hooks or neither file has any, else hooks.json. `crew mirror on --client codex` adds SessionStart,
 *   UserPromptSubmit, PostToolUse, Stop and SessionEnd; `crew permission on --client codex` adds PermissionRequest.
 *   Codex runs a non-managed hook only after the person trusts it ("Hooks need review" at start, or /hooks), and trust
 *   follows the hook's hash and place: the command points at a stable launcher (~/.mevvcrew/bin/crew) that
 *   `crew update` rewrites, so an update keeps the trust. `crew permission on|status` read the trust from
 *   [hooks.state] and say the one step left.
 * - OpenCode: `crew permission on --client opencode` writes one plugin file (~/.config/opencode/plugins/mevvcrew.js)
 *   with both plugin forms. V1 (measured 20.11 on OpenCode 1.19.3: the loader wants a default object with server(),
 *   and server() gets the v1 SDK client): a "permission.asked" event goes to Crew and the phone's answer is sent with
 *   the client's permission reply, while OpenCode still asks on the computer (the first answer wins). V2 (OpenCode
 *   docs, server plugins): the permission "evaluate" hook asks only when OpenCode would ask. Measured: OpenCode 1.19.3
 *   loads the file; a real permission round trip needs a model run and was not made.
 * Only metadata leaves the computer (lib/structured.cjs). Every write is recorded and undone by off and disconnect. */
const fs = require('node:fs');
const path = require('node:path');
const files = require('./files.cjs');
const stateLib = require('./state.cjs');
const session = require('./session.cjs');
const toml = require('./codex-toml.cjs');
const jsonText = require('./json-text.cjs');
const clients = require('./permission-clients.cjs');

const MIRROR_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd'];
const ANTIGRAVITY_MIRROR_EVENTS = ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop'];
const CURSOR_MIRROR_EVENTS = ['beforeSubmitPrompt', 'stop'];
const WINDSURF_MIRROR_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'];
const GROK_MIRROR_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'];
const MIRROR_CLIENTS = ['antigravity', 'claude', 'codex', 'cursor', 'windsurf', 'grok'];
const PLUGIN_MARK = '// mevvcrew-opencode-plugin';

const codexHome = (ctx) => (ctx.env.CODEX_HOME ? path.resolve(ctx.env.CODEX_HOME) : path.join(ctx.home, '.codex'));
const codexHooksFile = (ctx) => path.join(codexHome(ctx), 'hooks.json');
const codexConfigFile = (ctx) => path.join(codexHome(ctx), 'config.toml');
const antigravityHooksFile = (ctx) => path.join(ctx.home, '.gemini', 'config', 'hooks.json');
const cursorHooksFile = (ctx) => path.join(ctx.home, '.cursor', 'hooks.json');
const windsurfConfigFile = (ctx) => path.join(ctx.home, '.config', 'devin', 'config.json');
const grokHome = (ctx) => (ctx.env && ctx.env.GROK_HOME ? path.resolve(ctx.env.GROK_HOME) : path.join(ctx.home, '.grok'));
const grokMirrorFile = (ctx) => path.join(grokHome(ctx), 'hooks', 'mevvcrew-mirror.json');
const opencodePluginFile = (ctx) => path.join(ctx.env.XDG_CONFIG_HOME ? path.resolve(ctx.env.XDG_CONFIG_HOME) : path.join(ctx.home, '.config'), 'opencode', 'plugins', 'mevvcrew.js');
const shimFile = (ctx) => path.join(ctx.home, '.mevvcrew', 'bin', 'crew');
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The stable launcher: runs this version's crew with the same arguments. Rewritten by every wire.
function writeShim(ctx) {
  const file = shimFile(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  files.writeText(file, `#!/bin/sh\n# Written by crew (mevvCrew). Starts this computer's crew for client hooks. No token is stored here.\nexec ${sq(ctx.node)} ${sq(ctx.cli)} "$@"\n`);
  fs.chmodSync(file, 0o700);
  return { kind: 'hook-shim', path: file };
}
// The hook command; it carries " session-hook ", the mark session.cjs removes entries by.
function hookCommand(ctx, agent, client, extra = '') {
  const tail = ` --client ${client}${extra}`;
  return ctx.platform === 'win32' ? `${ctx.hookCmd(agent)}${tail}` : `${sq(shimFile(ctx))} session-hook ${agent}${tail}`;
}

// Where Codex hooks go: config.toml when it already declares hooks or hooks.json has none; else hooks.json (a first
// hook in the other file would bring Codex's "loading hooks from both" warning).
function codexTarget(ctx) {
  const t = files.readText(codexConfigFile(ctx));
  if (t !== null && toml.hasHooks(t)) return 'toml';
  let doc = null;
  try { doc = JSON.parse(files.readText(codexHooksFile(ctx)) || 'null'); } catch { /* unreadable: Codex loads none of it */ }
  const json = !!(doc && doc.hooks && typeof doc.hooks === 'object' && Object.values(doc.hooks).some((v) => Array.isArray(v) && v.length));
  return json ? 'json' : 'toml';
}

// The connected agent for a client: its own tool's agent, else the first non-pulse agent (OpenCode has no adapter).
function agentFor(st, client, name) {
  const list = (st.agents || []).filter((a) => a.tool !== 'pulse');
  if (name) return list.find((a) => a.name === name) || null;
  // Codex has its own adapter and agent; a CLI without one asks as the generic agent, else the first one.
  return list.find((a) => a.tool === client) || (client !== 'codex' ? list.find((a) => a.tool === 'generic') || list[0] : null) || null;
}

function opencodePlugin(command, timeoutS) {
  const [bin, ...args] = command.match(/'(?:[^']|'\\'')*'|\S+/g).map((x) => (x.startsWith("'") ? x.slice(1, -1).replace(/'\\''/g, "'") : x));
  return `${PLUGIN_MARK}
// Written by crew permission on (mevvCrew). crew permission off removes this file. No token is stored here.
// When OpenCode would ask the person for a permission, the question goes to mevvCrew (phone, chat buttons, panel)
// with metadata only: the action, the folder name and a count. An answer in time decides; otherwise OpenCode asks here.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

const HOOK = ${JSON.stringify(bin)};
const ARGS = ${JSON.stringify(args)};
const WAIT_MS = ${Math.round((timeoutS + 30) * 1000)};

function viaCrew(input) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try { child = spawn(HOOK, ARGS, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); } catch { resolve(null); return; }
    const timer = setTimeout(() => child.kill(), WAIT_MS);
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => { clearTimeout(timer); try { resolve(JSON.parse(out)); } catch { resolve(null); } });
    child.stdin.end(JSON.stringify(input));
  });
}

// When OpenCode would ask the person: ask Crew too, without waiting in OpenCode's way. The person may answer on the
// computer or on the phone; the first answer wins.
function ask(sessionID, kind, patterns) {
  return viaCrew({
    hook_event_name: "PermissionRequest", session_id: String(sessionID || ""), cwd: process.cwd(),
    tool_name: String(kind || "tool"),
    tool_input: { resources: patterns.length, key: createHash("sha256").update(JSON.stringify(patterns)).digest("hex").slice(0, 16) },
  });
}

export default {
  id: "mevvcrew",
  // V1 (measured on OpenCode 1.19.3: the loader wants an object with server(); the client is the v1 SDK): every bus
  // event comes here; a permission request ("permission.asked", older "permission.updated") goes to Crew and the
  // answer is sent back with the client's own permission reply.
  async server(input) {
    const client = input && input.client;
    const seen = new Set();
    const handle = async (p) => {
      const patterns = Array.isArray(p.patterns) ? p.patterns : p.pattern ? [].concat(p.pattern) : [];
      const r = await ask(p.sessionID, p.permission || p.type, patterns);
      if (!r || (r.effect !== "allow" && r.effect !== "deny") || !client) return;
      const response = r.effect === "allow" ? "once" : "reject";
      // OpenCode 1.19.3 (measured 23.11.2026): the v1 route /session/{id}/permissions/{permissionID} answers 200 true
      // but leaves the question open. Only /permission/{requestID}/reply closes it; the v1 client reaches it through
      // its own HTTP client. An older OpenCode without that route falls back to the v1 method.
      const http = client._client;
      if (http && typeof http.post === "function") {
        const res = await http.post({
          url: "/permission/{requestID}/reply", path: { requestID: p.id },
          body: { reply: response, ...(r.message ? { message: r.message } : {}) }, headers: { "Content-Type": "application/json" },
        }).catch(() => null);
        if (res && res.response && res.response.ok) return;
      }
      if (typeof client.postSessionIdPermissionsPermissionId === "function") {
        await client.postSessionIdPermissionsPermissionId({ path: { id: p.sessionID, permissionID: p.id }, body: { response } });
      } else if (client.permission && typeof client.permission.reply === "function") {
        await client.permission.reply({ requestID: p.id, reply: response, ...(r.message ? { message: r.message } : {}) });
      }
    };
    return {
      event: async ({ event }) => {
        if (!event || (event.type !== "permission.asked" && event.type !== "permission.updated")) return;
        const p = event.properties || {};
        if (!p.id || !p.sessionID || seen.has(p.id)) return;
        seen.add(p.id);
        handle(p).catch(() => {});
      },
    };
  },
  // V2 (OpenCode docs, server plugins): the permission "evaluate" hook; asks only when OpenCode would ask.
  async setup(ctx) {
    await ctx.permission.hook("evaluate", async (event) => {
      if (event.effect !== "ask") return;
      const r = await ask(event.sessionID, event.action, Array.isArray(event.resources) ? event.resources : []);
      if (r && (r.effect === "allow" || r.effect === "deny")) {
        event.effect = r.effect;
        if (r.message) event.message = r.message;
      }
    });
  },
};
`;
}

function writePlugin(file, text) {
  const existed = files.readText(file);
  if (existed !== null && !existed.startsWith(PLUGIN_MARK)) return { error: `${file} exists and is not mevvCrew's` };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  files.writeText(file, text);
  return { record: { kind: 'opencode-plugin', file } };
}
function removePlugin(record) {
  const t = files.readText(record.file);
  if (t === null || !t.startsWith(PLUGIN_MARK)) return false;
  fs.unlinkSync(record.file);
  return true;
}
function removeShim(record, ctx) {
  if (path.relative(path.join(ctx.home, '.mevvcrew', 'bin'), record.path).startsWith('..')) return false;
  try { fs.unlinkSync(record.path); return true; } catch { return false; }
}

/* --- a permission hook in a CLI's JSON settings (Claude Code, Qwen Code, ...: lib/permission-clients.cjs) --- */
const oursFor = (client) => (g) => !!g && typeof g === 'object' && Array.isArray(g.hooks)
  && g.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(' session-hook ') && h.command.includes(`--client ${client}`));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The file as it was before crew's permission write. Its own name: <file>.mevvcrew-backup belongs to crew's other
// writers of the same file (the Claude Code mirror keeps the file from before crew there) and is never touched here.
const permBackupOf = (file) => `${file}.mevvcrew-permission-backup`;
function backupFile(file) {
  const to = permBackupOf(file);
  fs.copyFileSync(file, to);
  return to;
}
// -> {record} | {error}. Every other byte of the file stays; the file is copied to <file>.mevvcrew-permission-backup first.
function installJsonHook(ctx, client, agent, timeoutS, st) {
  const spec = clients.get(client);
  const where = spec.file(ctx, st);
  if (where.error) return { error: where.error };
  const file = where.file;
  const text = files.readText(file);
  if (!jsonText.readable(text)) return { error: `${file} is not valid JSON` };
  const command = hookCommand(ctx, agent, client, ` --timeout ${timeoutS}`);
  const group = clients.groupOf(command, clients.hookTimeout(spec, timeoutS));
  const list = jsonText.valueAt(text, spec.keys);
  if (list !== undefined && !Array.isArray(list)) return { error: `${file}: ${spec.keys.join('.')} is not a list` };
  const flag = spec.enable ? jsonText.valueAt(text, spec.enable.keys) : undefined;
  if (spec.enable && flag !== undefined && flag !== spec.enable.value) return { error: ctx.m('permission_hooks_disabled', { file, key: spec.enable.keys.join('.') }) };
  try {
    let next = text;
    const ours = (list || []).filter(oursFor(client));
    if (ours.length) next = jsonText.removeItems(next, spec.keys, oursFor(client)).text;
    const added = jsonText.addItem(next, spec.keys, group);
    next = added.text;
    let enableCreated = null;
    if (spec.enable && flag === undefined) {
      const e = jsonText.setMissing(next, spec.enable.keys, spec.enable.value);
      next = e.text;
      enableCreated = e.created;
    }
    const record = { kind: 'perm-hook', client, file, keys: spec.keys, command, timeout: group.hooks[0].timeout, agent, timeout_s: timeoutS,
      created: text === null || !String(text).trim() ? 0 : added.created, fresh: text === null, enable_created: enableCreated };
    if (next === text) return { record, kept: true };
    record.backup = text === null ? null : backupFile(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    files.writeText(file, next);
    return { record };
  } catch (e) { return { error: `${file}: ${e.message}` }; }
}
function removeJsonHook(rec) {
  const text = files.readText(rec.file);
  if (text === null) return false;
  const spec = clients.get(rec.client) || {};
  let next = text;
  const r = jsonText.removeItems(next, rec.keys, oursFor(rec.client), { prune: rec.keys.length - (Number.isInteger(rec.created) ? rec.created : rec.keys.length) });
  if (r) next = r.text;
  if (spec.enable && Number.isInteger(rec.enable_created)) {
    const e = jsonText.removeMember(next, spec.enable.keys, { prune: spec.enable.keys.length - rec.enable_created, match: (v) => v === spec.enable.value });
    if (e) next = e.text;
  }
  if (next === text) { removePermBackup(rec.file); return false; }
  let empty = false;
  try { empty = rec.fresh && !Object.keys(jsonText.plain(next, jsonText.parse(next))).length; } catch { /* keep it */ }
  if (empty) fs.unlinkSync(rec.file); else files.writeText(rec.file, next);
  // Off is done: crew's entry is out and the file holds the person's own text again, so crew's copy goes too.
  removePermBackup(rec.file);
  return true;
}
function removePermBackup(file) { try { fs.unlinkSync(permBackupOf(file)); } catch { /* none */ } }
// What the file holds now: 'on' (crew's entry, and hooks on where the CLI needs that), 'disabled', 'missing'.
function jsonHookState(ctx, client, st) {
  const spec = clients.get(client);
  const where = spec.file(ctx, st);
  if (where.error) return { state: 'missing', file: null };
  const text = files.readText(where.file);
  const list = jsonText.valueAt(text, spec.keys);
  const has = Array.isArray(list) && list.some(oursFor(client));
  if (!has) return { state: 'missing', file: where.file };
  if (spec.enable && jsonText.valueAt(text, spec.enable.keys) !== spec.enable.value) return { state: 'disabled', file: where.file };
  return { state: 'on', file: where.file };
}

/* --- Multi-IDE mirror hooks: Antigravity, Cursor, Windsurf (Devin Desktop), Grok CLI --- */
const mirrorBackupOf = (file) => `${file}.mevvcrew-backup`;
function ensureMirrorBackup(file) {
  const to = mirrorBackupOf(file);
  if (!fs.existsSync(to)) fs.copyFileSync(file, to);
  return to;
}

const isAntigravityMirrorGroup = (g) => !!g && typeof g === 'object' && Array.isArray(g.hooks)
  && g.hooks.some((h) => h && typeof h === 'object' && (h.name === 'mevvcrew-mirror'
    || (typeof h.command === 'string' && h.command.includes(' session-hook ') && h.command.includes('--client antigravity'))));

const isCursorMirrorEntry = (item) => !!item && typeof item === 'object'
  && typeof item.command === 'string' && item.command.includes(' session-hook ') && item.command.includes('--client cursor');

const isWindsurfMirrorGroup = (g) => !!g && typeof g === 'object' && Array.isArray(g.hooks)
  && g.hooks.some((h) => h && typeof h === 'object' && typeof h.command === 'string'
    && h.command.includes(' session-hook ') && h.command.includes('--client windsurf') && !h.command.includes(' --timeout '));

const isGrokMirrorGroup = (g) => !!g && typeof g === 'object' && Array.isArray(g.hooks)
  && g.hooks.some((h) => h && typeof h === 'object' && typeof h.command === 'string'
    && h.command.includes(' session-hook ') && h.command.includes('--client grok'));

function installJsonEventMirror(file, { client, events, buildGroup, matchGroup }) {
  const text = files.readText(file);
  if (!jsonText.readable(text)) return { error: `${file} is not valid JSON` };
  try {
    let next = text;
    for (const ev of events) {
      const existing = jsonText.valueAt(next, ['hooks', ev]);
      if (existing !== undefined && !Array.isArray(existing)) return { error: `${file}: hooks.${ev} is not a list` };
      const rm = jsonText.removeItems(next, ['hooks', ev], matchGroup);
      if (rm) next = rm.text;
      next = jsonText.addItem(next, ['hooks', ev], buildGroup(ev)).text;
    }
    const backup = text === null ? null : (next === text ? (fs.existsSync(mirrorBackupOf(file)) ? mirrorBackupOf(file) : null) : ensureMirrorBackup(file));
    if (next !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      files.writeText(file, next);
    }
    return { record: { kind: 'mirror-hook', client, file, created: text === null, backup, events } };
  } catch (e) {
    return { error: `${file}: ${e.message}` };
  }
}

function removeJsonEventMirror(file, { events, matchGroup }, rec) {
  const text = files.readText(file);
  if (text === null) return false;
  let next = text;
  for (const ev of events) {
    const rm = jsonText.removeItems(next, ['hooks', ev], matchGroup, { prune: 2 });
    if (rm) next = rm.text;
  }
  if (next === text) return false;
  let empty = false;
  try { empty = !!(rec && rec.created) && !Object.keys(jsonText.plain(next, jsonText.parse(next))).length; } catch { /* keep */ }
  if (empty) fs.unlinkSync(file);
  else files.writeText(file, next);
  return true;
}

function installAntigravityHooks(file, command, { timeout = 10 } = {}) {
  const r = installJsonEventMirror(file, {
    client: 'antigravity',
    events: ANTIGRAVITY_MIRROR_EVENTS,
    buildGroup: (ev) => {
      const handler = { name: 'mevvcrew-mirror', type: 'command', command, timeout };
      return ev === 'PostToolUse' ? { matcher: '*', hooks: [handler] } : { hooks: [handler] };
    },
    matchGroup: isAntigravityMirrorGroup,
  });
  if (r.record) r.record.command = command;
  return r;
}

function removeAntigravityHooks(file, rec) {
  return removeJsonEventMirror(file, { events: ANTIGRAVITY_MIRROR_EVENTS, matchGroup: isAntigravityMirrorGroup }, rec);
}

function installCursorHooks(file, command, { timeout = 10 } = {}) {
  const text = files.readText(file);
  if (!jsonText.readable(text)) return { error: `${file} is not valid JSON` };
  try {
    let next = text;
    const ver = jsonText.setMissing(next, ['version'], 1);
    next = ver.text;
    for (const ev of CURSOR_MIRROR_EVENTS) {
      const existing = jsonText.valueAt(next, ['hooks', ev]);
      if (existing !== undefined && !Array.isArray(existing)) return { error: `${file}: hooks.${ev} is not a list` };
      const rm = jsonText.removeItems(next, ['hooks', ev], isCursorMirrorEntry);
      if (rm) next = rm.text;
      next = jsonText.addItem(next, ['hooks', ev], { command, timeout }).text;
    }
    const backup = text === null ? null : (next === text ? (fs.existsSync(mirrorBackupOf(file)) ? mirrorBackupOf(file) : null) : ensureMirrorBackup(file));
    if (next !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      files.writeText(file, next);
    }
    return { record: { kind: 'mirror-hook', client: 'cursor', file, command, created: text === null, backup, version_created: ver.exists ? null : ver.created, events: CURSOR_MIRROR_EVENTS } };
  } catch (e) {
    return { error: `${file}: ${e.message}` };
  }
}

function removeCursorHooks(file, rec) {
  const text = files.readText(file);
  if (text === null) return false;
  let next = text;
  for (const ev of CURSOR_MIRROR_EVENTS) {
    const rm = jsonText.removeItems(next, ['hooks', ev], isCursorMirrorEntry, { prune: 2 });
    if (rm) next = rm.text;
  }
  if (next === text) return false;
  let keys = null;
  try { keys = Object.keys(jsonText.plain(next, jsonText.parse(next))); } catch { keys = null; }
  if (rec && rec.created && keys && (keys.length === 0 || (keys.length === 1 && keys[0] === 'version'))) {
    fs.unlinkSync(file);
  } else {
    files.writeText(file, next);
  }
  return true;
}

function installWindsurfMirrorHooks(file, command, { timeout = 10 } = {}) {
  const r = installJsonEventMirror(file, {
    client: 'windsurf',
    events: WINDSURF_MIRROR_EVENTS,
    buildGroup: (ev) => {
      const handler = { type: 'command', command, timeout };
      return ev === 'PostToolUse' ? { matcher: '*', hooks: [handler] } : { hooks: [handler] };
    },
    matchGroup: isWindsurfMirrorGroup,
  });
  if (r.record) r.record.command = command;
  return r;
}

function removeWindsurfMirrorHooks(file, rec) {
  return removeJsonEventMirror(file, { events: WINDSURF_MIRROR_EVENTS, matchGroup: isWindsurfMirrorGroup }, rec);
}

function installGrokMirrorHooks(file, command, { timeout = 10 } = {}) {
  const r = installJsonEventMirror(file, {
    client: 'grok',
    events: GROK_MIRROR_EVENTS,
    buildGroup: (ev) => {
      const handler = { type: 'command', command, timeout };
      return ev === 'PostToolUse' ? { matcher: '*', hooks: [handler] } : { hooks: [handler] };
    },
    matchGroup: isGrokMirrorGroup,
  });
  if (r.record) r.record.command = command;
  return r;
}

function removeGrokMirrorHooks(file, rec) {
  return removeJsonEventMirror(file, { events: GROK_MIRROR_EVENTS, matchGroup: isGrokMirrorGroup }, rec);
}

function removeMirrorFileFor(ctx, client, rec) {
  if (client === 'antigravity') return removeAntigravityHooks((rec && rec.file) || antigravityHooksFile(ctx), rec);
  if (client === 'cursor') return removeCursorHooks((rec && rec.file) || cursorHooksFile(ctx), rec);
  if (client === 'windsurf') return removeWindsurfMirrorHooks((rec && rec.file) || windsurfConfigFile(ctx), rec);
  if (client === 'grok') return removeGrokMirrorHooks((rec && rec.file) || grokMirrorFile(ctx), rec);
  return false;
}

function mirrorHookState(ctx, client, st) {
  if (client === 'claude') {
    const rec = ((st && st.writes) || []).find((w) => w.kind === 'claude-mcp' && !w.binding);
    const file = rec ? path.join(rec.dir, 'settings.json') : null;
    if (!file) return { state: 'off', file: null };
    const text = files.readText(file);
    const list = jsonText.valueAt(text, ['hooks', 'UserPromptSubmit']) || jsonText.valueAt(text, ['hooks', 'Stop']);
    const on = Array.isArray(list) && list.some((g) => g && Array.isArray(g.hooks) && g.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(session.MARK) && !h.command.includes(' --client ')));
    return { state: on ? 'on' : 'off', file };
  }
  if (client === 'codex') {
    const w = ((st && st.writes) || []).find((x) => x.kind === 'codex-hooks');
    for (const f of [w && w.file, codexConfigFile(ctx), codexHooksFile(ctx)].filter(Boolean)) {
      const t = toml.trustOf({ hookFile: f, configFile: codexConfigFile(ctx), ev: 'Stop' });
      if (t) return { state: 'on', file: t.file, trust: t.trust };
    }
    return { state: 'off', file: codexTarget(ctx) === 'toml' ? codexConfigFile(ctx) : codexHooksFile(ctx) };
  }
  if (client === 'antigravity') {
    const file = antigravityHooksFile(ctx);
    const text = files.readText(file);
    const on = ANTIGRAVITY_MIRROR_EVENTS.some((ev) => { const l = jsonText.valueAt(text, ['hooks', ev]); return Array.isArray(l) && l.some(isAntigravityMirrorGroup); });
    return { state: on ? 'on' : 'off', file };
  }
  if (client === 'cursor') {
    const file = cursorHooksFile(ctx);
    const text = files.readText(file);
    const on = CURSOR_MIRROR_EVENTS.some((ev) => { const l = jsonText.valueAt(text, ['hooks', ev]); return Array.isArray(l) && l.some(isCursorMirrorEntry); });
    return { state: on ? 'on' : 'off', file };
  }
  if (client === 'windsurf') {
    const file = windsurfConfigFile(ctx);
    const text = files.readText(file);
    const on = WINDSURF_MIRROR_EVENTS.some((ev) => { const l = jsonText.valueAt(text, ['hooks', ev]); return Array.isArray(l) && l.some(isWindsurfMirrorGroup); });
    return { state: on ? 'on' : 'off', file };
  }
  if (client === 'grok') {
    const file = grokMirrorFile(ctx);
    const text = files.readText(file);
    const on = GROK_MIRROR_EVENTS.some((ev) => { const l = jsonText.valueAt(text, ['hooks', ev]); return Array.isArray(l) && l.some(isGrokMirrorGroup); });
    return { state: on ? 'on' : 'off', file };
  }
  return { state: 'off', file: null };
}

// What a Codex kind writes for one agent.
function codexEntry(ctx, kind, agent, timeoutS) {
  const perm = kind === 'codex-permission';
  return { kind, events: perm ? ['PermissionRequest'] : MIRROR_EVENTS, command: hookCommand(ctx, agent, 'codex', perm ? ` --timeout ${timeoutS}` : ''), timeout: perm ? timeoutS + 30 : 15 };
}

// Installs one kind for one agent: -> {record} | {error}.
function install(ctx, kind, agent, { timeoutS = 90, client, st } = {}) {
  if (kind === 'perm-hook') {
    const r = installJsonHook(ctx, client, agent, timeoutS, st || stateLib.load(ctx.home));
    return r;
  }
  if (kind === 'mirror-hook') {
    const cmd = hookCommand(ctx, agent, client);
    let r = { error: `unsupported mirror client: ${client}` };
    if (client === 'antigravity') r = installAntigravityHooks(antigravityHooksFile(ctx), cmd);
    else if (client === 'cursor') r = installCursorHooks(cursorHooksFile(ctx), cmd);
    else if (client === 'windsurf') r = installWindsurfMirrorHooks(windsurfConfigFile(ctx), cmd);
    else if (client === 'grok') r = installGrokMirrorHooks(grokMirrorFile(ctx), cmd);
    if (r.record) r.record.agent = agent;
    return r;
  }
  // ACP: nothing is written; `crew launch <client>` reads this record and starts the CLI as an ACP agent.
  if (kind === 'acp-permission') return { record: { kind, client, agent, timeout_s: timeoutS } };
  if (kind === 'codex-hooks' || kind === 'codex-permission') {
    const e = codexEntry(ctx, kind, agent, timeoutS);
    const r = codexTarget(ctx) === 'toml'
      ? toml.install(codexConfigFile(ctx), e)
      : session.installHooks(codexHooksFile(ctx), e.command, { events: e.events, timeout: e.timeout, kind });
    if (r.record) Object.assign(r.record, { agent, timeout_s: kind === 'codex-permission' ? timeoutS : undefined });
    return r;
  }
  if (kind === 'opencode-plugin') {
    const r = writePlugin(opencodePluginFile(ctx), opencodePlugin(hookCommand(ctx, agent, 'opencode', ` --timeout ${timeoutS}`), timeoutS));
    if (r.record) Object.assign(r.record, { agent, timeout_s: timeoutS });
    return r;
  }
  return { error: 'unknown kind' };
}

function undo(ctx, rec) {
  if (rec.kind === 'codex-hooks' || rec.kind === 'codex-permission') {
    const ok = rec.format === 'toml' ? toml.remove(rec) : session.removeHooks(rec);
    // The file is back as it was: crew's own backup of it goes too (disconnect leaves the folder byte for byte).
    if (ok && rec.format === 'toml') { try { fs.unlinkSync(`${rec.file}.mevvcrew-backup`); } catch { /* none */ } }
    return ok;
  }
  if (rec.kind === 'mirror-hook') return removeMirrorFileFor(ctx, rec.client, rec);
  if (rec.kind === 'opencode-plugin') return removePlugin(rec);
  if (rec.kind === 'perm-hook') return removeJsonHook(rec);
  if (rec.kind === 'acp-permission') return true;
  if (rec.kind === 'hook-shim') return removeShim(rec, ctx);
  return false;
}
const KINDS = ['codex-hooks', 'codex-permission', 'opencode-plugin', 'perm-hook', 'acp-permission', 'mirror-hook', 'hook-shim'];
const PER_CLIENT_KINDS = new Set(['perm-hook', 'acp-permission', 'mirror-hook']);
// One record per kind, except the per-client kinds: one per client.
const sameSlot = (w, kind, client) => w.kind === kind && (!PER_CLIENT_KINDS.has(kind) || w.client === client);

// A re-connect and crew update: the launcher and every Codex/OpenCode entry come back for the same agents.
function rewire(ctx, prev, writes) {
  const old = ((prev && prev.writes) || []).filter((w) => KINDS.includes(w.kind) && w.kind !== 'hook-shim');
  if (!old.length) return;
  if (ctx.platform !== 'win32') writes.push(writeShim(ctx));
  for (const w of old) {
    const r = install(ctx, w.kind, w.agent, { timeoutS: w.timeout_s || 90, client: w.client, st: { writes } });
    if (r.record) writes.push(r.record);
  }
}

function setOn(ctx, st, kind, agent, opts = {}) {
  const client = opts.client;
  // The same block, still in config.toml as written: nothing to write (the file and Codex's trust stay as they are).
  const prev = (st.writes || []).find((w) => sameSlot(w, kind, client));
  // The same JSON entry, still in the file: nothing to write, not even the backup.
  if (prev && kind === 'perm-hook' && prev.agent === agent) {
    const want = hookCommand(ctx, agent, client, ` --timeout ${(opts && opts.timeoutS) || 90}`);
    const spec = clients.get(client);
    const where = spec.file(ctx, st);
    if (!where.error && where.file === prev.file && prev.command === want && prev.timeout === clients.hookTimeout(spec, opts.timeoutS || 90)) {
      const text = files.readText(prev.file);
      const list = jsonText.valueAt(text, spec.keys);
      const flagOk = !spec.enable || jsonText.valueAt(text, spec.enable.keys) === spec.enable.value;
      if (Array.isArray(list) && flagOk && list.filter(oursFor(client)).length === 1 && sameJson(list.find(oursFor(client)), clients.groupOf(want, prev.timeout))) {
        if (ctx.platform !== 'win32' && !st.writes.some((w) => w.kind === 'hook-shim')) st.writes.push(writeShim(ctx));
        return { record: prev, kept: true };
      }
    }
  }
  if (prev && prev.format === 'toml' && prev.agent === agent) {
    const e = codexEntry(ctx, kind, agent, (opts && opts.timeoutS) || 90);
    if (prev.command === e.command && prev.timeout === e.timeout && toml.current(prev, files.readText(prev.file))) {
      if (ctx.platform !== 'win32' && !st.writes.some((w) => w.kind === 'hook-shim')) st.writes.push(writeShim(ctx));
      return { record: prev, kept: true };
    }
  }
  // The JSON writer replaces crew's own entry itself (one backup, one write); other kinds are undone first.
  st.writes = (st.writes || []).filter((w) => { if (!sameSlot(w, kind, client)) return true; if (kind !== 'perm-hook' && kind !== 'mirror-hook') undo(ctx, w); return false; });
  if (ctx.platform !== 'win32' && !(st.writes || []).some((w) => w.kind === 'hook-shim')) st.writes.push(writeShim(ctx));
  const r = install(ctx, kind, agent, { ...opts, st });
  if (r.record && prev && kind === 'perm-hook' && prev.file === r.record.file) {
    // What crew created the first time stays crew's to remove (the containers, the hooks switch, a new file).
    r.record.created = Math.min(r.record.created, Number.isInteger(prev.created) ? prev.created : r.record.created);
    if (Number.isInteger(prev.enable_created)) r.record.enable_created = prev.enable_created;
    r.record.fresh = !!prev.fresh;
  }
  if (r.record && prev && kind === 'mirror-hook' && prev.file === r.record.file) {
    r.record.created = !!prev.created;
    if (prev.backup && !r.record.backup) r.record.backup = prev.backup;
  }
  if (r.record) st.writes.push(r.record);
  else if (prev && (kind === 'perm-hook' || kind === 'mirror-hook')) st.writes.push(prev);
  if (r.error && !(st.writes || []).some((w) => KINDS.includes(w.kind) && w.kind !== 'hook-shim')) {
    st.writes = st.writes.filter((w) => { if (w.kind !== 'hook-shim') return true; undo(ctx, w); return false; });
  }
  return r;
}
function setOff(ctx, st, kind, client) {
  let had = false;
  st.writes = (st.writes || []).filter((w) => { if (!sameSlot(w, kind, client)) return true; undo(ctx, w); had = true; return false; });
  if (!st.writes.some((w) => KINDS.includes(w.kind) && w.kind !== 'hook-shim')) {
    st.writes = st.writes.filter((w) => { if (w.kind !== 'hook-shim') return true; undo(ctx, w); return false; });
  }
  return had;
}

/* --- crew mirror on|off --client codex --- */
async function mirrorCodex(ctx, sub) {
  const { m, out } = ctx;
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { out(m('not_connected')); return 1; }
  if (sub === 'off') { setOff(ctx, st, 'codex-hooks'); stateLib.save(ctx.home, st); out(m('mirror_off')); return 0; }
  if (sub !== 'on') { out(m('mirror_usage')); return 2; }
  const agent = agentFor(st, 'codex', ctx.opts.agent);
  if (!agent) { out(m('agent_hooks_no_agent', { client: 'Codex' })); return 1; }
  const r = setOn(ctx, st, 'codex-hooks', agent.name);
  stateLib.save(ctx.home, st);
  if (r.error) { out(m('mirror_failed', { reason: r.error })); return 1; }
  out(m('mirror_on_codex', { file: r.record.file }));
  return 0;
}

/* --- Multi-IDE mirror helpers & CLI command (crew mirror on|off|status|check|log) --- */
function enableMirrorForClient(ctx, st, client) {
  if (client === 'claude') {
    const agent = (st.agents || []).find((a) => a.tool === 'claude' && !a.binding) || (st.agents || []).find((a) => a.tool === 'claude');
    const rec = (st.writes || []).find((w) => w.kind === 'claude-mcp' && !w.binding) || (st.writes || []).find((w) => w.kind === 'claude-mcp');
    if (!agent || !rec) return { error: ctx.m('mirror_no_claude') };
    st.writes = (st.writes || []).filter((w) => { if (w.kind !== 'claude-hooks') return true; session.removeHooks(w); return false; });
    const r = session.installHooks(path.join(rec.dir, 'settings.json'), ctx.hookCmd(agent.name));
    if (r.record) st.writes.push(r.record);
    return r;
  }
  if (client === 'codex') {
    const agent = agentFor(st, 'codex', ctx.opts && ctx.opts.agent);
    if (!agent) return { error: ctx.m('agent_hooks_no_agent', { client: 'Codex' }) };
    return setOn(ctx, st, 'codex-hooks', agent.name);
  }
  if (['antigravity', 'cursor', 'windsurf', 'grok'].includes(client)) {
    const agent = agentFor(st, client, ctx.opts && ctx.opts.agent);
    if (!agent) return { error: ctx.m('agent_hooks_no_agent', { client: displayName(client) }) };
    return setOn(ctx, st, 'mirror-hook', agent.name, { client });
  }
  return { error: `unsupported mirror client: ${client}` };
}

function disableMirrorForClient(ctx, st, client) {
  if (client === 'claude') {
    let had = false;
    st.writes = (st.writes || []).filter((w) => {
      if (w.kind !== 'claude-hooks') return true;
      session.removeHooks(w);
      had = true;
      return false;
    });
    return had;
  }
  if (client === 'codex') return setOff(ctx, st, 'codex-hooks');
  if (['antigravity', 'cursor', 'windsurf', 'grok'].includes(client)) {
    const had = setOff(ctx, st, 'mirror-hook', client);
    return had || removeMirrorFileFor(ctx, client, null);
  }
  return false;
}

function mirrorStatus(ctx, st) {
  const connected = new Set(((st && st.agents) || []).filter((a) => !a.binding && a.tool !== 'pulse').map((a) => a.tool));
  return MIRROR_CLIENTS.map((client) => {
    const info = mirrorHookState(ctx, client, st);
    return { client, name: displayName(client), connected: connected.has(client), state: info.state, file: info.file, ...(info.trust ? { trust: info.trust } : {}) };
  });
}

async function mirrorLog(ctx, st) {
  const { m, out } = ctx;
  const opts = ctx.opts || {};
  const projectMatch = require('./project-match.cjs');
  const conversationMirror = require('./conversation-mirror.cjs');
  const { request, normalizeUrl } = require('./http.cjs');
  const crypto = require('node:crypto');

  const project = projectMatch.slugOf(opts.project);
  const role = String(opts.role || '').trim().toLowerCase();
  const text = typeof opts.text === 'string' ? opts.text.trim() : '';
  const client = String(opts.client || 'other').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'other';
  if (!projectMatch.SLUG_RE.test(project) || (role !== 'user' && role !== 'assistant') || !text) {
    out(m('mirror_log_usage'));
    return 2;
  }
  const agent = agentFor(st, client, opts.agent);
  const token = agent ? await ctx.keychain.get(agent.name).catch(() => null) : null;
  if (!token) { out(m('no_token', { name: (agent && agent.name) || 'agent' })); return 1; }
  const scrubbed = conversationMirror.scrubSecrets(text);
  const rawSid = String(opts.session || '').replace(/[^A-Za-z0-9_-]/g, '');
  const sidHash = rawSid
    ? rawSid.slice(0, 8).toLowerCase().replace(/[^a-z0-9]/g, '0')
    : crypto.createHash('sha256').update(`${client}:${project}`).digest('hex').slice(0, 8);
  const body = {
    session_key: `session.${sidHash}`,
    client,
    project,
    machine: st.machine || undefined,
    model: opts.model ? String(opts.model) : undefined,
    role,
    text: scrubbed,
    state: role === 'assistant' ? 'waiting' : 'working',
    post_to_chat: true,
  };
  const r = await request(normalizeUrl(st.url), 'POST', '/api/session/turn', { json: body, token }).catch(() => null);
  if (!r || r.status < 200 || r.status >= 300) {
    out(m('mirror_log_failed', { status: r ? r.status : 'offline' }));
    return 1;
  }
  out(m('mirror_log_ok', { project, role, client }));
  return 0;
}

async function mirrorCommand(ctx, sub, arg) {
  const { m, out } = ctx;
  const opts = ctx.opts || {};
  if (sub === 'check') return session.mirror(ctx, 'check', arg);
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { out(m('not_connected')); return 1; }
  if (sub === 'log') return mirrorLog(ctx, st);
  if (sub === 'status') {
    for (const row of mirrorStatus(ctx, st)) {
      const mark = row.state === 'on' ? '●' : '○';
      const detail = row.state === 'on' ? `${row.file || ''}${row.trust && row.trust !== 'trusted' ? ' (trust needed)' : ''}` : (row.connected ? 'off' : 'not connected');
      out(`${mark} ${row.client.padEnd(12)} ${row.name.padEnd(14)} ${row.state.padEnd(4)} ${detail}`.trimEnd());
    }
    return 0;
  }
  if (opts.all) {
    if (sub !== 'on' && sub !== 'off') { out(m('mirror_usage')); return 2; }
    if (sub === 'off') {
      for (const client of MIRROR_CLIENTS) {
        const had = disableMirrorForClient(ctx, st, client);
        out(`${had ? '✓' : '·'} ${client.padEnd(12)} ${displayName(client).padEnd(14)} off`);
      }
      stateLib.save(ctx.home, st);
      return 0;
    }
    const targets = MIRROR_CLIENTS.filter((c) => (st.agents || []).some((a) => !a.binding && a.tool === c));
    if (!targets.length) { out(m('mirror_all_none')); return 1; }
    let okCount = 0;
    for (const client of targets) {
      const r = enableMirrorForClient(ctx, st, client);
      if (r.error) {
        out(`✗ ${client.padEnd(12)} ${displayName(client).padEnd(14)} ${r.error}`);
      } else {
        okCount++;
        out(`✓ ${client.padEnd(12)} ${displayName(client).padEnd(14)} on (${r.record.file})`);
      }
    }
    stateLib.save(ctx.home, st);
    return okCount > 0 ? 0 : 1;
  }
  const client = opts.client ? String(opts.client).trim().toLowerCase() : '';
  if (!client || client === 'claude') return session.mirror(ctx, sub, arg);
  if (client === 'codex') return mirrorCodex(ctx, sub);
  if (!['antigravity', 'cursor', 'windsurf', 'grok'].includes(client)) { out(m('mirror_usage')); return 2; }
  if (sub === 'off') {
    disableMirrorForClient(ctx, st, client);
    stateLib.save(ctx.home, st);
    out(m('mirror_off_client', { client: displayName(client) }));
    return 0;
  }
  if (sub !== 'on') { out(m('mirror_usage')); return 2; }
  const r = enableMirrorForClient(ctx, st, client);
  stateLib.save(ctx.home, st);
  if (r.error) { out(m('mirror_failed', { reason: r.error })); return 1; }
  out(m('mirror_on_client', { client: displayName(client), file: r.record.file }));
  return 0;
}

/* --- crew permission on|off|status --client <id> [--timeout s] [--agent name] (lib/permission-clients.cjs) --- */
const displayName = (client) => require('./structured.cjs').CLIENTS[client] || client;
function permissionKnown(client) {
  return clients.ids().includes(client) || require('./launch.cjs').CATALOG.some((c) => c.id === client);
}
async function permissionCommand(ctx, sub) {
  const { m, out } = ctx;
  const client = String(ctx.opts.client || '');
  if (sub === 'list') return permissionList(ctx);
  if (sub === 'audit') return require('./permission-audit.cjs').command(ctx);
  if (!['on', 'off', 'status'].includes(sub) || !permissionKnown(client)) { out(m('permission_usage', { list: clients.ids().join('|') })); return 2; }
  // A CLI crew launch knows but this table has no row for: not looked into, and said so (not "none").
  const spec = clients.get(client) || { how: 'unknown' };
  const name = displayName(client);
  if (spec.how === 'none' || spec.how === 'unknown') {
    out(m(spec.how === 'none' ? 'permission_none' : 'permission_unknown', { client: name }));
    if (spec.why) out(m(spec.why));
    return sub === 'on' ? 1 : 0;
  }
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { out(m('not_connected')); return 1; }
  if (spec.special) return permissionCodexOpencode(ctx, st, sub, client);
  const kind = spec.how === 'acp' ? 'acp-permission' : 'perm-hook';
  const w = (st.writes || []).find((x) => sameSlot(x, kind, client));
  if (sub === 'status') {
    if (kind === 'acp-permission') { out(m(w ? 'permission_status_acp' : 'permission_status_off', { client: name, id: client })); return 0; }
    const now = jsonHookState(ctx, client, st);
    if (now.state === 'on') out(m('permission_status_on', { client: name, file: now.file }));
    else if (now.state === 'disabled') out(m('permission_status_disabled', { client: name, file: now.file, key: spec.enable.keys.join('.') }));
    else out(m(w ? 'permission_status_missing' : 'permission_status_off', { client: name, file: w ? w.file : now.file || '', id: client }));
    if (spec.acp) out(m('permission_acp_too', { id: client }));
    return 0;
  }
  if (sub === 'off') {
    setOff(ctx, st, kind, client);
    setClientOff(ctx, client, true);
    // Grok: off also loosens the safe policy on purpose; crew does not write it again until `on`.
    if (client === 'grok') grokPolicyOff(ctx, st);
    stateLib.save(ctx.home, st);
    out(m('permission_off', { client: name }));
    if (client === 'grok') out(m('grok_policy_removed'));
    return 0;
  }
  const agent = agentFor(st, client, ctx.opts.agent);
  if (!agent) { out(m('agent_hooks_no_agent', { client: name })); return 1; }
  const timeoutS = Math.max(10, Math.min(300, Number(ctx.opts.timeout) || 90));
  setClientOff(ctx, client, false);
  if (client === 'grok') { const g = grokPolicyOn(ctx, st); out(g.conflict ? m('grok_policy_conflict', { file: g.conflict }) : m('grok_policy_on', { file: g.file })); if (g.print) { out(m('print_hint')); out(g.print); } }
  // Another settings file than last time (another Claude profile): the old entry goes first.
  if (w && kind === 'perm-hook') {
    const where = spec.file(ctx, st);
    if (!where.error && where.file !== w.file) { undo(ctx, w); st.writes = st.writes.filter((x) => x !== w); }
  }
  const r = setOn(ctx, st, kind, agent.name, { timeoutS, client });
  stateLib.save(ctx.home, st);
  if (r.error) { out(m('permission_failed', { reason: r.error })); return 1; }
  if (kind === 'acp-permission') { out(m('permission_on_acp', { client: name, id: client, s: timeoutS })); return 0; }
  out(m('permission_on_hook', { client: name, file: r.record.file, s: timeoutS }));
  if (r.record.backup && !r.kept) out(m('codex_backup', { file: r.record.backup }));
  if (spec.enable && Number.isInteger(r.record.enable_created) && !r.kept) out(m('permission_hooks_enabled', { key: spec.enable.keys.join('.') }));
  // The one sentence: what the person does now (lib/permission-clients.cjs names it per CLI).
  out(m(spec.next || 'permission_next_restart', { client: name }));
  return 0;
}

// crew permission list: every CLI crew launch knows, with the way its permission question can reach the phone.
function permissionList(ctx) {
  const { m, out } = ctx;
  const st = stateLib.load(ctx.home) || {};
  for (const c of require('./launch.cjs').CATALOG) {
    const spec = clients.get(c.id) || { how: 'unknown' };
    const on = (st.writes || []).some((w) => (w.client === c.id && (w.kind === 'perm-hook' || w.kind === 'acp-permission'))
      || (c.id === 'codex' && w.kind === 'codex-permission') || (c.id === 'opencode' && w.kind === 'opencode-plugin'));
    const how = spec.how === 'hook' ? m('permission_how_hook', { event: spec.event || 'PermissionRequest' }) : m('permission_how_' + spec.how);
    out(`${on ? '●' : '○'} ${c.id.padEnd(12)} ${c.name} · ${how}${spec.acp && spec.how !== 'acp' ? ' · ' + m('permission_how_acp_too') : ''}`);
  }
  out(m('permission_list_hint'));
  return 0;
}

// Codex and OpenCode (ADE-05's first step; Codex's TOML and trust, OpenCode's plugin file).
function permissionCodexOpencode(ctx, st, sub, client) {
  const { m, out } = ctx;
  const kind = client === 'codex' ? 'codex-permission' : 'opencode-plugin';
  const name = client === 'codex' ? 'Codex' : 'OpenCode';
  if (sub === 'status') {
    const w = (st.writes || []).find((x) => x.kind === kind);
    if (client !== 'codex') { out(m(w ? 'permission_status_on' : 'permission_status_off', { client: name, file: w ? w.file : '', id: client })); return 0; }
    // Codex: what the file holds now, wherever crew wrote it, and whether Codex trusts it.
    const t = [w && w.file, codexConfigFile(ctx), codexHooksFile(ctx)].filter(Boolean)
      .map((f) => toml.trustOf({ hookFile: f, configFile: codexConfigFile(ctx), ev: 'PermissionRequest' })).find(Boolean);
    if (!t) { out(m(w ? 'permission_status_missing' : 'permission_status_off', { client: name, file: w ? w.file : '', id: client })); return 0; }
    out(m('permission_status_on', { client: name, file: t.file }));
    out(m(t.trust === 'trusted' ? 'codex_trusted' : 'codex_trust_needed'));
    return 0;
  }
  if (sub === 'off') { setOff(ctx, st, kind); setClientOff(ctx, client, true); stateLib.save(ctx.home, st); out(m('permission_off', { client: name })); return 0; }
  const agent = agentFor(st, client, ctx.opts.agent);
  if (!agent) { out(m('agent_hooks_no_agent', { client: name })); return 1; }
  const timeoutS = Math.max(10, Math.min(300, Number(ctx.opts.timeout) || 90));
  setClientOff(ctx, client, false);
  const r = setOn(ctx, st, kind, agent.name, { timeoutS });
  stateLib.save(ctx.home, st);
  if (r.error) { out(m('permission_failed', { reason: r.error })); return 1; }
  out(m(client === 'codex' ? 'permission_on_codex' : 'permission_on_opencode', { file: r.record.file, s: timeoutS }));
  if (client !== 'codex') return 0;
  if (r.record.backup && !r.kept) out(m('codex_backup', { file: r.record.backup }));
  const t = toml.trustOf({ hookFile: r.record.file, configFile: codexConfigFile(ctx), ev: 'PermissionRequest' });
  out(m(t && t.trust === 'trusted' ? 'codex_trusted' : 'codex_trust_needed'));
  return 0;
}

// Grok Build's policy block (lib/grok-policy.cjs) next to its ACP choice.
function grokPolicyOn(ctx, st) {
  const policy = require('./grok-policy.cjs');
  policy.setOffMarker(ctx, false);
  const r = policy.write(ctx, { force: true });
  if (r.record) st.writes = [...(st.writes || []).filter((w) => !(w.kind === 'block' && w.name === policy.BLOCK)), r.record];
  return { file: policy.fileOf(ctx), conflict: r.conflict || null, print: r.print || null };
}
function grokPolicyOff(ctx, st) {
  const policy = require('./grok-policy.cjs');
  policy.remove(ctx);
  st.writes = (st.writes || []).filter((w) => !(w.kind === 'block' && w.name === policy.BLOCK));
  policy.setOffMarker(ctx, true);
}

/* --- Ask Crew by default ("Crew'e sorar") ---
 * crew connect and crew update turn each connected client's permission path on, unless the person turned it off on
 * purpose (`crew permission off --client <id>` keeps a marker in ~/.mevvcrew/permission-off.json). Every path is behind
 * the project-folder gate (lib/session.cjs, lib/launch.cjs): a folder of no Crew project keeps asking on its own screen,
 * so a global config such as ~/.codex/config.toml is safe for other work on the same computer. Claude Code's hook goes
 * only into the profile crew connect wired, never the default ~/.claude (often a work profile). */
const DEFAULT_ACP = ['antigravity', 'cursor', 'grok', 'gemini', 'kimi'];
const offFile = (ctx) => path.join(ctx.home, '.mevvcrew', 'permission-off.json');
function offClients(ctx) {
  try { const d = JSON.parse(fs.readFileSync(offFile(ctx), 'utf8')); return Array.isArray(d.clients) ? d.clients.filter((c) => typeof c === 'string') : []; } catch { return []; }
}
function setClientOff(ctx, client, off) {
  const now = offClients(ctx).filter((c) => c !== client);
  if (off) now.push(client);
  fs.mkdirSync(path.dirname(offFile(ctx)), { recursive: true, mode: 0o700 });
  files.writeText(offFile(ctx), JSON.stringify({ clients: now }) + '\n');
}
const defaultClaudeDir = (ctx) => path.join(ctx.home, '.claude');
/** defaults(ctx, agents, writes) -> the clients turned on now (records pushed into writes). Never throws. */
function defaults(ctx, agents, writes) {
  const off = offClients(ctx);
  const added = [];
  const has = (kind, client) => writes.some((w) => sameSlot(w, kind, client));
  for (const a of agents || []) {
    if (!a || !a.tool || a.binding || off.includes(a.tool)) continue;
    try {
      if (DEFAULT_ACP.includes(a.tool) && !has('acp-permission', a.tool)) { writes.push({ kind: 'acp-permission', client: a.tool, agent: a.name, timeout_s: 90 }); added.push(a.tool); }
      if (a.tool === 'codex' && !has('codex-permission')) {
        const r = install(ctx, 'codex-permission', a.name, { timeoutS: 90 });
        if (r.record) { writes.push(r.record); added.push('codex'); }
      }
      if (a.tool === 'opencode' && !has('opencode-plugin')) {
        const r = install(ctx, 'opencode-plugin', a.name, { timeoutS: 90 });
        if (r.record) { writes.push(r.record); added.push('opencode'); }
      }
      if (a.tool === 'windsurf' && !has('perm-hook', 'windsurf')) {
        const r = install(ctx, 'perm-hook', a.name, { timeoutS: 90, client: 'windsurf', st: { writes } });
        if (r.record) { writes.push(r.record); added.push('windsurf'); }
      }
      if (a.tool === 'claude' && !has('perm-hook', 'claude')) {
        const where = clients.get('claude').file(ctx, { writes });
        if (!where.error && path.resolve(path.dirname(where.file)) !== path.resolve(defaultClaudeDir(ctx))) {
          const r = install(ctx, 'perm-hook', a.name, { timeoutS: 90, client: 'claude', st: { writes } });
          if (r.record) { writes.push(r.record); added.push('claude'); }
        }
      }
    } catch { /* the next client */ }
  }
  // A permission path made before the client had its own agent asked Crew as another one (OpenCode as
  // macbook-pro-claude, the ADE-05 live tour 23.11.2026): it now asks as its own agent.
  const ownOf = (w) => (w.kind === 'codex-permission' ? 'codex' : w.kind === 'opencode-plugin' ? 'opencode' : (w.kind === 'perm-hook' || w.kind === 'acp-permission') ? w.client : null);
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i];
    const client = ownOf(w);
    const own = client && (agents || []).find((x) => x && x.tool === client && !x.binding);
    if (!own || !w.agent || w.agent === own.name) continue;
    try {
      const r = install(ctx, w.kind, own.name, { timeoutS: w.timeout_s || 90, client: w.client, st: { writes } });
      if (r.record) { writes[i] = r.record; added.push(client); }
    } catch { /* kept as it was */ }
  }
  if (added.some((c) => c === 'codex' || c === 'claude' || c === 'windsurf' || c === 'opencode') && ctx.platform !== 'win32' && !writes.some((w) => w.kind === 'hook-shim')) writes.push(writeShim(ctx));
  return added;
}
/** enable(ctx, client) -> {ok, code}: the one-tap fix of Cihazlar (a device action the pulse runs). */
async function enable(ctx, client) {
  const sub = { ...ctx, opts: { ...(ctx.opts || {}), client }, out: () => {} };
  const code = await permissionCommand(sub, 'on');
  return code === 0 ? { ok: true, code: 'perm_' + client } : { ok: false, code: 'perm_failed' };
}

/** acpFor(ctx, client) -> {agent, timeoutS} when `crew permission on --client <client>` chose ACP, else null. */
function acpFor(ctx, client) {
  const st = stateLib.load(ctx.home);
  const w = st && st.connected && (st.writes || []).find((x) => x.kind === 'acp-permission' && x.client === client);
  return w ? { agent: w.agent, timeoutS: w.timeout_s || 90 } : null;
}

module.exports = {
  DEFAULT_ACP, offClients, setClientOff, defaults, enable,
  MIRROR_EVENTS, ANTIGRAVITY_MIRROR_EVENTS, CURSOR_MIRROR_EVENTS, WINDSURF_MIRROR_EVENTS, GROK_MIRROR_EVENTS, MIRROR_CLIENTS,
  KINDS, codexHooksFile, codexConfigFile, codexTarget, opencodePluginFile, shimFile,
  antigravityHooksFile, cursorHooksFile, windsurfConfigFile, grokMirrorFile,
  installAntigravityHooks, removeAntigravityHooks, installCursorHooks, removeCursorHooks,
  installWindsurfMirrorHooks, removeWindsurfMirrorHooks, installGrokMirrorHooks, removeGrokMirrorHooks,
  mirrorHookState, mirrorStatus, mirrorCommand, mirrorLog,
  opencodePlugin, writePlugin, writeShim, hookCommand, install, undo, rewire, mirrorCodex, permissionCommand, acpFor, agentFor, jsonHookState, PLUGIN_MARK,
};
