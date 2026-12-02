'use strict';
/* Continue a session in another agent (roadmap ADE-02), on this computer only:
 * - the source CLI's own history is read here: Claude Code <config>/projects/<folder>/<session>.jsonl, Codex
 *   <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*-<session>.jsonl (shapes measured 20.11 on 2.1.328 and 0.155);
 *   a line it does not know is skipped, never guessed;
 * - a hand-off brief (the last requests and replies, the files it changed) goes to ~/.mevvcrew/handoff/ (0600) with
 *   secret shapes replaced by [gizli];
 * - the target CLI starts in the session's folder with a short prompt that names the brief file. The brief's text is
 *   never in argv: interactive runs read the file, headless runs get the prompt on stdin.
 * Nothing here talks to Crew: the board only triggers (a continue task for the runner) and sees metadata. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const CLIENTS = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', opencode: 'OpenCode' };
const ID_RE = /^[0-9a-z][0-9a-z_-]{7,63}$/;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const GEMINI_EDIT_TOOLS = new Set(['replace', 'write_file', 'edit_file', 'Edit', 'Write']);
const OPENCODE_EDIT_TOOLS = new Set(['write', 'edit', 'patch', 'multiedit']);
const MAX_FILES = 30;
// A long session file (measured 20.11: Codex logs over 64 MB) is read as its head (meta, folder) and its tail (last turns).
const WHOLE_BYTES = 16 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;
// Secret shapes (the server's lib/secret-guard.js list, kept here because the CLI has no dependencies).
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bmc_[A-Za-z0-9_-]{20,}/g, /\bsk-[A-Za-z0-9_-]{20,}/g, /\bgh[pousr]_[A-Za-z0-9]{30,}/g, /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];
const redact = (s) => SECRETS.reduce((t, re) => t.replace(re, '[gizli]'), String(s));

function readPart(fd, start, n) {
  const buf = Buffer.alloc(n);
  const got = fs.readSync(fd, buf, 0, n, start);
  return buf.toString('utf8', 0, got);
}
function lines(file) {
  const st = fs.statSync(file);
  let text;
  if (st.size <= WHOLE_BYTES) text = fs.readFileSync(file, 'utf8');
  else {
    const fd = fs.openSync(file, 'r');
    try { text = readPart(fd, 0, HEAD_BYTES) + '\n' + readPart(fd, st.size - TAIL_BYTES, TAIL_BYTES); } finally { fs.closeSync(fd); }
  }
  const out = [];
  for (const row of text.split('\n')) {
    if (!row.trim()) continue;
    try { out.push(JSON.parse(row)); } catch { /* not a JSON line: skipped */ }
  }
  return out;
}
const rel = (cwd, f) => (cwd && String(f).startsWith(cwd + '/') ? String(f).slice(cwd.length + 1) : String(f));
const addFile = (files, f) => { if (f && !files.includes(f) && files.length < MAX_FILES) files.push(f); };
const tsOf = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
  if (typeof v === 'string' && v.trim()) { const n = Date.parse(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : null; }
  return null;
};
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
function readTextBounded(file) {
  const st = fs.statSync(file);
  if (st.size <= WHOLE_BYTES) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try { return readPart(fd, 0, HEAD_BYTES) + '\n' + readPart(fd, st.size - TAIL_BYTES, TAIL_BYTES); } finally { fs.closeSync(fd); }
}

/** readClaude(file) -> {client, id, cwd, turns: [{role, text}], files} */
function readClaude(file) {
  const s = { client: 'claude', id: path.basename(file, '.jsonl'), cwd: null, turns: [], files: [] };
  for (const o of lines(file)) {
    if (!o || (o.type !== 'user' && o.type !== 'assistant') || o.isSidechain === true || !o.message) continue;
    if (!s.cwd && typeof o.cwd === 'string') s.cwd = o.cwd;
    const c = o.message.content;
    const texts = [];
    if (typeof c === 'string') texts.push(c);
    else if (Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
        if (b && b.type === 'tool_use' && EDIT_TOOLS.has(b.name) && b.input && typeof b.input.file_path === 'string') addFile(s.files, rel(s.cwd, b.input.file_path));
      }
    }
    const text = texts.join('\n').trim();
    if (text) s.turns.push({ role: o.type, text });
  }
  return s;
}

/** readCodex(file) -> {client, id, cwd, turns, files} */
function readCodex(file) {
  const s = { client: 'codex', id: null, cwd: null, turns: [], files: [] };
  const all = lines(file);
  const typed = all.some((o) => o && o.type === 'event_msg' && o.payload && o.payload.type === 'user_message');
  for (const o of all) {
    const p = o && o.payload;
    if (!p || typeof p !== 'object') continue;
    if (o.type === 'session_meta') { s.id = s.id || p.id || null; s.cwd = s.cwd || p.cwd || null; continue; }
    if (o.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) { s.turns.push({ role: 'user', text: p.message.trim() }); continue; }
    if (o.type !== 'response_item') continue;
    if (p.type === 'message' && (p.role === 'assistant' || (p.role === 'user' && !typed))) {
      const text = (p.content || []).filter((b) => b && typeof b.text === 'string' && (b.type === 'output_text' || b.type === 'input_text'))
        .map((b) => b.text).join('\n').trim();
      if (text && !text.startsWith('<')) s.turns.push({ role: p.role, text });
    }
    if (p.type === 'custom_tool_call' && typeof p.input === 'string') {
      for (const m of p.input.matchAll(/^\*\*\* (?:Update|Add) File: (.+)$/gm)) addFile(s.files, rel(s.cwd, m[1].trim()));
    }
  }
  if (!s.id) { const m = /([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/.exec(file); s.id = m ? m[1] : null; }
  return s;
}

function geminiProjectRoot(file) {
  const chatsDir = path.dirname(file);
  if (path.basename(chatsDir) !== 'chats') return null;
  const projectDir = path.dirname(chatsDir);
  const rootFile = path.join(projectDir, '.project_root');
  try {
    const raw = fs.readFileSync(rootFile, 'utf8').trim();
    if (raw) return raw;
  } catch { /* no .project_root */ }
  const projectsFile = path.join(path.dirname(path.dirname(projectDir)), 'projects.json');
  const doc = (() => { try { return JSON.parse(fs.readFileSync(projectsFile, 'utf8')); } catch { return null; } })();
  if (doc && doc.projects && typeof doc.projects === 'object') {
    const slug = path.basename(projectDir);
    const match = Object.entries(doc.projects).find(([, v]) => v === slug);
    if (match && match[0]) return match[0];
  }
  return null;
}

function geminiTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => {
    if (typeof p === 'string') return p;
    if (p && typeof p === 'object' && !p.thought && typeof p.text === 'string') return p.text;
    return '';
  }).join('');
}

function applyGeminiPatch(byId, patch) {
  const existing = patch && typeof patch.id === 'string' ? byId.get(patch.id) : null;
  if (!existing) return;
  if ('content' in patch && patch.content !== undefined) existing.content = patch.content;
  if (Array.isArray(patch.toolCalls) && Array.isArray(existing.toolCalls)) {
    for (const tp of patch.toolCalls) {
      const tc = tp && existing.toolCalls.find((t) => t.id === tp.id);
      if (tc && 'result' in tp) tc.result = tp.result;
    }
  }
}

function parseGeminiMessages(file) {
  const raw = readTextBounded(file);
  const trimmed = raw.trim();
  if (file.endsWith('.json') || (trimmed.startsWith('{') && !trimmed.includes('\n'))) {
    const doc = safeJson(trimmed);
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
      return { meta: doc, msgs: Array.isArray(doc.messages) ? doc.messages : [] };
    }
  }
  let meta = {};
  const byId = new Map();
  for (const row of raw.split('\n')) {
    if (!row.trim()) continue;
    const rec = safeJson(row);
    if (!rec || typeof rec !== 'object') continue;
    if (typeof rec.$rewindTo === 'string') {
      let cut = false;
      for (const k of [...byId.keys()]) { if (k === rec.$rewindTo) cut = true; if (cut) byId.delete(k); }
      if (!cut) byId.clear();
    } else if (rec.$patch && typeof rec.$patch === 'object') {
      const p = rec.$patch;
      if (typeof p.id === 'string') applyGeminiPatch(byId, p);
      if (Array.isArray(p.updates)) for (const u of p.updates) applyGeminiPatch(byId, u);
      if (Array.isArray(p.removeIds)) for (const id of p.removeIds) if (typeof id === 'string') byId.delete(id);
    } else if (typeof rec.id === 'string') {
      byId.set(rec.id, rec);
    } else if (rec.$set && typeof rec.$set === 'object') {
      if (Array.isArray(rec.$set.messages)) {
        byId.clear();
        for (const m of rec.$set.messages) if (m && typeof m.id === 'string') byId.set(m.id, m);
      }
      meta = { ...meta, ...rec.$set };
    } else if (typeof rec.sessionId === 'string' || typeof rec.startTime === 'string' || Array.isArray(rec.messages)) {
      meta = { ...meta, ...rec };
      if (Array.isArray(rec.messages)) for (const m of rec.messages) if (m && typeof m.id === 'string') byId.set(m.id, m);
    }
  }
  return { meta, msgs: [...byId.values()] };
}

/** readGemini(file) -> {client, id, cwd, turns: [{role, text}], files, title?, started_at?, updated_at?, subagent?} */
function readGemini(file) {
  const { meta, msgs } = parseGeminiMessages(file);
  const cwd = (typeof meta.cwd === 'string' && meta.cwd) || geminiProjectRoot(file)
    || (Array.isArray(meta.directories) && typeof meta.directories[0] === 'string' ? meta.directories[0] : null);
  const nameMatch = /([0-9a-f]{8,})\.jsonl?$/.exec(path.basename(file));
  const id = (typeof meta.sessionId === 'string' && meta.sessionId) || (nameMatch ? nameMatch[1] : path.basename(file).replace(/\.jsonl?$/, ''));
  const s = {
    client: 'gemini', id, cwd, turns: [], files: [],
    title: typeof meta.summary === 'string' && meta.summary.trim() ? meta.summary.trim() : null,
    started_at: tsOf(meta.startTime), updated_at: tsOf(meta.lastUpdated),
    subagent: meta.kind === 'subagent',
  };
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    const role = m.type === 'user' || m.role === 'user' ? 'user'
      : (m.type === 'gemini' || m.type === 'model' || m.role === 'assistant' || m.role === 'model') ? 'assistant' : null;
    if (!role) continue;
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        const fc = p && p.functionCall;
        if (fc && GEMINI_EDIT_TOOLS.has(fc.name) && fc.args) addFile(s.files, rel(s.cwd, fc.args.file_path || fc.args.path));
      }
    }
    if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        if (tc && GEMINI_EDIT_TOOLS.has(tc.name) && tc.args) addFile(s.files, rel(s.cwd, tc.args.file_path || tc.args.path));
      }
    }
    const text = geminiTextOf(m.content).trim();
    if (!text) continue;
    if (role === 'user' && (text.startsWith('<session_context>') || text.startsWith('<hook_context>'))) continue;
    s.turns.push({ role, text });
  }
  return s;
}

function opencodeBuildSession(meta, messages) {
  let cwd = (typeof meta.directory === 'string' && meta.directory) || null;
  const s = {
    client: 'opencode',
    id: meta.id || null,
    cwd,
    title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : null,
    turns: [],
    files: [],
    started_at: tsOf(meta.started_at),
    updated_at: tsOf(meta.updated_at),
    subagent: !!meta.subagent,
  };
  for (const msg of messages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
    if (!s.cwd && msg.cwd) s.cwd = msg.cwd;
    const texts = [];
    for (const p of msg.parts || []) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' && typeof p.text === 'string' && !p.synthetic && !p.ignored) texts.push(p.text);
      if (p.type === 'tool' && OPENCODE_EDIT_TOOLS.has(p.tool) && p.state && p.state.input) {
        addFile(s.files, rel(s.cwd, p.state.input.filePath || p.state.input.path));
      }
    }
    const text = texts.join('\n').trim();
    if (text) s.turns.push({ role: msg.role, text });
  }
  return s;
}

function sqliteDatabaseSync() {
  try { return require('node:sqlite').DatabaseSync || null; } catch { return null; }
}

/** readOpencodeDb(dbFile, {sessionId}?) -> array of sessions from OpenCode's SQLite database. */
function readOpencodeDb(dbFile, { sessionId } = {}) {
  const DatabaseSync = sqliteDatabaseSync();
  if (!DatabaseSync || !fs.existsSync(dbFile)) return [];
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const sessions = sessionId
      ? db.prepare('SELECT * FROM session WHERE id = ?').all(sessionId)
      : db.prepare('SELECT * FROM session ORDER BY time_updated DESC').all();
    const active = sessions.filter((r) => r && !r.parent_id && !r.time_archived);
    if (!active.length) return [];
    let msgRows = [];
    let partRows = [];
    try {
      msgRows = sessionId
        ? db.prepare('SELECT id, session_id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC').all(sessionId)
        : db.prepare('SELECT id, session_id, time_created, data FROM message ORDER BY time_created ASC, id ASC').all();
    } catch { msgRows = []; }
    try {
      partRows = sessionId
        ? db.prepare('SELECT id, message_id, session_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC').all(sessionId)
        : db.prepare('SELECT id, message_id, session_id, time_created, data FROM part ORDER BY time_created ASC, id ASC').all();
    } catch { partRows = []; }
    const partsByMsg = new Map();
    for (const pr of partRows) {
      const pData = safeJson(pr.data);
      if (!pData) continue;
      let arr = partsByMsg.get(pr.message_id);
      if (!arr) { arr = []; partsByMsg.set(pr.message_id, arr); }
      arr.push(pData);
    }
    const msgsBySession = new Map();
    for (const mr of msgRows) {
      const mData = safeJson(mr.data);
      if (!mData) continue;
      let arr = msgsBySession.get(mr.session_id);
      if (!arr) { arr = []; msgsBySession.set(mr.session_id, arr); }
      arr.push({ role: mData.role, cwd: mData.path && mData.path.cwd, parts: partsByMsg.get(mr.id) || [] });
    }
    return active.map((r) => opencodeBuildSession({
      id: r.id, directory: r.directory, title: r.title, started_at: r.time_created, updated_at: r.time_updated,
    }, msgsBySession.get(r.id) || []));
  } finally {
    db.close();
  }
}

function readOpencodeLegacyJson(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!doc || typeof doc !== 'object') throw new Error('invalid opencode session');
  if (doc.info && Array.isArray(doc.messages)) {
    const t = doc.info.time || {};
    return opencodeBuildSession({
      id: doc.info.id, directory: doc.info.directory, title: doc.info.title,
      started_at: t.created, updated_at: t.updated, subagent: !!doc.info.parentID || !!t.archived,
    }, doc.messages.map((m) => ({
      role: m && m.info && m.info.role,
      cwd: m && m.info && m.info.path && m.info.path.cwd,
      parts: (m && m.parts) || [],
    })));
  }
  const t = doc.time || {};
  const id = doc.id || path.basename(file, '.json');
  const storageRoot = path.dirname(path.dirname(path.dirname(file)));
  const msgDir = path.join(storageRoot, 'message', id);
  const rawMsgs = listDir(msgDir).filter((f) => f.endsWith('.json'))
    .map((f) => safeJson(fs.readFileSync(path.join(msgDir, f), 'utf8')))
    .filter(Boolean)
    .sort((a, b) => ((a.time && a.time.created) || 0) - ((b.time && b.time.created) || 0) || String(a.id || '').localeCompare(String(b.id || '')));
  const msgs = rawMsgs.map((m) => {
    const partDir = path.join(storageRoot, 'part', String(m.id || ''));
    const parts = listDir(partDir).filter((f) => f.endsWith('.json'))
      .map((f) => safeJson(fs.readFileSync(path.join(partDir, f), 'utf8')))
      .filter(Boolean)
      .sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
    return { role: m.role, cwd: m.path && m.path.cwd, parts };
  });
  return opencodeBuildSession({
    id, directory: doc.directory, title: doc.title, started_at: t.created, updated_at: t.updated,
    subagent: !!doc.parentID || !!t.archived,
  }, msgs);
}

/** readOpencode(file) -> {client, id, cwd, turns, files, title?, started_at?, updated_at?, subagent?} */
function readOpencode(file) {
  const s = String(file || '');
  const dbIdx = s.lastIndexOf('.db#');
  if (dbIdx >= 0) {
    const found = readOpencodeDb(s.slice(0, dbIdx + 3), { sessionId: s.slice(dbIdx + 4) })[0];
    if (!found) throw new Error('opencode session not found');
    return found;
  }
  if (s.endsWith('.db')) {
    const found = readOpencodeDb(s)[0];
    if (!found) throw new Error('opencode session not found');
    return found;
  }
  return readOpencodeLegacyJson(s);
}

const READERS = { claude: readClaude, codex: readCodex, gemini: readGemini, opencode: readOpencode };
const readSession = (client, file) => {
  const fn = READERS[client];
  if (!fn) throw new Error(`unsupported client ${client}`);
  return fn(file);
};

/* --- where the sessions are --- */
const claudeDir = ({ home, env = process.env, claudeConfigDir }) => claudeConfigDir || env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
const codexDir = ({ home, env = process.env }) => env.CODEX_HOME || path.join(home, '.codex');
const geminiDir = ({ home, env = process.env }) => (env.GEMINI_CLI_HOME ? path.join(path.resolve(env.GEMINI_CLI_HOME), '.gemini') : path.join(home, '.gemini'));
const opencodeDir = ({ home, env = process.env }) => path.join(env.XDG_DATA_HOME ? path.resolve(env.XDG_DATA_HOME) : path.join(home, '.local', 'share'), 'opencode');
const listDir = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const listDirEntries = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const newest = (fileList) => fileList.sort((a, b) => mtime(b) - mtime(a))[0] || null;
function codexFiles(dir) {
  const root = path.join(dir, 'sessions');
  const out = [];
  for (const y of listDir(root)) for (const m of listDir(path.join(root, y))) for (const d of listDir(path.join(root, y, m))) {
    for (const f of listDir(path.join(root, y, m, d))) if (/^rollout-.*\.jsonl$/.test(f)) out.push(path.join(root, y, m, d, f));
  }
  return out;
}
function geminiFiles(dir) {
  const root = path.join(dir, 'tmp');
  const out = [];
  for (const proj of listDirEntries(root)) {
    if (!proj.isDirectory()) continue;
    const chats = path.join(root, proj.name, 'chats');
    for (const e of listDirEntries(chats)) {
      if (e.isFile() && /\.jsonl?$/.test(e.name)) out.push(path.join(chats, e.name));
    }
  }
  return out;
}
function opencodeFiles(dir) {
  const out = [];
  const dbFile = path.join(dir, 'opencode.db');
  try { if (fs.statSync(dbFile).isFile()) out.push(dbFile); } catch { /* no sqlite db */ }
  const sessRoot = path.join(dir, 'storage', 'session');
  for (const proj of listDirEntries(sessRoot)) {
    if (!proj.isDirectory()) continue;
    const pDir = path.join(sessRoot, proj.name);
    for (const e of listDirEntries(pDir)) {
      if (e.isFile() && e.name.endsWith('.json')) out.push(path.join(pDir, e.name));
    }
  }
  return out;
}
function firstMeta(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const o = JSON.parse(buf.toString('utf8', 0, n).split('\n')[0]);
    return o && o.type === 'session_meta' ? o.payload || {} : {};
  } catch { return {}; }
}

/** findSession({client, id?, cwd?, home, env, claudeConfigDir?}) -> file or null. id: at least the first 8 characters. */
function findSession({ client, id, cwd, home, env = process.env, claudeConfigDir }) {
  const want = id ? String(id).toLowerCase() : null;
  if (want && !ID_RE.test(want)) return null;
  if (client === 'claude') {
    const root = path.join(claudeDir({ home, env, claudeConfigDir }), 'projects');
    if (want) {
      for (const p of listDir(root)) for (const f of listDir(path.join(root, p))) if (f.endsWith('.jsonl') && f.toLowerCase().startsWith(want)) return path.join(root, p, f);
      return null;
    }
    if (!cwd) return null;
    const folder = path.join(root, String(cwd).replace(/[^A-Za-z0-9]/g, '-'));
    return newest(listDir(folder).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(folder, f)));
  }
  if (client === 'codex') {
    const all = codexFiles(codexDir({ home, env }));
    if (want) return all.find((f) => path.basename(f).toLowerCase().includes('-' + want)) || null;
    if (!cwd) return null;
    return newest(all.filter((f) => firstMeta(f).cwd === cwd));
  }
  if (client === 'gemini') {
    const all = geminiFiles(geminiDir({ home, env }));
    if (want) {
      for (const f of all) {
        try {
          const s = readGemini(f);
          if (!s.subagent && s.id && s.id.toLowerCase().startsWith(want)) return f;
        } catch { /* unreadable session */ }
      }
      return null;
    }
    if (!cwd) return null;
    return newest(all.filter((f) => { try { const s = readGemini(f); return !s.subagent && s.cwd === cwd; } catch { return false; } }));
  }
  if (client === 'opencode') {
    const dir = opencodeDir({ home, env });
    const dbFile = path.join(dir, 'opencode.db');
    const DatabaseSync = sqliteDatabaseSync();
    if (DatabaseSync && fs.existsSync(dbFile)) {
      try {
        const db = new DatabaseSync(dbFile, { readOnly: true });
        try {
          const rows = db.prepare('SELECT id, directory, parent_id, time_archived, time_updated FROM session ORDER BY time_updated DESC').all();
          const active = rows.filter((r) => r && !r.parent_id && !r.time_archived);
          if (want) {
            const hit = active.find((r) => String(r.id || '').toLowerCase().startsWith(want));
            if (hit) return `${dbFile}#${hit.id}`;
          } else if (cwd) {
            const hit = active.find((r) => r.directory === cwd);
            if (hit) return `${dbFile}#${hit.id}`;
          }
        } finally { db.close(); }
      } catch { /* invalid or unreadable sqlite db */ }
    }
    const jsonFiles = opencodeFiles(dir).filter((f) => f.endsWith('.json'));
    if (want) {
      for (const f of jsonFiles) {
        try {
          const s = readOpencode(f);
          if (!s.subagent && s.id && s.id.toLowerCase().startsWith(want)) return f;
        } catch { /* unreadable */ }
      }
      return null;
    }
    if (!cwd) return null;
    return newest(jsonFiles.filter((f) => { try { const s = readOpencode(f); return !s.subagent && s.cwd === cwd; } catch { return false; } }));
  }
  return null;
}

/** brief(session, {maxTurns, maxChars}) -> the hand-off text (markdown, secrets redacted). */
function brief(s, { maxTurns = 12, maxChars = 1200 } = {}) {
  const cut = (t) => { const a = Array.from(t); return a.length > maxChars ? a.slice(0, maxChars).join('') + ' […]' : t; };
  const turns = s.turns.slice(-maxTurns);
  const out = [
    '# Hand-off brief (Crew, ADE-02)', '',
    `- Source: ${CLIENTS[s.client] || s.client} session ${String(s.id || '').slice(0, 8)}`,
    `- Folder: ${s.cwd || '-'}`,
    `- Files changed: ${s.files.length ? s.files.join(', ') : '-'}`, '',
    '## Last turns', '',
  ];
  for (const t of turns) out.push(`**${t.role === 'user' ? 'User' : 'Agent'}:**`, '', cut(t.text), '');
  out.push('## What to do', '', 'Check the folder (git status, the files above), then go on from the last request. Ask before anything that acts outside.', '');
  return redact(out.join('\n'));
}

/** writeBrief(home, text) -> the file path (~/.mevvcrew/handoff/<time>-<random>.md, 0600). */
function writeBrief(home, text) {
  const dir = path.join(home, '.mevvcrew', 'handoff');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}.md`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

const promptFor = (source, file) => `Continue the work of a ${CLIENTS[source] || source} session. Read the hand-off brief at ${file} first, then go on from its last request.`;

/** launch(target, {prompt, headless, cwd}) -> {cmd, args, input?}. Headless uses each CLI's own non-interactive form. */
function launch(target, { prompt, headless = false, cwd } = {}) {
  if (!CLIENTS[target]) throw new Error(`unsupported target ${target}`);
  if (target === 'gemini') return { cmd: 'gemini', args: [headless ? '-p' : '-i', prompt] };
  if (target === 'opencode') return { cmd: 'opencode', args: headless ? ['run', prompt] : ['--prompt', prompt] };
  if (!headless) return { cmd: target, args: [prompt] };
  if (target === 'codex') return { cmd: 'codex', args: ['exec', '-C', cwd, '--sandbox', 'workspace-write', '-'], input: prompt };
  return { cmd: 'claude', args: ['-p'], input: prompt };
}

/** prepare({from, id, cwd, home, env, claudeConfigDir}) -> {session, file} or {error}. Shared by crew continue and the runner. */
function prepare({ from, id, cwd, home, env, claudeConfigDir }) {
  const file = findSession({ client: from, id, cwd, home, env, claudeConfigDir });
  if (!file) return { error: 'not_found' };
  let session;
  try { session = readSession(from, file); } catch { return { error: 'unreadable' }; }
  if (!session.turns.length) return { error: 'empty' };
  return { session, file: writeBrief(home, brief(session)) };
}

/** crew continue --from <client>[:<session>] --to <client> [--cwd DIR] [--headless] [--dry-run] */
async function continueCommand(ctx, opts = {}) {
  const { m, out } = ctx;
  const [from, id] = String(opts.from || '').split(':');
  const to = String(opts.to || '');
  if (!CLIENTS[from] || !CLIENTS[to] || from === to) { out(m('continue_usage')); return 2; }
  const cwd = opts.cwd ? path.resolve(String(opts.cwd)) : (id ? null : (ctx.cwd || process.cwd()));
  const r = prepare({ from, id, cwd, home: ctx.home, env: ctx.env, claudeConfigDir: opts['claude-config-dir'] });
  if (r.error) { out(m('continue_not_found', { from: CLIENTS[from], reason: r.error })); return 1; }
  const where = cwd || r.session.cwd;
  const l = launch(to, { prompt: promptFor(from, r.file), headless: !!opts.headless, cwd: where });
  out(m('continue_ready', { file: r.file, to: CLIENTS[to], cwd: where || '-' }));
  if (opts['dry-run']) { out(`${l.cmd} ${l.args.map((a) => JSON.stringify(a)).join(' ')}`); return 0; }
  const spawn = ctx.spawn || ((cmd, args, o) => spawnSync(cmd, args, o));
  const res = spawn(l.cmd, l.args, { cwd: where || undefined, stdio: l.input ? ['pipe', 'inherit', 'inherit'] : 'inherit', input: l.input, env: ctx.env, windowsHide: true });
  if (res && res.error) { out(m('continue_failed', { to: CLIENTS[to], reason: res.error.code || res.error.message })); return 1; }
  return res && Number.isInteger(res.status) ? res.status : 0;
}

module.exports = {
  CLIENTS, redact, readClaude, readCodex, readGemini, readOpencode, readOpencodeDb, readSession,
  geminiDir, opencodeDir, geminiFiles, opencodeFiles,
  findSession, brief, writeBrief, promptFor, launch, prepare, continueCommand,
};
