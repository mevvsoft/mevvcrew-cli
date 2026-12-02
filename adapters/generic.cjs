'use strict';
/* Any other MCP client (spec 5.17): nothing is written. crew connect prints the server URL, the header helper and
 * the stdio bridge command; the user pastes what their client supports. Never detected, only by --tools generic. */
module.exports = {
  id: 'generic',
  bins: [],
  headless: false,
  detect: () => false,
  async install(ctx, agent) {
    const bridge = ctx.bridgeEntry(agent.name);
    return {
      method: 'printed',
      records: [],
      print: [
        `URL: ${ctx.mcpUrl}`,
        `Header: Authorization (JSON from: ${ctx.helperCmd(agent.name)})`,
        `stdio: ${[bridge.command, ...bridge.args].join(' ')}`,
      ].join('\n'),
    };
  },
  async remove() { return true; },
};
