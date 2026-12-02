'use strict';
/* VS Code with GitHub Copilot agent mode (AGT-08): the user profile's mcp.json ("MCP: Open User Configuration"),
 * top-level `servers.<name>` with type "stdio", command and args (https://code.visualstudio.com/docs/agents/reference/
 * mcp-configuration). The default profile's file lives next to settings.json: macOS ~/Library/Application Support/
 * Code/User, Windows %APPDATA%\Code\User, Linux ~/.config/Code/User. The file may hold comments: the edit keeps them. */
const path = require('node:path');
const { ideAdapter, appData } = require('./ide-config.cjs');

module.exports = ideAdapter({
  id: 'vscode',
  name: 'VS Code',
  bins: ['code'],
  apps: ['Visual Studio Code.app'],
  dirs: (ctx) => [path.join(appData(ctx), 'Code', 'User')],
  file: (ctx) => path.join(appData(ctx), 'Code', 'User', 'mcp.json'),
  pointer: ['servers', 'mevvcrew'],
  value: (ctx, agent) => ({ type: 'stdio', ...ctx.bridgeEntry(agent.name) }),
  doc: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
});
