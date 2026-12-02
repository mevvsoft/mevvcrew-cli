'use strict';
/* Cursor (AGT-08): the editor and its CLI (cursor-agent) read the global ~/.cursor/mcp.json, `mcpServers.<name>` with
 * command, args and env for a stdio server (https://cursor.com/docs/context/mcp). crew writes a stdio server that runs
 * `crew mcp-bridge <agent>`; the token stays in the keychain. */
const path = require('node:path');
const { ideAdapter } = require('./ide-config.cjs');

module.exports = ideAdapter({
  id: 'cursor',
  name: 'Cursor',
  bins: ['cursor', 'cursor-agent'],
  apps: ['Cursor.app'],
  dirs: (ctx) => [path.join(ctx.home, '.cursor')],
  file: (ctx) => path.join(ctx.home, '.cursor', 'mcp.json'),
  pointer: ['mcpServers', 'mevvcrew'],
  doc: 'https://cursor.com/docs/context/mcp',
});
