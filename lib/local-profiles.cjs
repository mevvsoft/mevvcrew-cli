'use strict';
/* Local CLI profiles of this computer (spec 5.21, IAM-12): every Claude Code config dir (CLAUDE_CONFIG_DIR, the
 * ~/.claude-* dirs, ~/.claude) and the Codex home (CODEX_HOME or ~/.codex). Only {client, label, path_hash} leave the
 * computer: label is the directory's base name, path_hash the sha256 of the local id and the real path. The path
 * itself stays here. A directory on the deny list (~/.config/mevvcrew/claude-profile-denylist) is never reported.
 * sync() reports the list (only when it changed) and claims the Pano bindings the owner made for this computer:
 * the new agent's token goes to the keychain, the profile's MCP entry is written, both recorded for disconnect. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const claude = require('../adapters/claude.cjs');
const { request } = require('./http.cjs');
const stateLib = require('./state.cjs');

const CLAUDE_DIR_RE = /^\.claude-[A-Za-z0-9._-]{1,40}$/;

const hashOf = (localId, dir) => crypto.createHash('sha256').update(`${localId}|${dir}`).digest('hex');
const labelOf = (dir) => (path.basename(dir).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'profile');

function discover(ctx, localId) {
  const home = ctx.home;
  const out = [];
  const seen = new Set();
  const add = (client, dir) => {
    let st;
    try { st = fs.statSync(dir); } catch { return; }
    if (!st.isDirectory()) return;
    const r = claude.real(dir);
    if (claude.denied(ctx, r)) return;
    const k = client + ':' + r;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ client, dir: r, label: labelOf(r), path_hash: hashOf(localId, r) });
  };
  if (ctx.env.CLAUDE_CONFIG_DIR) add('claude', claude.expand(home, ctx.env.CLAUDE_CONFIG_DIR));
  let names = [];
  try { names = fs.readdirSync(home); } catch { /* no home */ }
  for (const n of names.sort()) if (CLAUDE_DIR_RE.test(n)) add('claude', path.join(home, n));
  add('claude', path.join(home, '.claude'));
  add('codex', ctx.env.CODEX_HOME ? path.resolve(ctx.env.CODEX_HOME) : path.join(home, '.codex'));
  // AGT-08: an IDE found on this computer (Antigravity, Cursor, VS Code, Windsurf, Zed) is one more local profile, so
  // the owner can connect it from the panel with one click; its settings file is the "path" that only leaves as a hash.
  for (const a of ideAdapters()) {
    if (!a.detect(ctx)) continue;
    const file = a.file(ctx);
    out.push({ client: a.id, dir: file, label: a.id, path_hash: hashOf(localId, file), ide: true });
  }
  return out;
}
const ideAdapters = () => require('../adapters/index.cjs').BUILTIN.filter((a) => a.ide);

// The directories the device flow wired for this computer's own Pano (bindings are known to the server already).
function mainDirs(st) {
  const dirs = new Set();
  for (const rec of (st && st.writes) || []) {
    if (rec.binding) continue;
    if (rec.kind === 'claude-mcp' && rec.dir) dirs.add(claude.real(rec.dir));
    // Codex's config.toml block (Grok's carries adapter 'grok' and is no profile folder).
    if (rec.kind === 'block' && !rec.adapter && rec.file && path.basename(rec.file) === 'config.toml') dirs.add(claude.real(path.dirname(rec.file)));
    if (rec.kind === 'json' && rec.text && rec.file) dirs.add(rec.file);
  }
  return dirs;
}

// What goes to the server: no path.
function reportBody(ctx, st) {
  const main = mainDirs(st);
  return discover(ctx, st.local_id).map((p) => ({ client: p.client, label: p.label, path_hash: p.path_hash, bound: main.has(p.dir) }));
}

// Report (when changed) and claim. `undo` removes one recorded write; `reg` is the adapter registry.
// Returns {reported, claimed: [{label, pano, agent}], missing: n}. Never throws for one bad binding.
async function sync(ctx, st, token, { reg, undo, force = false } = {}) {
  const base = st.url;
  const body = reportBody(ctx, st);
  const sha = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  let reported = false;
  if (force || st.profiles_sha !== sha) {
    const r = await request(base, 'POST', '/api/device/profiles', { json: { profiles: body }, token });
    if (r.status === 200) { st.profiles_sha = sha; reported = true; }
  }
  const out = { reported, claimed: [], missing: 0, failed: 0 };
  const list = await request(base, 'GET', '/api/device/bindings', { token });
  if (list.status !== 200 || !list.body || !Array.isArray(list.body.bindings)) return out;
  const local = discover(ctx, st.local_id);
  for (const b of list.body.bindings) {
    const lp = local.find((p) => p.client === b.client && p.path_hash === b.path_hash);
    const adapter = reg && reg.byId.get(b.client);
    if (!lp || !adapter) { out.missing++; continue; }
    const r = await request(base, 'POST', `/api/device/bindings/${Number(b.id)}/claim`, { json: {}, token });
    if (r.status !== 200 || !r.body || !r.body.agent) { out.failed++; continue; }
    const agent = { name: r.body.agent.name, tool: b.client };
    await ctx.keychain.set(agent.name, r.body.agent.token);
    r.body.agent.token = undefined;
    // A re-claim (after a re-connect) replaces what the last claim of this binding wrote.
    for (const rec of (st.writes || []).filter((w) => w.binding === b.id).reverse()) await undo(rec);
    st.writes = (st.writes || []).filter((w) => w.binding !== b.id);
    st.agents = (st.agents || []).filter((a) => a.binding !== b.id);
    const sub = { ...ctx, opts: { ...ctx.opts, 'claude-config-dir': lp.dir }, env: b.client === 'codex' ? { ...ctx.env, CODEX_HOME: lp.dir } : ctx.env };
    const w = await adapter.install(sub, agent);
    for (const rec of w.records || []) st.writes.push({ ...rec, binding: b.id });
    st.agents.push({ ...agent, binding: b.id, workspace: r.body.workspace });
    out.claimed.push({ label: lp.label, pano: (r.body.workspace && r.body.workspace.label) || '-', agent: agent.name, skipped: w.skipped || null });
  }
  stateLib.savePano(ctx.home, st);
  return out;
}

// Before the device flow: which dirs connect is about to wire (main) and which are extra. Never asks a question:
// a lone ~/.claude that needs a yes counts as main (it is not offered for another Pano in the same approval).
function plannedMain(ctx, tools) {
  const main = new Set();
  if (tools.includes('claude')) {
    const home = ctx.home;
    const pickDir = ctx.opts['claude-config-dir'] ? claude.expand(home, ctx.opts['claude-config-dir'])
      : (ctx.env.CLAUDE_CONFIG_DIR && !claude.denied(ctx, claude.expand(home, ctx.env.CLAUDE_CONFIG_DIR))) ? claude.expand(home, ctx.env.CLAUDE_CONFIG_DIR)
        : fs.existsSync(path.join(home, '.claude-personal')) && !claude.denied(ctx, path.join(home, '.claude-personal')) ? path.join(home, '.claude-personal')
          : path.join(home, '.claude');
    main.add(claude.real(pickDir));
  }
  if (tools.includes('codex')) main.add(claude.real(ctx.env.CODEX_HOME ? path.resolve(ctx.env.CODEX_HOME) : path.join(ctx.home, '.codex')));
  for (const a of ideAdapters()) if (tools.includes(a.id)) main.add(a.file(ctx));
  return main;
}
function forCode(ctx, localId, tools) {
  const main = plannedMain(ctx, tools);
  return discover(ctx, localId).map((p) => ({ client: p.client, label: p.label, path_hash: p.path_hash, main: main.has(p.dir) }));
}

// crew update: the helper command in a bound profile's MCP entry names the runtime copy, which moves to the new
// version's dir. Each binding's entry is written again for the new copy; returns the new records (tagged binding).
async function rewire(ctx, st, reg, undo) {
  const out = [];
  for (const a of (st.agents || []).filter((x) => x.binding)) {
    const old = (st.writes || []).filter((w) => w.binding === a.binding);
    const rec = old.find((w) => w.kind === 'claude-mcp' || w.kind === 'block' || (w.kind === 'json' && w.text));
    const adapter = reg.byId.get(a.tool);
    if (!rec || !adapter) { out.push(...old); continue; }
    const dir = rec.kind === 'claude-mcp' ? rec.dir : path.dirname(rec.file);
    for (const w of [...old].reverse()) await undo(w);
    const sub = { ...ctx, opts: { ...ctx.opts, 'claude-config-dir': dir }, env: a.tool === 'codex' ? { ...ctx.env, CODEX_HOME: dir } : ctx.env };
    const r = await adapter.install(sub, { name: a.name, tool: a.tool });
    for (const w of r.records || []) out.push({ ...w, binding: a.binding });
  }
  return out;
}

module.exports = { discover, reportBody, mainDirs, sync, hashOf, forCode, rewire, ideAdapters };
