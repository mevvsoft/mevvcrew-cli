'use strict';
/* Codex hooks in config.toml ([[hooks.<Event>]] + [[hooks.<Event>.hooks]]) and Codex's hook trust.
 * Measured 20.11.2026 on Codex CLI 0.155.1 (codex app-server hooks/list on fixture homes, and the rust-v0.155.1 source,
 * codex-rs/hooks/src/engine/discovery.rs):
 * - A non-managed hook runs only once the person trusted it. Trust lives in the user config.toml as
 *   [hooks.state."<real path of the hook file>:<event_snake>:<group>:<handler>"] trusted_hash = "sha256:<hex>".
 *   The hash is sha256 of the canonical (sorted keys) JSON of {event_name, matcher, hooks: [{type, command, timeout,
 *   async}]} after Codex's own normalisation (timeout 600 when unset; SessionEnd 1..3 s). A new hook is "untrusted",
 *   a changed one "modified"; the TUI shows "Hooks need review" at start with "Trust all and continue".
 * - The key carries the file and the group's position, so a hook that stays the same text in the same place keeps
 *   its trust (crew update rewrites only the stable launcher the command points at).
 * - Hooks in both hooks.json and config.toml of one folder load, with a startup warning ("prefer a single
 *   representation"); so crew writes where the person's hooks already are, and config.toml when there are none.
 * Writes: the file is copied to config.toml.mevvcrew-backup first; crew appends exactly one block at the end and
 * keeps every other byte; off removes exactly the block's text (or, when someone edited it, exactly crew's groups). */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const files = require('./files.cjs');

const EVENTS = ['PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreCompact', 'PostCompact', 'SessionStart', 'SessionEnd',
  'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt'];
const MARK = ' session-hook ';
const COMMENT = '# mevvCrew';
const NO_MATCHER = ['UserPromptSubmit', 'Stop', 'Interrupt'];
const snake = (ev) => ev.replace(/(?<!^)([A-Z])/g, '_$1').toLowerCase();

/* --- a small TOML line reader: table headers and key = value lines, enough for hooks --- */
// One key path: bare keys, "basic" and 'literal' strings, joined by dots. Returns [segments, rest] or null.
function keyPath(s) {
  const out = [];
  let i = 0;
  for (;;) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    let m;
    if (s[i] === '"') { m = /^"(?:[^"\\]|\\.)*"/.exec(s.slice(i)); if (!m) return null; try { out.push(JSON.parse(m[0])); } catch { return null; } }
    else if (s[i] === "'") { m = /^'[^']*'/.exec(s.slice(i)); if (!m) return null; out.push(m[0].slice(1, -1)); }
    else { m = /^[A-Za-z0-9_-]+/.exec(s.slice(i)); if (!m) return null; out.push(m[0]); }
    i += m[0].length;
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] !== '.') return [out, s.slice(i)];
    i++;
  }
}
function value(raw) {
  const s = raw.trim();
  let m = /^"((?:[^"\\]|\\.)*)"/.exec(s);
  if (m) { try { return JSON.parse(`"${m[1]}"`); } catch { return undefined; } }
  m = /^'([^']*)'/.exec(s);
  if (m) return m[1];
  m = /^[+]?(\d+)\b/.exec(s);
  if (m) return Number(m[1]);
  return undefined;
}
// Every line with what it is: {kind: 'header', array, path} | {kind: 'kv', path (table + key), value} | {kind: 'other'}.
function scan(text) {
  const lines = String(text || '').split(/(?<=\n)/);
  const rows = [];
  let table = [];
  let multi = null;
  for (const line of lines) {
    const body = line.replace(/\r?\n$/, '');
    if (multi) { if ((body.split(multi).length - 1) % 2 === 1) multi = null; rows.push({ line, kind: 'other' }); continue; }
    const h = /^\s*(\[\[?)(.*)$/.exec(body);
    if (h) {
      const array = h[1] === '[[';
      const k = keyPath(h[2]);
      if (k && (array ? /^\]\]\s*(#.*)?$/ : /^\]\s*(#.*)?$/).test(k[1])) { table = k[0]; rows.push({ line, kind: 'header', array, path: k[0] }); continue; }
    }
    const k = /^\s*[A-Za-z0-9_"'-]/.test(body) ? keyPath(body) : null;
    if (k && k[1].startsWith('=')) {
      const raw = k[1].slice(1);
      for (const q of ['"""', "'''"]) if ((raw.split(q).length - 1) % 2 === 1) multi = q;
      rows.push({ line, kind: 'kv', path: [...table, ...k[0]], value: value(raw), raw });
      continue;
    }
    rows.push({ line, kind: 'other' });
  }
  return rows;
}
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// Does config.toml declare any hook event (crew's own block counts)?
function hasHooks(text) {
  return scan(text).some((r) => r.kind !== 'other' && r.path[0] === 'hooks' && (r.path.length === 1 ? r.kind === 'kv' : EVENTS.includes(r.path[1])));
}
// An event declared as a plain array or a single table: crew cannot append [[hooks.<Event>]] to it.
function blocked(text, ev) {
  return scan(text).some((r) => (r.kind === 'kv' && (same(r.path, ['hooks', ev]) || same(r.path, ['hooks'])))
    || (r.kind === 'header' && !r.array && same(r.path, ['hooks', ev])));
}

// The [[hooks.<ev>]] groups in file order: {index, from, to (row indexes), matcher, handlers: [{command, timeout}]}.
function groups(rows, ev) {
  const out = [];
  let cur = null;
  rows.forEach((r, i) => {
    if (r.kind === 'header') {
      if (r.array && same(r.path, ['hooks', ev])) { cur = { index: out.length, from: i, to: i, matcher: undefined, handlers: [] }; out.push(cur); return; }
      if (cur && r.array && same(r.path, ['hooks', ev, 'hooks'])) { cur.handlers.push({}); cur.to = i; return; }
      cur = null;
      return;
    }
    if (!cur) return;
    if (r.kind === 'kv') {
      cur.to = i;
      if (same(r.path, ['hooks', ev, 'matcher'])) cur.matcher = r.value;
      const h = cur.handlers.at(-1);
      if (h && same(r.path, ['hooks', ev, 'hooks', 'command'])) h.command = r.value;
      if (h && same(r.path, ['hooks', ev, 'hooks', 'timeout'])) h.timeout = r.value;
      if (h && same(r.path, ['hooks', ev, 'hooks', 'type'])) h.type = r.value;
    }
  });
  return out;
}
const isOurs = (g, client = 'codex') => g.handlers.some((h) => typeof h.command === 'string' && h.command.includes(MARK) && h.command.includes(`--client ${client}`));

/* --- the block crew writes --- */
const tomlString = (s) => JSON.stringify(String(s));
function block({ kind, events, command, timeout }) {
  const on = kind === 'codex-permission' ? 'crew permission on --client codex' : 'crew mirror on --client codex';
  const off = on.replace(' on ', ' off ');
  const lines = [`${COMMENT} (${on}). ${off} removes these lines. No token is stored here.`];
  events.forEach((ev, i) => {
    if (i) lines.push('');
    lines.push(`[[hooks.${ev}]]`);
    if (ev === 'PostToolUse' || ev === 'PermissionRequest') lines.push('matcher = "*"');
    lines.push('', `[[hooks.${ev}.hooks]]`, 'type = "command"', `command = ${tomlString(command)}`, `timeout = ${timeout}`);
  });
  return lines.join('\n') + '\n';
}

function backup(file) {
  const to = `${file}.mevvcrew-backup`;
  fs.copyFileSync(file, to);
  return to;
}

// Appends crew's block to config.toml. -> {record} | {error}
function install(file, { kind, events, command, timeout }) {
  try {
    const t = files.readText(file);
    for (const ev of events) if (t !== null && blocked(t, ev)) return { error: `${file} declares hooks.${ev} in a form crew cannot add to` };
    const text = block({ kind, events, command, timeout });
    // crew's own older groups of these events go first (one entry per event, like hooks.json).
    const cleaned = t === null ? null : withoutGroups(t, events);
    const base = cleaned !== null ? cleaned : t || '';
    const sep = base === '' ? '' : (base.endsWith('\n') ? '' : '\n') + '\n';
    const saved = t === null ? null : backup(file);
    files.writeText(file, base + sep + text);
    return { record: { kind, format: 'toml', file, events, command, timeout, block: text, sep, created: t === null, backup: saved } };
  } catch (e) { return { error: e.message }; }
}

// The file still holds exactly this block?
function current(record, text) { return !!record && record.format === 'toml' && typeof text === 'string' && text.includes(record.block); }

// Removes crew's block: its exact text when unchanged, else exactly crew's groups (and the comment line above them).
function remove(record) {
  const t = files.readText(record.file);
  if (t === null) return false;
  let next = null;
  for (const cand of [record.sep + record.block, '\n' + record.block, record.block]) {
    const i = cand ? t.lastIndexOf(cand) : -1;
    if (i >= 0) { next = t.slice(0, i) + t.slice(i + cand.length); break; }
  }
  if (next === null) next = withoutGroups(t, record.events || []);
  if (next === null) return false;
  backup(record.file);
  if (record.created && next.trim() === '') fs.unlinkSync(record.file);
  else files.writeText(record.file, next);
  return true;
}
function withoutGroups(text, events) {
  const rows = scan(text);
  const drop = new Set();
  for (const ev of events) for (const g of groups(rows, ev)) if (isOurs(g)) for (let i = g.from; i <= g.to; i++) drop.add(i);
  if (!drop.size) return null;
  // Blank lines between two of crew's groups go with them; so do crew's comment line above and one blank line above it.
  const blank = (i) => rows[i] && rows[i].kind === 'other' && !rows[i].line.trim();
  for (const i of [...drop].sort((a, b) => a - b)) {
    let j = i + 1;
    while (blank(j)) j++;
    if (j > i + 1 && drop.has(j)) for (let k = i + 1; k < j; k++) drop.add(k);
  }
  for (const i of [...drop].sort((a, b) => a - b)) {
    if (drop.has(i - 1)) continue;
    let j = i - 1;
    if (rows[j] && rows[j].line.startsWith(COMMENT)) { drop.add(j); j--; }
    if (blank(j)) drop.add(j);
  }
  return rows.filter((_, i) => !drop.has(i)).map((r) => r.line).join('');
}

/* --- Codex's trust --- */
const canonical = (v) => (Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v);
function normTimeout(ev, t) {
  const n = Number.isInteger(t) ? t : null;
  if (ev === 'SessionEnd' || ev === 'Interrupt') return Math.min(3, Math.max(1, n === null ? 1 : n));
  return Math.max(1, n === null ? 600 : n);
}
// Codex 0.155.1's hook hash (hooks/src/engine/discovery.rs hook_hash + config/src/fingerprint.rs version_for_toml).
function hookHash(ev, matcher, command, timeout) {
  const group = { event_name: snake(ev), hooks: [{ type: 'command', command, timeout: normTimeout(ev, timeout), async: false }] };
  if (!NO_MATCHER.includes(ev) && typeof matcher === 'string') group.matcher = matcher;
  return 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(canonical(group))).digest('hex');
}
const hookKey = (file, ev, group, handler = 0) => `${file}:${snake(ev)}:${group}:${handler}`;
function realFile(file) { try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch { return path.resolve(file); } }

// trusted_hash of one key in config.toml's [hooks.state] (table or dotted-key form), else null.
function trustedHash(configText, key) {
  const rows = scan(configText);
  for (const r of rows) if (r.kind === 'kv' && same(r.path, ['hooks', 'state', key, 'trusted_hash']) && typeof r.value === 'string') return r.value;
  for (const r of rows) {
    if (r.kind === 'kv' && same(r.path, ['hooks', 'state', key])) { const m = /trusted_hash\s*=\s*"([^"]+)"/.exec(r.raw); if (m) return m[1]; }
  }
  return null;
}

// Where crew's hook for this event is and whether Codex trusts it:
// {file, group, key, hash, trusted_hash, trust: 'trusted'|'untrusted'|'modified'} | null (no crew group).
function trustOf({ hookFile, configFile, ev }) {
  const text = files.readText(hookFile);
  if (text === null) return null;
  let found = null;
  if (path.basename(hookFile) === 'hooks.json') {
    let doc;
    try { doc = JSON.parse(text); } catch { return null; }
    const list = doc && doc.hooks && Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : [];
    list.forEach((g, i) => {
      const h = g && Array.isArray(g.hooks) ? g.hooks.find((x) => x && typeof x.command === 'string' && x.command.includes(MARK) && x.command.includes('--client codex')) : null;
      if (h && !found) found = { group: i, handler: g.hooks.indexOf(h), matcher: g.matcher, command: h.command, timeout: h.timeout };
    });
  } else {
    for (const g of groups(scan(text), ev)) {
      if (found || !isOurs(g)) continue;
      const handler = g.handlers.findIndex((h) => typeof h.command === 'string' && h.command.includes(MARK));
      const h = g.handlers[handler];
      found = { group: g.index, handler, matcher: g.matcher, command: h.command, timeout: h.timeout };
    }
  }
  if (!found) return null;
  const key = hookKey(realFile(hookFile), ev, found.group, found.handler);
  const hash = hookHash(ev, found.matcher, found.command, found.timeout);
  const cfg = path.resolve(configFile) === path.resolve(hookFile) ? text : files.readText(configFile);
  const trusted = cfg === null ? null : trustedHash(cfg, key);
  return { file: hookFile, group: found.group, key, hash, trusted_hash: trusted, trust: trusted === hash ? 'trusted' : trusted ? 'modified' : 'untrusted' };
}

module.exports = { EVENTS, scan, hasHooks, blocked, groups, block, install, current, remove, withoutGroups, hookHash, hookKey, trustedHash, trustOf, realFile };
