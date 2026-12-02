'use strict';
/* Grok Build (xAI's official coding agent CLI, `grok`; AGT-08). Its user config is $GROK_HOME/config.toml (default
 * ~/.grok/config.toml), a stdio MCP server is `[mcp_servers.<name>]` with command and args
 * (https://docs.x.ai/build/features/mcp-servers, https://docs.x.ai/build/settings/reference). crew writes a marked
 * block whose server runs `crew mcp-bridge <agent>`: the token stays in the keychain, nothing secret is in the file.
 * Grok also loads the mevvcrew entry of ~/.claude.json, ~/.cursor/mcp.json and ~/.codex/config.toml; a config.toml
 * server of the same name comes first, so Grok talks to Crew as its own agent (measured 23.11.2026 on 1.0.92 with
 * `grok inspect --json`: without this block it took Cursor's entry). A [mcp_servers.mevvcrew] table written by hand
 * (outside the markers) is never touched: the block is printed instead. */
const path = require('node:path');
const files = require('../lib/files.cjs');
const { which } = require('../lib/detect.cjs');

const BLOCK = 'mevvcrew';
const tomlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const grokHome = (ctx) => (ctx.env.GROK_HOME ? path.resolve(ctx.env.GROK_HOME) : path.join(ctx.home, '.grok'));
const fileOf = (ctx) => path.join(grokHome(ctx), 'config.toml');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const handWritten = (text, name = BLOCK) => {
  const t = files.withoutBlock(text || '', name);
  const k = escapeRe(name);
  // [mcp_servers.mevvcrew], or mevvcrew = {...} inside an [mcp_servers] table.
  return new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${k}|"${k}"|'${k}')\\s*\\]`, 'm').test(t)
    || new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\]\\s*$[\\s\\S]*?^\\s*(?:${k}|"${k}"|'${k}')\\s*=`, 'm').test(t)
    || new RegExp(`^\\s*mcp_servers\\s*\\.\\s*${k}\\s*[.=]`, 'm').test(t);
};

function body(ctx, agent, name = BLOCK) {
  const b = ctx.bridgeEntry(agent.name);
  return `# Written by crew connect (mevvCrew). crew disconnect removes this block. No token is stored here.
[mcp_servers.${name}]
command = ${tomlString(b.command)}
args = [${b.args.map(tomlString).join(', ')}]`;
}

module.exports = {
  id: 'grok',
  bins: ['grok'],
  headless: false,
  detect: (ctx) => !!which('grok', { env: ctx.env, platform: ctx.platform }),
  fileOf,

  // The Crew server, then the safe permission policy (lib/grok-policy.cjs): Grok would otherwise follow ~/.claude's
  // auto mode and allow rules and never ask through Crew.
  async install(ctx, agent) {
    const file = fileOf(ctx);
    const name = ctx.serverName || BLOCK;
    const b = body(ctx, agent, name);
    if (handWritten(files.readText(file), name)) return { skipped: ctx.m('grok_exists', { file }), print: b };
    const records = [{ ...files.upsertBlock(file, name, b), adapter: 'grok' }];
    const p = require('../lib/grok-policy.cjs').write(ctx);
    if (p.record) records.push(p.record);
    const note = p.record ? ctx.m('grok_policy_on', { file }) : p.conflict ? ctx.m('grok_policy_conflict', { file }) : ctx.m('grok_policy_off_kept');
    return { method: 'mcp-bridge', records, note, ...(p.conflict ? { print: p.print } : {}) };
  },

  async remove(ctx, record) { return files.removeBlock(record); },
};
