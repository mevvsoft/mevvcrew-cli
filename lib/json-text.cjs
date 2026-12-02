'use strict';
/* Byte-preserving edits of a JSON (or JSONC: comments, trailing commas) settings file, for the permission hooks of
 * Claude Code, Qwen Code, Gemini CLI, Factory Droid, Cursor and the like (roadmap ADE-05).
 * A JSON.parse/JSON.stringify round trip rewrites the whole file (key order, spacing, comments). Here the file is
 * read as text with the span of every value, and crew inserts exactly one array item (and, when missing, the
 * members that lead to it) next to what is there. Removing that item takes out exactly the text crew inserted, so
 * on and then off give back the same bytes. Everything else in the file stays as it was. */

class JsonTextError extends Error {}

/* --- a reader that keeps spans --- */
// node: {type: 'object'|'array'|'value', start, end, members?: [{key, start, end, value}], items?: [node]}
function parse(text) {
  const s = String(text);
  let i = 0;
  const fail = (what) => { throw new JsonTextError(`${what} at ${i}`); };
  const skip = () => {
    for (;;) {
      while (i < s.length && /[\s﻿]/.test(s[i])) i++;
      if (s[i] === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
      if (s[i] === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); if (e < 0) fail('open comment'); i = e + 2; continue; }
      return;
    }
  };
  const str = () => {
    const start = i;
    i++;
    while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; if (s[i] === '\n') fail('newline in string'); i++; }
    if (s[i] !== '"') fail('open string');
    i++;
    try { return { value: JSON.parse(s.slice(start, i)), start, end: i }; } catch { return fail('bad string'); }
  };
  const value = () => {
    skip();
    const start = i;
    if (s[i] === '{') {
      i++;
      const members = [];
      for (;;) {
        skip();
        if (s[i] === '}') { i++; return { type: 'object', start, end: i, members }; }
        if (s[i] !== '"') fail('key expected');
        const k = str();
        skip();
        if (s[i] !== ':') fail('colon expected');
        i++;
        const v = value();
        members.push({ key: k.value, start: k.start, end: v.end, value: v });
        skip();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') continue;
        fail('comma expected');
      }
    }
    if (s[i] === '[') {
      i++;
      const items = [];
      for (;;) {
        skip();
        if (s[i] === ']') { i++; return { type: 'array', start, end: i, items }; }
        items.push(value());
        skip();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') continue;
        fail('comma expected');
      }
    }
    if (s[i] === '"') { const x = str(); return { type: 'value', start, end: x.end, json: x.value }; }
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(s.slice(i));
    if (!m) fail('value expected');
    i += m[0].length;
    return { type: 'value', start, end: i, json: JSON.parse(m[0]) };
  };
  const root = value();
  skip();
  if (i < s.length) fail('text after the value');
  return root;
}

// The plain value of a node (comments and trailing commas dropped).
function plain(text, node) {
  if (node.type === 'object') return Object.fromEntries(node.members.map((m) => [m.key, plain(text, m.value)]));
  if (node.type === 'array') return node.items.map((n) => plain(text, n));
  return node.json;
}

/* --- layout --- */
// The indent unit of the file: the whitespace in front of the first member of a multi-line root, else two spaces.
function unitOf(text, root) {
  const first = root && root.type === 'object' && root.members[0];
  if (first) {
    const line = text.lastIndexOf('\n', first.start);
    if (line >= 0) {
      const ws = /^[ \t]*/.exec(text.slice(line + 1))[0];
      if (ws) return ws;
    }
  }
  return '  ';
}
// The leading whitespace of the line a position is on.
function lineIndent(text, pos) {
  const line = text.lastIndexOf('\n', pos - 1);
  return /^[ \t]*/.exec(text.slice(line + 1))[0];
}
const nl = (text) => (text.includes('\r\n') ? '\r\n' : '\n');
function render(value, indent, unit, eol) {
  return JSON.stringify(value, null, unit).split('\n').join(eol + indent);
}

// Where a container's own items sit: the indent of its first item, else its line's indent plus one unit.
function innerIndent(text, node, unit) {
  const first = node.type === 'object' ? node.members[0] : node.items[0];
  if (first && text.lastIndexOf('\n', first.start) > text.lastIndexOf(node.type === 'object' ? '{' : '[', first.start) - 1) {
    const between = text.slice(node.start, first.start);
    if (between.includes('\n')) return lineIndent(text, first.start);
  }
  return lineIndent(text, node.start) + unit;
}

/* --- adding --- */
/** addItem(text, keys, item) -> {text, created: depth of the first key crew added (keys.length = none)}.
 *  Puts `item` last in the array at keys (e.g. ['hooks', 'PermissionRequest']), creating the missing members. text
 *  null or blank: a new file. Throws JsonTextError when a key on the way holds something else. */
function addItem(text, keys, item) {
  const blank = text === null || text === undefined || !String(text).trim();
  if (blank) {
    let v = [item];
    for (let k = keys.length - 1; k >= 0; k--) v = { [keys[k]]: v };
    return { text: JSON.stringify(v, null, 2) + '\n', created: 0, fresh: true };
  }
  const t = String(text);
  const root = parse(t);
  if (root.type !== 'object') throw new JsonTextError('the file is not a JSON object');
  const unit = unitOf(t, root);
  const eol = nl(t);
  let node = root;
  let depth = 0;
  for (; depth < keys.length; depth++) {
    const m = node.members.filter((x) => x.key === keys[depth]).pop();
    if (!m) break;
    node = m.value;
    if (depth < keys.length - 1 && node.type !== 'object') throw new JsonTextError(`${keys.slice(0, depth + 1).join('.')} is not an object`);
    if (depth === keys.length - 1 && node.type !== 'array') throw new JsonTextError(`${keys.join('.')} is not a list`);
  }
  let piece;
  if (depth < keys.length) {
    let v = [item];
    for (let k = keys.length - 1; k > depth; k--) v = { [keys[k]]: v };
    const ind = innerIndent(t, node, unit);
    piece = { ind, body: `${JSON.stringify(keys[depth])}: ${render(v, ind, unit, eol)}`, list: node.members };
  } else {
    const ind = innerIndent(t, node, unit);
    piece = { ind, body: render(item, ind, unit, eol), list: node.items };
  }
  const last = piece.list[piece.list.length - 1];
  let out;
  if (last) out = t.slice(0, last.end) + ',' + eol + piece.ind + piece.body + t.slice(last.end);
  else {
    // An empty {} or []: its inside becomes the new line (the old inside, blank or a comment, is kept after it).
    const open = node.start + 1;
    const close = node.end - 1;
    const inside = t.slice(open, close);
    const closeInd = lineIndent(t, node.start);
    out = t.slice(0, open) + eol + piece.ind + piece.body + (inside.trim() ? inside : '') + eol + closeInd + t.slice(close);
  }
  return { text: out, created: depth, fresh: false };
}

/** setMissing(text, keys, value) -> {text, created, exists, current}. Adds the member at keys (e.g. ['hooksConfig',
 *  'enabled']) only when it is not there; an existing member is left as it is and reported (exists, current). */
function setMissing(text, keys, value) {
  const blank = text === null || text === undefined || !String(text).trim();
  if (blank) {
    let v = value;
    for (let k = keys.length - 1; k >= 0; k--) v = { [keys[k]]: v };
    return { text: JSON.stringify(v, null, 2) + '\n', created: 0, fresh: true, exists: false };
  }
  const t = String(text);
  const root = parse(t);
  if (root.type !== 'object') throw new JsonTextError('the file is not a JSON object');
  const unit = unitOf(t, root);
  const eol = nl(t);
  let node = root;
  let depth = 0;
  for (; depth < keys.length; depth++) {
    if (node.type !== 'object') throw new JsonTextError(`${keys.slice(0, depth).join('.')} is not an object`);
    const m = node.members.filter((x) => x.key === keys[depth]).pop();
    if (!m) break;
    if (depth === keys.length - 1) return { text: t, created: keys.length, exists: true, current: plain(t, m.value) };
    node = m.value;
  }
  if (node.type !== 'object') throw new JsonTextError(`${keys.slice(0, depth).join('.')} is not an object`);
  let v = value;
  for (let k = keys.length - 1; k > depth; k--) v = { [keys[k]]: v };
  const ind = innerIndent(t, node, unit);
  const body = `${JSON.stringify(keys[depth])}: ${render(v, ind, unit, eol)}`;
  const last = node.members[node.members.length - 1];
  let out;
  if (last) out = t.slice(0, last.end) + ',' + eol + ind + body + t.slice(last.end);
  else {
    const open = node.start + 1;
    const close = node.end - 1;
    const inside = t.slice(open, close);
    out = t.slice(0, open) + eol + ind + body + (inside.trim() ? inside : '') + eol + lineIndent(t, node.start) + t.slice(close);
  }
  return { text: out, created: depth, fresh: false, exists: false };
}

/** removeMember(text, keys, {prune, match}) -> {text} | null. Takes out the member at keys (when match(value) holds),
 *  then the objects on the way that crew created (prune of them, from the end) once they are empty. */
function removeMember(text, keys, { prune = 1, match = () => true } = {}) {
  if (text === null || text === undefined || !String(text).trim()) return null;
  let t = String(text);
  let root;
  try { root = parse(t); } catch { return null; }
  const pathTo = (r, depth) => {
    const chain = [r];
    for (const k of keys.slice(0, depth)) {
      const cur = chain[chain.length - 1];
      if (!cur || cur.type !== 'object') return null;
      const m = cur.members.filter((x) => x.key === k).pop();
      if (!m) return null;
      chain.push(m.value);
    }
    return chain;
  };
  const chain = pathTo(root, keys.length);
  if (!chain || !match(plain(t, chain[chain.length - 1]))) return null;
  for (let depth = keys.length; depth > keys.length - Math.max(1, prune) && depth > 0; depth--) {
    const c = pathTo(parse(t), depth);
    if (!c) break;
    const node = c[c.length - 1];
    if (depth < keys.length && !(node.type === 'object' && !node.members.length)) break;
    const parent = c[c.length - 2];
    const idx = parent.members.map((x) => x.key).lastIndexOf(keys[depth - 1]);
    const cut = cutSpan(t, parent, parent.members, idx);
    t = t.slice(0, cut.from) + cut.with + t.slice(cut.to);
  }
  return { text: t };
}

/* --- removing --- */
// The text span to cut for list[idx] so the list stays valid: with the comma before it, or after it when first.
function cutSpan(text, container, list, idx) {
  const n = list[idx];
  if (list.length === 1) {
    const open = container.start + 1;
    const close = container.end - 1;
    // The inside goes; a comment in it stays.
    const inside = text.slice(open, close);
    const before = inside.slice(0, n.start - open);
    const after = inside.slice(n.end - open);
    const keep = (before + after).replace(/,/g, '');
    return { from: open, to: close, with: keep.trim() ? keep : '' };
  }
  if (idx > 0) return { from: list[idx - 1].end, to: n.end, with: '' };
  return { from: n.start, to: list[1].start, with: '' };
}

/** removeItems(text, keys, match, {prune}) -> {text, removed} | null when nothing matched.
 *  Removes every item of the array at keys for which match(plainValue) is true. prune: how many of the keys crew
 *  created (from the end); a list or object crew created goes too once it is empty. */
function removeItems(text, keys, match, { prune = 0 } = {}) {
  if (text === null || text === undefined || !String(text).trim()) return null;
  let t = String(text);
  let root;
  try { root = parse(t); } catch { return null; }
  const chain = [root];
  for (const k of keys) {
    const cur = chain[chain.length - 1];
    if (!cur || cur.type !== 'object') return null;
    const m = cur.members.filter((x) => x.key === k).pop();
    if (!m) return null;
    chain.push(m.value);
  }
  const arr = chain[chain.length - 1];
  if (arr.type !== 'array') return null;
  const hits = arr.items.map((n, i) => (match(plain(t, n)) ? i : -1)).filter((i) => i >= 0);
  if (!hits.length) return null;
  // Right to left, so earlier spans stay where they are.
  let items = arr.items.slice();
  for (const i of hits.reverse()) {
    const c = cutSpan(t, arr, items, i);
    t = t.slice(0, c.from) + c.with + t.slice(c.to);
    items = null;
    // Positions moved: read the array again for the next cut.
    const again = parse(t);
    let node = again;
    for (const k of keys) node = node.members.filter((x) => x.key === k).pop().value;
    items = node.items;
    Object.assign(arr, node);
  }
  // Empty containers crew created go, innermost first.
  for (let depth = keys.length; depth > keys.length - prune && depth > 0; depth--) {
    const r = parse(t);
    const path = [r];
    for (const k of keys.slice(0, depth)) path.push(path[path.length - 1].members.filter((x) => x.key === k).pop().value);
    const node = path[path.length - 1];
    const empty = node.type === 'array' ? !node.items.length : node.type === 'object' ? !node.members.length : false;
    if (!empty) break;
    const parent = path[path.length - 2];
    const idx = parent.members.map((x) => x.key).lastIndexOf(keys[depth - 1]);
    const c = cutSpan(t, parent, parent.members, idx);
    t = t.slice(0, c.from) + c.with + t.slice(c.to);
  }
  return { text: t, removed: hits.length };
}

/** valueAt(text, keys) -> the plain value at keys, or undefined (unreadable file: undefined). */
function valueAt(text, keys) {
  if (text === null || text === undefined || !String(text).trim()) return undefined;
  let node;
  try { node = parse(String(text)); } catch { return undefined; }
  for (const k of keys) {
    if (!node || node.type !== 'object') return undefined;
    const m = node.members.filter((x) => x.key === k).pop();
    if (!m) return undefined;
    node = m.value;
  }
  return plain(String(text), node);
}

/** readable(text) -> true when the text is JSON or JSONC this reader can edit (blank counts). */
function readable(text) {
  if (text === null || text === undefined || !String(text).trim()) return true;
  try { return parse(String(text)).type === 'object'; } catch { return false; }
}

module.exports = { JsonTextError, parse, plain, addItem, setMissing, removeItems, removeMember, valueAt, readable };
