'use strict';
/* Gemini CLI (spec 5.17): ~/.gemini/settings.json `mcpServers.mevvcrew = {httpUrl, headers}`; the header holds only
 * ${MEVVCREW_TOKEN} (Gemini CLI expands $VAR and ${VAR}), the shell wrapper fills it for the `gemini` command.
 * Interactive use only: unattended runs stay off until Gemini's approval behaviour is measured. */
const path = require('node:path');
const { jsonAdapter } = require('./json-config.cjs');

module.exports = jsonAdapter({
  id: 'gemini',
  bins: ['gemini'],
  method: 'env+wrapper',
  file: (ctx) => path.join(ctx.home, '.gemini', 'settings.json'),
  pointer: ['mcpServers', 'mevvcrew'],
  value: (ctx) => ({ httpUrl: ctx.mcpUrl, headers: { Authorization: 'Bearer ${MEVVCREW_TOKEN}' } }),
  isOurs: (v, ctx) => !!v && v.httpUrl === ctx.mcpUrl,
  wrap: 'gemini',
});
