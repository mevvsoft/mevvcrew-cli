#!/usr/bin/env node
'use strict';
/* crew (mevvcrew): local-first CLI, MCP bridge & privacy daemon for mevvCrew. Node >= 22, zero dependencies.
 *   crew init | connect [--server https://crew.mevvsoft.com] [--tools claude,codex,…] [--claude-config-dir DIR] [--no-open] [--no-pulse]
 *   crew disconnect | crew status | crew doctor
 *   crew update               newest version from Crew (signed link, sha256 checked)
 *   crew mcp-headers <agent>   header JSON for an MCP client's helper (refuses a terminal)
 *   crew mcp-bridge <agent>    stdio <-> HTTP MCP bridge
 *   crew pulse once            one machine heartbeat (the pulse service runs this)
 *   crew herdr on | off | status   the pulse also reports herdr agent panes (pane, kind, state), off by default
 *   crew usage on | off | status   the pulse also reports usage windows per CLI account (ADE-01), off by default
 *   crew permission list | audit | on | off | status --client <cli>   tool permissions to the phone, metadata only (ADE-05):
 *                              a native hook (Claude Code, Qwen Code, Codex), a plugin (OpenCode) or ACP (crew launch)
 *   crew provider list | key <id> | forget <id>   model provider keys in the keychain (Z.ai, DeepSeek, Kimi, Qwen, ...)
 *   crew skill list | install <name>[@version] | remove <name> | update [<name>] | sync   skill packs of the Pano
 *   crew connector list | add <id> | remove <id>   MCP connectors the Pano enabled
 *   crew order list | set | off | test   the agent fallback order (Ajan sırası): at a limit go on with the next CLI
 *   any other command          the mevvCrew task CLI (whoami, task, send, inbox, lease, …)
 * Exit codes: 0 ok, 1 refused or denied, 2 error or usage. A token is never printed, put into argv or written to a file. */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const lib = require('./lib/connect.cjs');
const stateLib = require('./lib/state.cjs');
const { normalizeUrl, DEFAULT_URL } = require('./lib/http.cjs');
const { refuseTerminal, bridge } = require('./lib/mcp.cjs');
const { ACCOUNT_RE } = require('./lib/keychain.cjs');

const BOOLEAN = new Set(['no-open', 'no-pulse', 'help', 'version', 'finish', 'auto-run', 'headless', 'dry-run', 'list', 'versions', 'acp', 'no-acp', 'suggested', 'no-mcp', 'default', 'json', 'cleanup', 'force', 'upload', 'post', 'no-ws', 'fallback', 'all', 'no-repo', 'allow-dirty', 'require-cross-model', 'bridge', 'include-command']);
const OPTIONAL_VALUE = new Set(['link']);
const USAGE = `usage: crew init | connect [--server URL] [--add ID,..|--tools claude,codex,gemini,antigravity,kimi,grok,opencode,cursor,vscode,windsurf,zed,n8n,generic] [--pair CODE] [--n8n-url URL] [--claude-config-dir DIR] [--default] [--no-open] [--no-pulse]
                  (no flags: every CLI and IDE found here plus what is connected; --add keeps what is connected and adds these;
                   --pair: one-time pairing code from /connect, no browser approval; connects N Panos on one device)
       crew doctor | crew update [--auto on|off] | crew disconnect [--pano ID] | crew status [--pano ID] | crew panos | crew adapters check | crew mcp-headers <agent> | crew mcp-bridge <agent> | crew pulse once
       crew daemon run | start | stop | status | install | uninstall   (persistent sub-second remote control daemon, com.mevvsoft.crew.daemon)
       crew permission-bridge enable [all|<client>] | status   (universal Crew permission bridge across all 17 CLIs/IDEs)
       crew browser-mcp [install [all|antigravity|claude|cursor|codex|windsurf|zed|crush] | status | --help]   (Crew-gated Playwright/Chrome browser MCP server)
       crew approval wait <id> [--timeout 600]   (wait via sub-second long-poll for an approval/Decision Card; prints JSON, exit 0/2/3)
       crew runner once | install | uninstall | status   (headless task runner, ~/.config/mevvcrew/runner.json)
       crew mirror on | off | status [--all | --client antigravity|claude|codex|cursor|windsurf|grok]   (live conversation mirror for Crew projects)
       crew mirror log --project <slug> --role user|assistant --text "..." [--client vscode|zed|other]   (manual/scriptable turn log)
       crew mirror check [folder]   (which Crew project a session there lands in; a folder of no project sends nothing)
       crew project create "<title>" [--slug <slug>] [--repo <url>] [--desc <text>] [--link [folder]] [--no-repo]
       crew project link <slug> [folder] | unlink [folder] | open <slug> [--agent id] [--headless] | list
                  (create a Crew project, link a folder with .crew/project, or open an agent there)
       crew actions allow | deny | status   (may Crew open project folders and start known agents here)
       crew permission list | audit | on | off | status --client <cli> [--timeout s]   (the session's tool permission goes to the phone, metadata only; audit: does each connected agent really ask)
       crew launch [--list] [--versions] | crew launch <cli> [--cwd DIR] [--project SLUG] [--acp|--headless] [--prompt TEXT] [--provider ID [--model NAME]] [-- args]
                  (the agent CLIs Crew knows, started the same way; --acp: crew is the CLI's ACP client and sends its permission questions to the phone)
       crew provider list | key <id> | forget <id>   (model providers: zai, zai-coding, deepseek, moonshot, kimi-code, qwen, qwen-coding, minimax, openrouter, mistral, gemini, xai)
       crew herdr on | off | status   (the pulse reports herdr agent panes as sessions)
       crew usage on | off | status   (the pulse reports each CLI account's usage windows, numbers only)
       crew continue --from claude|codex|gemini|opencode[:<session>] --to claude|codex|gemini|opencode [--cwd DIR] [--headless] [--dry-run]
       crew order list | set <cli[:account][@pct]>... [--mode ask|auto] | set --suggested | off | test [--text OUTPUT]
                  (Ajan sırası: at a usage limit the runner goes on with the next CLI, or asks on the phone)
       crew e2e on | pair | rotate | status | off   (end-to-end keys and pairing for phone and browser viewers)
       crew accounts | crew switch --client claude|codex --session <id> --to <account> [--dry-run]
       crew history [--search TEXT] [--client claude|codex|gemini|opencode] [--limit N]
       crew skill list | install <name>[@version] [--client claude-code,codex] | remove <name> | update [<name>] | sync
       crew connector list | add <id> [--client claude-code,codex] | remove <id>
       crew codemap scan [dir] [--json] [--max-depth N] [--max-files N]
       crew qa <url> [--checks list] [--headless] [--browser BIN] [--screenshot-dir DIR] [--pr REF] [--task ID] [--project SLUG] [--upload] [--post] [--json]
       crew tunnel open --project <slug> --port <n> [--story <id>] [--ttl <min>] [--no-ws] | list [--project <slug>] | revoke <id>
       crew ship worktree <storyId> [--repo DIR] [--workdir DIR] [--branch NAME] [--base REF] [--cleanup] [--force] | concurrency [--ram-mb N] [--max N]
       crew ship run [--spec ID] [--project ID] [--story ID] [--repo DIR] [--workdir DIR] [--base REF] [--max N] [--cmd CMD] [--dry-run] [--json]
       crew ship gates <storyId> [--repo DIR] [--workdir DIR] [--cmd CMD] [--kind KIND] [--dry-run] [--json]
       crew ship merge [--project ID] [--story ID] [--branch NAME] [--repo DIR] [--workdir DIR] [--base REF] [--dry-run] [--json]
       crew ship daemon [--spec ID] [--project ID] [--repo DIR] [--base REF] [--interval-ms N] [--max-cycles N] [--dry-run]
       crew ship checkup [--repo DIR] [--base REF] [--coder claude] [--reviewer codex] [--allow-dirty] [--require-cross-model] [--json]
       crew ship review --base <ref> [--repo DIR] [--coder claude] [--reviewer codex] [--dry-run] [--json]
       crew ship autopilot --spec <id> [--repo DIR] [--base REF] [--coder claude] [--reviewer codex] [--max-retries 3] [--qa-url URL] [--changelog FILE] [--dry-run] [--json]
       crew <task command> (whoami, task, resume, send, inbox, ack, approval, decisions, lease, run)`;

function parse(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (BOOLEAN.has(k)) opts[k] = true;
      else if (OPTIONAL_VALUE.has(k)) {
        if (eq > 0) opts[k] = a.slice(eq + 1) || true;
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opts[k] = argv[++i];
        else opts[k] = true;
      } else if (eq > 0) opts[k] = a.slice(eq + 1);
      else if (i + 1 < argv.length) opts[k] = argv[++i];
      else throw new Error(`--${k} needs a value`);
    } else pos.push(a);
  }
  return { pos, opts };
}

// The task CLI: vendor/ in the published package, the repo's bin/crew in a checkout. The token of the first
// connected agent travels to it in CREW_TOKEN (its environment only), the server URL in CREW_URL.
function extractPanoFlag(argv, env) {
  let pano = env.CREW_PANO || null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pano' && i + 1 < argv.length) { pano = argv[++i]; continue; }
    if (a.startsWith('--pano=')) { pano = a.slice(7); continue; }
    rest.push(a);
  }
  return { pano, rest };
}

async function legacy(argv) {
  const candidates = [path.join(__dirname, 'vendor', 'bin', 'crew'), path.join(__dirname, '..', '..', 'bin', 'crew')];
  const script = candidates.find((p) => fs.existsSync(p));
  if (!script) { process.stderr.write(USAGE + '\n'); return 2; }
  const env = { ...process.env };
  const { pano, rest } = extractPanoFlag(argv, env);
  const st = stateLib.selectPano(require('node:os').homedir(), pano);
  if (st && st.connected) {
    if (!env.CREW_URL) env.CREW_URL = st.url;
    const agent = env.CREW_AGENT || ((st.agents || []).find((a) => a.tool !== lib.PULSE) || {}).name;
    if (agent && !env.CREW_TOKEN && !env.MEVVCREW_TOKEN) {
      const t = await lib.createContext().keychain.get(agent).catch(() => null);
      if (t) env.CREW_TOKEN = t;
    }
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...rest], { stdio: 'inherit', env, windowsHide: true });
    child.on('close', (code) => resolve(code === null ? 2 : code));
  });
}

const OWN = new Set(['init', 'connect', 'doctor', 'update', 'disconnect', 'status', 'panos', 'adapters', 'mirror', 'session-hook', 'pulse', 'runner', 'daemon', 'permission-bridge', 'browser-mcp', 'approval', 'mcp-headers', 'mcp-token', 'mcp-bridge', 'help', 'skill', 'connector', 'herdr', 'usage', 'usage-statusline', 'usage-hook', 'usage-fetch', 'continue', 'order', 'e2e', 'accounts', 'switch', 'history', 'permission', 'launch', 'provider', 'project', 'actions', 'codemap', 'qa', 'tunnel', 'ship']);

async function main(argv) {
  // Task commands keep their own flags (--json, --mine, …): they go to the task CLI unparsed.
  const first = argv.find((a) => !a.startsWith('--'));
  if (first === 'approval') {
    const firstIdx = argv.indexOf(first);
    const sub = argv.slice(firstIdx + 1).find((a) => !a.startsWith('-'));
    if (sub && sub !== 'wait' && sub !== 'help') return legacy(argv);
  }
  if (first && !OWN.has(first)) return legacy(argv);
  // crew launch <cli> ... -- <args>: everything after "--" goes to the CLI unparsed (ADE-08).
  const dashes = first === 'launch' ? argv.indexOf('--') : -1;
  const rest = dashes >= 0 ? argv.slice(dashes + 1) : [];
  let parsed;
  try { parsed = parse(dashes >= 0 ? argv.slice(0, dashes) : argv); } catch (e) { process.stderr.write(e.message + '\n' + USAGE + '\n'); return 2; }
  const { pos, opts } = parsed;
  const cmd = pos[0];
  if (opts.version) { process.stdout.write(lib.VERSION + '\n'); return 0; }
  if (cmd === 'browser-mcp') return require('./lib/browser-mcp-install.cjs').browserMcpCommand(lib.createContext({ opts }), pos[1], pos[2]);
  if (cmd === 'approval') return require('./lib/approval-wait.cjs').approvalWaitCommand(lib.createContext({ opts }), pos[1], pos[2]);
  if (!cmd || opts.help || cmd === 'help') { process.stdout.write(USAGE + '\n'); return cmd ? 0 : 2; }
  // connect and update --finish install the pulse: on macOS they make its app known to LaunchServices (lib/service.cjs).
  // An lsregister on PATH comes first (the tests' recorder); else LaunchServices' own.
  const lsregister = process.platform === 'darwin' ? (require('./lib/detect.cjs').which('lsregister') || require('./lib/service.cjs').LSREGISTER) : null;
  if (cmd === 'connect' || cmd === 'init') return lib.connect(lib.createContext({ opts, lsregister }));
  if (cmd === 'doctor') {
    const ctx = lib.createContext({ opts });
    const c1 = await lib.status(ctx);
    if (c1 !== 0) return c1;
    const c2 = await require('./lib/adapters-check.cjs').command(ctx);
    const c3 = await require('./lib/agent-hooks.cjs').permissionCommand(ctx, 'audit');
    return c2 || c3 ? 1 : 0;
  }
  if (cmd === 'update') {
    const upd = require('./lib/update.cjs');
    if (opts.auto !== undefined && !opts.finish) return upd.setAuto(lib.createContext({ opts }), String(opts.auto));
    return opts.finish ? upd.finish(lib.createContext({ opts, lsregister })) : upd.update(lib.createContext({ opts }));
  }
  if (cmd === 'disconnect') return lib.disconnect(lib.createContext({ opts }));
  if (cmd === 'skill') return require('./lib/skills.cjs').main(lib.createContext({ opts }), pos.slice(1));
  if (cmd === 'connector') return require('./lib/connectors.cjs').main(lib.createContext({ opts }), pos.slice(1));
  if (cmd === 'status' || cmd === 'panos') return lib.status(lib.createContext({ opts }));
  if (cmd === 'mirror') return require('./lib/agent-hooks.cjs').mirrorCommand(lib.createContext({ opts }), pos[1], pos[2]);
  // ADE-08: the agent CLIs Crew knows, found on this computer and started the same way.
  if (cmd === 'launch') { const c = lib.createContext({ opts }); return require('./lib/launch.cjs').command(c, lib.registry(c.home), pos, opts, rest); }
  // Project workspaces (docs/design/project-workspaces.md): link a folder, open a project with an agent, device actions.
  if (cmd === 'project') return require('./lib/workspaces.cjs').projectCommand(lib.createContext({ opts }), pos, opts);
  if (cmd === 'actions') return require('./lib/workspaces.cjs').actionsCommand(lib.createContext({ opts }), pos[1]);
  // ADE-05: an agent CLI's tool permissions to the phone through Crew (metadata only; lib/permission-clients.cjs).
  if (cmd === 'permission') return require('./lib/agent-hooks.cjs').permissionCommand(lib.createContext({ opts }), pos[1]);
  // Zero-Laptop Remote Control: persistent long-poll daemon & local interactive PermissionRequest bridge.
  if (cmd === 'daemon') return require('./lib/remote-daemon.cjs').daemonCommand(lib.createContext({ opts }), pos[1]);
  if (cmd === 'permission-bridge') return require('./lib/permission-bridge.cjs').permissionBridgeCommand(lib.createContext({ opts }), pos[1], pos[2]);
  // Model providers (Z.ai GLM, DeepSeek, Kimi, Qwen, MiniMax, OpenRouter, Mistral, Gemini): keys in the keychain.
  if (cmd === 'provider') return require('./lib/providers.cjs').command(lib.createContext({ opts }), pos);
  if (cmd === 'herdr') return require('./lib/herdr.cjs').command(lib.createContext({ opts }), pos[1]);
  if (cmd === 'usage') return require('./lib/usage.cjs').command(lib.createContext({ opts }), pos[1]);
  // AGT-17: end-to-end keys, pairing and rotation (keys in the OS keychain; CREW_E2E=1 on the server).
  if (cmd === 'e2e') return require('./lib/e2e.cjs').command(lib.createContext({ opts }), pos[1]);
  // ADE-03: several accounts per CLI; a session moves to another account's profile and goes on there.
  if (cmd === 'accounts') return require('./lib/accounts.cjs').accountsCommand(lib.createContext({ opts }));
  // ADE-04: the local cross-CLI session history (nothing is sent to Crew).
  if (cmd === 'history') return require('./lib/history.cjs').command(lib.createContext({ opts }), opts);
  if (cmd === 'switch') return require('./lib/accounts.cjs').switchCommand(lib.createContext({ opts }), opts);
  // Ajan sırası: the agent fallback order (lib/order.cjs, docs/design/agent-failover.md).
  if (cmd === 'order') return require('./lib/order.cjs').command(lib.createContext({ opts }), pos, opts);
  // ADE-02: continue a session in another agent, on this computer (nothing is sent to Crew).
  if (cmd === 'continue') return require('./lib/handoff.cjs').continueCommand(lib.createContext({ opts }), opts);
  // Claude Code runs this as its status line with JSON on stdin (ADE-01). It never fails the line: always exit 0.
  if (cmd === 'usage-statusline') {
    let raw = '';
    for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 1e6) break; }
    try { const o = require('./lib/usage.cjs').statusline(lib.createContext({ opts }), String(pos[1] || ''), raw); if (o) process.stdout.write(o + '\n'); } catch { /* the line stays empty */ }
    return 0;
  }
  // ADE-01: Gemini CLI, Kimi Code and Vibe run this after a turn, JSON on stdin (read and dropped, at most 1 s). It starts
  // a reading in the background when one is due and prints nothing. It never fails the CLI: always exit 0.
  if (cmd === 'usage-hook') {
    if (!process.stdin.isTTY) {
      await new Promise((resolve) => {
        let n = 0;
        const done = () => { clearTimeout(timer); process.stdin.removeAllListeners('data'); process.stdin.destroy(); resolve(); };
        const timer = setTimeout(done, 1000);
        process.stdin.on('data', (b) => { n += b.length; if (n > 1e6) done(); });
        process.stdin.on('end', done);
        process.stdin.on('error', done);
      });
    }
    try { require('./lib/usage-providers.cjs').hook(lib.createContext({ opts }), String(pos[1] || ''), String(pos[2] || '')); } catch { /* never fail the CLI */ }
    return 0;
  }
  // ADE-01: the background reading the hook started: one provider call (5 s), numbers into ~/.mevvcrew/usage/.
  if (cmd === 'usage-fetch') {
    try { await require('./lib/usage-providers.cjs').fetchOnce(lib.createContext({ opts }), String(pos[1] || ''), String(pos[2] || ''), { via: opts.via === 'claude' ? 'claude' : undefined }); } catch { /* nothing to report */ }
    return 0;
  }
  // Claude Code runs this from its hooks with JSON on stdin. It never fails the session: always exit 0.
  if (cmd === 'session-hook') {
    if (!ACCOUNT_RE.test(String(pos[1] || ''))) return 0;
    let raw = '';
    for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 1e6) break; }
    try { const o = await require('./lib/session.cjs').hook(lib.createContext({ opts }), pos[1], raw); if (o) process.stdout.write(o + '\n'); } catch { /* never fail the session */ }
    return 0;
  }
  if (cmd === 'adapters' && pos[1] === 'check') return require('./lib/adapters-check.cjs').command(lib.createContext({ opts }));
  if (cmd === 'pulse' && pos[1] === 'once') return lib.pulseOnce(lib.createContext({ opts }));
  if (cmd === 'runner') return lib.runnerCommand(lib.createContext({ opts }), pos[1]);
  if (cmd === 'codemap') {
    const sub = pos[1];
    if (sub && sub !== 'scan' && !fs.existsSync(sub)) { process.stderr.write(USAGE + '\n'); return 2; }
    const dir = sub === 'scan' ? (pos[2] || process.cwd()) : (sub || process.cwd());
    const scan = require('./lib/codemap.cjs').scanRepo(dir, {
      workspaceRoot: dir,
      maxDepth: opts['max-depth'] ? Number(opts['max-depth']) : undefined,
      maxFiles: opts['max-files'] ? Number(opts['max-files']) : undefined,
    });
    process.stdout.write((opts.json ? JSON.stringify(scan, null, 2) : scan.markdown) + '\n');
    return 0;
  }
  if (cmd === 'qa') {
    const targetUrl = pos[1];
    if (!targetUrl) { process.stderr.write(USAGE + '\n'); return 2; }
    const qaWorker = require('./lib/qa-worker.cjs');
    const checks = opts.checks ? String(opts.checks).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    let baseUrl = null;
    let token = process.env.CREW_TOKEN || process.env.MEVVCREW_TOKEN || null;
    if (opts.post || opts.upload) {
      const ctx = lib.createContext({ opts });
      const st = stateLib.selectPano(ctx.home, opts.pano || process.env.CREW_PANO || null);
      baseUrl = normalizeUrl(opts.server || opts.url || (st && st.url) || DEFAULT_URL);
      const agentName = opts.agent || process.env.CREW_AGENT || ((st && st.agents || []).find((a) => a.tool !== lib.PULSE) || {}).name;
      if (!token && agentName) token = await ctx.keychain.get(agentName).catch(() => null);
      if (!token) { process.stderr.write(ctx.m('no_token', { name: agentName || 'agent' }) + '\n'); return 1; }
    }
    const report = await qaWorker.runQaCheck({
      url: targetUrl,
      checks,
      headless: opts.headless !== undefined ? !!opts.headless : true,
      browserBin: opts.browser || null,
      screenshotDir: opts['screenshot-dir'] || null,
      uploadEvidence: !!opts.upload,
      postToCrew: !!opts.post,
      preferFallback: !!opts.fallback,
      title: opts.title || null,
      prRef: opts.pr || null,
      taskId: opts.task || null,
      project: opts.project || null,
      baseUrl,
      token,
    });
    process.stdout.write((opts.json ? JSON.stringify(report, null, 2) : report.markdownSummary) + '\n');
    return report.passed ? 0 : 1;
  }
  if (cmd === 'tunnel') {
    const sub = pos[1];
    const ctx = lib.createContext({ opts });
    const st = stateLib.selectPano(ctx.home, opts.pano || process.env.CREW_PANO || null);
    const baseUrl = normalizeUrl(opts.server || opts.url || (st && st.url) || DEFAULT_URL);
    const agentName = opts.agent || process.env.CREW_AGENT || ((st && st.agents || []).find((a) => a.tool !== lib.PULSE) || {}).name;
    const authToken = agentName ? await ctx.keychain.get(agentName).catch(() => null) : null;
    if (!authToken) { process.stderr.write(ctx.m('no_token', { name: agentName || 'agent' }) + '\n'); return 1; }
    const tun = require('./lib/tunnel.cjs');
    const httpCli = require('./lib/http.cjs');
    if (sub === 'open') {
      if (!opts.project || !opts.port) { process.stderr.write(USAGE + '\n'); return 2; }
      const { tunnel, client } = await tun.openTunnel({
        baseUrl,
        authToken,
        project: String(opts.project),
        storyId: opts.story ? String(opts.story) : null,
        localPort: tun.validateLocalPort(opts.port),
        ttlMinutes: opts.ttl ? Number(opts.ttl) : 60,
        enableWs: !opts['no-ws'],
      });
      process.stdout.write(`${baseUrl}/tunnels/${tunnel.id}/proxy/\n`);
      const stop = () => client.stop('sigint');
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      await client.promise;
      return 0;
    }
    if (sub === 'list') {
      const qs = opts.project ? '?project=' + encodeURIComponent(String(opts.project)) : '';
      const r = await httpCli.request(baseUrl, 'GET', `/tunnels${qs}`, { token: authToken });
      process.stdout.write(JSON.stringify(r.body, null, 2) + '\n');
      return r.status >= 200 && r.status < 300 ? 0 : 1;
    }
    if (sub === 'revoke' && pos[2]) {
      const r = await httpCli.request(baseUrl, 'POST', `/tunnels/${encodeURIComponent(pos[2])}/revoke`, { token: authToken });
      process.stdout.write(JSON.stringify(r.body, null, 2) + '\n');
      return r.status >= 200 && r.status < 300 ? 0 : 1;
    }
    process.stderr.write(USAGE + '\n');
    return 2;
  }
  if (cmd === 'ship') {
    const sub = pos[1];
    const sr = require('./lib/ship-runner.cjs');
    const resolveShipApi = async (factory = sr.createShipApi) => {
      const ctx = lib.createContext({ opts });
      const st = stateLib.selectPano(ctx.home, opts.pano || process.env.CREW_PANO || null);
      const baseUrl = normalizeUrl(opts.server || opts.url || (st && st.url) || DEFAULT_URL);
      const agentName = opts.agent || process.env.CREW_AGENT || ((st && st.agents || []).find((a) => a.tool !== lib.PULSE) || {}).name;
      const token = process.env.CREW_TOKEN || process.env.MEVVCREW_TOKEN || (agentName ? await ctx.keychain.get(agentName).catch(() => null) : null);
      return token ? factory({ baseUrl, token }) : null;
    };
    if (sub === 'worktree') {
      const storyId = pos[2];
      if (!storyId) { process.stderr.write(USAGE + '\n'); return 2; }
      const repoDir = opts.repo || process.cwd();
      const plan = sr.worktreePlan({ repoDir, workdir: opts.workdir || null, storyId, branch: opts.branch || null, baseRef: opts.base || 'HEAD' });
      const out = opts.cleanup
        ? sr.cleanupStoryWorktree({ repoDir, worktreePath: plan.worktreePath, branch: plan.branch, force: !!opts.force })
        : (opts['dry-run'] ? plan : sr.ensureStoryWorktree({ repoDir, workdir: opts.workdir || null, storyId, branch: opts.branch || null, baseRef: opts.base || 'HEAD' }));
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.error ? 1 : 0;
    }
    if (sub === 'concurrency') {
      const out = sr.ramConstrainedConcurrency({
        ramMbPerGate: opts['ram-mb'] ? Number(opts['ram-mb']) : undefined,
        reserveMb: opts['reserve-mb'] ? Number(opts['reserve-mb']) : undefined,
        maxConcurrency: opts.max ? Number(opts.max) : undefined,
      });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return 0;
    }
    if (sub === 'gates') {
      const storyId = pos[2];
      if (!storyId) { process.stderr.write(USAGE + '\n'); return 2; }
      const repoDir = opts.repo || process.cwd();
      const plan = sr.worktreePlan({ repoDir, workdir: opts.workdir || null, storyId, branch: opts.branch || null, baseRef: opts.base || 'HEAD' });
      const wtPath = fs.existsSync(plan.worktreePath) ? plan.worktreePath : repoDir;
      const api = opts['dry-run'] ? null : await resolveShipApi();
      const gates = opts.cmd
        ? [{ id: opts['gate-id'] ? Number(opts['gate-id']) : null, cmd_kind: opts.kind || 'unit', tier: opts.tier ? Number(opts.tier) : 1, cmd: String(opts.cmd) }]
        : [];
      const out = await sr.runGateChain({
        storyId,
        worktreePath: wtPath,
        gates,
        api,
        dryRun: !!opts['dry-run'],
      });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.passed ? 0 : 1;
    }
    if (sub === 'merge') {
      const repoDir = opts.repo || process.cwd();
      const api = opts['dry-run'] ? null : await resolveShipApi();
      const queueItem = opts.story ? { id: opts['queue-id'] ? Number(opts['queue-id']) : null, story_id: String(opts.story), branch: opts.branch || null } : null;
      const out = await sr.processMergeQueue({
        repoDir,
        workdir: opts.workdir || null,
        baseRef: opts.base || 'main',
        projectId: opts.project ? Number(opts.project) : 0,
        api,
        queueItem,
        storyBranch: opts.branch || null,
        dryRun: !!opts['dry-run'],
      });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.outcome === 'conflict' || out.outcome === 'gate_failed' || out.outcome === 'worktree_error' ? 1 : 0;
    }
    if (sub === 'run') {
      const repoDir = opts.repo || process.cwd();
      const api = opts['dry-run'] ? null : await resolveShipApi();
      if (opts.story) {
        const out = await sr.runStory({
          story: { id: String(opts.story), branch: opts.branch || null, project_id: opts.project ? Number(opts.project) : 0 },
          repoDir,
          workdir: opts.workdir || null,
          baseRef: opts.base || 'HEAD',
          api,
          executor: opts.cmd || null,
          dryRun: !!opts['dry-run'],
        });
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
        return out.ok ? 0 : 1;
      }
      const out = await sr.runAutopilotCycle({
        repoDir,
        workdir: opts.workdir || null,
        baseRef: opts.base || 'main',
        specId: opts.spec || null,
        projectId: opts.project ? Number(opts.project) : 0,
        maxParallel: opts.max ? Number(opts.max) : undefined,
        api,
        executor: opts.cmd || null,
        dryRun: !!opts['dry-run'],
      });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.ok ? 0 : 1;
    }
    if (sub === 'daemon') {
      const repoDir = opts.repo || process.cwd();
      const api = opts['dry-run'] ? null : await resolveShipApi();
      const daemon = sr.startShipDaemon({
        repoDir,
        workdir: opts.workdir || null,
        baseRef: opts.base || 'main',
        specId: opts.spec || null,
        projectId: opts.project ? Number(opts.project) : 0,
        maxParallel: opts.max ? Number(opts.max) : undefined,
        intervalMs: opts['interval-ms'] ? Number(opts['interval-ms']) : 5000,
        maxCycles: opts['max-cycles'] ? Number(opts['max-cycles']) : Infinity,
        api,
        executor: opts.cmd || null,
        dryRun: !!opts['dry-run'],
        onCycle: (res) => {
          if (opts.json) process.stdout.write(JSON.stringify(res) + '\n');
        },
      });
      const stop = () => daemon.stop('sigint');
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const stats = await daemon.promise;
      process.stdout.write(JSON.stringify(stats, null, 2) + '\n');
      return 0;
    }
    if (sub === 'checkup') {
      const autopilot = require('./lib/ship-autopilot.cjs');
      const ctx = lib.createContext({ opts });
      const repoDir = opts.repo || process.cwd();
      const out = autopilot.runCheckup({
        repoDir,
        baseRef: opts.base || 'HEAD',
        coder: opts.coder || 'claude',
        reviewer: opts.reviewer || null,
        allowDirty: !!opts['allow-dirty'],
        requireCrossModel: !!opts['require-cross-model'],
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      } else {
        process.stdout.write((out.ok
          ? ctx.m('ship_checkup_ok', { coder: out.coder, reviewer: out.reviewer, branch: out.impact.branch || 'HEAD' })
          : ctx.m('ship_checkup_blocked', { n: out.blockers.length, w: out.warnings.length })) + '\n');
        for (const c of out.checks) {
          const mark = c.status === 'pass' ? '✔' : (c.status === 'warn' ? '!' : '✖');
          process.stdout.write(`  ${mark} [${c.name}] ${c.message}\n`);
        }
      }
      return out.ok ? 0 : 1;
    }
    if (sub === 'review') {
      const autopilot = require('./lib/ship-autopilot.cjs');
      const ctx = lib.createContext({ opts });
      if (!opts.base) {
        process.stderr.write(ctx.m('ship_review_usage') + '\n');
        return 2;
      }
      const repoDir = opts.repo || process.cwd();
      const api = opts['dry-run'] ? null : await resolveShipApi(autopilot.createAutopilotApi);
      const out = await autopilot.runCrossModelReview({
        repoDir,
        worktreePath: repoDir,
        baseRef: String(opts.base),
        story: opts.story ? { id: String(opts.story), title: opts.title || String(opts.story) } : null,
        coder: opts.coder || 'claude',
        reviewer: opts.reviewer || null,
        api,
        dryRun: !!opts['dry-run'],
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      } else {
        if (out.blockedByStaticCheck) {
          process.stdout.write(ctx.m('ship_review_static_block', { n: out.findings.length }) + '\n');
        } else {
          process.stdout.write(ctx.m('ship_review_verdict', { reviewer: out.reviewer, verdict: out.verdict, summary: out.summary || '-' }) + '\n');
        }
        for (const f of out.findings || []) {
          process.stdout.write(`  - [${f.severity}] ${f.file ? `${f.file}: ` : ''}${f.message}\n`);
        }
      }
      return out.ok ? 0 : 1;
    }
    if (sub === 'autopilot') {
      const autopilot = require('./lib/ship-autopilot.cjs');
      const ctx = lib.createContext({ opts });
      if (!opts.spec) {
        process.stderr.write(ctx.m('ship_autopilot_usage') + '\n');
        return 2;
      }
      const repoDir = opts.repo || process.cwd();
      const api = opts['dry-run'] ? null : await resolveShipApi(autopilot.createAutopilotApi);
      let baseRef = opts.base || null;
      if (!baseRef) {
        const br = sr.defaultGit(['symbolic-ref', '--short', 'HEAD'], repoDir);
        baseRef = br.code === 0 && br.out ? br.out : 'main';
      }
      const maxRetries = opts['max-retries'] ? Number(opts['max-retries']) : autopilot.DEFAULT_MAX_RETRIES;
      const out = await autopilot.runAutopilotBatch({
        specId: String(opts.spec),
        repoDir,
        workdir: opts.workdir || null,
        stateDir: opts['state-dir'] || null,
        baseRef,
        coder: opts.coder || 'claude',
        reviewer: opts.reviewer || null,
        maxRetries,
        maxReviewRounds: opts['max-review-rounds'] ? Number(opts['max-review-rounds']) : autopilot.DEFAULT_MAX_REVIEW_ROUNDS,
        maxQaRounds: opts['max-qa-rounds'] ? Number(opts['max-qa-rounds']) : autopilot.DEFAULT_MAX_QA_ROUNDS,
        maxParallel: opts.max ? Number(opts.max) : 1,
        budgetCapUsd: opts.budget ? Number(opts.budget) : null,
        qaUrl: opts['qa-url'] || null,
        changelogPath: opts.changelog || null,
        allowDirty: !!opts['allow-dirty'],
        requireCrossModel: !!opts['require-cross-model'],
        api,
        dryRun: !!opts['dry-run'],
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      } else if (opts['dry-run'] && out.ok) {
        process.stdout.write(ctx.m('ship_autopilot_dry_run', { spec: String(opts.spec), coder: out.coder, reviewer: out.reviewer, retries: maxRetries }) + '\n');
      } else if (out.ok) {
        const done = (out.storyResults || []).filter((r) => r.ok).length;
        process.stdout.write(ctx.m('ship_autopilot_done', { spec: String(opts.spec), done, total: (out.storyResults || []).length }) + '\n');
      } else {
        process.stdout.write(ctx.m('ship_autopilot_paused', { spec: String(opts.spec), reason: out.pauseReason || out.status }) + '\n');
      }
      return out.ok ? 0 : 1;
    }
    process.stderr.write(USAGE + '\n');
    return 2;
  }
  if (cmd === 'mcp-headers' || cmd === 'mcp-token' || cmd === 'mcp-bridge') {
    const ctx = lib.createContext({ opts });
    const agent = pos[1];
    if (!ACCOUNT_RE.test(String(agent || ''))) { process.stderr.write(USAGE + '\n'); return 2; }
    if (cmd !== 'mcp-bridge' && refuseTerminal(process.stdout)) { process.stderr.write(ctx.m('tty_refused') + '\n'); return 2; }
    const token = await ctx.keychain.get(agent);
    if (!token) { process.stderr.write(ctx.m('no_token', { name: agent }) + '\n'); return 1; }
    if (cmd === 'mcp-headers') { process.stdout.write(JSON.stringify({ Authorization: 'Bearer ' + token }) + '\n'); return 0; }
    if (cmd === 'mcp-token') { process.stdout.write(token); return 0; }
    const st = stateLib.load(ctx.home);
    const base = normalizeUrl(opts.server || opts.url || (st && st.url) || DEFAULT_URL);
    await bridge({ base, token });
    return 0;
  }
  return legacy(argv);
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    // Error messages never carry a token: tokens only live in the keychain module and are never part of an error.
    process.stderr.write(`crew: ${e && e.message ? e.message : e}\n`);
    process.exitCode = 2;
  });
}

module.exports = { parse, main, BOOLEAN, OPTIONAL_VALUE, USAGE };
