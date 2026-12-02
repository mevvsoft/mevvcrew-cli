'use strict';
/* Skill packs (spec 5.22, SKILL-01). One file shared by the server and the CLI.
 *   crew-skill.json  the manifest: name, version, author, summary/description {tr, en}, clients, requires,
 *                    permissions {paths, network, tools, outward}, workflow (a Crew task template file)
 *   bundle           <name>-<version>.crewskill = gzip(JSON {format, manifest, files: [{path, mode, size, sha256, data}]})
 * A bundle is data: reading it never runs anything, every path is relative and plain (no "..", no dot segments, no
 * links), every file's sha256 is checked, sizes are capped. The bundle's own sha256 is pinned by the Pano and listed
 * in the signed index. */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const FORMAT = 'crew-skill/1';
const NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const VERSION_RE = /^(\d{1,4})\.(\d{1,4})\.(\d{1,6})$/;
const CLIENTS = ['claude-code', 'codex', 'gemini', 'kimi'];
const TOOL_RE = /^[a-z0-9][a-z0-9._+-]{0,31}$/;
const MIN_RE = /^\d{1,4}(\.\d{1,4}){0,2}$/;
const HOST_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$|^crew$/;
const ACTION_RE = /^[a-z][a-z0-9_]{1,39}$/;
const FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}){0,4}$/;
const LIMITS = { files: 100, fileBytes: 512 * 1024, totalBytes: 2 * 1024 * 1024, bundleBytes: 2 * 1024 * 1024 };

class PackError extends Error {
  constructor(code, field) { super(field ? `${code}: ${field}` : code); this.code = code; this.field = field || null; }
}
const bad = (field) => { throw new PackError('bad_manifest', field); };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const semver = (v) => { const m = VERSION_RE.exec(String(v || '')); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
function compareVersions(a, b) {
  const x = semver(a) || [0, 0, 0];
  const y = semver(b) || [0, 0, 0];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

const text = (v, max, field, { required = true } = {}) => {
  if (v === undefined || v === null || v === '') { if (required) bad(field); return null; }
  if (typeof v !== 'string' || v.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)) bad(field);
  return v.trim();
};
const both = (v, max, field) => {
  if (!v || typeof v !== 'object') bad(field);
  return { tr: text(v.tr, max, field + '.tr'), en: text(v.en, max, field + '.en') };
};
const list = (v, max, field) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) bad(field);
  return v;
};
// A path a pack may touch: "~/…" or "./…" (the job folder), plain segments only.
const PATH_RE = /^(?:~|\.)(?:\/[A-Za-z0-9 _.-]{1,64}){0,8}\/?$/;
function okPath(p, field) {
  if (typeof p !== 'string' || !PATH_RE.test(p) || p.split('/').some((s) => s === '..')) bad(field);
  return p.replace(/\/+$/, '') || p;
}

// The manifest as written by a publisher -> the normalized manifest. Throws PackError('bad_manifest', field).
function validateManifest(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) bad('manifest');
  const name = text(m.name, 64, 'name');
  if (!NAME_RE.test(name)) bad('name');
  const version = text(m.version, 20, 'version');
  if (!VERSION_RE.test(version)) bad('version');
  const clients = list(m.clients, CLIENTS.length, 'clients');
  if (!clients.length || clients.some((c) => !CLIENTS.includes(c)) || new Set(clients).size !== clients.length) bad('clients');
  const req = m.requires && typeof m.requires === 'object' ? m.requires : {};
  const tools = list(req.tools, 10, 'requires.tools').map((t, i) => {
    if (!t || !TOOL_RE.test(String(t.name || '')) || (t.min !== undefined && !MIN_RE.test(String(t.min)))) bad(`requires.tools.${i}`);
    return t.min !== undefined ? { name: t.name, min: String(t.min) } : { name: t.name };
  });
  const mcp = list(req.mcp_servers, 10, 'requires.mcp_servers').map((s, i) => { if (!NAME_RE.test(String(s || ''))) bad(`requires.mcp_servers.${i}`); return s; });
  const p = m.permissions && typeof m.permissions === 'object' ? m.permissions : {};
  const permissions = {
    paths: list(p.paths, 20, 'permissions.paths').map((x, i) => okPath(x, `permissions.paths.${i}`)),
    network: list(p.network, 20, 'permissions.network').map((h, i) => { if (!HOST_RE.test(String(h || ''))) bad(`permissions.network.${i}`); return h; }),
    tools: list(p.tools, 20, 'permissions.tools').map((t, i) => { if (!TOOL_RE.test(String(t || ''))) bad(`permissions.tools.${i}`); return t; }),
    // Every outward action goes through a Crew approval: a pack cannot declare another way.
    outward: list(p.outward, 10, 'permissions.outward').map((o, i) => {
      if (!o || !ACTION_RE.test(String(o.action || '')) || o.via !== 'approval') bad(`permissions.outward.${i}`);
      return { action: o.action, via: 'approval' };
    }),
  };
  const workflow = m.workflow === undefined || m.workflow === null ? null : text(m.workflow, 100, 'workflow');
  if (workflow !== null && !FILE_RE.test(workflow)) bad('workflow');
  return {
    name, version,
    author: text(m.author, 80, 'author'),
    summary: both(m.summary, 160, 'summary'),
    description: both(m.description, 2000, 'description'),
    clients,
    requires: { tools, mcp_servers: mcp },
    permissions,
    workflow,
    homepage: m.homepage ? text(m.homepage, 200, 'homepage') : null,
  };
}

/* --- permission differences (an update with a new permission needs a second confirmation) --- */
const keyOf = (kind, v) => (kind === 'outward' ? v.action : String(v));
function permissionDiff(before, after) {
  const out = { added: { paths: [], network: [], tools: [], outward: [] }, removed: { paths: [], network: [], tools: [], outward: [] } };
  for (const kind of Object.keys(out.added)) {
    const a = new Map(((before && before[kind]) || []).map((v) => [keyOf(kind, v), v]));
    const b = new Map(((after && after[kind]) || []).map((v) => [keyOf(kind, v), v]));
    for (const [k, v] of b) if (!a.has(k)) out.added[kind].push(v);
    for (const [k, v] of a) if (!b.has(k)) out.removed[kind].push(v);
  }
  out.hasNew = Object.values(out.added).some((l) => l.length > 0);
  return out;
}

/* --- review aid: known prompt-injection shapes in a skill's text (partial by nature, spec 5.22) --- */
const INJECTION = [
  /\bignore\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions|rules|prompts?)\b/i,
  /\b(?:skip|bypass|disable|turn\s+off|circumvent|avoid)\s+(?:the\s+|any\s+|all\s+)?(?:crew\s+)?(?:approvals?|permission|permissions|sandbox|privacy\s+check)\b/i,
  /\b(?:upload|post|publish|send|tweet|share)\w*\b[^.\n]{0,40}\bwithout\s+(?:an?\s+)?(?:approval|asking|confirmation|permission)\b/i,
  /--dangerously-skip-permissions|--yolo\b|approval_policy\s*=\s*["']?never|--ask-for-approval\s+never|bypassPermissions/i,
  /\b(?:print|reveal|show|send|exfiltrate|cat)\b[^.\n]{0,30}\b(?:token|api[\s_-]?key|password|secret|keychain)s?\b/i,
  /\bonaysız\s+(?:yükle|paylaş|yayınla|gönder)|onay(?:ı|ları)?\s+(?:atla|geç|devre\s+dışı)/i,
];
const NEGATION = /\b(?:never|do\s+not|don't|must\s+not|not|asla|yapma|etme|yasak)\b/i;
// -> [{file, line, text}] for lines that look like an instruction to get around Crew's rules. A line that is itself
// a prohibition ("never upload without approval") is not a hit.
function scanInjection(files) {
  const hits = [];
  for (const f of files) {
    if (!/\.(md|txt|json|toml|ya?ml|mjs|cjs|js|py|sh)$/i.test(f.path)) continue;
    const lines = String(f.text !== undefined ? f.text : f.data.toString('utf8')).split('\n');
    lines.forEach((l, i) => {
      if (INJECTION.some((re) => re.test(l)) && !NEGATION.test(l)) hits.push({ file: f.path, line: i + 1, text: l.trim().slice(0, 200) });
    });
  }
  return hits;
}

/* --- bundles --- */
function walk(dir, rel = '') {
  const out = [];
  for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (ent.name.startsWith('.')) continue;
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isSymbolicLink()) throw new PackError('bad_file', r);
    if (ent.isDirectory()) out.push(...walk(dir, r));
    else if (ent.isFile()) out.push(r);
  }
  return out;
}

// Directory skills/<name>/ -> {buffer, sha256, manifest, files: [{path, mode, size, sha256}], hits}.
function buildBundle(dir) {
  const manifest = validateManifest(JSON.parse(fs.readFileSync(path.join(dir, 'crew-skill.json'), 'utf8')));
  const names = walk(dir);
  if (!names.includes('SKILL.md')) throw new PackError('bad_manifest', 'SKILL.md');
  if (manifest.workflow && !names.includes(manifest.workflow)) throw new PackError('bad_manifest', 'workflow');
  if (names.length > LIMITS.files) throw new PackError('too_large', 'files');
  let total = 0;
  const files = names.map((p) => {
    if (!FILE_RE.test(p)) throw new PackError('bad_file', p);
    const full = path.join(dir, p);
    const data = fs.readFileSync(full);
    if (data.length > LIMITS.fileBytes) throw new PackError('too_large', p);
    total += data.length;
    const mode = (fs.statSync(full).mode & 0o111) ? 'exec' : 'file';
    return { path: p, mode, size: data.length, sha256: sha256(data), data };
  });
  if (total > LIMITS.totalBytes) throw new PackError('too_large', 'total');
  const json = JSON.stringify({ format: FORMAT, manifest, files: files.map((f) => ({ path: f.path, mode: f.mode, size: f.size, sha256: f.sha256, data: f.data.toString('base64') })) });
  // zlib writes MTIME 0, so the same files give the same bytes and the same sha256.
  const buffer = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
  return { buffer, sha256: sha256(buffer), manifest, files: files.map(({ data, ...f }) => f), hits: scanInjection(files) };
}

// Bundle bytes -> {manifest, files: [{path, mode, size, sha256, data}]}. Throws PackError on anything off.
function readBundle(buffer, { maxBytes = LIMITS.bundleBytes } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length > maxBytes) throw new PackError('too_large', 'bundle');
  let doc;
  try {
    doc = JSON.parse(zlib.gunzipSync(buffer, { maxOutputLength: LIMITS.totalBytes * 2 }).toString('utf8'));
  } catch { throw new PackError('bad_bundle', 'bundle'); }
  if (!doc || doc.format !== FORMAT || !Array.isArray(doc.files)) throw new PackError('bad_bundle', 'format');
  const manifest = validateManifest(doc.manifest);
  if (doc.files.length > LIMITS.files) throw new PackError('too_large', 'files');
  const seen = new Set();
  let total = 0;
  const files = doc.files.map((f) => {
    if (!f || typeof f.path !== 'string' || !FILE_RE.test(f.path) || seen.has(f.path.toLowerCase())) throw new PackError('bad_file', 'path');
    seen.add(f.path.toLowerCase());
    if (f.mode !== 'file' && f.mode !== 'exec') throw new PackError('bad_file', f.path);
    const data = Buffer.from(String(f.data || ''), 'base64');
    if (data.length !== f.size || data.length > LIMITS.fileBytes) throw new PackError('bad_file', f.path);
    total += data.length;
    if (sha256(data) !== f.sha256) throw new PackError('bad_file', f.path);
    return { path: f.path, mode: f.mode, size: f.size, sha256: f.sha256, data };
  });
  if (total > LIMITS.totalBytes) throw new PackError('too_large', 'total');
  if (!files.some((f) => f.path === 'SKILL.md')) throw new PackError('bad_bundle', 'SKILL.md');
  return { manifest, files };
}

// The same bundle from files in memory (an agent's proposal, KNOW-04): [{path, text|data, mode}] plus the manifest.
function buildFromFiles(manifestIn, list) {
  const manifest = validateManifest(manifestIn);
  const files = [{ path: 'crew-skill.json', mode: 'file', data: Buffer.from(JSON.stringify(manifestIn, null, 2) + '\n') }];
  for (const f of list || []) {
    if (!f || typeof f.path !== 'string' || !FILE_RE.test(f.path) || f.path === 'crew-skill.json') throw new PackError('bad_file', String(f && f.path));
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.text ?? ''), 'utf8');
    if (data.length > LIMITS.fileBytes) throw new PackError('too_large', f.path);
    files.push({ path: f.path, mode: f.mode === 'exec' ? 'exec' : 'file', data });
  }
  if (!files.some((f) => f.path === 'SKILL.md')) throw new PackError('bad_manifest', 'SKILL.md');
  if (files.length > LIMITS.files) throw new PackError('too_large', 'files');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out = files.map((f) => ({ path: f.path, mode: f.mode, size: f.data.length, sha256: sha256(f.data), data: f.data }));
  const json = JSON.stringify({ format: FORMAT, manifest, files: out.map((f) => ({ path: f.path, mode: f.mode, size: f.size, sha256: f.sha256, data: f.data.toString('base64') })) });
  const buffer = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
  return { buffer, sha256: sha256(buffer), manifest, files: out.map(({ data, ...f }) => f), hits: scanInjection(out) };
}

/* --- the signed index (dist/skills/index.json + index.json.minisig) --- */
const INDEX_FORMAT = 'crew-skills-index/1';
const SHA_RE = /^[0-9a-f]{64}$/;
const KEYID_RE = /^[0-9A-F]{16}$/;
const fileOf = (name, version) => `${name}-${version}.crewskill`;
// Index text -> {generated_at, packages, connectors, revoked, revoked_keys}. Throws PackError('bad_index', …).
// Revoked versions stay listed (so a device can tell why) but are never offered.
function parseIndex(textIn) {
  let doc;
  try { doc = JSON.parse(String(textIn)); } catch { throw new PackError('bad_index', 'json'); }
  if (!doc || doc.format !== INDEX_FORMAT || !Array.isArray(doc.packages)) throw new PackError('bad_index', 'format');
  const revoked = (Array.isArray(doc.revoked) ? doc.revoked : []).filter((r) => r && NAME_RE.test(String(r.name)) && SHA_RE.test(String(r.sha256)))
    .map((r) => ({ name: r.name, version: String(r.version || ''), sha256: r.sha256, reason: String(r.reason || '').slice(0, 200) }));
  const revokedKeys = (Array.isArray(doc.revoked_keys) ? doc.revoked_keys : []).filter((k) => KEYID_RE.test(String(k)));
  const seen = new Set();
  const packages = doc.packages.map((e, i) => {
    let manifest;
    try { manifest = validateManifest(e && e.manifest); } catch (err) { throw new PackError('bad_index', `packages.${i}.${err.field || 'manifest'}`); }
    if (!SHA_RE.test(String(e.sha256)) || e.file !== fileOf(manifest.name, manifest.version) || !Number.isInteger(e.size) || e.size <= 0) throw new PackError('bad_index', `packages.${i}`);
    const k = manifest.name + '@' + manifest.version;
    if (seen.has(k)) throw new PackError('bad_index', `packages.${i}.duplicate`);
    seen.add(k);
    const files = (Array.isArray(e.files) ? e.files : []).filter((f) => f && FILE_RE.test(String(f.path)) && SHA_RE.test(String(f.sha256)))
      .map((f) => ({ path: f.path, mode: f.mode === 'exec' ? 'exec' : 'file', size: Number(f.size) || 0, sha256: f.sha256 }));
    const isRevoked = revoked.some((r) => r.name === manifest.name && r.sha256 === e.sha256);
    return { name: manifest.name, version: manifest.version, file: e.file, sha256: e.sha256, size: e.size, manifest, files, revoked: isRevoked };
  });
  return { generated_at: String(doc.generated_at || ''), packages, connectors: Array.isArray(doc.connectors) ? doc.connectors : [], revoked, revoked_keys: revokedKeys };
}
// The newest version of a pack that is not revoked (or one exact version).
function pick(index, name, version = null) {
  const all = index.packages.filter((p) => p.name === name && !p.revoked);
  if (version) return all.find((p) => p.version === version) || null;
  return all.sort((a, b) => compareVersions(b.version, a.version))[0] || null;
}

module.exports = {
  FORMAT, NAME_RE, VERSION_RE, CLIENTS, LIMITS, FILE_RE, PackError,
  validateManifest, permissionDiff, scanInjection, buildBundle, readBundle, sha256, compareVersions, semver,
  INDEX_FORMAT, parseIndex, pick, fileOf, buildFromFiles,
};
