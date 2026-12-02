'use strict';
/* Agentic IDEs and their CLIs (roadmap AGT-08): Antigravity, Cursor, VS Code (GitHub Copilot agent mode), Windsurf
 * and Zed. Each reads one MCP settings file that may hold comments and trailing commas (JSONC). crew writes one
 * member, `mevvcrew`, with a stdio server that runs `crew mcp-bridge <agent>` (the token is read from the keychain by
 * the bridge, never written to the file). The edit is text-preserving (lib/json-text.cjs): every other byte of the
 * file stays as it was, the file is copied to <file>.mevvcrew-backup before the first change, and crew disconnect
 * takes out exactly what crew put in. A member someone wrote by hand is never overwritten: the value is printed.
 * Detection looks at the file system only (nothing is run): a CLI on PATH, the app bundle (macOS) or the IDE's own
 * settings folder. */
const fs = require('node:fs');
const path = require('node:path');
const files = require('../lib/files.cjs');
const jt = require('../lib/json-text.cjs');
const { which } = require('../lib/detect.cjs');

// Where macOS apps live; CREW_APP_DIRS (path list) replaces them, so a test never sees this computer's apps.
const appDirs = (ctx) => ctx.appDirs
  || (ctx.env && ctx.env.CREW_APP_DIRS !== undefined ? String(ctx.env.CREW_APP_DIRS).split(path.delimiter).filter(Boolean) : ['/Applications', path.join(ctx.home, 'Applications')]);
// The per-user settings root of an Electron app: macOS Application Support, Windows %APPDATA%, else ~/.config.
function appData(ctx) {
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support');
  if (ctx.platform === 'win32') return ctx.env.APPDATA ? path.resolve(ctx.env.APPDATA) : path.join(ctx.home, 'AppData', 'Roaming');
  return ctx.env.XDG_CONFIG_HOME ? path.resolve(ctx.env.XDG_CONFIG_HOME) : path.join(ctx.home, '.config');
}
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The stdio server every IDE adapter writes (spec.value may reshape it).
const bridgeValue = (ctx, agent) => ctx.bridgeEntry(agent.name);
const isBridge = (v) => !!v && typeof v === 'object' && Array.isArray(v.args) && v.args.includes('mcp-bridge');

// spec: {id, name, bins, apps, dirs(ctx), file(ctx), pointer, value(ctx, agent)?, isOurs(v)?, doc}
function ideAdapter(spec) {
  const value = spec.value || bridgeValue;
  const isOurs = spec.isOurs || isBridge;
  const a = {
    id: spec.id,
    name: spec.name,
    bins: spec.bins,
    apps: spec.apps || [],
    ide: true,
    doc: spec.doc,
    headless: false,
    declarative: false,
    file: (ctx) => spec.file(ctx),
    pointer: spec.pointer,
    // Which of the three signs was seen: 'bin', 'app', 'dir' or null.
    seen(ctx) {
      if (spec.bins.some((b) => which(b, { env: ctx.env, platform: ctx.platform }))) return 'bin';
      if (ctx.platform === 'darwin' && a.apps.some((app) => appDirs(ctx).some((d) => isDir(path.join(d, app))))) return 'app';
      if ((spec.dirs ? spec.dirs(ctx) : []).some(isDir)) return 'dir';
      return null;
    },
    detect: (ctx) => !!a.seen(ctx),
    async install(ctx, agent) {
      const file = spec.file(ctx);
      const ptr = ctx.serverName && spec.pointer.at(-1) === 'mevvcrew' ? [...spec.pointer.slice(0, -1), ctx.serverName] : spec.pointer;
      const want = value(ctx, agent);
      const text = files.readText(file);
      if (!jt.readable(text)) return { skipped: ctx.m('json_unreadable', { file }) };
      const existing = jt.valueAt(text, ptr);
      if (existing !== undefined && !isOurs(existing, ctx)) {
        return { skipped: ctx.m('json_exists', { file, key: ptr.join('.') }), print: JSON.stringify(want, null, 2) };
      }
      // Our own member from an earlier connect (another version's helper path) is taken out first, then written again.
      let base = text;
      if (existing !== undefined) {
        const r = jt.removeMember(base, ptr, { prune: ptr.length, match: (v) => isOurs(v, ctx) });
        if (r) base = r.text;
      }
      const set = jt.setMissing(base, ptr, want);
      let backup = null;
      if (text !== null) {
        backup = `${file}.mevvcrew-backup`;
        if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
      }
      files.writeText(file, set.text);
      const record = {
        kind: 'json', text: true, adapter: spec.id, file, pointer: ptr, created: text === null,
        blank: text !== null && !text.trim(), prune: ptr.length - set.created, backup,
      };
      return { method: 'mcp-bridge', records: [record] };
    },
    async remove(ctx, record) {
      if (record.kind === 'block') return files.removeBlock(record);
      const text = files.readText(record.file);
      if (text === null) return false;
      if (!record.text) return files.jsonDelete(record, (v) => isOurs(v, ctx));
      const r = jt.removeMember(text, record.pointer, { prune: Math.max(1, record.prune || 1), match: (v) => isOurs(v, ctx) });
      if (!r) return false;
      const empty = (() => { try { const v = jt.plain(r.text, jt.parse(r.text)); return v && typeof v === 'object' && !Object.keys(v).length; } catch { return false; } })();
      if (empty && record.created) fs.unlinkSync(record.file);
      else files.writeText(record.file, empty && record.blank ? '' : r.text);
      if (record.backup) { try { fs.unlinkSync(record.backup); } catch { /* already gone */ } }
      return true;
    },
  };
  return a;
}

module.exports = { ideAdapter, appData, appDirs, isBridge };
