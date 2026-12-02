'use strict';
/* crew skill list | install <name>[@version] | remove <name> | update [<name>] | sync (spec 5.22, SKILL-02/03).
 * install: the Pano's pinned bundle from Crew (device token) -> the minisign signature of the index with the pinned
 * publisher key -> the index entry's sha256 equals the Pano pin and the bundle's own sha256 -> the bundle is read as
 * data (no script runs) -> required tools checked for presence and version only, never installed -> permissions and
 * outward actions printed -> y/N (default no) -> files written into each wired client's skills folder:
 *   Claude Code: <bound config dir>/skills/<name>/      (the dir crew connect wired for this Pano)
 *   Codex:       ~/.agents/skills/<name>/               (Codex docs, read 19.11.2026: user skills live in $HOME/.agents/skills)
 * Every file written is recorded in ~/.mevvcrew/device.json, so remove deletes exactly those. Crew is told what was
 * installed. Nothing here ever prints or stores a token. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { request, normalizeUrl, UnreachableError } = require('./http.cjs');
const stateLib = require('./state.cjs');
const minisign = require('./minisign.cjs');
const pack = require('./skill-pack.cjs');
const { PUBLISHER_KEYS } = require('./skill-keys.cjs');
const { which } = require('./detect.cjs');
const { langOf } = require('./messages.cjs');

const T = {
  tr: {
    not_connected: 'Bu bilgisayar mevvCrew\'e bağlı değil. Önce: crew connect',
    usage: 'kullanım: crew skill list | install <ad>[@sürüm] | remove <ad> | update [<ad>] | sync | publish <klasör>',
    bad_name: 'Geçersiz paket adı: {name}',
    unreachable: 'mevvCrew\'e ulaşılamadı ({url}).',
    no_token: 'Bu cihazın geçerli bir token\'ı yok. crew connect ile yeniden bağla.',
    not_on_pano: '{name} bu panoda yok. Pano yöneticisi Uygulamalar ekranından eklemeli.',
    not_ready: 'Crew\'deki paket listesi doğrulanmadı ({state}). Kurulum yapılmadı.',
    failed: 'Kurulamadı: {code}',
    no_key: 'Bu CLI\'da yayıncı anahtarı yok. Hiçbir paket kurulmaz.',
    bad_sig: 'Paket listesinin imzası doğrulanamadı ({reason}). Hiçbir dosya yazılmadı.',
    revoked: '{name} {version} geri çekildi. Kurulmadı.',
    tampered: 'Paketin özeti tutmuyor. Hiçbir dosya yazılmadı.',
    pinned_other: 'Pano {name} için {pinned} sürümünü sabitledi. {wanted} kurulmaz.',
    header: '{name} {version} · {author}',
    sha: 'SHA-256: {sha} (imzalı listeyle ve pano sabitiyle aynı)',
    signed_by: 'İmza: yayıncı anahtarı {key}',
    perms: 'İzinler:',
    perm_paths: '  Dosya yolları: {list}',
    perm_network: '  Ağ adresleri: {list}',
    perm_tools: '  Araçlar: {list}',
    perm_outward: '  Dışa etkili işlemler (her biri Crew onayıyla): {list}',
    none: 'yok',
    network_none: 'Crew dışında yok',
    tool_ok: '  {tool} {version} var.',
    tool_missing: '  {tool} bulunamadı. Gerekli: {need}. Crew kurmaz, sen kurmalısın.',
    tool_old: '  {tool} {version} eski. Gerekli: {need}. Crew güncellemez.',
    tools: 'Gereken araçlar:',
    targets: 'Kurulacak yer:',
    target: '  {client}: {dir}',
    no_target: 'Bu bilgisayarda paketin istemcilerinden ({clients}) bağlı olan yok.',
    target_taken: '  {dir} başka dosyalar taşıyor, dokunulmadı.',
    confirm: 'Kurulsun mu? [e/H] ',
    confirm_new: 'Yeni izinleri onaylıyor musun? [e/H] ',
    declined: 'Kurulmadı.',
    installed: '{name} {version} kuruldu: {n} dosya, {where}.',
    no_script: 'Kurulumda betik çalışmadı. Betikler yalnız bir iş başlayınca çalışır.',
    removed: '{name} kaldırıldı: {n} dosya silindi.',
    not_installed: '{name} bu bilgisayarda kurulu değil.',
    list_none: 'Bu panoda beceri paketi yok.',
    list_line: '{name} {version}{installed}{newer}',
    list_installed: ' · kurulu: {where}',
    list_newer: ' · yeni sürüm: {version}',
    current: '{name} güncel ({version}).',
    gone: '{name} panodan kaldırılmış. Silmek için: crew skill remove {name}',
    diff_new: 'Yeni sürüm yeni izin istiyor:',
    diff_line: '  + {kind}: {value}',
    sync_offer: '{name} {version} panoda var, bu bilgisayarda yok.',
    unsigned: 'Dikkat: bu bir Pano paketi ({source}). Mevvsoft imzası yok. Pano yöneticisi inceledi, Crew özetini sabitledi.',
    confirm_unsigned: 'İmzasız Pano paketini kurmayı onaylıyor musun? [e/H] ',
    publish_built: '{name} {version} paketlendi: {n} dosya, {kb} KB, SHA-256 {sha}',
    publish_hits: 'İnceleme uyarısı ({n}): yönetici bu satırları görecek.',
    publish_hit: '  {file}:{line}  {text}',
    publish_off: 'Pano paketleri bu sunucuda kapalı.',
    publish_sent: 'Gönderildi. Durum: incelemede. Pano yöneticisi Uygulamalar → Beceri paketleri ekranında onaylar.',
    publish_failed: 'Gönderilemedi: {code}',
  },
  en: {
    not_connected: 'This computer is not connected to mevvCrew. First: crew connect',
    usage: 'usage: crew skill list | install <name>[@version] | remove <name> | update [<name>] | sync | publish <dir>',
    bad_name: 'Not a pack name: {name}',
    unreachable: 'mevvCrew is unreachable ({url}).',
    no_token: 'This device has no valid token. Connect again with crew connect.',
    not_on_pano: '{name} is not on this Pano. A Pano admin adds it on the Apps screen.',
    not_ready: 'The pack list on Crew is not verified ({state}). Nothing was installed.',
    failed: 'Could not install: {code}',
    no_key: 'This CLI has no publisher key. No pack installs.',
    bad_sig: 'The pack list signature does not verify ({reason}). No file was written.',
    revoked: '{name} {version} was revoked. Not installed.',
    tampered: 'The pack digest does not match. No file was written.',
    pinned_other: 'The Pano pinned {name} at {pinned}. {wanted} does not install.',
    header: '{name} {version} · {author}',
    sha: 'SHA-256: {sha} (same as the signed list and the Pano pin)',
    signed_by: 'Signature: publisher key {key}',
    perms: 'Permissions:',
    perm_paths: '  File paths: {list}',
    perm_network: '  Network hosts: {list}',
    perm_tools: '  Tools: {list}',
    perm_outward: '  Outward actions (each with a Crew approval): {list}',
    none: 'none',
    network_none: 'none besides Crew',
    tool_ok: '  {tool} {version} found.',
    tool_missing: '  {tool} not found. Needed: {need}. Crew does not install it, you do.',
    tool_old: '  {tool} {version} is old. Needed: {need}. Crew does not update it.',
    tools: 'Required tools:',
    targets: 'Installs into:',
    target: '  {client}: {dir}',
    no_target: 'None of the pack clients ({clients}) is wired on this computer.',
    target_taken: '  {dir} holds other files, left alone.',
    confirm: 'Install? [y/N] ',
    confirm_new: 'Do you accept the new permissions? [y/N] ',
    declined: 'Not installed.',
    installed: '{name} {version} installed: {n} files, {where}.',
    no_script: 'No script ran at install. Scripts run only when a job starts.',
    removed: '{name} removed: {n} files deleted.',
    not_installed: '{name} is not installed on this computer.',
    list_none: 'This Pano has no skill packs.',
    list_line: '{name} {version}{installed}{newer}',
    list_installed: ' · installed: {where}',
    list_newer: ' · newer: {version}',
    current: '{name} is current ({version}).',
    gone: '{name} was removed from the Pano. To delete it: crew skill remove {name}',
    diff_new: 'The new version asks for new permissions:',
    diff_line: '  + {kind}: {value}',
    sync_offer: '{name} {version} is on the Pano but not on this computer.',
    unsigned: 'Note: this is a Pano pack ({source}). It has no Mevvsoft signature. A Pano admin reviewed it and Crew pinned its digest.',
    confirm_unsigned: 'Install this unsigned Pano pack? [y/N] ',
    publish_built: '{name} {version} packed: {n} files, {kb} KB, SHA-256 {sha}',
    publish_hits: 'Review notes ({n}): the admin will see these lines.',
    publish_hit: '  {file}:{line}  {text}',
    publish_off: 'Pano packs are off on this server.',
    publish_sent: 'Sent. Status: in review. A Pano admin approves it on Apps → Skill packs.',
    publish_failed: 'Could not send: {code}',
  },
};
const say = (ctx, key, vars = {}) => String((T[langOf(ctx.env)] || T.en)[key] || T.en[key] || key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

// Only these are asked for a version (a known flag that prints and exits); any other tool is checked for presence.
const VERSION_ARGS = { ffmpeg: ['-version'], ffprobe: ['-version'], node: ['--version'], python3: ['--version'], git: ['--version'], npm: ['--version'], uv: ['--version'] };

function publisherKeys(ctx) {
  const texts = ctx.skillKeys || PUBLISHER_KEYS;
  const out = [];
  for (const t of texts) { try { out.push(minisign.parsePublicKey(t)); } catch { /* skip */ } }
  return out;
}

async function withToken(ctx, st, fn) {
  // Agents of this Pano only (bindings serve other Panos); the pulse agent last.
  const order = (st.agents || []).filter((a) => !a.binding).sort((a, b) => (a.tool === 'pulse') - (b.tool === 'pulse'));
  let last = null;
  for (const a of order) {
    const token = await ctx.keychain.get(a.name);
    if (!token) continue;
    last = await fn(token, a);
    if (last.status !== 401) return last;
  }
  return last;
}

// Where each client keeps user skills on this computer, for the profiles crew connect wired for this Pano.
function targetsFor(ctx, st, clients) {
  const out = [];
  const writes = (st.writes || []).filter((w) => !w.binding);
  if (clients.includes('claude-code')) {
    const dirs = ctx.opts['claude-config-dir'] ? [path.resolve(String(ctx.opts['claude-config-dir']).replace(/^~(?=$|\/)/, ctx.home))]
      : [...new Set(writes.filter((w) => w.kind === 'claude-mcp' && w.dir).map((w) => w.dir))];
    for (const d of dirs) out.push({ client: 'claude-code', base: path.join(d, 'skills'), label: path.basename(d).slice(0, 40) });
  }
  if (clients.includes('codex') && writes.some((w) => w.kind === 'block' && !w.adapter && w.file && path.basename(w.file) === 'config.toml')) {
    out.push({ client: 'codex', base: path.join(ctx.home, '.agents', 'skills'), label: 'agents' });
  }
  const only = ctx.opts.client ? String(ctx.opts.client).split(',') : null;
  return only ? out.filter((t) => only.includes(t.client)) : out;
}

async function checkTools(ctx, tools) {
  const out = [];
  for (const t of tools) {
    const bin = which(t.name, { env: ctx.env, platform: ctx.platform });
    if (!bin) { out.push({ ...t, ok: false, found: null }); continue; }
    let version = null;
    if (VERSION_ARGS[t.name]) {
      const r = await ctx.run(t.name, VERSION_ARGS[t.name], { timeoutMs: 5000 });
      const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(`${r.stdout || ''} ${r.stderr || ''}`);
      version = m ? [m[1], m[2] || '0', m[3] || '0'].join('.') : null;
    }
    const need = t.min ? t.min.split('.').concat(['0', '0']).slice(0, 3).join('.') : null;
    const ok = !need || !version || pack.compareVersions(version, need) >= 0;
    out.push({ ...t, ok, found: version || 'ok' });
  }
  return out;
}

function printPermissions(ctx, p) {
  const list = (a) => (a.length ? a.join(', ') : say(ctx, 'none'));
  ctx.out(say(ctx, 'perms'));
  ctx.out(say(ctx, 'perm_paths', { list: list(p.paths) }));
  ctx.out(say(ctx, 'perm_network', { list: p.network.length ? p.network.join(', ') : say(ctx, 'network_none') }));
  ctx.out(say(ctx, 'perm_tools', { list: list(p.tools) }));
  ctx.out(say(ctx, 'perm_outward', { list: list(p.outward.map((o) => o.action)) }));
}

// The pinned bundle, verified end to end. -> {ok: true, entry, read, keyId, pin} or {ok: false, code, exit}.
async function fetchVerified(ctx, st, name) {
  const base = normalizeUrl(st.url);
  let r;
  try { r = await withToken(ctx, st, (token) => request(base, 'GET', `/api/skills/${name}?format=bundle`, { token, timeoutMs: 60000 })); } catch (e) {
    if (e instanceof UnreachableError) { ctx.err(say(ctx, 'unreachable', { url: base })); return { ok: false, exit: 2 }; }
    throw e;
  }
  if (!r || r.status === 401) { ctx.err(say(ctx, 'no_token')); return { ok: false, exit: 1 }; }
  if (r.status === 404) return { ok: false, code: 'not_on_pano', exit: 1 };
  if (r.status === 409 && r.body && r.body.error === 'registry_not_ready') { ctx.err(say(ctx, 'not_ready', { state: r.body.state || '-' })); return { ok: false, exit: 1 }; }
  if (r.status !== 200 || !r.body) { ctx.err(say(ctx, 'failed', { code: (r.body && r.body.error) || r.status })); return { ok: false, exit: 2 }; }
  const b = r.body;
  // A Pano pack (SKILL-05/06): no publisher signature. The bytes must match the Pano's pinned sha256.
  if (b.source && b.source !== 'registry') {
    const buf = Buffer.from(String(b.bundle || ''), 'base64');
    if (!/^[0-9a-f]{64}$/.test(String(b.sha256)) || pack.sha256(buf) !== b.sha256) { ctx.err(say(ctx, 'tampered')); return { ok: false, exit: 1 }; }
    let read;
    try { read = pack.readBundle(buf); } catch { ctx.err(say(ctx, 'tampered')); return { ok: false, exit: 1 }; }
    if (read.manifest.name !== name || read.manifest.version !== b.version) { ctx.err(say(ctx, 'tampered')); return { ok: false, exit: 1 }; }
    return { ok: true, entry: { sha256: b.sha256, version: b.version, size: buf.length }, read, keyId: null, unsigned: b.source, base };
  }
  const keys = publisherKeys(ctx);
  if (!keys.length) { ctx.err(say(ctx, 'no_key')); return { ok: false, exit: 1 }; }
  const v = minisign.verify(Buffer.from(String(b.index || ''), 'utf8'), String(b.signature || ''), keys);
  if (!v.ok) { ctx.err(say(ctx, 'bad_sig', { reason: v.reason })); return { ok: false, exit: 1 }; }
  let idx;
  try { idx = pack.parseIndex(b.index); } catch { ctx.err(say(ctx, 'bad_sig', { reason: 'index' })); return { ok: false, exit: 1 }; }
  if (idx.revoked_keys.includes(v.keyIdHex)) { ctx.err(say(ctx, 'bad_sig', { reason: 'revoked_key' })); return { ok: false, exit: 1 }; }
  const any = idx.packages.find((p) => p.name === name && p.version === b.version);
  if (any && any.revoked) { ctx.err(say(ctx, 'revoked', { name, version: b.version })); return { ok: false, exit: 1 }; }
  const entry = pack.pick(idx, name, String(b.version || ''));
  const buf = Buffer.from(String(b.bundle || ''), 'base64');
  if (!entry || entry.sha256 !== b.sha256 || pack.sha256(buf) !== entry.sha256 || buf.length !== entry.size) { ctx.err(say(ctx, 'tampered')); return { ok: false, exit: 1 }; }
  let read;
  try { read = pack.readBundle(buf); } catch { ctx.err(say(ctx, 'tampered')); return { ok: false, exit: 1 }; }
  if (read.manifest.name !== name || read.manifest.version !== entry.version) { ctx.err(say(ctx, 'tampered')); return { ok: false, exit: 1 }; }
  return { ok: true, entry, read, keyId: v.keyIdHex, base };
}

const inside = (root, p) => { const r = path.resolve(root, p); return r === root || r.startsWith(root + path.sep) ? r : null; };

// Removes exactly the recorded files and then the folders they leave empty. Returns the count removed.
function removeRecorded(rec) {
  let n = 0;
  for (const f of rec.files || []) {
    const p = inside(rec.dir, f);
    if (!p) continue;
    try { fs.unlinkSync(p); n++; } catch { /* already gone */ }
  }
  const dirs = [...new Set((rec.files || []).map((f) => path.dirname(f)).filter((d) => d !== '.'))].sort((a, b) => b.length - a.length);
  for (const d of dirs) { const p = inside(rec.dir, d); if (p) try { fs.rmdirSync(p); } catch { /* not empty */ } }
  try { fs.rmdirSync(rec.dir); } catch { /* not empty or gone */ }
  return n;
}

function writeInto(dir, files) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const f of files) {
    const p = inside(dir, f.path);
    if (!p || p === dir) throw new Error('bad path');
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
    const tmp = p + '.crew-' + crypto.randomBytes(4).toString('hex');
    fs.writeFileSync(tmp, f.data, { mode: f.mode === 'exec' ? 0o755 : 0o644 });
    fs.renameSync(tmp, p);
  }
}

async function reportTo(ctx, st, base, name, body) {
  try { await withToken(ctx, st, (token) => request(base, 'POST', `/api/skills/${name}/report`, { json: body, token })); } catch { /* the panel catches up on the next report */ }
}

async function install(ctx, arg, { quietHeader = false, confirmKey = 'confirm', prev = null } = {}) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  const [name, wanted] = String(arg || '').split('@');
  if (!pack.NAME_RE.test(name) || (wanted && !pack.VERSION_RE.test(wanted))) { ctx.err(say(ctx, 'bad_name', { name: arg })); return 2; }
  const got = await fetchVerified(ctx, st, name);
  if (!got.ok) { if (got.code) ctx.err(say(ctx, got.code, { name })); return got.exit; }
  const { entry, read } = got;
  const m = read.manifest;
  if (wanted && wanted !== m.version) { ctx.err(say(ctx, 'pinned_other', { name, pinned: m.version, wanted })); return 1; }
  if (!quietHeader) {
    ctx.out(say(ctx, 'header', { name, version: m.version, author: m.author }));
    ctx.out(say(ctx, 'sha', { sha: entry.sha256 }));
    if (got.unsigned) { ctx.out(say(ctx, 'unsigned', { source: got.unsigned })); confirmKey = 'confirm_unsigned'; }
    else ctx.out(say(ctx, 'signed_by', { key: got.keyId }));
  }
  printPermissions(ctx, m.permissions);
  if (prev) {
    const diff = pack.permissionDiff(prev.permissions, m.permissions);
    if (diff.hasNew) {
      ctx.out(say(ctx, 'diff_new'));
      for (const [kind, vals] of Object.entries(diff.added)) for (const v of vals) ctx.out(say(ctx, 'diff_line', { kind, value: kind === 'outward' ? v.action : v }));
      confirmKey = 'confirm_new';
    }
  }
  if (m.requires.tools.length) {
    ctx.out(say(ctx, 'tools'));
    for (const t of await checkTools(ctx, m.requires.tools)) {
      const need = t.min ? `${t.name} ≥ ${t.min}` : t.name;
      if (!t.found) ctx.out(say(ctx, 'tool_missing', { tool: t.name, need }));
      else if (!t.ok) ctx.out(say(ctx, 'tool_old', { tool: t.name, version: t.found, need }));
      else ctx.out(say(ctx, 'tool_ok', { tool: t.name, version: t.found }));
    }
  }
  const targets = targetsFor(ctx, st, m.clients);
  if (!targets.length) { ctx.err(say(ctx, 'no_target', { clients: m.clients.join(', ') })); return 1; }
  ctx.out(say(ctx, 'targets'));
  for (const t of targets) ctx.out(say(ctx, 'target', { client: t.client, dir: path.join(t.base, name) }));
  if (!(await ctx.ask(say(ctx, confirmKey)))) { ctx.out(say(ctx, 'declined')); return 1; }

  st.skills = st.skills || [];
  const done = [];
  for (const t of targets) {
    const dir = path.join(t.base, name);
    const old = st.skills.find((s) => s.name === name && s.client === t.client && s.dir === dir);
    if (old) removeRecorded(old);
    let busy = false;
    try { busy = fs.readdirSync(dir).length > 0; } catch { busy = false; }
    if (busy) { ctx.out(say(ctx, 'target_taken', { dir })); continue; }
    writeInto(dir, read.files);
    st.skills = st.skills.filter((s) => s !== old);
    st.skills.push({ name, version: m.version, sha256: entry.sha256, client: t.client, dir, label: t.label, files: read.files.map((f) => f.path), permissions: m.permissions });
    done.push(t);
  }
  stateLib.save(ctx.home, st);
  for (const t of done) await reportTo(ctx, st, got.base, name, { version: m.version, sha256: entry.sha256, client: t.client, profile_label: t.label, status: 'installed' });
  if (!done.length) return 1;
  ctx.out(say(ctx, 'installed', { name, version: m.version, n: read.files.length, where: done.map((t) => t.client).join(', ') }));
  ctx.out(say(ctx, 'no_script'));
  return 0;
}

async function remove(ctx, name) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  if (!pack.NAME_RE.test(String(name || ''))) { ctx.err(say(ctx, 'bad_name', { name })); return 2; }
  const recs = (st.skills || []).filter((s) => s.name === name);
  if (!recs.length) { ctx.out(say(ctx, 'not_installed', { name })); return 1; }
  let n = 0;
  for (const r of recs) n += removeRecorded(r);
  st.skills = (st.skills || []).filter((s) => s.name !== name);
  stateLib.save(ctx.home, st);
  const base = normalizeUrl(st.url);
  for (const r of recs) await reportTo(ctx, st, base, name, { version: r.version, sha256: r.sha256, client: r.client, profile_label: r.label || '', status: 'removed' });
  ctx.out(say(ctx, 'removed', { name, n }));
  return 0;
}

async function pins(ctx, st) {
  const base = normalizeUrl(st.url);
  const r = await withToken(ctx, st, (token) => request(base, 'GET', '/api/skills', { token }));
  if (!r || r.status !== 200 || !r.body) return null;
  return r.body.skills || [];
}

async function list(ctx) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  let skills;
  try { skills = await pins(ctx, st); } catch (e) { if (e instanceof UnreachableError) { ctx.err(say(ctx, 'unreachable', { url: st.url })); return 2; } throw e; }
  if (!skills) { ctx.err(say(ctx, 'no_token')); return 1; }
  if (!skills.length) { ctx.out(say(ctx, 'list_none')); return 0; }
  for (const s of skills) {
    const here = (st.skills || []).filter((x) => x.name === s.name);
    ctx.out(say(ctx, 'list_line', {
      name: s.name, version: s.version,
      installed: here.length ? say(ctx, 'list_installed', { where: here.map((x) => `${x.client} ${x.version}`).join(', ') }) : '',
      newer: s.newer ? say(ctx, 'list_newer', { version: s.newer }) : '',
    }));
  }
  return 0;
}

async function update(ctx, name = null) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  const names = [...new Set((st.skills || []).map((s) => s.name))].filter((n) => !name || n === name);
  if (name && !names.length) { ctx.out(say(ctx, 'not_installed', { name })); return 1; }
  const skills = await pins(ctx, st);
  if (!skills) { ctx.err(say(ctx, 'no_token')); return 1; }
  let code = 0;
  for (const n of names) {
    const pin = skills.find((s) => s.name === n);
    const rec = (st.skills || []).find((s) => s.name === n);
    if (!pin) { ctx.out(say(ctx, 'gone', { name: n })); continue; }
    if (pin.sha256 === rec.sha256) { ctx.out(say(ctx, 'current', { name: n, version: rec.version })); continue; }
    const c = await install(ctx, n, { prev: rec });
    if (c !== 0) code = c;
  }
  return code;
}

async function sync(ctx) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  const skills = await pins(ctx, st);
  if (!skills) { ctx.err(say(ctx, 'no_token')); return 1; }
  let code = await update(ctx);
  for (const s of skills) {
    if ((st.skills || []).some((x) => x.name === s.name)) continue;
    ctx.out(say(ctx, 'sync_offer', { name: s.name, version: s.version }));
    const c = await install(ctx, s.name);
    if (c > 1) code = c;
  }
  return code;
}

// crew skill publish <dir>: packs the folder (same rules as Crew's registry) and sends it for a Pano admin's review.
async function publish(ctx, dir) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  let b;
  try { b = pack.buildBundle(path.resolve(String(dir || '.'))); } catch (e) { ctx.err(say(ctx, 'publish_failed', { code: e.field || e.code || e.message })); return 2; }
  ctx.out(say(ctx, 'publish_built', { name: b.manifest.name, version: b.manifest.version, n: b.files.length, kb: Math.max(1, Math.round(b.buffer.length / 1024)), sha: b.sha256 }));
  if (b.hits.length) { ctx.out(say(ctx, 'publish_hits', { n: b.hits.length })); for (const h of b.hits) ctx.out(say(ctx, 'publish_hit', h)); }
  const base = normalizeUrl(st.url);
  let r;
  try { r = await withToken(ctx, st, (token) => request(base, 'POST', '/api/skills/publish', { json: { bundle: b.buffer.toString('base64') }, token, timeoutMs: 60000 })); } catch (e) {
    if (e instanceof UnreachableError) { ctx.err(say(ctx, 'unreachable', { url: base })); return 2; }
    throw e;
  }
  if (!r || r.status === 401) { ctx.err(say(ctx, 'no_token')); return 1; }
  if (r.status === 404) { ctx.err(say(ctx, 'publish_off')); return 1; }
  if (r.status !== 200) { ctx.err(say(ctx, 'publish_failed', { code: (r.body && r.body.error) || r.status })); return 1; }
  ctx.out(say(ctx, 'publish_sent'));
  return 0;
}

async function main(ctx, args) {
  const [sub, arg] = args;
  if (sub === 'publish' && arg) return publish(ctx, arg);
  if (sub === 'list') return list(ctx);
  if (sub === 'install' && arg) return install(ctx, arg);
  if (sub === 'remove' && arg) return remove(ctx, arg);
  if (sub === 'update') return update(ctx, arg || null);
  if (sub === 'sync') return sync(ctx);
  ctx.err(say(ctx, 'usage'));
  return 2;
}

module.exports = { main, install, remove, list, update, sync, publish, targetsFor, checkTools, fetchVerified, T };
