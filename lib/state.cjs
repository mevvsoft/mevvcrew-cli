'use strict';
/* Local state of a connected device: ~/.mevvcrew/device.json (mode 600). It lists every file block, config entry,
 * keychain account and service crew connect wrote, so crew disconnect can undo exactly that. Never a token. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TOKENISH = /mc_[A-Za-z0-9_-]{20,}/;

const dirOf = (home) => path.join(home, '.mevvcrew');
const fileOf = (home) => path.join(dirOf(home), 'device.json');
const panosDir = (home) => path.join(dirOf(home), 'panos');
const safePanoId = (id) => String(id || '').toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 64) || 'default';
const panoFile = (home, id) => path.join(panosDir(home), `${safePanoId(id)}.json`);

function panoIdOf(st) {
  if (!st || !st.workspace) return null;
  if (typeof st.workspace === 'string') return st.workspace;
  return st.workspace.id ? String(st.workspace.id) : null;
}

function panoLabelOf(st) {
  if (!st || !st.workspace) return '-';
  if (typeof st.workspace === 'string') return st.workspace;
  return st.workspace.label || st.workspace.id || '-';
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeAtomic(file, state) {
  const text = JSON.stringify(state, null, 2) + '\n';
  // Defence in depth: a token-shaped string must never reach this file.
  if (TOKENISH.test(text)) throw new Error('refusing to write a token into device.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function load(home) {
  return readJsonSafe(fileOf(home));
}

function save(home, state) {
  writeAtomic(fileOf(home), state);
}

function remove(home) {
  try { fs.unlinkSync(fileOf(home)); return true; } catch { return false; }
}

function listPanos(home) {
  const out = [];
  const seen = new Set();
  const dir = panosDir(home);
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).sort()) {
      if (!f.endsWith('.json')) continue;
      const st = readJsonSafe(path.join(dir, f));
      const id = panoIdOf(st);
      if (st && st.connected && id && !seen.has(id)) {
        seen.add(id);
        out.push(st);
      }
    }
  }
  const primary = load(home);
  const pid = panoIdOf(primary);
  if (primary && primary.connected && (!pid || !seen.has(pid))) out.unshift(primary);
  return out;
}

function loadPano(home, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return load(home);
  const list = listPanos(home);
  return list.find((st) => String(panoIdOf(st) || '').toLowerCase() === q)
    || list.find((st) => String(panoLabelOf(st) || '').toLowerCase() === q)
    || null;
}

function savePano(home, state, { makeDefault = false } = {}) {
  const id = panoIdOf(state);
  if (id) writeAtomic(panoFile(home, id), state);
  const cur = load(home);
  if (makeDefault || !cur || !cur.connected || panoIdOf(cur) === id) save(home, state);
}

function removePano(home, id) {
  const pid = id ? String(id) : null;
  if (pid) { try { fs.unlinkSync(panoFile(home, pid)); } catch { /* gone */ } }
  try { fs.rmdirSync(panosDir(home)); } catch { /* not empty or gone */ }
  const cur = load(home);
  if (!cur || !pid || panoIdOf(cur) === pid) {
    const rest = listPanos(home).filter((s) => panoIdOf(s) !== pid);
    if (rest.length) save(home, rest[0]);
    else remove(home);
  }
}

function selectPano(home, query) {
  if (query) return loadPano(home, query);
  return load(home) || listPanos(home)[0] || null;
}

const newLocalId = () => crypto.randomUUID();

module.exports = {
  TOKENISH, dirOf, fileOf, panosDir, panoFile, panoIdOf, panoLabelOf,
  load, save, remove, listPanos, loadPano, savePano, removePano, selectPano, newLocalId,
};
