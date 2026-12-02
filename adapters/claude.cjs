'use strict';
/* Claude Code (spec 5.17). A user-scope `mevvcrew` HTTP MCP server whose header comes from `headersHelper`
 * (`crew mcp-headers <agent>` reads the keychain). Measured 18.11.2026 on Claude Code 2.1.327: both
 * `${MEVVCREW_TOKEN}` header expansion and headersHelper sent the header in `claude mcp list` and at `claude -p`
 * start-up. The helper is used anyway: with it the token is never in the session's environment, so the commands the
 * session runs cannot read it.
 * Profile: --claude-config-dir, else CLAUDE_CONFIG_DIR, else ~/.claude-personal, else ~/.claude only after an
 * explicit yes (default no). A directory in ~/.config/mevvcrew/claude-profile-denylist is never written. */
const fs = require('node:fs');
const path = require('node:path');
const files = require('../lib/files.cjs');
const { which } = require('../lib/detect.cjs');

const NAME = 'mevvcrew';

function expand(home, p) {
  const s = String(p || '').trim();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return path.resolve(s);
}
function real(p) { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }
function denylistFile(ctx) { return path.join(ctx.home, '.config', 'mevvcrew', 'claude-profile-denylist'); }
function denylist(ctx) {
  const t = files.readText(denylistFile(ctx));
  if (!t) return new Set();
  return new Set(t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => real(expand(ctx.home, l))));
}
const denied = (ctx, dir) => denylist(ctx).has(real(dir));

// -> {dir, isDefault, config} or {skip: reason}
async function resolveProfile(ctx) {
  const home = ctx.home;
  const def = path.join(home, '.claude');
  const pick = (dir, isDefault) => ({ dir, isDefault, config: isDefault ? path.join(home, '.claude.json') : path.join(dir, '.claude.json') });
  if (ctx.opts['claude-config-dir']) {
    const dir = expand(home, ctx.opts['claude-config-dir']);
    if (denied(ctx, dir)) return { skip: ctx.m('claude_denied', { dir }) };
    return pick(dir, real(dir) === real(def));
  }
  if (ctx.env.CLAUDE_CONFIG_DIR) {
    const dir = expand(home, ctx.env.CLAUDE_CONFIG_DIR);
    if (!denied(ctx, dir)) return pick(dir, false);
  }
  const personal = path.join(home, '.claude-personal');
  if (fs.existsSync(personal) && !denied(ctx, personal)) return pick(personal, false);
  if ((fs.existsSync(def) || fs.existsSync(path.join(home, '.claude.json'))) && !denied(ctx, def)) {
    if (await ctx.ask(ctx.m('claude_default_q'))) return pick(def, true);
    return { skip: ctx.m('claude_default_no') };
  }
  return { skip: ctx.m('claude_no_profile') };
}

function envFor(ctx, profile) {
  const env = { ...ctx.env };
  if (profile.isDefault) delete env.CLAUDE_CONFIG_DIR; else env.CLAUDE_CONFIG_DIR = profile.dir;
  return env;
}
function current(profile, name = NAME) {
  try { return files.getAt(files.readJson(profile.config), ['mcpServers', name]); } catch { return undefined; }
}
const ours = (entry) => !!(entry && typeof entry.headersHelper === 'string' && / mcp-headers /.test(entry.headersHelper + ' '));

module.exports = {
  id: 'claude',
  bins: ['claude'],
  headless: true,
  detect: (ctx) => !!which('claude', { env: ctx.env, platform: ctx.platform }),
  resolveProfile,
  denylistFile,
  denied,
  real,
  expand,

  async install(ctx, agent) {
    const profile = await resolveProfile(ctx);
    if (profile.skip) return { skipped: profile.skip };
    const name = ctx.serverName || NAME;
    const entry = { type: 'http', url: ctx.mcpUrl, headersHelper: ctx.helperCmd(agent.name) };
    const existing = current(profile, name);
    if (existing && !ours(existing)) {
      return { skipped: ctx.m('claude_exists', { dir: profile.dir }), print: `claude mcp add-json -s user ${name} '${JSON.stringify(entry)}'` };
    }
    const env = envFor(ctx, profile);
    if (existing) await ctx.run('claude', ['mcp', 'remove', '-s', 'user', name], { env });
    const r = await ctx.run('claude', ['mcp', 'add-json', '-s', 'user', name, JSON.stringify(entry)], { env });
    if (r.code !== 0 || !ours(current(profile, name))) return { skipped: ctx.m('claude_failed', { code: r.code }) };
    return { method: 'headersHelper', records: [{ kind: 'claude-mcp', name, dir: profile.dir, isDefault: profile.isDefault, config: profile.config }] };
  },

  // Removes the entry only while it is still ours. Without the claude binary the JSON key is removed directly.
  async remove(ctx, record) {
    const name = record.name || NAME;
    if (!ours(current(record, name))) return false;
    if (which('claude', { env: ctx.env, platform: ctx.platform })) {
      const r = await ctx.run('claude', ['mcp', 'remove', '-s', 'user', name], { env: envFor(ctx, record) });
      if (r.code === 0 && !current(record, name)) return true;
    }
    return files.jsonDelete({ file: record.config, pointer: ['mcpServers', name] }, ours);
  },

  // Unattended run (Task 20 runner); permission prompts stay on, no skip-permissions flag ever.
  headlessCommand(ctx, { prompt }) { return { cmd: 'claude', args: ['-p'], stdin: prompt }; },
};
