'use strict';
/* Universal AI Coding CLI & IDE Registry (Crew 1:1 Remote Control & Universal Permission Bridge).
 * Declarative source of truth for all 17 supported coding CLIs & IDEs:
 *   claude, antigravity, codex, gemini, cursor, devin, windsurf, zed,
 *   kimi, zai, crush, aider, opencode, qwen, grok, copilot, goose.
 *
 * Each entry declares:
 *   - id, label, bins, aliases
 *   - protocol: 'claude-stream' | 'acp' | 'codex-jsonl' | 'generic-cli' | 'acp-bridge'
 *   - acpArgs / acpBins (for ACP-capable CLIs)
 *   - buildArgs(prompt) (non-interactive args for GenericCliSession)
 *   - gateBeforeExec (true for CLIs like aider that need a Crew approval before spawning)
 *   - bridge: { kind, events, matcher?, responseFormat, configDir(home, env), configFile(home, env), timeoutUnit? } */
const path = require('node:path');
const { which: defaultWhich } = require('./detect.cjs');

const SENSITIVE_TOOL_MATCHER = 'run_command|write_file|edit_file|replace_file_content|multi_replace_file_content';
const BROAD_SENSITIVE_MATCHER = 'run_command|write_file|edit_file|replace_file_content|multi_replace_file_content|Bash|Edit|Write|MultiEdit|apply_patch';
const GEMINI_SENSITIVE_MATCHER = 'run_shell_command|write_file|replace|edit_file|run_command';

const SENSITIVE_TOOLS = new Set([
  'run_command',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'bash',
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'run_shell_command',
  'shell',
  'local_shell',
  'replace',
  'delete_file',
  'remove_file',
  'execute_command',
  'command_execution',
  'beforeShellExecution',
  'beforeshellexecution',
  'beforeMCPExecution',
  'beforemcpexecution',
  'pre_run_command',
  'pre_write_code',
]);

const ALWAYS_SENSITIVE_EVENTS = new Set([
  'beforeShellExecution',
  'beforeMCPExecution',
  'pre_run_command',
  'pre_write_code',
  'PermissionRequest',
  'permission_request',
]);

const BRIDGE_PERMISSION_EVENTS = new Set([
  'PermissionRequest',
  'permission_request',
  'PreToolUse',
  'pre_tool_use',
  'BeforeTool',
  'beforeShellExecution',
  'beforeMCPExecution',
  'pre_run_command',
  'pre_write_code',
]);

const xdgConfig = (home, env) => (env && env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(home, '.config'));

const CLI_LIST = [
  {
    id: 'claude',
    label: 'Claude Code',
    bins: ['claude'],
    aliases: ['claude-code', 'claude_code'],
    protocol: 'claude-stream',
    bridge: {
      kind: 'claude-profiles',
      events: ['PermissionRequest'],
      matcher: '*',
      responseFormat: 'claude',
      timeoutUnit: 's',
      configDir: (home) => path.join(home, '.claude'),
      configFile: (home) => path.join(home, '.claude', 'settings.json'),
    },
  },
  {
    id: 'antigravity',
    label: 'Antigravity (ACP)',
    bins: ['agy'],
    aliases: ['agy'],
    protocol: 'acp',
    acpArgs: ['acp'],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: SENSITIVE_TOOL_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home) => path.join(home, '.gemini', 'config'),
      configFile: (home) => path.join(home, '.gemini', 'config', 'hooks.json'),
    },
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    bins: ['gemini'],
    aliases: ['gemini-cli', 'gemini_cli'],
    protocol: 'acp',
    acpArgs: ['--acp'],
    bridge: {
      kind: 'json-hook-groups',
      events: ['BeforeTool'],
      matcher: GEMINI_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 'ms',
      configDir: (home) => path.join(home, '.gemini'),
      configFile: (home) => path.join(home, '.gemini', 'settings.json'),
    },
  },
  {
    id: 'codex',
    label: 'Codex',
    bins: ['codex'],
    aliases: ['codex-cli'],
    protocol: 'codex-jsonl',
    bridge: {
      kind: 'codex',
      events: ['PermissionRequest'],
      matcher: '*',
      responseFormat: 'claude',
      timeoutUnit: 's',
      configDir: (home, env) => (env && env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex')),
      configFile: (home, env) => path.join(env && env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex'), 'config.toml'),
    },
  },
  {
    id: 'cursor',
    label: 'Cursor',
    bins: ['cursor-agent', 'agent', 'cursor'],
    aliases: ['cursor-agent', 'cursor-cli'],
    protocol: 'acp',
    acpBins: ['cursor-agent', 'agent'],
    acpArgs: ['acp'],
    fallbackProtocol: 'generic-cli',
    buildArgs: (prompt) => ['-p', String(prompt || '')],
    bridge: {
      kind: 'cursor-hooks',
      events: ['beforeShellExecution', 'beforeMCPExecution'],
      responseFormat: 'cursor',
      timeoutUnit: 's',
      configDir: (home) => path.join(home, '.cursor'),
      configFile: (home) => path.join(home, '.cursor', 'hooks.json'),
    },
  },
  {
    id: 'devin',
    label: 'Devin',
    bins: ['devin'],
    aliases: ['devin-cli'],
    protocol: 'generic-cli',
    buildArgs: (prompt) => ['--prompt', String(prompt || '')],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: BROAD_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home, env) => path.join(xdgConfig(home, env), 'devin'),
      configFile: (home, env) => path.join(xdgConfig(home, env), 'devin', 'config.json'),
    },
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    bins: ['windsurf'],
    aliases: ['cascade'],
    protocol: 'generic-cli',
    buildArgs: (prompt) => ['--prompt', String(prompt || '')],
    bridge: {
      kind: 'flat-hooks',
      events: ['pre_run_command', 'pre_write_code'],
      responseFormat: 'windsurf-cascade',
      timeoutUnit: 's',
      configDir: (home) => path.join(home, '.codeium', 'windsurf'),
      configFile: (home) => path.join(home, '.codeium', 'windsurf', 'hooks.json'),
    },
  },
  {
    id: 'zed',
    label: 'Zed',
    bins: ['zed'],
    aliases: [],
    protocol: 'acp-bridge',
    buildArgs: (prompt) => [String(prompt || '')],
    bridge: {
      kind: 'zed-agent-servers',
      events: [],
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home, env) => path.join(xdgConfig(home, env), 'zed'),
      configFile: (home, env) => path.join(xdgConfig(home, env), 'zed', 'settings.json'),
    },
  },
  {
    id: 'kimi',
    label: 'Kimi',
    bins: ['kimi'],
    aliases: ['kimi-cli', 'kimi-code'],
    protocol: 'acp',
    acpArgs: ['acp'],
    fallbackProtocol: 'generic-cli',
    buildArgs: (prompt) => ['--print', '-c', String(prompt || '')],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: BROAD_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home) => path.join(home, '.kimi'),
      configFile: (home) => path.join(home, '.kimi', 'config.json'),
    },
  },
  {
    id: 'zai',
    label: 'Z.ai',
    bins: ['zai', 'z-ai', 'glm'],
    aliases: ['z-ai', 'z.ai', 'glm'],
    protocol: 'generic-cli',
    buildArgs: (prompt) => ['run', String(prompt || '')],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: BROAD_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home) => path.join(home, '.zai'),
      configFile: (home) => path.join(home, '.zai', 'hooks.json'),
    },
  },
  {
    id: 'crush',
    label: 'Crush',
    bins: ['crush'],
    aliases: [],
    protocol: 'generic-cli',
    buildArgs: (prompt) => ['run', String(prompt || '')],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: BROAD_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home, env) => path.join(xdgConfig(home, env), 'crush'),
      configFile: (home, env) => path.join(xdgConfig(home, env), 'crush', 'crush.json'),
    },
  },
  {
    id: 'aider',
    label: 'Aider',
    bins: ['aider'],
    aliases: [],
    protocol: 'generic-cli',
    gateBeforeExec: true,
    buildArgs: (prompt) => ['--message', String(prompt || ''), '--no-auto-commits', '--yes-always'],
    bridge: {
      kind: 'exec-gate',
      events: [],
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home) => home,
      configFile: (home) => path.join(home, '.aider.conf.yml'),
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    bins: ['opencode'],
    aliases: ['open-code', 'open_code'],
    protocol: 'generic-cli',
    jsonOutput: true,
    buildArgs: (prompt) => ['run', '--format', 'json', String(prompt || '')],
    acpArgs: ['acp'],
    bridge: {
      kind: 'opencode-plugin',
      events: ['PermissionRequest'],
      responseFormat: 'opencode',
      timeoutUnit: 's',
      configDir: (home, env) => path.join(xdgConfig(home, env), 'opencode'),
      configFile: (home, env) => path.join(xdgConfig(home, env), 'opencode', 'plugins', 'mevvcrew.js'),
    },
  },
  {
    id: 'qwen',
    label: 'Qwen',
    bins: ['qwen'],
    aliases: ['qwen-code', 'qwen_code'],
    protocol: 'generic-cli',
    buildArgs: (prompt) => ['-p', String(prompt || '')],
    acpArgs: ['--acp'],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PermissionRequest'],
      matcher: '*',
      responseFormat: 'claude',
      timeoutUnit: 'ms',
      configDir: (home, env) => (env && env.QWEN_HOME ? path.resolve(env.QWEN_HOME) : path.join(home, '.qwen')),
      configFile: (home, env) => path.join(env && env.QWEN_HOME ? path.resolve(env.QWEN_HOME) : path.join(home, '.qwen'), 'settings.json'),
    },
  },
  {
    id: 'grok',
    label: 'Grok',
    bins: ['grok'],
    aliases: ['grok-cli', 'grok-build'],
    protocol: 'acp',
    acpArgs: ['--no-auto-update', 'agent', 'stdio'],
    fallbackProtocol: 'generic-cli',
    buildArgs: (prompt) => ['-p', String(prompt || '')],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: BROAD_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home, env) => (env && env.GROK_HOME ? path.resolve(env.GROK_HOME) : path.join(home, '.grok')),
      configFile: (home, env) => path.join(env && env.GROK_HOME ? path.resolve(env.GROK_HOME) : path.join(home, '.grok'), 'hooks', 'mevvcrew-mirror.json'),
    },
  },
  {
    id: 'copilot',
    label: 'Copilot',
    bins: ['copilot'],
    aliases: ['github-copilot', 'gh-copilot'],
    protocol: 'generic-cli',
    buildArgs: (prompt) => ['-p', String(prompt || '')],
    acpArgs: ['--acp'],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: BROAD_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home) => path.join(home, '.copilot'),
      configFile: (home) => path.join(home, '.copilot', 'hooks.json'),
    },
  },
  {
    id: 'goose',
    label: 'Goose',
    bins: ['goose'],
    aliases: [],
    protocol: 'generic-cli',
    buildArgs: (prompt) => ['run', '--text', String(prompt || '')],
    acpArgs: ['acp'],
    bridge: {
      kind: 'json-hook-groups',
      events: ['PreToolUse'],
      matcher: BROAD_SENSITIVE_MATCHER,
      hookName: 'mevvcrew-bridge',
      responseFormat: 'decision-reason',
      timeoutUnit: 's',
      configDir: (home, env) => path.join(xdgConfig(home, env), 'goose'),
      configFile: (home, env) => path.join(xdgConfig(home, env), 'goose', 'hooks.json'),
    },
  },
];

const CLI_REGISTRY = Object.create(null);
const ENGINE_ALIASES = Object.create(null);

for (const spec of CLI_LIST) {
  spec.bin = spec.bins[0];
  CLI_REGISTRY[spec.id] = spec;
  ENGINE_ALIASES[spec.id] = spec.id;
  for (const alias of spec.aliases || []) {
    ENGINE_ALIASES[String(alias).toLowerCase()] = spec.id;
  }
}

function normalizeCliId(id) {
  const key = String(id || '').trim().toLowerCase();
  if (!key) return null;
  return ENGINE_ALIASES[key] || null;
}

function getCliSpec(id) {
  const canonical = normalizeCliId(id);
  return canonical ? CLI_REGISTRY[canonical] : null;
}

function listCliIds() {
  return CLI_LIST.map((s) => s.id);
}

/** resolveCliBin(idOrSpec, { env, platform, which, resolveBin }) -> { bin, path } | null */
function resolveCliBin(idOrSpec, { env = process.env, platform = process.platform, which = defaultWhich, resolveBin = null } = {}) {
  const spec = typeof idOrSpec === 'string' ? getCliSpec(idOrSpec) : idOrSpec;
  if (!spec) return null;
  const bins = Array.isArray(spec.bins) && spec.bins.length ? spec.bins : [spec.bin].filter(Boolean);
  if (typeof resolveBin === 'function') {
    for (const bin of bins) {
      const resolved = resolveBin(spec.id, bin);
      if (resolved) return { bin, path: resolved };
    }
  }
  for (const bin of bins) {
    const found = which(bin, { env, platform });
    if (found) return { bin, path: found };
  }
  return null;
}

/** protocolFor(idOrSpec, binPathOrName) -> effective runtime protocol for RemoteSessionManager. */
function protocolFor(idOrSpec, binPathOrName = '') {
  const spec = typeof idOrSpec === 'string' ? getCliSpec(idOrSpec) : idOrSpec;
  if (!spec) return null;
  if (spec.protocol === 'acp' && Array.isArray(spec.acpBins) && spec.acpBins.length && binPathOrName) {
    const base = path.basename(String(binPathOrName)).replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    if (!spec.acpBins.includes(base)) return spec.fallbackProtocol || 'generic-cli';
  }
  return spec.protocol;
}

/** detectInstalledEngines({ env, platform, which }) -> canonical CLI IDs available on PATH. */
function detectInstalledEngines({ env = process.env, platform = process.platform, which = defaultWhich } = {}) {
  const found = [];
  for (const spec of CLI_LIST) {
    if (resolveCliBin(spec, { env, platform, which })) found.push(spec.id);
  }
  return found;
}

function formatEngineLabel(id) {
  const spec = getCliSpec(id);
  if (spec) return spec.label;
  const raw = String(id || '').trim();
  return raw || 'IDE';
}

function isSensitiveTool(toolName, eventName = '') {
  if (ALWAYS_SENSITIVE_EVENTS.has(String(eventName || ''))) return true;
  const raw = String(toolName || '').trim();
  if (!raw) return false;
  if (SENSITIVE_TOOLS.has(raw) || SENSITIVE_TOOLS.has(raw.toLowerCase())) return true;
  // MCP write/exec tools or shell-like names
  return /^(?:run_|write_|edit_|delete_|remove_|replace_|exec|shell|bash|mcp__)/i.test(raw);
}

module.exports = {
  CLI_REGISTRY,
  CLI_LIST,
  ENGINE_ALIASES,
  SENSITIVE_TOOL_MATCHER,
  BROAD_SENSITIVE_MATCHER,
  GEMINI_SENSITIVE_MATCHER,
  SENSITIVE_TOOLS,
  ALWAYS_SENSITIVE_EVENTS,
  BRIDGE_PERMISSION_EVENTS,
  normalizeCliId,
  getCliSpec,
  listCliIds,
  resolveCliBin,
  protocolFor,
  detectInstalledEngines,
  formatEngineLabel,
  isSensitiveTool,
};
