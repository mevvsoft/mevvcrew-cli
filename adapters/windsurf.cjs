'use strict';
/* Windsurf, named Devin Desktop since 02.06.2026 (AGT-08). Its current docs put the user's MCP servers in
 * ~/.config/devin/mcp_config.json (%APPDATA%\devin\mcp_config.json on Windows), `mcpServers.<name>` with command, args
 * and env (https://docs.devin.ai/cli/extensibility/mcp/configuration, https://docs.devin.ai/desktop/cascade/mcp).
 * Devin Desktop 3.14.30833 reads that folder itself (its code: ~/.config/devin, AppData/Roaming/devin on Windows); the
 * pre-rename ~/.codeium/windsurf/mcp_config.json is read only to import. Tested 23.11.2026 with Devin Local. */
const path = require('node:path');
const { ideAdapter } = require('./ide-config.cjs');

const dir = (ctx) => (ctx.platform === 'win32'
  ? path.join(ctx.env.APPDATA ? path.resolve(ctx.env.APPDATA) : path.join(ctx.home, 'AppData', 'Roaming'), 'devin')
  : path.join(ctx.home, '.config', 'devin'));

module.exports = ideAdapter({
  id: 'windsurf',
  name: 'Devin Desktop (Windsurf)',
  bins: ['windsurf', 'devin'],
  apps: ['Windsurf.app', 'Devin Desktop.app', 'Devin.app'],
  dirs: (ctx) => [dir(ctx), path.join(ctx.home, '.codeium', 'windsurf')],
  file: (ctx) => path.join(dir(ctx), 'mcp_config.json'),
  pointer: ['mcpServers', 'mevvcrew'],
  doc: 'https://docs.devin.ai/cli/extensibility/mcp/configuration',
});
