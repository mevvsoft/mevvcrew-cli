'use strict';
/* crew adapters check (roadmap AGT-21): do the client CLIs still read what crew connect wrote?
 * For each adapter this device was wired with: the CLI's version against the version its adapter was measured on,
 * and, where one was measured, a read-only probe in the CLI itself (it lists the mevvcrew entry back). A newer
 * version is a warning; a probe whose answer no longer has the measured shape is an error (exit 1), so a vendor
 * changing its config format shows up before a session silently loses Crew.
 * Probes only read. They never add, remove or log in, and their output is never printed (it may name a helper).
 * Measured on real installs (19.11.2026):
 *   codex-cli 0.155.1: `codex mcp get mevvcrew --json` -> {transport: {type: "streamable_http", url, http_headers_helper}}
 *   Claude Code 2.1.328: `claude mcp get mevvcrew` -> lines "Type: http" and "URL: <url>" (it also tries to connect)
 * Gemini CLI and Kimi Code were not installed: version only, "not measured". agy, cursor-agent and grok: 23.11.2026 (AGT-08). */
const fs = require('node:fs');
const stateLib = require('./state.cjs');
const { which } = require('./detect.cjs');

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CONTRACTS = {
  codex: {
    bin: 'codex', measured: '0.155.1', on: '19.11.2026',
    probe: (ctx) => ({ args: ['mcp', 'get', 'mevvcrew', '--json'], env: ctx.env }),
    verify(out, ctx) {
      let j;
      try { j = JSON.parse(out); } catch { return 'not_json'; }
      const t = j && j.transport;
      if (!t || t.type !== 'streamable_http') return 'transport';
      if (t.url !== ctx.mcpUrl) return 'url';
      if (t.http_headers_helper === null || t.http_headers_helper === undefined) return 'headers_helper';
      return null;
    },
  },
  claude: {
    bin: 'claude', measured: '2.1.328', on: '19.11.2026',
    probe: (ctx, rec) => {
      const env = { ...ctx.env };
      if (rec && !rec.isDefault && rec.dir) env.CLAUDE_CONFIG_DIR = rec.dir; else delete env.CLAUDE_CONFIG_DIR;
      return { args: ['mcp', 'get', 'mevvcrew'], env };
    },
    verify(out, ctx) {
      if (!/^\s*Type:\s*http\s*$/m.test(out)) return 'type';
      if (!new RegExp(`^\\s*URL:\\s*${esc(ctx.mcpUrl)}\\s*$`, 'm').test(out)) return 'url';
      return null;
    },
  },
  gemini: { bin: 'gemini', measured: null },
  kimi: { bin: 'kimi', measured: null },
  // agy 1.5.15 (measured 23.11.2026): `agy mcp list` -> a table row "mevvcrew  stdio  enabled  <node> <cli> mcp-bridge <agent>".
  antigravity: {
    bin: 'agy', measured: '1.5.15', on: '23.11.2026',
    probe: (ctx) => ({ args: ['mcp', 'list'], env: ctx.env }),
    verify(out) {
      const row = String(out).split('\n').find((l) => /^mevvcrew\s/.test(l));
      if (!row) return 'missing';
      if (!/\sstdio\s/.test(row)) return 'type';
      if (!/\senabled\s/.test(row)) return 'disabled';
      return /\smcp-bridge\s/.test(row) ? null : 'command';
    },
  },
  // cursor-agent 2026.11.22 (measured 23.11.2026): `cursor-agent mcp list` -> "mevvcrew: ready" once it is approved.
  cursor: {
    bin: 'cursor-agent', measured: '2026.11.22', on: '23.11.2026',
    probe: (ctx) => ({ args: ['mcp', 'list'], env: { ...ctx.env, NO_COLOR: '1' } }),
    verify(out) {
      const line = String(out).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').split('\n').find((l) => /^\s*mevvcrew:/.test(l));
      if (!line) return 'missing';
      return /ready|needs approval|not loaded/i.test(line) ? null : 'state';
    },
  },
  // Grok Build 1.0.92 (measured 23.11.2026): `grok mcp list --json` -> [{name: "mevvcrew", command, args: [.., "mcp-bridge",
  // <agent>], enabled: true, scope: "user"}]; `grok inspect --json` then names config.toml as its source, not Cursor's file.
  grok: {
    bin: 'grok', measured: '1.0.92', on: '23.11.2026',
    probe: (ctx) => ({ args: ['--no-auto-update', 'mcp', 'list', '--json'], env: ctx.env }),
    verify(out) {
      let j;
      try { j = JSON.parse(out); } catch { return 'not_json'; }
      const e = Array.isArray(j) ? j.find((x) => x && x.name === 'mevvcrew') : null;
      if (!e) return 'missing';
      if (e.enabled === false) return 'disabled';
      return Array.isArray(e.args) && e.args.includes('mcp-bridge') ? null : 'command';
    },
  },
  // VS Code 1.147.0 (23.11.2026): Copilot agent mode used the entry; VS Code has no command that lists it back.
  // OpenCode 1.19.3 (23.11.2026): `opencode debug config` showed the mcp.mevvcrew entry; no read probe yet.
  opencode: { bin: 'opencode', measured: '1.19.3', on: '23.11.2026' },
  vscode: { bin: 'code', measured: '1.147.0', on: '23.11.2026' },
  windsurf: { bin: 'windsurf', measured: '3.14.30833', on: '23.11.2026' },
  zed: { bin: 'zed', measured: '1.29.3', on: '23.11.2026' },
  // n8n 2.48.8 (23.11.2026): import:credentials and import:workflow from stdin, the MCP Client node listed the tasks.
  n8n: { bin: 'n8n', measured: '2.48.8', on: '23.11.2026' },
};

const semver = (s) => { const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(s || '')); return m ? m.slice(1, 4).map(Number) : null; };
function compare(a, b) { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; }
// same | newer | older | unknown
function versionState(found, measured) {
  const f = semver(found);
  const m = semver(measured);
  if (!f || !m) return 'unknown';
  const c = compare(f, m);
  return c === 0 ? 'same' : c > 0 ? 'newer' : 'older';
}

// The JSON file entries crew connect wrote must still be there and parse.
function fileStillOurs(rec) {
  if (rec && rec.kind === 'claude-mcp') rec = { kind: 'json', file: rec.config, pointer: ['mcpServers', 'mevvcrew'] };
  if (!rec || !rec.file) return true;
  try {
    const text = fs.readFileSync(rec.file, 'utf8');
    if (rec.kind === 'block') return text.includes(`>>> ${rec.name} >>>`);
    // JSONC (VS Code, Zed) is read with comments; plain JSON reads the same.
    return require('./json-text.cjs').valueAt(text, rec.pointer || []) !== undefined;
  } catch { return false; }
}

// -> {code, results: [{tool, version, measured, version_state, probe: ok|failed:<why>|not_measured|skipped, file}]}
async function check(ctx, { timeoutMs = 30000 } = {}) {
  const prev = stateLib.load(ctx.home);
  if (!prev || !prev.connected) return { code: 1, results: [], not_connected: true };
  ctx.mcpUrl = String(prev.url || '').replace(/\/+$/, '') + '/mcp';
  const tools = [...new Set((prev.agents || []).map((a) => a.tool).filter((t) => CONTRACTS[t]))];
  const results = [];
  let code = 0;
  for (const tool of tools) {
    const c = CONTRACTS[tool];
    const r = { tool, measured: c.measured, on: c.on || null };
    const recs = (prev.writes || []).filter((w) => w.adapter === tool || (tool === 'claude' && w.kind === 'claude-mcp') || (tool === 'codex' && w.kind === 'block' && /\.codex/.test(w.file || '')));
    r.file = recs.every(fileStillOurs) ? 'ok' : 'changed';
    if (r.file !== 'ok') code = 1;
    if (!which(c.bin, { env: ctx.env, platform: ctx.platform })) { r.version = null; r.version_state = 'missing'; r.probe = 'skipped'; results.push(r); continue; }
    const v = await ctx.run(c.bin, ['--version'], { timeoutMs });
    r.version = v.code === 0 && semver(v.stdout) ? semver(v.stdout).join('.') : null;
    r.version_state = c.measured ? versionState(r.version, c.measured) : 'not_measured';
    if (!c.probe) { r.probe = 'not_measured'; results.push(r); continue; }
    const rec = recs.find((w) => w.kind === 'claude-mcp');
    const p = c.probe(ctx, rec);
    const out = await ctx.run(c.bin, p.args, { env: p.env, timeoutMs, cwd: ctx.home });
    const why = out.code !== 0 ? `exit_${out.code}` : c.verify(String(out.stdout || ''), ctx);
    r.probe = why ? `failed:${why}` : 'ok';
    if (why) code = 1;
    results.push(r);
  }
  return { code, results };
}

// The command: one line per adapter. Never prints a probe's raw output.
async function command(ctx) {
  const { m, out } = ctx;
  const r = await check(ctx);
  if (r.not_connected) { out(m('not_connected')); return 1; }
  if (!r.results.length) { out(m('adapters_none')); return 0; }
  for (const x of r.results) {
    out(m('adapters_line', {
      tool: x.tool, version: x.version || '-', measured: x.measured || '-',
      state: m('adapters_v_' + x.version_state), probe: x.probe === 'ok' ? m('adapters_probe_ok') : x.probe === 'not_measured' || x.probe === 'skipped' ? m('adapters_probe_' + x.probe) : m('adapters_probe_failed', { why: x.probe.slice(7) }),
      file: x.file === 'ok' ? m('adapters_file_ok') : m('adapters_file_changed'),
    }));
  }
  if (r.code) out(m('adapters_fix'));
  return r.code;
}

module.exports = { CONTRACTS, semver, versionState, check, command };
