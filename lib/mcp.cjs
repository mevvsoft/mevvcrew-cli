'use strict';
/* Token hand-over to MCP clients (spec 5.17), in the preferred order:
 * - `crew mcp-headers <agent>`: prints {"Authorization": "Bearer …"} for a client's header helper (Claude Code
 *   headersHelper, Codex http_headers_helper). Refuses a terminal, so the token is never shown on screen.
 * - `crew mcp-bridge <agent>`: stdio JSON-RPC lines <-> POST <server>/mcp with the bearer, for stdio-only clients.
 *   Notifications get no output line. The token is read from the keychain once and stays in this process. */
const readline = require('node:readline');
const { request, UnreachableError } = require('./http.cjs');

function refuseTerminal(stdout) {
  return !!(stdout && stdout.isTTY);
}

// A Streamable HTTP answer as JSON-RPC messages: application/json body, or the data lines of an event stream.
function messagesOf(res) {
  const type = String(res.headers.get('content-type') || '');
  if (type.includes('text/event-stream')) {
    const out = [];
    for (const event of res.text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (data) { try { out.push(JSON.parse(data)); } catch { /* not JSON */ } }
    }
    return out;
  }
  if (!res.text) return [];
  try {
    const body = JSON.parse(res.text);
    return Array.isArray(body) ? body : [body];
  } catch { return []; }
}

// MCP methods that only read or set up the session: safe to send again after a network error.
const SAFE = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list', 'resources/list', 'prompts/list']);

function bridge({ base, token, input = process.stdin, output = process.stdout, timeoutMs = 120000, retryMs = 1000 }) {
  let sessionId = null;
  let chain = Promise.resolve();
  const write = (msg) => output.write(JSON.stringify(msg) + '\n');
  const failFor = (msg, code, message) => { if (msg && msg.id !== undefined && msg.id !== null) write({ jsonrpc: '2.0', id: msg.id, error: { code, message } }); };

  async function forward(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    const headers = { accept: 'application/json, text/event-stream' };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    let res;
    // A network error on a call that changes nothing is tried once more after a second (VS Code 1.147, 23.11.2026:
    // the first start of the server met a passing network error and Copilot said the tools were not available).
    const safe = SAFE.has(String(msg && msg.method));
    for (let attempt = 0; ; attempt++) {
      try {
        res = await request(base, 'POST', '/mcp', { json: msg, token, headers, timeoutMs });
        break;
      } catch (err) {
        const network = err instanceof UnreachableError && !/timeout/.test(err.message);
        if (safe && network && attempt === 0) { await new Promise((r) => setTimeout(r, retryMs)); continue; }
        failFor(msg, -32000, err instanceof UnreachableError ? err.message : 'bridge error');
        return;
      }
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    if (res.status === 202) return;
    const msgs = messagesOf(res);
    if (msgs.length) { for (const m of msgs) write(m); return; }
    if (res.status === 401) failFor(msg, -32001, 'mevvCrew token refused (401)');
    else if (res.status >= 400) failFor(msg, -32000, `mevvCrew HTTP ${res.status}`);
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => { if (line.trim()) chain = chain.then(() => forward(line)); });
  return new Promise((resolve) => rl.on('close', () => chain.then(resolve)));
}

module.exports = { refuseTerminal, messagesOf, bridge };
