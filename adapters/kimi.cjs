'use strict';
/* Kimi Code (spec 5.17): ~/.kimi-code/mcp.json `mcpServers.mevvcrew = {url, bearerTokenEnvVar}` plus the shell
 * wrapper for `kimi`. Interactive use only until its unattended approval behaviour is measured. */
const path = require('node:path');
const { jsonAdapter } = require('./json-config.cjs');

module.exports = jsonAdapter({
  id: 'kimi',
  bins: ['kimi'],
  method: 'env+wrapper',
  file: (ctx) => path.join(ctx.home, '.kimi-code', 'mcp.json'),
  pointer: ['mcpServers', 'mevvcrew'],
  value: (ctx) => ({ url: ctx.mcpUrl, bearerTokenEnvVar: 'MEVVCREW_TOKEN' }),
  isOurs: (v, ctx) => !!v && v.url === ctx.mcpUrl,
  wrap: 'kimi',
});
