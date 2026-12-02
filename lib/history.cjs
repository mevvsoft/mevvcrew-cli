'use strict';
/* The local cross-CLI session history (roadmap ADE-04). Every Claude Code, Codex, Gemini CLI and
 * OpenCode session on this computer is indexed locally: client, account, id, folder, times, number of turns and the
 * first request as a title (secrets redacted, 80 characters). The index lives in ~/.mevvcrew/history/index.json
 * (0600) and a file (or SQLite db) whose size and time did not change is not read again. `crew history [--search X]
 * [--client c] [--limit n]` lists, newest first, with the command that resumes the session or continues it in the
 * other agent. Nothing is sent to Crew. */
const fs = require('node:fs');
const path = require('node:path');
const accounts = require('./accounts.cjs');
const handoff = require('./handoff.cjs');

const MAX_TITLE = 80;
const CLIENTS = ['claude', 'codex', 'gemini', 'opencode'];
const indexFile = (home) => path.join(home, '.mevvcrew', 'history', 'index.json');
const listDir = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const dirExists = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };

function profilesFor(client, { home, env }) {
  if (client === 'claude' || client === 'codex') return accounts.profiles(client, { home, env });
  const dir = client === 'gemini' ? handoff.geminiDir({ home, env }) : handoff.opencodeDir({ home, env });
  return dirExists(dir) ? [{ client, account: 'default', dir }] : [];
}

function filesOf(p) {
  if (!p || !p.dir) return [];
  if (p.client === 'claude') {
    const root = path.join(p.dir, 'projects');
    return listDir(root).flatMap((d) => listDir(path.join(root, d)).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(root, d, f)));
  }
  if (p.client === 'codex') {
    const root = path.join(p.dir, 'sessions');
    const out = [];
    for (const y of listDir(root)) for (const m of listDir(path.join(root, y))) for (const d of listDir(path.join(root, y, m))) {
      for (const f of listDir(path.join(root, y, m, d))) if (/^rollout-.*\.jsonl$/.test(f)) out.push(path.join(root, y, m, d, f));
    }
    return out;
  }
  if (p.client === 'gemini') return handoff.geminiFiles(p.dir);
  if (p.client === 'opencode') return handoff.opencodeFiles(p.dir);
  return [];
}

function titleOf(s) {
  const first = (s.turns || []).find((t) => t.role === 'user');
  const raw = first ? first.text : (s.title && !/^New session - /.test(s.title) ? s.title : '');
  return raw ? Array.from(handoff.redact(raw.replace(/\s+/g, ' ').trim())).slice(0, MAX_TITLE).join('') : '';
}

function dbStamp(dbFile) {
  let st;
  try { st = fs.statSync(dbFile); } catch { return null; }
  let wal = null;
  try { wal = fs.statSync(dbFile + '-wal'); } catch { /* no wal */ }
  return {
    size: st.size + (wal ? wal.size : 0),
    mtime: Math.max(st.mtimeMs, wal ? wal.mtimeMs : 0),
    birthtimeMs: st.birthtimeMs || st.ctimeMs,
  };
}

/** build({home, env, onRead}) -> the index entries, newest first; the cache is rewritten. */
function build({ home, env = process.env, onRead = () => {} }) {
  let cache = {};
  let dbCache = {};
  let skipCache = {};
  try {
    const doc = JSON.parse(fs.readFileSync(indexFile(home), 'utf8'));
    cache = doc.files || {};
    dbCache = doc.dbs || {};
    skipCache = doc.skipped || {};
  } catch { cache = {}; dbCache = {}; skipCache = {}; }
  const files = {};
  const dbs = {};
  const skipped = {};
  for (const client of CLIENTS) {
    for (const p of profilesFor(client, { home, env })) {
      for (const f of filesOf(p)) {
        if (client === 'opencode' && f.endsWith('.db')) {
          const stamp = dbStamp(f);
          if (!stamp) continue;
          const prevDb = dbCache[f];
          const cached = Object.entries(cache).filter(([k]) => k.startsWith(f + '#'));
          if (prevDb && prevDb.size === stamp.size && prevDb.mtime === stamp.mtime && cached.every(([, v]) => v.size === stamp.size && v.mtime === stamp.mtime)) {
            for (const [k, v] of cached) files[k] = v;
            dbs[f] = prevDb;
            continue;
          }
          onRead(f);
          let sessions;
          try { sessions = handoff.readOpencodeDb(f); } catch { continue; }
          dbs[f] = { size: stamp.size, mtime: stamp.mtime };
          for (const s of sessions) {
            files[`${f}#${s.id}`] = {
              client, account: p.account, dir: p.dir, id: s.id, cwd: s.cwd, turns: s.turns.length, title: titleOf(s),
              size: stamp.size, mtime: stamp.mtime,
              started_at: s.started_at || Math.round(stamp.birthtimeMs),
              updated_at: s.updated_at || Math.round(stamp.mtime),
            };
          }
          continue;
        }
        let st;
        try { st = fs.statSync(f); } catch { continue; }
        const old = cache[f];
        if (old && old.size === st.size && old.mtime === st.mtimeMs) { files[f] = old; continue; }
        const oldSkip = skipCache[f];
        if (oldSkip && oldSkip.size === st.size && oldSkip.mtime === st.mtimeMs) { skipped[f] = oldSkip; continue; }
        onRead(f);
        let s;
        try { s = handoff.readSession(client, f); } catch { continue; }
        if (s.subagent) { skipped[f] = { size: st.size, mtime: st.mtimeMs }; continue; }
        files[f] = {
          client, account: p.account, dir: p.dir, id: s.id || path.basename(f, path.extname(f)),
          cwd: s.cwd, turns: s.turns.length, title: titleOf(s),
          size: st.size, mtime: st.mtimeMs,
          started_at: s.started_at || Math.round(st.birthtimeMs || st.ctimeMs),
          updated_at: s.updated_at || Math.round(st.mtimeMs),
        };
      }
    }
  }
  fs.mkdirSync(path.dirname(indexFile(home)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(indexFile(home), JSON.stringify({ version: 1, files, dbs, skipped }), { mode: 0o600 });
  fs.chmodSync(indexFile(home), 0o600);
  return Object.values(files).sort((a, b) => b.updated_at - a.updated_at);
}

const search = (list, text) => {
  const q = String(text || '').toLocaleLowerCase('tr');
  return q ? list.filter((x) => `${x.title} ${x.cwd || ''} ${x.id || ''}`.toLocaleLowerCase('tr').includes(q)) : list;
};

function resumeCommand(x) {
  if (x.client === 'claude') return `${x.account === 'default' ? '' : `CLAUDE_CONFIG_DIR=${x.dir} `}claude --resume ${x.id}`;
  if (x.client === 'codex') return `${x.account === 'default' ? '' : `CODEX_HOME=${x.dir} `}codex resume ${x.id}`;
  if (x.client === 'gemini') return `gemini --resume ${x.id}`;
  if (x.client === 'opencode') return `opencode --session ${x.id}`;
  return `${x.client} ${x.id}`;
}

/** line(entry) -> one line: client, account, id, date, folder, title, then the resume and continue commands. */
function line(x) {
  const id8 = String(x.id).slice(0, 8);
  const other = x.client === 'claude' ? 'codex' : 'claude';
  const day = Number.isFinite(x.updated_at) ? new Date(x.updated_at).toISOString().slice(0, 16).replace('T', ' ') : '-';
  return `${x.client} ${x.account} ${id8} ${day} ${x.cwd || '-'}  "${x.title}"\n    ${resumeCommand(x)}\n    crew continue --from ${x.client}:${id8} --to ${other}`;
}

async function command(ctx, opts = {}) {
  let list = search(build({ home: ctx.home, env: ctx.env }), opts.search);
  if (opts.client) list = list.filter((x) => x.client === String(opts.client).toLowerCase());
  const n = Math.min(200, Math.max(1, Number(opts.limit) || 20));
  for (const x of list.slice(0, n)) ctx.out(line(x));
  if (!list.length) ctx.out(ctx.m('history_none'));
  return 0;
}

module.exports = { build, filesOf, search, line, command, indexFile };
