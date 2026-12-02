'use strict';
/* Zed (AGT-08): custom MCP servers are `context_servers.<name>` with command, args and env in Zed's settings.json
 * (https://zed.dev/docs/ai/mcp). The file is ~/.config/zed/settings.json on macOS and Linux (XDG_CONFIG_HOME when set),
 * %APPDATA%\Zed\settings.json on Windows; it usually holds comments, which the edit keeps. Tested 23.11.2026 on Zed
 * 1.29.3: Zed passed the server to Codex as its external agent (the note's author was the Zed agent). */
const path = require('node:path');
const { ideAdapter } = require('./ide-config.cjs');

const dir = (ctx) => (ctx.platform === 'win32'
  ? path.join(ctx.env.APPDATA ? path.resolve(ctx.env.APPDATA) : path.join(ctx.home, 'AppData', 'Roaming'), 'Zed')
  : path.join(ctx.env.XDG_CONFIG_HOME ? path.resolve(ctx.env.XDG_CONFIG_HOME) : path.join(ctx.home, '.config'), 'zed'));

module.exports = ideAdapter({
  id: 'zed',
  name: 'Zed',
  bins: ['zed'],
  apps: ['Zed.app'],
  dirs: (ctx) => [dir(ctx)],
  file: (ctx) => path.join(dir(ctx), 'settings.json'),
  pointer: ['context_servers', 'mevvcrew'],
  value: (ctx, agent) => ({ ...ctx.bridgeEntry(agent.name), env: {} }),
  doc: 'https://zed.dev/docs/ai/mcp',
});
