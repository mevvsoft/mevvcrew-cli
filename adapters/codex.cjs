'use strict';
/* Codex CLI (spec 5.17): a marked block in ~/.codex/config.toml (CODEX_HOME respected) with [mcp_servers.mevvcrew],
 * url and http_headers_helper = "crew mcp-headers <agent>". Measured 18.11.2026 on codex-cli 0.155.1: both
 * http_headers_helper (a command string with arguments) and bearer_token_env_var sent the header in `codex exec`;
 * the helper needs no shell wrapper and keeps the token out of the environment. A [mcp_servers.mevvcrew] table
 * written by hand (outside the markers) is never touched: the block is printed instead. */
const path = require('node:path');
const files = require('../lib/files.cjs');
const { which } = require('../lib/detect.cjs');

const BLOCK = 'mevvcrew';
const tomlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const fileOf = (ctx) => path.join(ctx.env.CODEX_HOME ? path.resolve(ctx.env.CODEX_HOME) : path.join(ctx.home, '.codex'), 'config.toml');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const handWritten = (text, name = BLOCK) => new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${escapeRe(name)}|"${escapeRe(name)}"|'${escapeRe(name)}')\\s*\\]`, 'm').test(files.withoutBlock(text || '', name));

function body(ctx, agent, name = BLOCK) {
  return `# Written by crew connect (mevvCrew). crew disconnect removes this block. No token is stored here.
[mcp_servers.${name}]
url = ${tomlString(ctx.mcpUrl)}
http_headers_helper = ${tomlString(ctx.helperCmd(agent.name))}`;
}

module.exports = {
  id: 'codex',
  bins: ['codex'],
  headless: true,
  detect: (ctx) => !!which('codex', { env: ctx.env, platform: ctx.platform }),
  fileOf,

  async install(ctx, agent) {
    const file = fileOf(ctx);
    const name = ctx.serverName || BLOCK;
    const b = body(ctx, agent, name);
    if (handWritten(files.readText(file), name)) return { skipped: ctx.m('codex_exists', { file }), print: b };
    return { method: 'http_headers_helper', records: [files.upsertBlock(file, name, b)] };
  },

  async remove(ctx, record) { return files.removeBlock(record); },

  // Task 20 runner: the prompt on stdin, sandboxed to the work dir, the last message to a file.
  headlessCommand(ctx, { dir, outFile, prompt }) {
    return { cmd: 'codex', args: ['exec', '-C', dir, '--sandbox', 'workspace-write', '--skip-git-repo-check', '--ephemeral', '-o', outFile, '-'], stdin: prompt };
  },
};
