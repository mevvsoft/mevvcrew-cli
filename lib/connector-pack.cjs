'use strict';
/* Connectors (Uygulamalar → Bağlayıcılar, INT-16): MCP servers a Pano admin offers to the Pano's agents. One file for
 * the server and the CLI. A connector is data in the signed skill index (connectors/<id>.json in the repo): where the
 * server is (an https URL, or a stdio command whose package is pinned to an exact version), how it signs in (the
 * client's own OAuth, an environment variable the user sets, or nothing), and whether it can change things there.
 * No secret is ever part of a connector: only the NAME of an environment variable. */
const crypto = require('node:crypto');

const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$|^127\.0\.0\.1$|^localhost$/;
const CLIENTS = ['claude-code', 'codex'];
// stdio servers start only through a package runner, and the package must be pinned to an exact version.
const RUNNERS = { npx: /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+$/, uvx: /^[a-z0-9][a-z0-9._-]*==\d+\.\d+\.\d+$/ };
const ARG_RE = /^[A-Za-z0-9@._:/=+-]{1,200}$/;

class ConnectorError extends Error { constructor(field) { super('bad_connector: ' + field); this.code = 'bad_connector'; this.field = field; } }
const bad = (f) => { throw new ConnectorError(f); };
const text = (v, max, f) => { if (typeof v !== 'string' || !v.trim() || v.length > max || /[\u0000-\u001f]/.test(v)) bad(f); return v.trim(); };
const both = (v, max, f) => (v && typeof v === 'object' ? { tr: text(v.tr, max, f + '.tr'), en: text(v.en, max, f + '.en') } : bad(f));
const httpsUrl = (v, f, { local = false } = {}) => {
  let u;
  try { u = new URL(String(v)); } catch { bad(f); }
  const isLocal = ['127.0.0.1', 'localhost'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (local && isLocal && u.protocol === 'http:')) || u.username || u.password || String(v).length > 300) bad(f);
  return u.toString();
};

function validateConnector(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) bad('connector');
  const id = text(c.id, 64, 'id');
  if (!ID_RE.test(id)) bad('id');
  const version = text(c.version, 20, 'version');
  if (!VERSION_RE.test(version)) bad('version');
  const transport = c.transport;
  if (transport !== 'http' && transport !== 'stdio') bad('transport');
  const out = {
    id, version, name: text(c.name, 60, 'name'), summary: both(c.summary, 200, 'summary'), description: c.description ? both(c.description, 1500, 'description') : null,
    transport, url: null, command: null, args: [],
  };
  if (transport === 'http') out.url = httpsUrl(c.url, 'url', { local: c.local === true });
  else {
    if (!RUNNERS[c.command]) bad('command');
    const args = Array.isArray(c.args) ? c.args : bad('args');
    if (!args.length || args.length > 20 || args.some((a) => typeof a !== 'string' || !ARG_RE.test(a))) bad('args');
    if (!args.some((a) => RUNNERS[c.command].test(a))) bad('args.pinned');
    out.command = c.command;
    out.args = args;
  }
  const auth = c.auth && typeof c.auth === 'object' ? c.auth : bad('auth');
  if (!['oauth', 'env', 'none'].includes(auth.kind)) bad('auth.kind');
  const env = Array.isArray(auth.env) ? auth.env : [];
  if (env.length > 5 || env.some((e) => !ENV_RE.test(String(e)))) bad('auth.env');
  if (auth.kind === 'env' && !env.length) bad('auth.env');
  out.auth = { kind: auth.kind, env, header: auth.kind === 'env' && transport === 'http' ? text(auth.header || 'Authorization', 40, 'auth.header') : null };
  const clients = Array.isArray(c.clients) ? c.clients : bad('clients');
  if (!clients.length || clients.some((x) => !CLIENTS.includes(x))) bad('clients');
  out.clients = [...new Set(clients)];
  out.docs = httpsUrl(c.docs, 'docs');
  out.verified_at = DAY_RE.test(String(c.verified_at || '')) ? c.verified_at : bad('verified_at');
  const p = c.permissions && typeof c.permissions === 'object' ? c.permissions : {};
  const network = Array.isArray(p.network) ? p.network : [];
  if (network.length > 10 || network.some((h) => !HOST_RE.test(String(h)))) bad('permissions.network');
  out.permissions = { network, writes: p.writes === true, payments: p.payments === true };
  return out;
}

// A stable digest of a connector (the Pano pins it like a pack's sha256).
const canonical = (c) => JSON.stringify(c, Object.keys(c).sort());
function digest(c) {
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  return crypto.createHash('sha256').update(JSON.stringify(sorted(c))).digest('hex');
}

/* --- what each client gets: never a secret, only the variable's name --- */
// Claude Code: the JSON for `claude mcp add-json -s user <id> <json>`.
function claudeEntry(c) {
  if (c.transport === 'http') {
    const e = { type: 'http', url: c.url };
    if (c.auth.kind === 'env') e.headers = { [c.auth.header]: `${c.auth.header === 'Authorization' ? 'Bearer ' : ''}\${${c.auth.env[0]}}` };
    return e;
  }
  const e = { type: 'stdio', command: c.command, args: c.args };
  if (c.auth.kind === 'env') e.env = Object.fromEntries(c.auth.env.map((k) => [k, `\${${k}}`]));
  return e;
}
const tomlStr = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// Codex: the body of a marked block in config.toml.
function codexBlock(c) {
  const lines = [`# Written by crew connector add (mevvCrew). crew connector remove deletes this block. No secret is stored here.`, `[mcp_servers.${c.id}]`];
  if (c.transport === 'http') {
    lines.push(`url = ${tomlStr(c.url)}`);
    if (c.auth.kind === 'env') lines.push(`bearer_token_env_var = ${tomlStr(c.auth.env[0])}`);
  } else {
    lines.push(`command = ${tomlStr(c.command)}`, `args = [${c.args.map(tomlStr).join(', ')}]`);
    if (c.auth.kind === 'env') lines.push(`env_vars = [${c.auth.env.map(tomlStr).join(', ')}]`);
  }
  return lines.join('\n');
}
// The commands a person can run by hand (shown on the store page).
function snippets(c) {
  return {
    'claude-code': `claude mcp add-json -s user ${c.id} '${JSON.stringify(claudeEntry(c))}'`,
    codex: codexBlock(c),
  };
}

module.exports = { ID_RE, CLIENTS, ConnectorError, validateConnector, digest, claudeEntry, codexBlock, snippets, canonical };
