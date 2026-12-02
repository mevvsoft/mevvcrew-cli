'use strict';
/* File edits crew connect makes, all reversible by crew disconnect:
 * - marked text blocks (`# >>> mevvcrew <name> >>>` … `# <<< mevvcrew <name> <<<`) in TOML and shell files
 * - one key in a JSON file, with a backup of the file the first time it is touched
 * Writes are atomic (temp file + rename) and keep the file's mode; new files are 600. */
const fs = require('node:fs');
const path = require('node:path');
const { TOKENISH } = require('./state.cjs');

const markers = (name, comment = '#') => ({ start: `${comment} >>> ${name} >>>`, end: `${comment} <<< ${name} <<<` });

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function writeText(file, text) {
  if (TOKENISH.test(text)) throw new Error(`refusing to write a token into ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  const tmp = `${file}.mevvcrew-${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function blockRe(name, comment) {
  const m = markers(name, comment);
  return new RegExp(`\\n?${escapeRe(m.start)}\\n[^]*?${escapeRe(m.end)}\\n?`, 'g');
}

// Text without our block (to look for a user's own definition outside it).
function withoutBlock(text, name, comment = '#') {
  return String(text || '').replace(blockRe(name, comment), '\n');
}

function hasBlock(file, name, comment = '#') {
  const t = readText(file);
  return t !== null && t.includes(markers(name, comment).start);
}

// Adds or replaces the block; returns the record crew disconnect needs.
function upsertBlock(file, name, body, comment = '#') {
  const m = markers(name, comment);
  const block = `${m.start}\n${body.replace(/\n+$/, '')}\n${m.end}\n`;
  const t = readText(file);
  let next;
  if (t === null) next = block;
  else if (t.includes(m.start)) next = t.replace(blockRe(name, comment), `\n${block}`).replace(/^\n/, '');
  else next = t + (t.endsWith('\n') || t === '' ? '' : '\n') + (t === '' ? '' : '\n') + block;
  writeText(file, next);
  return { kind: 'block', file, name, comment, created: t === null };
}

// Removes exactly our block. A file that only held the block and was created by us is deleted.
function removeBlock(record) {
  const t = readText(record.file);
  if (t === null || !t.includes(markers(record.name, record.comment).start)) return false;
  const next = t.replace(blockRe(record.name, record.comment), '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '\n');
  if (record.created && next.trim() === '') { fs.unlinkSync(record.file); return true; }
  writeText(record.file, next);
  return true;
}

function readJson(file) {
  const t = readText(file);
  if (t === null || !t.trim()) return {};
  return JSON.parse(t);
}

function getAt(obj, pointer) {
  let o = obj;
  for (const k of pointer) { if (!o || typeof o !== 'object' || !(k in o)) return undefined; o = o[k]; }
  return o;
}

// Sets obj[pointer] = value in a JSON file. Backs the file up once (file.mevvcrew-backup) before the first change.
function jsonSet(file, pointer, value) {
  const existed = readText(file) !== null;
  const obj = readJson(file);
  let backup = null;
  if (existed) {
    backup = `${file}.mevvcrew-backup`;
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  }
  let o = obj;
  for (const k of pointer.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object' || Array.isArray(o[k])) o[k] = {};
    o = o[k];
  }
  o[pointer.at(-1)] = value;
  writeText(file, JSON.stringify(obj, null, 2) + '\n');
  return { kind: 'json', file, pointer, created: !existed, backup };
}

// Deletes the key when it still holds what we wrote (`match` returns true for our value). Empty parents go too.
function jsonDelete(record, match = () => true) {
  if (readText(record.file) === null) return false;
  const obj = readJson(record.file);
  const v = getAt(obj, record.pointer);
  if (v === undefined || !match(v)) return false;
  const parents = [obj];
  for (const k of record.pointer.slice(0, -1)) parents.push(parents.at(-1)[k]);
  delete parents.at(-1)[record.pointer.at(-1)];
  for (let i = parents.length - 1; i > 0; i--) {
    if (Object.keys(parents[i]).length) break;
    delete parents[i - 1][record.pointer[i - 1]];
  }
  if (record.created && !Object.keys(obj).length) fs.unlinkSync(record.file);
  else writeText(record.file, JSON.stringify(obj, null, 2) + '\n');
  if (record.backup) { try { fs.unlinkSync(record.backup); } catch { /* already gone */ } }
  return true;
}

module.exports = { markers, readText, writeText, withoutBlock, hasBlock, upsertBlock, removeBlock, readJson, getAt, jsonSet, jsonDelete };
