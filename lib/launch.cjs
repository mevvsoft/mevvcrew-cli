'use strict';
/* crew launch (roadmap ADE-08, on AGT-08's compatibility list): the agent CLIs Crew knows, found on this computer and
 * started the same way: in the current folder (or --cwd), with the person's own terminal, and CREW_CLIENT=<id> in
 * the environment so Crew's hooks and wrappers know which client runs. A CLI with a Crew adapter is wired by
 * `crew connect`; one that speaks MCP gets `crew mcp-bridge <agent>` as a stdio server; one without MCP runs in the
 * terminal as it is. Nothing here installs anything or sends anything to Crew.
 * `tested` names only what was run on a real install: the version and the date; everything else is from the CLI's
 * own documentation and says so (claim only what is tested). */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { which } = require('./detect.cjs');

// connect: 'adapter' (crew connect writes its MCP entry), 'bridge' (add crew mcp-bridge as a stdio MCP server),
// 'none' (no MCP client: it runs in the terminal). tested: {version, checks: [[what, day]]} measured on a real install:
// launch = `crew launch <id> -- --version` on a real install, mcp = AGT-08's MCP test, plugin = ADE-05's plugin load.
const LAUNCH = ['launch', '20.11.2026'];
const T = (version, ...checks) => ({ version, checks: [LAUNCH, ...checks] });
const CATALOG = [
  { id: 'claude', name: 'Claude Code', bins: ['claude'], connect: 'adapter', tested: T('2.1.328', ['mcp', '19.11.2026']) },
  { id: 'codex', name: 'Codex CLI', bins: ['codex'], connect: 'adapter', tested: T('0.155.1', ['mcp', '19.11.2026']) },
  { id: 'gemini', name: 'Gemini CLI', bins: ['gemini'], connect: 'adapter' },
  // Verified 23.11.2026: crew connect's entry read by agy (task list, get, note) and `crew launch --acp`
  // with the permission answered from the phone. The Antigravity app reads the same mcp_config.json.
  { id: 'antigravity', name: 'Antigravity CLI', bins: ['agy'], connect: 'adapter', tested: { version: '1.5.15', checks: [['launch', '23.11.2026'], ['mcp', '23.11.2026'], ['acp', '23.11.2026']] } },
  { id: 'kimi', name: 'Kimi Code', bins: ['kimi'], connect: 'adapter' },
  // crew connect gives OpenCode its own agent and Crew server (adapters/opencode.cjs), so its questions carry its name.
  { id: 'opencode', name: 'OpenCode', bins: ['opencode'], connect: 'adapter', tested: T('1.19.3', ['plugin', '20.11.2026']) },
  { id: 'qwen', name: 'Qwen Code', bins: ['qwen'], connect: 'bridge', tested: T('0.13.0') },
  { id: 'crush', name: 'Crush', bins: ['crush'], connect: 'bridge', tested: T('0.88.0') },
  { id: 'aider', name: 'Aider', bins: ['aider'], connect: 'none', tested: T('0.86.2') },
  { id: 'vibe', name: 'Mistral Vibe', bins: ['vibe'], connect: 'bridge' },
  // cursor-agent reads the editor's ~/.cursor/mcp.json, which crew connect writes (adapters/cursor.cjs).
  { id: 'cursor', name: 'Cursor CLI', bins: ['cursor-agent'], connect: 'adapter', tested: { version: '2026.11.22', checks: [['launch', '23.11.2026'], ['mcp', '23.11.2026'], ['acp', '23.11.2026']] } },
  // The IDEs whose MCP file crew connect writes (AGT-08). `crew launch <id>` opens the editor in the folder.
  // 23.11.2026: GitHub Copilot agent mode (free plan) listed, read and noted on a Crew task through crew connect's entry.
  { id: 'vscode', name: 'VS Code (GitHub Copilot)', bins: ['code'], connect: 'adapter', ide: true, tested: { version: '1.147.0', checks: [['mcp', '23.11.2026']] } },
  // 23.11.2026: Devin Local listed, read and noted on a Crew task through the entry the pulse wrote after one click.
  { id: 'windsurf', name: 'Devin Desktop (Windsurf)', bins: ['windsurf', 'devin'], connect: 'adapter', ide: true, tested: { version: '3.14.30833', checks: [['mcp', '23.11.2026']] } },
  // 23.11.2026: Codex as Zed's external agent used Zed's context server (author macbook-pro-zed): list, read, note.
  { id: 'zed', name: 'Zed', bins: ['zed'], connect: 'adapter', ide: true, tested: { version: '1.29.3', checks: [['mcp', '23.11.2026']] } },
  { id: 'copilot', name: 'GitHub Copilot CLI', bins: ['copilot'], connect: 'bridge' },
  { id: 'goose', name: 'Goose', bins: ['goose'], connect: 'bridge' },
  { id: 'amp', name: 'Amp', bins: ['amp'], connect: 'bridge' },
  { id: 'droid', name: 'Factory Droid', bins: ['droid'], connect: 'bridge' },
  { id: 'cline', name: 'Cline CLI', bins: ['cline'], connect: 'bridge' },
  { id: 'continue', name: 'Continue CLI', bins: ['cn'], connect: 'bridge' },
  { id: 'amazonq', name: 'Amazon Q Developer CLI', bins: ['q'], connect: 'bridge' },
  { id: 'kiro', name: 'Kiro CLI', bins: ['kiro-cli'], connect: 'bridge' },
  { id: 'auggie', name: 'Augment Auggie', bins: ['auggie'], connect: 'bridge' },
  // 23.11.2026 (AGT-08): list, read and note with a local qwen3.5 4B; before the kind alias it needed a tool filter.
  { id: 'openhands', name: 'OpenHands CLI', bins: ['openhands'], connect: 'bridge', tested: { version: '1.16.0', checks: [['mcp', '23.11.2026']] } },
  // 23.11.2026 (AGT-08): list, read and note with a local qwen3.5 4B and tools.include limited to three tools.
  { id: 'hermes', name: 'Hermes Agent', bins: ['hermes'], connect: 'bridge', tested: { version: '0.23.3', checks: [['mcp', '23.11.2026']] } },
  { id: 'kilo', name: 'Kilo Code CLI', bins: ['kilocode', 'kilo'], connect: 'bridge' },
  { id: 'iflow', name: 'iFlow CLI', bins: ['iflow'], connect: 'bridge' },
  { id: 'forge', name: 'Forge', bins: ['forge'], connect: 'bridge' },
  // Grok Build, xAI's official CLI (npm @xai-official/grok, docs.x.ai/build/overview): crew connect writes
  // ~/.grok/config.toml (adapters/grok.cjs); `crew launch grok` starts it over ACP once `crew permission on`.
  // Verified 23.11.2026: grok listed, read and noted tasks through that entry
  // (grok -p). Over ACP it asked nothing until crew's ask rule (lib/grok-policy.cjs) was in config.toml, because it
  // follows ~/.claude/settings.json; with the rule a shell command reached the phone and ran after the approval.
  { id: 'grok', name: 'Grok Build', bins: ['grok'], connect: 'adapter', tested: { version: '1.0.92', checks: [['launch', '23.11.2026'], ['mcp', '23.11.2026'], ['acp', '23.11.2026']] } },
  { id: 'plandex', name: 'Plandex', bins: ['plandex', 'pdx'], connect: 'none' },
  { id: 'codebuff', name: 'Codebuff', bins: ['codebuff'], connect: 'none' },
  { id: 'jules', name: 'Jules CLI', bins: ['jules'], connect: 'none' },
  { id: 'llm', name: 'LLM', bins: ['llm'], connect: 'none' },
  { id: 'aichat', name: 'AIChat', bins: ['aichat'], connect: 'none' },
  { id: 'mods', name: 'Mods', bins: ['mods'], connect: 'none' },
  { id: 'sgpt', name: 'Shell GPT', bins: ['sgpt'], connect: 'none' },
  { id: 'ollama', name: 'Ollama', bins: ['ollama'], connect: 'none' },
];
const ID_RE = /^[a-z][a-z0-9-]{1,15}$/;

/** catalog(reg) -> the built-in list plus declarative adapters.json entries (their bin; connect 'adapter'). */
function catalog(reg) {
  const out = CATALOG.map((c) => ({ ...c }));
  for (const a of (reg && reg.all) || []) {
    if (a.declarative && !out.some((c) => c.id === a.id)) out.push({ id: a.id, name: a.id, bins: a.bins, connect: 'adapter', own: true });
  }
  return out;
}

const binOf = (entry, ctx) => entry.bins.map((b) => which(b, { env: ctx.env, platform: ctx.platform })).find(Boolean) || null;

function versionOf(file, ctx) {
  const r = spawnSync(file, ['--version'], { env: ctx.env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const line = String(r.stdout || r.stderr || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const m = /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/.exec(line);
  return m ? m[0] : null;
}

/** list(ctx, reg, {versions}) -> rows: {id, name, bin, path, version?, connect, tested}. */
function list(ctx, reg, { versions = false } = {}) {
  return catalog(reg).map((c) => {
    const p = binOf(c, ctx);
    return { id: c.id, name: c.name, bins: c.bins, path: p, version: p && versions ? versionOf(p, ctx) : null, connect: c.connect, tested: c.tested || null, own: !!c.own };
  });
}

function printList(ctx, rows) {
  const { m, out } = ctx;
  const found = rows.filter((r) => r.path);
  out(m('launch_found', { n: found.length, total: rows.length }));
  for (const r of rows) {
    const where = r.path ? (r.version ? `${r.path} (${r.version})` : r.path) : m('launch_missing');
    const tested = r.tested ? m('launch_tested', { version: r.tested.version, what: r.tested.checks.map(([w, d]) => `${m('launch_check_' + w)} ${d}`).join(', ') }) : m('launch_untested');
    out(`${r.path ? '●' : '○'} ${r.id.padEnd(12)} ${r.name} · ${m('launch_connect_' + r.connect)} · ${tested}`);
    out(`    ${r.bins.join(', ')} → ${where}`);
  }
}

/** command(ctx, reg, pos, opts, rest) -> exit code. rest: the arguments after "--", passed to the CLI as they are. */
async function command(ctx, reg, pos, opts, rest0 = []) {
  let rest = [...rest0];
  const { m, out } = ctx;
  const id = pos[1];
  if (!id || opts.list) { printList(ctx, list(ctx, reg, { versions: !!opts.versions })); return 0; }
  if (!ID_RE.test(String(id))) { out(m('launch_usage')); return 2; }
  const entry = catalog(reg).find((c) => c.id === id);
  if (!entry) { out(m('launch_unknown', { id })); return 2; }
  const file = binOf(entry, ctx);
  if (!file) { out(m('launch_not_found', { name: entry.name, bins: entry.bins.join(', ') })); return 1; }
  const cwd = opts.cwd ? path.resolve(String(opts.cwd)) : process.cwd();
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) { out(m('launch_bad_cwd', { dir: cwd })); return 2; }
  // Grok Build: the safe permission policy is in place before it starts (lib/grok-policy.cjs), so ~/.claude's auto
  // mode and allow rules never decide for a session Crew starts.
  if (entry.id === 'grok') ensureGrokPolicy(ctx);
  const env = { ...ctx.env, CREW_CLIENT: entry.id };
  if (opts.project) env.CREW_PROJECT = String(opts.project);
  // Claude Code: a session Crew starts runs in the profile crew connect wired (never the default
  // ~/.claude by accident) and in permission mode default, so the profile's own auto mode does not decide and the
  // question goes to Crew (its PermissionRequest hook, behind the project-folder gate). An explicit mode stays.
  if (entry.id === 'claude' && !opts.headless) {
    const st = require('./state.cjs').load(ctx.home);
    const rec = st && (st.writes || []).find((w) => w.kind === 'claude-mcp' && !w.binding);
    if (rec && rec.dir && !env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = rec.dir;
    if (!rest.some((a) => /^--permission-mode(=|$)|^--dangerously-skip-permissions$/.test(String(a)))) rest = ['--permission-mode', 'default', ...rest];
  }
  // --provider: the CLI on another model provider (lib/providers.cjs); the key only in the child's environment.
  if (opts.provider) {
    const pv = await require('./providers.cjs').launchEnv(ctx, entry.id, String(opts.provider), opts.model ? String(opts.model) : undefined);
    if (pv.error) { out(pv.error); return 2; }
    Object.assign(env, pv.env);
    for (const k of pv.unset || []) delete env[k];
    rest = [...pv.args, ...rest];
    out(m('provider_launch', { name: entry.name, provider: require('./providers.cjs').PROVIDERS[String(opts.provider)].name }));
    if (pv.note) out(m('provider_note_' + pv.note, { name: entry.name }));
  }
  // Headless and steerable (lib/headless.cjs): "Bu bilgisayarda aç" while nobody is at the keyboard.
  if (opts.headless) return require('./headless.cjs').run(ctx, { entry, file, cwd, env, slug: opts.project ? require('./project-match.cjs').slugOf(String(opts.project)) || null : null });
  // ADE-05: --acp, or `crew permission on --client <id>` chose ACP: crew is the CLI's ACP client (lib/acp.cjs).
  const hooks = require('./agent-hooks.cjs');
  const chosen = opts['no-acp'] ? null : hooks.acpFor(ctx, entry.id);
  if (opts.acp || chosen) return launchAcp(ctx, entry, file, rest, cwd, env, chosen);
  return new Promise((resolve) => {
    const child = (ctx.spawn || spawn)(file, rest, { cwd, env, stdio: 'inherit', windowsHide: true });
    child.on('error', () => { out(m('launch_failed', { name: entry.name })); resolve(1); });
    child.on('close', (code) => resolve(code === null ? 1 : code));
  });
}

function ensureGrokPolicy(ctx) {
  const { m, out } = ctx;
  const policy = require('./grok-policy.cjs');
  if (policy.isOff(ctx) || policy.present(ctx)) return;
  const r = policy.write(ctx);
  if (r.conflict) { out(m('grok_policy_conflict', { file: r.conflict })); return; }
  if (!r.record) return;
  const stateLib = require('./state.cjs');
  const st = stateLib.load(ctx.home);
  if (st && st.connected) { st.writes = [...(st.writes || []).filter((w) => !(w.kind === 'block' && w.name === policy.BLOCK)), r.record]; stateLib.save(ctx.home, st); }
  out(m('grok_policy_on', { file: r.record.file }));
}

// The CLI as an ACP agent, crew as its terminal; the permission question goes to Crew first when this computer is
// connected (the agent's token from the keychain, only in this process), else it is asked here.
async function launchAcp(ctx, entry, file, rest, cwd, env, chosen) {
  const { m, out } = ctx;
  const spec = require('./permission-clients.cjs').get(entry.id);
  if (!spec || !Array.isArray(spec.acp)) { out(m('launch_no_acp', { name: entry.name })); return 2; }
  // Mistral Vibe's ACP agent is its own binary (vibe-acp) next to vibe.
  if (spec.acpBin) {
    file = spec.acpBin.map((b) => which(b, { env: ctx.env, platform: ctx.platform })).find(Boolean) || null;
    if (!file) { out(m('launch_not_found', { name: entry.name, bins: spec.acpBin.join(', ') })); return 1; }
  }
  const stateLib = require('./state.cjs');
  const { request, normalizeUrl } = require('./http.cjs');
  const st = stateLib.load(ctx.home);
  let api = null;
  let mcpServers = [];
  if (st && st.connected) {
    const agent = chosen ? { name: chosen.agent } : require('./agent-hooks.cjs').agentFor(st, entry.id, ctx.opts.agent);
    const token = agent ? await ctx.keychain.get(agent.name).catch(() => null) : null;
    if (token) {
      const base = normalizeUrl(st.url);
      api = (method, p, json) => request(base, method, p, { json, token }).catch(() => null);
      // The agent's own Crew tools in the ACP session too (the bridge reads the token from the keychain itself).
      if (ctx.bridgeEntry && !ctx.opts['no-mcp']) {
        const b = ctx.bridgeEntry(agent.name);
        mcpServers = [{ name: 'mevvcrew', command: b.command, args: b.args, env: [] }];
      }
    }
  }
  // The project-folder gate (lib/folder-gate.cjs): from a folder of no Crew project the question is asked here only.
  if (api && st && !require('./folder-gate.cjs').gate({ home: ctx.home, url: normalizeUrl(st.url), cwd, env }).open) { api = null; out(m('launch_acp_unmatched')); }
  else if (!api) out(m('launch_acp_local'));
  const timeoutS = Math.max(5, Math.min(300, Number(ctx.opts.timeout) || (chosen && chosen.timeoutS) || 90));
  return require('./acp.cjs').run(ctx, { client: entry.id, name: entry.name, bin: file, args: [...spec.acp, ...rest], cwd, env, api, timeoutS,
    pollMs: Number(ctx.env.CREW_POLL_MS) || 2000, spawn: ctx.spawn, version: require('../package.json').version,
    input: ctx.stdin, output: ctx.stdout, prompt: ctx.opts.prompt ? String(ctx.opts.prompt) : undefined, mcpServers, authPrefer: spec.acpAuth });
}

module.exports = { CATALOG, catalog, list, command, versionOf };
