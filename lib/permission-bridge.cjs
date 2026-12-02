'use strict';
/* Universal Local Interactive Permission Bridge (`crew permission-bridge enable [all|<client>]` / `status`).
 * Supports ALL 17 registered AI coding CLIs & IDEs cleanly via `cli-registry.cjs`:
 *   claude, antigravity, codex, gemini, cursor, devin, windsurf, zed,
 *   kimi, zai, crush, aider, opencode, qwen, grok, copilot, goose.
 *
 * Safety guarantees:
 *   - Preserves ALL existing hooks (e.g. `cc-status`, `mevvcrew-mirror`) idempotently.
 *   - Creates `<file>.mevvcrew-bridge-backup` once before modifying any existing config file.
 *   - `enable all` ONLY modifies config files whose config directory already exists (never litters
 *     dotfiles for uninstalled CLIs); explicit `enable <client>` wires that client on demand.
 *   - Every PreToolUse / BeforeTool / beforeShellExecution / pre_run_command hook runs in `--bridge`
 *     mode and checks the linked-project `.crew/project` privacy wall BEFORE touching network
 *     (0 bytes sent, 0ms local native allow on unlinked/work folders). */
const fs = require('node:fs');
const path = require('node:path');
const files = require('./files.cjs');
const stateLib = require('./state.cjs');
const agentHooks = require('./agent-hooks.cjs');
const toml = require('./codex-toml.cjs');
const cliRegistry = require('./cli-registry.cjs');
const workspaces = require('./workspaces.cjs');

const DEFAULT_TIMEOUT_S = 300;
const HOOK_MARK = ' session-hook ';
const BRIDGE_FLAG = ' --bridge';
const BRIDGE_NAME = 'mevvcrew-bridge';

const isCrewHook = (h) => Boolean(h && typeof h.command === 'string' && h.command.includes(HOOK_MARK));
const isCrewBridgeHook = (h) => Boolean(
  h && typeof h === 'object' && (
    h.name === BRIDGE_NAME
    || (typeof h.command === 'string' && h.command.includes(HOOK_MARK) && h.command.includes(BRIDGE_FLAG))
  )
);
const isCrewGroup = (g) => Boolean(g && typeof g === 'object' && Array.isArray(g.hooks) && g.hooks.length > 0 && g.hooks.every(isCrewHook));
const isCrewBridgeGroup = (g) => Boolean(g && typeof g === 'object' && Array.isArray(g.hooks) && g.hooks.length > 0 && g.hooks.every(isCrewBridgeHook));

function backupOnce(file) {
  const backup = `${file}.mevvcrew-bridge-backup`;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  return backup;
}

function claudeProfileFiles(ctx, st) {
  const dirs = [];
  const addDir = (d) => {
    if (!d) return;
    const abs = path.resolve(d);
    if (!dirs.includes(abs)) dirs.push(abs);
  };
  if (ctx.opts && ctx.opts['claude-config-dir']) {
    addDir(String(ctx.opts['claude-config-dir']).replace(/^~(?=\/|$)/, ctx.home));
  }
  const connectedRec = st && Array.isArray(st.writes) ? st.writes.find((w) => w.kind === 'claude-mcp' && !w.binding && w.dir) : null;
  if (connectedRec) addDir(connectedRec.dir);
  const personal = path.join(ctx.home, '.claude-personal');
  const standard = path.join(ctx.home, '.claude');
  if (fs.existsSync(personal)) addDir(personal);
  if (fs.existsSync(standard)) addDir(standard);
  if (!dirs.length) addDir(standard);
  return dirs.map((d) => path.join(d, 'settings.json'));
}

function agentNameForClient(st, client) {
  const list = (st && Array.isArray(st.agents) ? st.agents : []).filter((a) => a && a.tool !== 'pulse');
  const own = list.find((a) => a.tool === client && !a.binding)
    || list.find((a) => a.tool === client)
    || list.find((a) => a.tool === 'claude' && !a.binding)
    || list.find((a) => a.tool === 'generic')
    || list[0];
  return own ? own.name : null;
}

function bridgeCommandFor(ctx, agent, client, timeoutS) {
  const extra = ` --client ${client} --bridge --timeout ${timeoutS}`;
  if (ctx.platform !== 'win32' && ctx.node && ctx.cli && typeof ctx.cli === 'string') {
    try {
      agentHooks.writeShim(ctx);
      return agentHooks.hookCommand(ctx, agent, client, ` --bridge --timeout ${timeoutS}`);
    } catch {
      // Fallback to ctx.hookCmd below
    }
  }
  return `${ctx.hookCmd(agent)}${extra}`;
}

/** enableClaudeFile(file, command, { timeoutS }) -> { ok, file, preserved, backup? } | { ok: false, file, error }.
 *  Chains Crew's PermissionRequest hook alongside any existing hooks (e.g. cc-status) without clobbering them. */
function enableClaudeFile(file, command, { timeoutS = DEFAULT_TIMEOUT_S } = {}) {
  const existed = files.readText(file) !== null;
  let doc;
  try {
    doc = existed ? files.readJson(file) : {};
  } catch {
    return { ok: false, file, error: `${file} is not valid JSON` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, file, error: `${file} root must be a JSON object` };
  }
  let backup = null;
  if (existed) backup = backupOnce(file);
  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) doc.hooks = {};
  const existingList = Array.isArray(doc.hooks.PermissionRequest) ? doc.hooks.PermissionRequest : [];

  // Preserve every non-Crew group, and within mixed groups preserve every non-Crew hook entry (e.g. cc-status).
  const preservedGroups = [];
  const preservedCommands = [];
  for (const g of existingList) {
    if (!g || typeof g !== 'object') continue;
    if (isCrewGroup(g)) continue;
    if (Array.isArray(g.hooks)) {
      const keptHooks = g.hooks.filter((h) => !isCrewHook(h));
      for (const h of keptHooks) {
        if (h && typeof h.command === 'string') preservedCommands.push(h.command);
      }
      if (keptHooks.length) preservedGroups.push({ ...g, hooks: keptHooks });
    } else {
      preservedGroups.push(g);
    }
  }

  const crewEntry = {
    matcher: '*',
    hooks: [{ type: 'command', command, timeout: timeoutS + 30 }],
  };
  doc.hooks.PermissionRequest = [...preservedGroups, crewEntry];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  files.writeText(file, JSON.stringify(doc, null, 2) + '\n');
  return { ok: true, file, preserved: preservedCommands, backup };
}

/** enableJsonGroupFile(file, { events, matcher, hookName, command, timeout }) -> idempotent hook group installer. */
function enableJsonGroupFile(file, { events = ['PreToolUse'], matcher = '*', hookName = BRIDGE_NAME, command, timeout = DEFAULT_TIMEOUT_S + 30 } = {}) {
  const existed = files.readText(file) !== null;
  let doc;
  try {
    doc = existed ? files.readJson(file) : {};
  } catch {
    return { ok: false, file, error: `${file} is not valid JSON` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, file, error: `${file} root must be a JSON object` };
  }
  let backup = null;
  if (existed) backup = backupOnce(file);
  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) doc.hooks = {};

  const preservedCommands = [];
  for (const ev of events) {
    const existingList = Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : [];
    const matchFn = ev === 'PermissionRequest' ? isCrewHook : isCrewBridgeHook;
    const matchGroupFn = ev === 'PermissionRequest' ? isCrewGroup : isCrewBridgeGroup;
    const preservedGroups = [];
    for (const g of existingList) {
      if (!g || typeof g !== 'object') continue;
      if (matchGroupFn(g)) continue;
      if (Array.isArray(g.hooks)) {
        const keptHooks = g.hooks.filter((h) => !matchFn(h));
        for (const h of keptHooks) {
          if (h && typeof h.command === 'string') preservedCommands.push(h.command);
        }
        if (keptHooks.length) preservedGroups.push({ ...g, hooks: keptHooks });
      } else {
        preservedGroups.push(g);
      }
    }
    const handler = {
      ...(hookName ? { name: hookName } : {}),
      type: 'command',
      command,
      timeout,
    };
    const crewEntry = {
      ...(matcher ? { matcher } : {}),
      hooks: [handler],
    };
    doc.hooks[ev] = [...preservedGroups, crewEntry];
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  files.writeText(file, JSON.stringify(doc, null, 2) + '\n');
  return { ok: true, file, preserved: preservedCommands, backup };
}

/** enableCursorBridgeFile(file, { events, command, timeout }) -> Cursor hooks.json installer preserving mirror & siblings. */
function enableCursorBridgeFile(file, { events = ['beforeShellExecution', 'beforeMCPExecution'], command, timeout = DEFAULT_TIMEOUT_S + 30 } = {}) {
  const existed = files.readText(file) !== null;
  let doc;
  try {
    doc = existed ? files.readJson(file) : {};
  } catch {
    return { ok: false, file, error: `${file} is not valid JSON` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, file, error: `${file} root must be a JSON object` };
  }
  let backup = null;
  if (existed) backup = backupOnce(file);
  if (doc.version === undefined) doc.version = 1;
  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) doc.hooks = {};

  const preservedCommands = [];
  for (const ev of events) {
    const existingList = Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : [];
    const kept = [];
    for (const item of existingList) {
      if (isCrewBridgeHook(item)) continue;
      if (item && typeof item.command === 'string') preservedCommands.push(item.command);
      kept.push(item);
    }
    doc.hooks[ev] = [...kept, { command, timeout }];
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  files.writeText(file, JSON.stringify(doc, null, 2) + '\n');
  return { ok: true, file, preserved: preservedCommands, backup };
}

/** enableFlatBridgeFile(file, { events, command }) -> Windsurf Cascade hooks.json installer preserving siblings. */
function enableFlatBridgeFile(file, { events = ['pre_run_command', 'pre_write_code'], command } = {}) {
  const existed = files.readText(file) !== null;
  let doc;
  try {
    doc = existed ? files.readJson(file) : {};
  } catch {
    return { ok: false, file, error: `${file} is not valid JSON` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, file, error: `${file} root must be a JSON object` };
  }
  let backup = null;
  if (existed) backup = backupOnce(file);
  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) doc.hooks = {};

  const preservedCommands = [];
  for (const ev of events) {
    const existingList = Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : [];
    const kept = [];
    for (const item of existingList) {
      if (isCrewBridgeHook(item)) continue;
      if (item && typeof item.command === 'string') preservedCommands.push(item.command);
      kept.push(item);
    }
    doc.hooks[ev] = [...kept, { command, show_output: false }];
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  files.writeText(file, JSON.stringify(doc, null, 2) + '\n');
  return { ok: true, file, preserved: preservedCommands, backup };
}

/** enableZedAgentServerFile(file, { command, args }) -> Zed settings.json agent_servers.mevvcrew installer. */
function enableZedAgentServerFile(file, { command, args = [] } = {}) {
  const existed = files.readText(file) !== null;
  let doc;
  try {
    doc = existed ? files.readJson(file) : {};
  } catch {
    return { ok: false, file, error: `${file} is not valid JSON` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, file, error: `${file} root must be a JSON object` };
  }
  let backup = null;
  if (existed) backup = backupOnce(file);
  if (!doc.agent_servers || typeof doc.agent_servers !== 'object' || Array.isArray(doc.agent_servers)) {
    doc.agent_servers = {};
  }
  const preserved = Object.keys(doc.agent_servers).filter((k) => k !== 'mevvcrew');
  doc.agent_servers.mevvcrew = { command, args };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  files.writeText(file, JSON.stringify(doc, null, 2) + '\n');
  return { ok: true, file, preserved, backup };
}

function inspectClaudeFile(file) {
  const raw = files.readText(file);
  if (raw === null) return { file, exists: false, enabled: false, siblings: [] };
  let doc;
  try { doc = JSON.parse(raw); } catch { return { file, exists: true, enabled: false, invalid: true, siblings: [] }; }
  const list = doc && doc.hooks && Array.isArray(doc.hooks.PermissionRequest) ? doc.hooks.PermissionRequest : [];
  let enabled = false;
  const siblings = [];
  for (const g of list) {
    if (!g || !Array.isArray(g.hooks)) continue;
    for (const h of g.hooks) {
      if (!h || typeof h.command !== 'string') continue;
      if (isCrewHook(h)) enabled = true;
      else siblings.push(h.command);
    }
  }
  return { file, exists: true, enabled, siblings };
}

function inspectCodex(ctx) {
  const target = agentHooks.codexTarget(ctx);
  const tomlFile = agentHooks.codexConfigFile(ctx);
  const jsonFile = agentHooks.codexHooksFile(ctx);
  const file = target === 'toml' ? tomlFile : jsonFile;
  const raw = files.readText(file);
  if (raw === null) return { client: 'codex', file, exists: false, enabled: false, siblings: [] };
  if (target === 'toml') {
    const groups = toml.groups(toml.scan(raw), 'PermissionRequest') || [];
    const enabled = groups.some((g) => Array.isArray(g.handlers) && g.handlers.some((h) => h && typeof h.command === 'string' && h.command.includes(HOOK_MARK)));
    return { client: 'codex', file, exists: true, enabled, siblings: [] };
  }
  let doc = null;
  try { doc = JSON.parse(raw); } catch { return { client: 'codex', file, exists: true, enabled: false, invalid: true, siblings: [] }; }
  const list = doc && doc.hooks && Array.isArray(doc.hooks.PermissionRequest) ? doc.hooks.PermissionRequest : [];
  const enabled = list.some((g) => g && Array.isArray(g.hooks) && g.hooks.some(isCrewHook));
  return { client: 'codex', file, exists: true, enabled, siblings: [] };
}

function inspectJsonEventsFile(file, events, { flat = false } = {}) {
  const raw = files.readText(file);
  if (raw === null) return { file, exists: false, enabled: false, siblings: [] };
  let doc;
  try { doc = JSON.parse(raw); } catch { return { file, exists: true, enabled: false, invalid: true, siblings: [] }; }
  let matchedEvents = 0;
  const siblings = [];
  for (const ev of events) {
    const list = doc && doc.hooks && Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : [];
    let found = false;
    for (const item of list) {
      if (flat) {
        if (!item || typeof item.command !== 'string') continue;
        if (isCrewBridgeHook(item) || (ev === 'PermissionRequest' && isCrewHook(item))) found = true;
        else siblings.push(item.command);
      } else if (item && Array.isArray(item.hooks)) {
        for (const h of item.hooks) {
          if (!h || typeof h.command !== 'string') continue;
          if (isCrewBridgeHook(h) || (ev === 'PermissionRequest' && isCrewHook(h))) found = true;
          else siblings.push(h.command);
        }
      }
    }
    if (found) matchedEvents++;
  }
  return { file, exists: true, enabled: events.length > 0 && matchedEvents === events.length, siblings };
}

function inspectZedFile(file) {
  const raw = files.readText(file);
  if (raw === null) return { file, exists: false, enabled: false, siblings: [] };
  let doc;
  try { doc = JSON.parse(raw); } catch { return { file, exists: true, enabled: false, invalid: true, siblings: [] }; }
  const servers = doc && doc.agent_servers && typeof doc.agent_servers === 'object' ? doc.agent_servers : {};
  const enabled = Boolean(servers.mevvcrew && typeof servers.mevvcrew.command === 'string');
  const siblings = Object.keys(servers).filter((k) => k !== 'mevvcrew');
  return { file, exists: true, enabled, siblings };
}

function inspectOpenCode(ctx) {
  const spec = cliRegistry.getCliSpec('opencode');
  const primary = spec.bridge.configFile(ctx.home, ctx.env || {});
  const alt = path.join(path.dirname(path.dirname(primary)), 'plugin', 'mevvcrew.js');
  for (const file of [primary, alt]) {
    const raw = files.readText(file);
    if (raw !== null && raw.startsWith(agentHooks.PLUGIN_MARK)) {
      return { file, exists: true, enabled: true, siblings: [] };
    }
  }
  return { file: primary, exists: fs.existsSync(primary), enabled: false, siblings: [] };
}

function inspectClient(ctx, st, spec, installedBins) {
  const installed = installedBins.has(spec.id);
  const env = ctx.env || {};
  const b = spec.bridge;
  if (b.kind === 'claude-profiles') {
    const entries = claudeProfileFiles(ctx, st).map(inspectClaudeFile);
    return {
      client: spec.id,
      label: spec.label,
      installed,
      mode: 'hook',
      enabled: entries.some((e) => e.enabled),
      files: entries,
      file: entries[0] ? entries[0].file : b.configFile(ctx.home, env),
      siblings: entries.flatMap((e) => e.siblings || []),
    };
  }
  if (b.kind === 'codex') {
    const cx = inspectCodex(ctx);
    return {
      client: spec.id,
      label: spec.label,
      installed,
      mode: 'hook',
      enabled: cx.enabled,
      invalid: Boolean(cx.invalid),
      exists: cx.exists,
      file: cx.file,
      siblings: cx.siblings || [],
    };
  }
  if (b.kind === 'exec-gate') {
    return {
      client: spec.id,
      label: spec.label,
      installed,
      mode: 'exec-gate',
      enabled: true,
      exists: installed,
      file: 'remote-session (pre-exec Crew approval)',
      siblings: [],
    };
  }
  if (b.kind === 'opencode-plugin') {
    const oc = inspectOpenCode(ctx);
    return {
      client: spec.id,
      label: spec.label,
      installed,
      mode: 'plugin',
      enabled: oc.enabled,
      exists: oc.exists,
      file: oc.file,
      siblings: oc.siblings,
    };
  }
  if (b.kind === 'zed-agent-servers') {
    const file = b.configFile(ctx.home, env);
    const z = inspectZedFile(file);
    return {
      client: spec.id,
      label: spec.label,
      installed,
      mode: 'acp-bridge',
      enabled: z.enabled,
      invalid: Boolean(z.invalid),
      exists: z.exists,
      file,
      siblings: z.siblings,
    };
  }
  const file = b.configFile(ctx.home, env);
  const flat = b.kind === 'cursor-hooks' || b.kind === 'flat-hooks';
  const info = inspectJsonEventsFile(file, b.events, { flat });
  return {
    client: spec.id,
    label: spec.label,
    installed,
    mode: 'hook',
    enabled: info.enabled,
    invalid: Boolean(info.invalid),
    exists: info.exists,
    file,
    siblings: info.siblings,
  };
}

async function enableSingleClient(ctx, st, spec, { timeoutS, explicit, installedBins }) {
  const env = ctx.env || {};
  const b = spec.bridge;
  const configDir = b.configDir(ctx.home, env);
  const configFile = b.configFile(ctx.home, env);

  if (b.kind === 'claude-profiles') {
    const agent = agentNameForClient(st, 'claude');
    if (!agent) {
      ctx.err('crew permission-bridge: no connected agent found for Claude Code.');
      return { ok: false, skipped: false };
    }
    const targets = claudeProfileFiles(ctx, st);
    const existingTargets = explicit ? targets : targets.filter((f) => fs.existsSync(path.dirname(f)));
    if (!existingTargets.length) {
      ctx.out(`crew permission-bridge: skipped claude (no config directory found)`);
      return { ok: true, skipped: true };
    }
    const cmd = `${ctx.hookCmd(agent)} --client claude --bridge --timeout ${timeoutS}`;
    let ok = true;
    for (const file of existingTargets) {
      const res = enableClaudeFile(file, cmd, { timeoutS });
      if (!res.ok) {
        ctx.err(`crew permission-bridge: failed on ${file}: ${res.error}`);
        ok = false;
      } else {
        const keptNote = res.preserved.length ? ` (preserved ${res.preserved.length} existing hook(s))` : '';
        ctx.out(`crew permission-bridge: enabled claude PermissionRequest in ${file}${keptNote}`);
      }
    }
    return { ok, skipped: false };
  }

  if (b.kind === 'codex') {
    if (!explicit && !fs.existsSync(configDir)) {
      ctx.out('crew permission-bridge: skipped codex (config directory not found)');
      return { ok: true, skipped: true };
    }
    const codexSub = { ...ctx, opts: { ...(ctx.opts || {}), client: 'codex', timeout: String(timeoutS) } };
    const r = await agentHooks.enable(codexSub, 'codex');
    if (r.ok) {
      ctx.out('crew permission-bridge: enabled codex PermissionRequest');
      return { ok: true, skipped: false };
    }
    if (explicit) {
      ctx.err('crew permission-bridge: failed to enable codex PermissionRequest (ensure codex is connected).');
      return { ok: false, skipped: false };
    }
    ctx.out('crew permission-bridge: skipped codex (not connected)');
    return { ok: true, skipped: true };
  }

  if (b.kind === 'exec-gate') {
    if (!explicit && !installedBins.has(spec.id)) {
      ctx.out(`crew permission-bridge: skipped ${spec.id} (not installed)`);
      return { ok: true, skipped: true };
    }
    ctx.out(`crew permission-bridge: ${spec.id} uses automatic Crew pre-exec approval gate in remote daemon`);
    return { ok: true, skipped: false };
  }

  // Respect non-littering guarantee for `enable all`: skip if config dir does not exist on disk.
  if (!explicit && !fs.existsSync(configDir)) {
    return { ok: true, skipped: true };
  }

  const agent = agentNameForClient(st, spec.id);
  if (!agent) {
    if (explicit) {
      ctx.err(`crew permission-bridge: no connected agent found for ${spec.id}.`);
      return { ok: false, skipped: false };
    }
    return { ok: true, skipped: true };
  }

  if (b.kind === 'opencode-plugin') {
    const cmd = bridgeCommandFor(ctx, agent, 'opencode', timeoutS);
    const text = agentHooks.opencodePlugin(cmd, timeoutS);
    const r = agentHooks.writePlugin(configFile, text);
    if (r.error) {
      ctx.err(`crew permission-bridge: failed on ${configFile}: ${r.error}`);
      return { ok: false, skipped: false };
    }
    ctx.out(`crew permission-bridge: enabled opencode plugin in ${configFile}`);
    return { ok: true, skipped: false };
  }

  if (b.kind === 'zed-agent-servers') {
    let command = ctx.node || 'node';
    let args = [ctx.cli || path.join(__dirname, '..', 'cli.cjs'), 'mcp-bridge', agent];
    if (ctx.platform !== 'win32' && ctx.node && ctx.cli) {
      try {
        agentHooks.writeShim(ctx);
        command = agentHooks.shimFile(ctx);
        args = ['mcp-bridge', agent];
      } catch { /* fallback to node + cli */ }
    }
    const res = enableZedAgentServerFile(configFile, { command, args });
    if (!res.ok) {
      ctx.err(`crew permission-bridge: failed on ${configFile}: ${res.error}`);
      return { ok: false, skipped: false };
    }
    const keptNote = res.preserved.length ? ` (preserved ${res.preserved.length} existing agent_server(s))` : '';
    ctx.out(`crew permission-bridge: enabled zed agent_servers.mevvcrew in ${configFile}${keptNote}`);
    return { ok: true, skipped: false };
  }

  const cmd = bridgeCommandFor(ctx, agent, spec.id, timeoutS);
  const timeoutVal = b.timeoutUnit === 'ms' ? (timeoutS + 30) * 1000 : (timeoutS + 30);

  let res;
  if (b.kind === 'cursor-hooks') {
    res = enableCursorBridgeFile(configFile, { events: b.events, command: cmd, timeout: timeoutVal });
  } else if (b.kind === 'flat-hooks') {
    res = enableFlatBridgeFile(configFile, { events: b.events, command: cmd });
  } else {
    res = enableJsonGroupFile(configFile, {
      events: b.events,
      matcher: b.matcher,
      hookName: b.hookName,
      command: cmd,
      timeout: timeoutVal,
    });
  }
  if (!res.ok) {
    ctx.err(`crew permission-bridge: failed on ${configFile}: ${res.error}`);
    return { ok: false, skipped: false };
  }
  const keptNote = res.preserved.length ? ` (preserved ${res.preserved.length} existing hook(s))` : '';
  ctx.out(`crew permission-bridge: enabled ${spec.id} ${b.events.join('+')} in ${configFile}${keptNote}`);
  return { ok: true, skipped: false };
}

async function enableBridge(ctx, target = 'all') {
  const rawTarget = String(target || 'all').trim().toLowerCase();
  const isAll = rawTarget === 'all';
  const singleSpec = isAll ? null : cliRegistry.getCliSpec(rawTarget);
  if (!isAll && !singleSpec) {
    ctx.err(`usage: crew permission-bridge enable [all|${cliRegistry.listCliIds().join('|')}] | status`);
    return 2;
  }
  const st = stateLib.selectPano(ctx.home, (ctx.opts && ctx.opts.pano) || (ctx.env && ctx.env.CREW_PANO) || null);
  if (!st || !st.connected) {
    ctx.err('crew permission-bridge: not connected. Run `crew connect` first.');
    return 1;
  }
  const timeoutS = Number((ctx.opts && ctx.opts.timeout) || DEFAULT_TIMEOUT_S);
  const fullEnv = { ...(ctx.env || {}), PATH: workspaces.userPath(ctx) };
  const installedBins = new Set(cliRegistry.detectInstalledEngines({ env: fullEnv, platform: ctx.platform }));
  const specs = isAll ? cliRegistry.CLI_LIST : [singleSpec];
  let failures = 0;
  let enabledCount = 0;
  let skippedCount = 0;

  for (const spec of specs) {
    const r = await enableSingleClient(ctx, st, spec, { timeoutS, explicit: !isAll, installedBins });
    if (!r.ok) failures++;
    else if (r.skipped) skippedCount++;
    else enabledCount++;
  }

  if (isAll) {
    ctx.out(`crew permission-bridge: configured ${enabledCount} CLI(s), skipped ${skippedCount} uninstalled/unconfigured CLI(s).`);
  }
  return failures === 0 ? 0 : 1;
}

function statusBridge(ctx) {
  const st = stateLib.selectPano(ctx.home, (ctx.opts && ctx.opts.pano) || (ctx.env && ctx.env.CREW_PANO) || null);
  const fullEnv = { ...(ctx.env || {}), PATH: workspaces.userPath(ctx) };
  const installedBins = new Set(cliRegistry.detectInstalledEngines({ env: fullEnv, platform: ctx.platform }));
  const claude = claudeProfileFiles(ctx, st).map(inspectClaudeFile);
  const codex = inspectCodex(ctx);
  const clients = cliRegistry.CLI_LIST.map((spec) => inspectClient(ctx, st, spec, installedBins));
  const report = {
    claude,
    codex,
    clients,
    summary: {
      total: clients.length,
      installed: clients.filter((c) => c.installed).length,
      enabled: clients.filter((c) => c.enabled).length,
    },
  };
  if (ctx.opts && ctx.opts.json) {
    ctx.out(JSON.stringify(report, null, 2));
  } else {
    ctx.out(`crew permission-bridge status (${report.summary.enabled}/${report.summary.total} configured, ${report.summary.installed} installed):`);
    for (const c of clients) {
      const binTag = c.installed ? 'installed' : 'not-installed';
      if (c.client === 'claude' && Array.isArray(c.files)) {
        for (const f of c.files) {
          const stLabel = f.invalid ? 'invalid json' : (f.enabled ? 'enabled' : 'disabled');
          const sib = f.siblings.length ? ` (siblings: ${f.siblings.join(', ')})` : '';
          ctx.out(`  ${c.client.padEnd(12)} [${binTag.padEnd(13)}] ${stLabel.padEnd(12)} ${f.file}${sib}`);
        }
      } else {
        const stLabel = c.invalid ? 'invalid json' : (c.mode === 'exec-gate' ? 'exec-gate' : (c.enabled ? 'enabled' : 'disabled'));
        const sib = c.siblings && c.siblings.length ? ` (siblings: ${c.siblings.join(', ')})` : '';
        ctx.out(`  ${c.client.padEnd(12)} [${binTag.padEnd(13)}] ${stLabel.padEnd(12)} ${c.file}${sib}`);
      }
    }
  }
  return 0;
}

async function permissionBridgeCommand(ctx, sub, target) {
  if (sub === 'enable') return enableBridge(ctx, target || 'all');
  if (sub === 'status') return statusBridge(ctx);
  ctx.err(`usage: crew permission-bridge enable [all|${cliRegistry.listCliIds().join('|')}] | status`);
  return 2;
}

module.exports = {
  DEFAULT_TIMEOUT_S,
  HOOK_MARK,
  BRIDGE_FLAG,
  BRIDGE_NAME,
  claudeProfileFiles,
  enableClaudeFile,
  enableJsonGroupFile,
  enableCursorBridgeFile,
  enableFlatBridgeFile,
  enableZedAgentServerFile,
  inspectClaudeFile,
  inspectCodex,
  inspectJsonEventsFile,
  inspectZedFile,
  inspectOpenCode,
  enableBridge,
  statusBridge,
  permissionBridgeCommand,
};
