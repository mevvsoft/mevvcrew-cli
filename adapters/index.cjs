'use strict';
/* Adapter registry: the built-in CLIs plus declarative entries from ~/.config/mevvcrew/adapters.json.
 * adapters.json is data. Nothing in it is required, evaluated or executed: a `bin` is only looked up on PATH, a
 * `file` must live under the home directory, and the written value comes from a fixed template chosen by `mode`:
 *   {"adapters": [{"id": "mycli", "bin": "mycli", "file": "~/.mycli/mcp.json", "key": "mcpServers.mevvcrew",
 *                  "mode": "bridge" | "http-env" | "http-bearer-env", "url_field": "url", "bearer_field": "bearerTokenEnvVar"}]} */
const path = require('node:path');
const files = require('../lib/files.cjs');
const { jsonAdapter } = require('./json-config.cjs');

const BUILTIN = ['claude', 'codex', 'gemini', 'antigravity', 'kimi', 'grok', 'opencode', 'cursor', 'vscode', 'windsurf', 'zed', 'n8n', 'generic'].map((id) => require(`./${id}.cjs`));
const ID_RE = /^[a-z][a-z0-9-]{1,15}$/;
const BIN_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,4}$/;
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const MODES = ['bridge', 'http-env', 'http-bearer-env'];

const declarativeFile = (home) => path.join(home, '.config', 'mevvcrew', 'adapters.json');

function underHome(home, p) {
  const s = String(p || '');
  const abs = s.startsWith('~/') ? path.join(home, s.slice(2)) : path.resolve(home, s);
  const rel = path.relative(home, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? abs : null;
}

// Valid entries become JSON adapters; anything else is reported and ignored.
function loadDeclarative(home, taken = new Set(BUILTIN.map((a) => a.id))) {
  const out = [];
  const problems = [];
  let doc;
  try { doc = files.readJson(declarativeFile(home)); } catch { return { adapters: out, problems: ['adapters.json is not valid JSON'] }; }
  const list = Array.isArray(doc.adapters) ? doc.adapters : [];
  for (const e of list.slice(0, 16)) {
    const id = e && e.id;
    if (!ID_RE.test(String(id || '')) || taken.has(id) || id === 'pulse') { problems.push(`bad or taken id: ${String(id).slice(0, 20)}`); continue; }
    if (!BIN_RE.test(String(e.bin || ''))) { problems.push(`${id}: bad bin`); continue; }
    const file = underHome(home, e.file);
    if (!file) { problems.push(`${id}: file must be under the home directory`); continue; }
    if (!KEY_RE.test(String(e.key || 'mcpServers.mevvcrew'))) { problems.push(`${id}: bad key`); continue; }
    if (!MODES.includes(e.mode)) { problems.push(`${id}: mode must be one of ${MODES.join(', ')}`); continue; }
    const urlField = FIELD_RE.test(String(e.url_field || '')) ? e.url_field : 'url';
    const bearerField = FIELD_RE.test(String(e.bearer_field || '')) ? e.bearer_field : 'bearerTokenEnvVar';
    const mode = e.mode;
    taken.add(id);
    out.push(jsonAdapter({
      id,
      bins: [e.bin],
      declarative: true,
      method: mode === 'bridge' ? 'mcp-bridge' : 'env+wrapper',
      file: () => file,
      pointer: String(e.key || 'mcpServers.mevvcrew').split('.'),
      value: (ctx, agent) => (mode === 'bridge' ? ctx.bridgeEntry(agent.name)
        : mode === 'http-env' ? { [urlField]: ctx.mcpUrl, headers: { Authorization: 'Bearer ${MEVVCREW_TOKEN}' } }
          : { [urlField]: ctx.mcpUrl, [bearerField]: 'MEVVCREW_TOKEN' }),
      isOurs: (v, ctx) => !!v && (mode === 'bridge' ? Array.isArray(v.args) && v.args.includes('mcp-bridge') : v[urlField] === ctx.mcpUrl),
      wrap: mode === 'bridge' ? null : e.bin,
    }));
  }
  return { adapters: out, problems };
}

function registry(home) {
  const d = loadDeclarative(home);
  const all = [...BUILTIN, ...d.adapters];
  return { all, byId: new Map(all.map((a) => [a.id, a])), problems: d.problems };
}

module.exports = { BUILTIN, MODES, declarativeFile, loadDeclarative, registry };
