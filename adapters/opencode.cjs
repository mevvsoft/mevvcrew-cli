'use strict';
/* OpenCode (ADE-05 live tour 23.11.2026: its permission questions reached Crew as another agent, because OpenCode had
 * none of its own). crew connect gives it one and a stdio Crew server in its global config: `mcp.<name>` with
 * type "local", command [program, ...args] and enabled (opencode.ai/docs/mcp-servers; measured 23.11.2026 on OpenCode
 * 1.19.3 with `opencode debug config`, which also folds the newer `mcp.servers` form into this one). The file is
 * $XDG_CONFIG_HOME/opencode/opencode.jsonc when it exists, else opencode.json; comments and every other byte stay. The
 * server runs `crew mcp-bridge <agent>`: the token stays in the keychain. OpenCode is a CLI, not an editor (ide false). */
const fs = require('node:fs');
const path = require('node:path');
const { ideAdapter } = require('./ide-config.cjs');

const dir = (ctx) => path.join(ctx.env.XDG_CONFIG_HOME ? path.resolve(ctx.env.XDG_CONFIG_HOME) : path.join(ctx.home, '.config'), 'opencode');
function fileOf(ctx) {
  const jsonc = path.join(dir(ctx), 'opencode.jsonc');
  return fs.existsSync(jsonc) ? jsonc : path.join(dir(ctx), 'opencode.json');
}

module.exports = {
  ...ideAdapter({
    id: 'opencode',
    name: 'OpenCode',
    bins: ['opencode'],
    dirs: (ctx) => [dir(ctx)],
    file: fileOf,
    pointer: ['mcp', 'mevvcrew'],
    value: (ctx, agent) => { const b = ctx.bridgeEntry(agent.name); return { type: 'local', command: [b.command, ...b.args], enabled: true }; },
    isOurs: (v) => !!v && typeof v === 'object' && Array.isArray(v.command) && v.command.includes('mcp-bridge'),
    doc: 'https://opencode.ai/docs/mcp-servers/',
  }),
  ide: false,
};
