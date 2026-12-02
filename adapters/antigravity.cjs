'use strict';
/* Antigravity (spec 5.17, AGT-08): the app (2.x) and its CLI `agy` read the same global MCP file,
 * ~/.gemini/config/mcp_config.json (https://antigravity.google/docs/mcp; measured on Antigravity 2.28.2 and agy 1.5.15,
 * 23.11.2026: `agy mcp list` lists what crew wrote). Its remote entries take literal headers only, so it gets a stdio
 * server that runs `crew mcp-bridge <agent>` (the bridge reads the token from the keychain). No token in the file. */
const path = require('node:path');
const { ideAdapter } = require('./ide-config.cjs');

module.exports = ideAdapter({
  id: 'antigravity',
  name: 'Antigravity',
  bins: ['agy'],
  apps: ['Antigravity.app'],
  dirs: (ctx) => [path.join(ctx.home, '.gemini', 'antigravity')],
  file: (ctx) => path.join(ctx.home, '.gemini', 'config', 'mcp_config.json'),
  pointer: ['mcpServers', 'mevvcrew'],
  doc: 'https://antigravity.google/docs/mcp',
});
