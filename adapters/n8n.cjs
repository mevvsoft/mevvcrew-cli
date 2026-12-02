'use strict';
/* n8n adapter: `crew connect --add n8n` puts the Crew credential and the ready workflow
 * into n8n itself, so nothing is pasted by hand. n8n's MCP Client node speaks HTTP only: the credential is an
 * httpBearerAuth holding this agent's token, the workflow's MCP Client node points at <Crew>/mcp. Two ways, in order:
 * - N8N_API_KEY in the environment (n8n -> Settings -> n8n API): n8n's public REST API at --n8n-url / N8N_URL
 *   (default http://localhost:5678; plain http only to this computer). crew disconnect deletes the credential with
 *   the same key.
 * - else the n8n CLI of this computer (N8N_BIN, an absolute path, or `n8n` on PATH): `n8n import:credentials` and
 *   `n8n import:workflow` read the JSON from stdin (--input=/dev/stdin), so the token never lands in a file; n8n
 *   encrypts it with its own key (N8N_USER_FOLDER as n8n reads it). The CLI has no delete: crew disconnect revokes the
 *   token and the credential in n8n stops working. Not on Windows (no /dev/stdin).
 * A re-connect or crew update writes the credential again under the same id (the token may be new) and leaves the
 * workflow alone, so edits made in n8n stay. Never detected on its own: only --tools n8n / --add n8n.
 * Tested 23.11.2026 with n8n 2.48.8 (npx, Node 24). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { request, UnreachableError } = require('../lib/http.cjs');
const { which } = require('../lib/detect.cjs');

const DEFAULT_URL = 'http://localhost:5678';
const CRED_NAME = 'mevvCrew MCP (Bearer)';
const WF_NAME = 'mevvCrew';
const hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// n8n ids are short strings; ours are derived from the agent name, so a re-import replaces the same credential.
const credentialIdOf = (agent) => 'crew' + hex('cred|' + agent).slice(0, 12);
const workflowIdOf = (agent) => 'crew' + hex('wf|' + agent).slice(0, 12);

function n8nUrl(ctx) {
  const raw = String(ctx.opts['n8n-url'] || ctx.env.N8N_URL || DEFAULT_URL).trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(raw); } catch { return null; }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  // The token travels to n8n: https, or plain http only to this computer.
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function n8nBin(ctx) {
  const own = ctx.env.N8N_BIN ? String(ctx.env.N8N_BIN) : '';
  if (own) {
    if (!path.isAbsolute(own)) return null;
    try { return fs.statSync(own).isFile() ? own : null; } catch { return null; }
  }
  return which('n8n', { env: ctx.env, platform: ctx.platform });
}

// The ready workflow: a manual trigger and one MCP Client node that lists the Pano's tasks.
function workflowOf(ctx, { id, credentialId }) {
  return {
    ...(id ? { id } : {}),
    name: WF_NAME, settings: { executionOrder: 'v1' },
    nodes: [
      { id: 'c0000000-0000-4000-8000-000000000001', name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
      {
        id: 'c0000000-0000-4000-8000-000000000002', name: 'Crew task_list', type: '@n8n/n8n-nodes-langchain.mcpClient', typeVersion: 1.1, position: [260, 0],
        parameters: {
          serverTransport: 'httpStreamable', endpointUrl: ctx.mcpUrl, authentication: 'bearerAuth',
          tool: { __rl: true, mode: 'id', value: 'task_list' }, inputMode: 'json', jsonInput: '{ "limit": 5 }', options: {},
        },
        credentials: { httpBearerAuth: { id: credentialId, name: CRED_NAME } },
      },
    ],
    connections: { 'Manual Trigger': { main: [[{ node: 'Crew task_list', type: 'main', index: 0 }]] } },
  };
}

async function viaApi(ctx, agent, token, key, prev) {
  const base = n8nUrl(ctx);
  if (!base) return { skipped: ctx.m('n8n_bad_url') };
  const headers = { 'x-n8n-api-key': key };
  const call = (method, p, json) => request(base, method, '/api/v1' + p, { json, headers, timeoutMs: 20000 });
  const cred = { name: CRED_NAME, type: 'httpBearerAuth', data: { token } };
  let credentialId = prev && prev.via === 'api' && prev.url === base ? prev.credential_id : null;
  try {
    if (credentialId) {
      const r = await call('PATCH', `/credentials/${encodeURIComponent(credentialId)}`, cred);
      if (r.status === 404) credentialId = null;
      else if (r.status >= 400) return { skipped: ctx.m('n8n_api_failed', { status: r.status }) };
    }
    if (!credentialId) {
      const r = await call('POST', '/credentials', cred);
      if (r.status >= 400 || !r.body || !r.body.id) return { skipped: ctx.m('n8n_api_failed', { status: r.status }) };
      credentialId = String(r.body.id);
    }
    let workflowId = prev && prev.via === 'api' && prev.url === base ? prev.workflow_id : null;
    if (workflowId && prev.credential_id === credentialId) {
      const r = await call('GET', `/workflows/${encodeURIComponent(workflowId)}`);
      if (r.status !== 200) workflowId = null;
    } else workflowId = null;
    if (!workflowId) {
      const r = await call('POST', '/workflows', workflowOf(ctx, { credentialId }));
      if (r.status >= 400 || !r.body || !r.body.id) return { skipped: ctx.m('n8n_api_failed', { status: r.status }) };
      workflowId = String(r.body.id);
    }
    return { method: 'n8n-api', records: [{ kind: 'n8n', adapter: 'n8n', via: 'api', url: base, credential_id: credentialId, workflow_id: workflowId }], where: base };
  } catch (e) {
    if (e instanceof UnreachableError) return { skipped: ctx.m('n8n_unreachable', { url: base }) };
    throw e;
  }
}

async function viaCli(ctx, agent, token, bin, prev) {
  const credentialId = (prev && prev.via === 'cli' && prev.credential_id) || credentialIdOf(agent.name);
  const run = (sub, doc) => ctx.run(bin, [sub, '--input=/dev/stdin'], { input: JSON.stringify(doc), timeoutMs: 180000 });
  const c = await run('import:credentials', [{ id: credentialId, name: CRED_NAME, type: 'httpBearerAuth', data: { token } }]);
  if (c.code !== 0 || !/imported/i.test(c.stdout + c.stderr)) return { skipped: ctx.m('n8n_cli_failed', { step: 'import:credentials', code: c.code }) };
  let workflowId = prev && prev.via === 'cli' ? prev.workflow_id : null;
  if (!workflowId) {
    const id = workflowIdOf(agent.name);
    const w = await run('import:workflow', [workflowOf(ctx, { id, credentialId })]);
    if (w.code !== 0) return { skipped: ctx.m('n8n_cli_failed', { step: 'import:workflow', code: w.code }) };
    workflowId = id;
  }
  return { method: 'n8n-cli', records: [{ kind: 'n8n', adapter: 'n8n', via: 'cli', bin, credential_id: credentialId, workflow_id: workflowId }] };
}

module.exports = {
  id: 'n8n',
  name: 'n8n',
  bins: ['n8n'],
  headless: false,
  declarative: false,
  detect: () => false,
  workflowOf,
  credentialIdOf,
  async install(ctx, agent) {
    const token = await ctx.keychain.get(agent.name);
    if (!token) return { skipped: ctx.m('n8n_no_token', { name: agent.name }) };
    const prev = ctx.n8nPrev || null;
    const key = ctx.env.N8N_API_KEY ? String(ctx.env.N8N_API_KEY).trim() : '';
    let out;
    if (key) out = await viaApi(ctx, agent, token, key, prev);
    else if (ctx.platform === 'win32') out = { skipped: ctx.m('n8n_windows') };
    else {
      const bin = n8nBin(ctx);
      out = bin ? await viaCli(ctx, agent, token, bin, prev) : { skipped: ctx.m('n8n_missing') };
    }
    if (!out.skipped) ctx.out(ctx.m('n8n_done', { workflow: WF_NAME, credential: CRED_NAME }));
    return out;
  },
  // crew disconnect: the credential goes with the API key; the CLI cannot delete, the revoked token is useless.
  // The workflow stays: it may carry the person's own nodes.
  async remove(ctx, rec) {
    if (rec.via === 'api' && ctx.env.N8N_API_KEY) {
      try {
        const r = await request(rec.url, 'DELETE', `/api/v1/credentials/${encodeURIComponent(rec.credential_id)}`, { headers: { 'x-n8n-api-key': String(ctx.env.N8N_API_KEY).trim() }, timeoutMs: 20000 });
        if (r.status < 400 || r.status === 404) { ctx.out(ctx.m('n8n_removed')); return true; }
      } catch { /* left for the person */ }
    }
    ctx.out(ctx.m('n8n_left', { credential: CRED_NAME }));
    return true;
  },
};
