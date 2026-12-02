'use strict';
/* Which Crew project a local session works on (ADE-06). It is decided on this device, against
 * the Pano's project index (GET /api/session/projects: each project the agent may work on, with the repository address
 * keys of its "Depo adresi"), in this order:
 *   1. CREW_PROJECT (crew launch --project), when it names a project of the index;
 *   2. git: the folder's repository (a worktree resolves to its main repository through `git rev-parse
 *      --git-common-dir`); each remote URL, origin first, as a host/path key against the projects' repository keys;
 *   3. a `.crew/project` file (one slug, `crew project link`), looked up from the folder upwards: to the worktree's top,
 *      then the main repository's top inside git; to the home folder outside git (docs/design/project-workspaces.md 3);
 *   4. the main repository's folder name equal to a slug (outside git: the folder's own name).
 * Privacy: only a matched slug leaves the device, with the worktree folder's name as its lane. A folder
 * that matches no project, inside git or not (the ~/Repos/private/client-app case), is closed: the session hook sends nothing
 * at all for it (no run, no step, no tool name, no count, no limit), and it does not even ask Crew for the index: the
 * pulse keeps the index fresh (refresh()), the hook only reads it. The device's "Projeyle eşleşmeyen oturumlar" setting
 * may instead send such a session to the `genel` project (UNMATCHED_GENERAL). Paths, remote URLs and the names of
 * unmatched folders never leave this module; the session file keeps only a hash of the folder. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const INDEX_TTL_MS = 5 * 60 * 1000;
const PLACE_TTL_MS = 5 * 60 * 1000;
const GIT_TIMEOUT_MS = 3000;
const MAX_PROJECTS = 500;
const SEG_RE = /^[a-z0-9._~-]+$/;

const slugOf = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const hintOf = (v) => (SLUG_RE.test(v) ? v : null);

// A repository address as "host/path", lower case, without scheme, user, password, port or ".git": the SSH and HTTPS
// addresses of one repository give one key. null when it is not a repository address (a local path, a bare word).
function repoKey(url) {
  const s = String(url || '').trim();
  if (!s || s.length > 500 || /\s/.test(s)) return null;
  let host;
  let p;
  let m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:?#@]+)(?::\d*)?(\/[^?#]*)?(?:[?#].*)?$/i.exec(s);
  if (m) { host = m[1]; p = m[2] || ''; }
  else if ((m = /^(?:[^@/:]+@)?([^/:@]+):(?!\/)([^?#]+)$/.exec(s)) && m[1].length > 1) { host = m[1]; p = m[2]; }
  else if ((m = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+)(\/[^?#]+)$/i.exec(s))) { host = m[1]; p = m[2]; }
  else return null;
  host = host.toLowerCase().replace(/^www\./, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) return null;
  // GitLab page addresses (…/group/repo/-/tree/main) name the repository before "/-/".
  p = p.split('/-/')[0].replace(/\/+/g, '/').replace(/^\/|\/$/g, '').replace(/\.git$/i, '').toLowerCase();
  const segs = p.split('/');
  if (segs.length < 2 || !segs.every((x) => SEG_RE.test(x) && x !== '.' && x !== '..')) return null;
  return `${host}/${segs.join('/')}`;
}

// The index as stored and as the server sends it: [{slug, repos: [key]}], cleaned.
function cleanIndex(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list.slice(0, MAX_PROJECTS) : []) {
    const slug = p && typeof p.slug === 'string' && SLUG_RE.test(p.slug) ? p.slug : null;
    if (!slug) continue;
    const repos = (Array.isArray(p.repos) ? p.repos : []).map(repoKey).filter(Boolean).slice(0, 10);
    out.push({ slug, repos });
  }
  return out;
}

/* --- git --- */
const GIT_ENV_DROP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'];
function runGit(cwd, args) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const k of GIT_ENV_DROP) delete env[k];
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return { ok: !r.error && r.status === 0, out: String(r.stdout || ''), missing: !!(r.error && r.error.code === 'ENOENT') };
}

// remote.<name>.url lines of a git config file (the fallback when git cannot answer), origin first.
function remotesFromConfig(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  let remote = null;
  for (const line of text.split('\n')) {
    const sec = /^\s*\[\s*remote\s+"([^"]+)"\s*\]/.exec(line);
    if (sec) { remote = sec[1]; continue; }
    if (/^\s*\[/.test(line)) { remote = null; continue; }
    const kv = remote && /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
    if (kv) out.push({ name: remote, url: kv[1] });
  }
  return out;
}
const originFirst = (list) => [...list.filter((r) => r.name === 'origin'), ...list.filter((r) => r.name !== 'origin')].map((r) => r.url);

// Walks up for a .git entry when git is missing or refuses the folder (safe.directory): such a folder is still a
// repository, never "outside git".
function gitByFiles(cwd) {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 64; i++) {
    const g = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(g); } catch { /* not here */ }
    if (st && st.isDirectory()) return { repo: true, top: dir, main: dir, remotes: originFirst(remotesFromConfig(path.join(g, 'config'))) };
    if (st && st.isFile()) {
      let common = null;
      try {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'));
        const gd = m ? path.resolve(dir, m[1].trim()) : null;
        if (gd) {
          let c = null;
          try { c = fs.readFileSync(path.join(gd, 'commondir'), 'utf8').trim(); } catch { /* not a worktree */ }
          common = c ? path.resolve(gd, c) : gd;
        }
      } catch { /* unreadable */ }
      const main = common && path.basename(common) === '.git' ? path.dirname(common) : dir;
      return { repo: true, top: dir, main, remotes: common ? originFirst(remotesFromConfig(path.join(common, 'config'))) : [] };
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return { repo: false };
}

// {repo: false} outside git; else {repo: true, top (this worktree), main (the main repository), remotes: [url]}.
function gitInfo(cwd, { git = runGit } = {}) {
  if (!cwd) return { repo: false };
  const r = git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  if (!r.ok) return gitByFiles(cwd);
  const [top, common] = r.out.split('\n').map((x) => x.trim()).filter(Boolean);
  if (!top || !common) return gitByFiles(cwd);
  const main = path.basename(common) === '.git' ? path.dirname(common) : top;
  const c = git(cwd, ['config', '--get-regexp', '^remote\\..*\\.url$']);
  const list = c.ok ? c.out.split('\n').map((l) => /^remote\.(.+)\.url\s+(.+)$/.exec(l.trim())).filter(Boolean).map((m) => ({ name: m[1], url: m[2] })) : [];
  return { repo: true, top, main, remotes: originFirst(list) };
}

function crewFile(dir) {
  if (!dir) return null;
  try { return hintOf(slugOf(fs.readFileSync(path.join(dir, '.crew', 'project'), 'utf8').split('\n')[0])); } catch { return null; }
}
// The nearest .crew/project from `from` up to `stop` (both included); `stop` outside the path: only `from` itself.
function crewFileUp(from, stop) {
  let dir = path.resolve(from);
  const end = stop ? path.resolve(stop) : null;
  for (let i = 0; i < 64; i++) {
    const f = crewFile(dir);
    if (f) return f;
    if (!end || dir === end || path.relative(end, dir).startsWith('..')) return null;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** match({cwd, env, index, git, home}) -> {project, lane, closed, by}. `by` (env|repo|file|folder) stays on this device.
 * Every folder that matches no project is closed (`closed: true`), inside git or not. */
function match({ cwd, env = {}, index = [], git, home } = {}) {
  const projects = cleanIndex(index);
  const known = new Set(projects.map((p) => p.slug));
  const info = gitInfo(cwd ? String(cwd) : '', { git });
  const lane = info.repo && path.resolve(info.top) !== path.resolve(info.main) ? hintOf(slugOf(path.basename(info.top))) : null;
  const hit = (project, by) => ({ project, lane, closed: false, by });
  const none = { project: null, lane: null, closed: true, by: null };
  const fixed = hintOf(slugOf(env.CREW_PROJECT));
  if (fixed && known.has(fixed)) return hit(fixed, 'env');
  if (info.repo) {
    for (const url of info.remotes) {
      const key = repoKey(url);
      const p = key && projects.find((x) => x.repos.includes(key));
      if (p) return hit(p.slug, 'repo');
    }
    for (const [from, stop] of [[cwd, info.top], [info.main, info.main]]) {
      const f = from && crewFileUp(String(from), stop);
      if (f && known.has(f)) return hit(f, 'file');
    }
    const folder = hintOf(slugOf(path.basename(info.main)));
    if (folder && known.has(folder)) return hit(folder, 'folder');
    return none;
  }
  if (!cwd) return none;
  const dir = path.resolve(String(cwd));
  const f = crewFileUp(dir, home || env.HOME || null);
  if (f && known.has(f)) return { project: f, lane: null, closed: false, by: 'file' };
  const own = hintOf(slugOf(path.basename(dir)));
  if (own && known.has(own)) return { project: own, lane: null, closed: false, by: 'folder' };
  return none;
}

/* --- the project index, cached on this device per agent (~/.mevvcrew/projects/<agent>.json, mode 600) --- */
const INDEX_MAX_AGE_MS = 24 * 3600 * 1000;
const AGENT_FILE_RE = /^[A-Za-z0-9._-]{1,80}$/;
const indexFile = (home, agent) => (agent && AGENT_FILE_RE.test(agent) ? path.join(home, '.mevvcrew', 'projects', `${agent}.json`) : path.join(home, '.mevvcrew', 'projects.json'));
function readIndex(home, agent) {
  for (const f of [indexFile(home, agent), indexFile(home)]) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* next */ } }
  return null;
}
function writeIndex(home, agent, doc) {
  const file = indexFile(home, agent);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The index for this server and agent. fetch false (the session hook): the cache only, up to a day old, else null
// (nothing can match: every folder is closed). fetch true (the pulse, crew mirror check, crew project link): fresh from
// the cache within INDEX_TTL_MS unless force, else GET /api/session/projects (a request that carries nothing about a
// session), else the stale cache.
async function loadIndex({ home, url, agent, api, now = Date.now(), force = false, fetch = true }) {
  const cached = readIndex(home, agent);
  const mine = cached && cached.url === url && cached.agent === agent && Array.isArray(cached.projects) ? cached : null;
  const age = mine ? now - Number(mine.at || 0) : Infinity;
  if (!fetch) return mine && age >= 0 && age < INDEX_MAX_AGE_MS ? { projects: mine.projects, at: mine.at } : null;
  if (mine && !force && age >= 0 && age < INDEX_TTL_MS) return { projects: mine.projects, at: mine.at };
  const r = api ? await api('GET', '/api/session/projects') : null;
  if (r && r.status === 200 && r.body && Array.isArray(r.body.projects)) {
    const doc = { url, agent, at: now, projects: cleanIndex(r.body.projects) };
    try { writeIndex(home, agent, doc); } catch { /* read-only home: use it this once */ }
    return { projects: doc.projects, at: now };
  }
  if (r && r.status === 404) {
    // A Crew without the route: an empty index for the TTL, so nothing is asked again soon.
    const doc = { url, agent, at: now, projects: [] };
    try { writeIndex(home, agent, doc); } catch { /* fine */ }
    return { projects: [], at: now };
  }
  return mine ? { projects: mine.projects, at: mine.at } : null;
}

// The device setting "Projeyle eşleşmeyen oturumlar": 'off' (Yansıtma, the default) or 'general' (Genel projesine yansıt).
const UNMATCHED_GENERAL = 'genel';
const unmatchedMode = (st) => (st && st.unmatched === 'general' ? 'general' : 'off');

const placeKey = (cwd) => crypto.createHash('sha256').update(String(cwd || '')).digest('hex').slice(0, 16);

/** place({home, url, agent, env, git, now, unmatched}, session, cwd) -> {project, lane, closed}. Never a request: the
 * index comes from the device cache. The session file keeps the answer per folder hash (never the folder) for
 * PLACE_TTL_MS. unmatched 'general': a folder of no project goes to the `genel` project instead of being closed. */
async function place({ home, url, agent, env = {}, git, now = Date.now(), unmatched = 'off' }, s, cwd) {
  const k = placeKey(cwd);
  const p = s.place;
  let r;
  if (p && p.k === k && now - Number(p.at || 0) < PLACE_TTL_MS && now >= Number(p.at || 0)) r = { project: p.project || null, lane: p.lane || null, closed: !!p.closed };
  else {
    const index = await loadIndex({ home, url, agent, now, fetch: false });
    const m = match({ cwd: cwd || '', env, index: index ? index.projects : [], git, home });
    // Without an index (nothing cached yet) every folder stays closed for this event only.
    if (index) s.place = { k, at: now, project: m.project, lane: m.lane, closed: m.closed };
    r = { project: m.project, lane: m.lane, closed: m.closed };
  }
  if (r.closed && unmatched === 'general') return { project: UNMATCHED_GENERAL, lane: null, closed: false };
  return r;
}

/** refresh(ctx, st): the pulse keeps each hook agent's index fresh (Claude Code and Codex mirror agents), at most every
 * INDEX_TTL_MS. Never throws. Returns the number of agents refreshed. */
async function refresh(ctx, st, { request, normalizeUrl, now = Date.now(), force = false } = {}) {
  const base = normalizeUrl(st.url);
  let n = 0;
  // Every agent of the computer that can send a permission question (the gate reads the cached index of any of them).
  for (const a of (st.agents || []).filter((x) => x.tool !== 'pulse' && !x.binding)) {
    try {
      const token = await ctx.keychain.get(a.name);
      if (!token) continue;
      const api = (method, p) => request(base, method, p, { token }).catch(() => null);
      const r = await loadIndex({ home: ctx.home, url: base, agent: a.name, api, now, force });
      if (r) n++;
    } catch { /* the next agent */ }
  }
  return n;
}

module.exports = { repoKey, cleanIndex, gitInfo, match, loadIndex, place, refresh, indexFile, placeKey, crewFileUp, unmatchedMode, UNMATCHED_GENERAL, INDEX_TTL_MS, INDEX_MAX_AGE_MS, PLACE_TTL_MS, SLUG_RE, slugOf };
