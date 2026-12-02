'use strict';
/* crew connector list | add <id> | remove <id> (Uygulamalar → Bağlayıcılar, INT-16).
 * add: the Pano's enabled connector from Crew -> the minisign signature of the index -> the connector in the signed
 * index has the digest the Pano pinned -> where it connects, how it signs in and whether it can change things are
 * printed -> y/N (default no) -> the MCP entry goes into each wired client:
 *   Claude Code: `claude mcp add-json -s user <id> <json>` in the profile crew connect bound to this Pano
 *   Codex:       a marked block [mcp_servers.<id>] in config.toml (a hand-written table of that name is never touched)
 * No credential is written anywhere: sign-in is the client's own OAuth (Claude Code /mcp, `codex mcp login <id>`) or an
 * environment variable the user sets. Every write is recorded in ~/.mevvcrew/device.json; remove undoes exactly it. */
const fs = require('node:fs');
const path = require('node:path');
const { request, normalizeUrl, UnreachableError } = require('./http.cjs');
const stateLib = require('./state.cjs');
const minisign = require('./minisign.cjs');
const pack = require('./skill-pack.cjs');
const cpack = require('./connector-pack.cjs');
const files = require('./files.cjs');
const { PUBLISHER_KEYS } = require('./skill-keys.cjs');
const { which } = require('./detect.cjs');
const { langOf } = require('./messages.cjs');

const T = {
  tr: {
    not_connected: 'Bu bilgisayar mevvCrew\'e bağlı değil. Önce: crew connect',
    usage: 'kullanım: crew connector list | add <ad> | remove <ad>',
    bad_id: 'Geçersiz bağlayıcı adı: {id}',
    unreachable: 'mevvCrew\'e ulaşılamadı ({url}).',
    no_token: 'Bu cihazın geçerli bir token\'ı yok. crew connect ile yeniden bağla.',
    not_on_pano: '{id} bu panoda açık değil. Pano yöneticisi Uygulamalar → Bağlayıcılar ekranından açmalı.',
    not_ready: 'Crew\'deki liste doğrulanmadı ({state}). Hiçbir şey yazılmadı.',
    failed: 'Eklenemedi: {code}',
    no_key: 'Bu CLI\'da yayıncı anahtarı yok. Hiçbir bağlayıcı eklenmez.',
    bad_sig: 'Listenin imzası doğrulanamadı ({reason}). Hiçbir şey yazılmadı.',
    tampered: 'Bağlayıcının özeti panonun sabitiyle aynı değil. Hiçbir şey yazılmadı.',
    header: '{name} ({id} {version})',
    where_http: 'Sunucu: {url}',
    where_stdio: 'Komut: {cmd}',
    auth_oauth: 'Giriş: istemcinin kendi OAuth girişi. Claude Code\'da /mcp, Codex\'te: codex mcp login {id}',
    auth_env: 'Giriş: ortam değişkeni {env}. Değeri sen kendi kabuğunda tanımlarsın, Crew saklamaz.',
    auth_none: 'Giriş gerekmiyor.',
    writes: 'Dikkat: bu bağlayıcı o hizmette değişiklik yapabilir. Bu çağrılar Crew onayından geçmez.',
    payments: 'Dikkat: bu bağlayıcı ödeme işlemi yapabilir.',
    targets: 'Eklenecek yer:',
    target: '  {client}: {where}',
    no_target: 'Bu bilgisayarda bağlayıcının istemcilerinden ({clients}) bağlı olan yok.',
    taken: '  {client}: {id} adında elle yazılmış bir girdi var, dokunulmadı.',
    no_claude: '  claude-code: claude komutu bulunamadı. Elle eklemek için: {cmd}',
    confirm: 'Eklensin mi? [e/H] ',
    declined: 'Eklenmedi.',
    added: '{id} eklendi: {where}.',
    removed: '{id} kaldırıldı: {n} girdi.',
    not_added: '{id} bu bilgisayarda eklenmemiş.',
    list_none: 'Bu panoda açık bağlayıcı yok.',
    list_line: '{id} {version} · {name}{here}',
    list_here: ' · bu bilgisayarda: {where}',
  },
  en: {
    not_connected: 'This computer is not connected to mevvCrew. First: crew connect',
    usage: 'usage: crew connector list | add <id> | remove <id>',
    bad_id: 'Not a connector id: {id}',
    unreachable: 'mevvCrew is unreachable ({url}).',
    no_token: 'This device has no valid token. Connect again with crew connect.',
    not_on_pano: '{id} is not enabled on this Pano. A Pano admin enables it on Apps → Connectors.',
    not_ready: 'The list on Crew is not verified ({state}). Nothing was written.',
    failed: 'Could not add: {code}',
    no_key: 'This CLI has no publisher key. No connector is added.',
    bad_sig: 'The list signature does not verify ({reason}). Nothing was written.',
    tampered: 'The connector digest is not the one the Pano pinned. Nothing was written.',
    header: '{name} ({id} {version})',
    where_http: 'Server: {url}',
    where_stdio: 'Command: {cmd}',
    auth_oauth: 'Sign-in: the client\'s own OAuth. In Claude Code use /mcp, in Codex: codex mcp login {id}',
    auth_env: 'Sign-in: environment variable {env}. You set its value in your own shell; Crew never stores it.',
    auth_none: 'No sign-in needed.',
    writes: 'Note: this connector can change things in that service. These calls do not pass a Crew approval.',
    payments: 'Note: this connector can make payments.',
    targets: 'Adds to:',
    target: '  {client}: {where}',
    no_target: 'None of the connector clients ({clients}) is wired on this computer.',
    taken: '  {client}: a hand-written entry named {id} exists, left alone.',
    no_claude: '  claude-code: the claude command is not found. To add it by hand: {cmd}',
    confirm: 'Add it? [y/N] ',
    declined: 'Not added.',
    added: '{id} added: {where}.',
    removed: '{id} removed: {n} entries.',
    not_added: '{id} is not added on this computer.',
    list_none: 'This Pano has no enabled connectors.',
    list_line: '{id} {version} · {name}{here}',
    list_here: ' · on this computer: {where}',
  },
};
const say = (ctx, key, vars = {}) => String((T[langOf(ctx.env)] || T.en)[key] || T.en[key] || key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

async function withToken(ctx, st, fn) {
  const order = (st.agents || []).filter((a) => !a.binding).sort((a, b) => (a.tool === 'pulse') - (b.tool === 'pulse'));
  let last = null;
  for (const a of order) {
    const token = await ctx.keychain.get(a.name);
    if (!token) continue;
    last = await fn(token);
    if (last.status !== 401) return last;
  }
  return last;
}

function keysOf(ctx) {
  const out = [];
  for (const t of ctx.skillKeys || PUBLISHER_KEYS) { try { out.push(minisign.parsePublicKey(t)); } catch { /* skip */ } }
  return out;
}

async function fetchVerified(ctx, st, id) {
  const base = normalizeUrl(st.url);
  let r;
  try { r = await withToken(ctx, st, (token) => request(base, 'GET', `/api/connectors/${id}`, { token })); } catch (e) {
    if (e instanceof UnreachableError) { ctx.err(say(ctx, 'unreachable', { url: base })); return { ok: false, exit: 2 }; }
    throw e;
  }
  if (!r || r.status === 401) { ctx.err(say(ctx, 'no_token')); return { ok: false, exit: 1 }; }
  if (r.status === 404) { ctx.err(say(ctx, 'not_on_pano', { id })); return { ok: false, exit: 1 }; }
  if (r.status === 409 && r.body && r.body.error === 'registry_not_ready') { ctx.err(say(ctx, 'not_ready', { state: r.body.state || '-' })); return { ok: false, exit: 1 }; }
  if (r.status !== 200 || !r.body) { ctx.err(say(ctx, 'failed', { code: (r.body && r.body.error) || r.status })); return { ok: false, exit: 2 }; }
  const keys = keysOf(ctx);
  if (!keys.length) { ctx.err(say(ctx, 'no_key')); return { ok: false, exit: 1 }; }
  const v = minisign.verify(Buffer.from(String(r.body.index || ''), 'utf8'), String(r.body.signature || ''), keys);
  if (!v.ok) { ctx.err(say(ctx, 'bad_sig', { reason: v.reason })); return { ok: false, exit: 1 }; }
  let idx;
  try { idx = pack.parseIndex(r.body.index); } catch { ctx.err(say(ctx, 'bad_sig', { reason: 'index' })); return { ok: false, exit: 1 }; }
  if (idx.revoked_keys.includes(v.keyIdHex)) { ctx.err(say(ctx, 'bad_sig', { reason: 'revoked_key' })); return { ok: false, exit: 1 }; }
  // The signed entry, not the server's copy, is what gets written.
  let c = null;
  for (const raw of idx.connectors) { try { const x = cpack.validateConnector(raw); if (x.id === id) c = x; } catch { /* skip */ } }
  if (!c || cpack.digest(c) !== r.body.digest) { ctx.err(say(ctx, 'tampered')); return { ok: false, exit: 1 }; }
  return { ok: true, c, digest: r.body.digest, base };
}

function claudeDirs(ctx, st) {
  if (ctx.opts['claude-config-dir']) return [path.resolve(String(ctx.opts['claude-config-dir']).replace(/^~(?=$|\/)/, ctx.home))];
  return [...new Set((st.writes || []).filter((w) => !w.binding && w.kind === 'claude-mcp' && w.dir).map((w) => w.dir))];
}
function codexFile(st) {
  // Codex's block carries no adapter tag; Grok's config.toml block does (adapters/grok.cjs).
  const w = (st.writes || []).find((x) => !x.binding && x.kind === 'block' && !x.adapter && x.file && path.basename(x.file) === 'config.toml');
  return w ? w.file : null;
}
const claudeConfigOf = (dir) => path.join(dir, '.claude.json');
function claudeCurrent(dir, id) { try { return files.getAt(files.readJson(claudeConfigOf(dir)), ['mcpServers', id]); } catch { return undefined; } }
const sameEntry = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const handWritten = (text, id) => new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${id}|"${id}")\\s*\\]`, 'm').test(files.withoutBlock(text || '', `mevvcrew-connector-${id}`));

async function add(ctx, id) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  if (!cpack.ID_RE.test(String(id || ''))) { ctx.err(say(ctx, 'bad_id', { id })); return 2; }
  const got = await fetchVerified(ctx, st, id);
  if (!got.ok) return got.exit;
  const c = got.c;
  ctx.out(say(ctx, 'header', { name: c.name, id: c.id, version: c.version }));
  ctx.out(c.transport === 'http' ? say(ctx, 'where_http', { url: c.url }) : say(ctx, 'where_stdio', { cmd: [c.command, ...c.args].join(' ') }));
  ctx.out(say(ctx, 'auth_' + c.auth.kind, { id: c.id, env: c.auth.env.join(', ') }));
  if (c.permissions.writes) ctx.out(say(ctx, 'writes'));
  if (c.permissions.payments) ctx.out(say(ctx, 'payments'));
  const plan = [];
  const only = ctx.opts.client ? String(ctx.opts.client).split(',') : null;
  if (c.clients.includes('claude-code') && (!only || only.includes('claude-code'))) for (const dir of claudeDirs(ctx, st)) plan.push({ client: 'claude-code', dir, where: claudeConfigOf(dir) });
  const cf = codexFile(st);
  if (cf && c.clients.includes('codex') && (!only || only.includes('codex'))) plan.push({ client: 'codex', file: cf, where: cf });
  if (!plan.length) { ctx.err(say(ctx, 'no_target', { clients: c.clients.join(', ') })); return 1; }
  ctx.out(say(ctx, 'targets'));
  for (const p of plan) ctx.out(say(ctx, 'target', { client: p.client, where: p.where }));
  if (!(await ctx.ask(say(ctx, 'confirm')))) { ctx.out(say(ctx, 'declined')); return 1; }

  st.connectors = (st.connectors || []).filter((x) => x.id !== id);
  const done = [];
  for (const p of plan) {
    if (p.client === 'claude-code') {
      const entry = cpack.claudeEntry(c);
      const cur = claudeCurrent(p.dir, id);
      const mine = (stateLib.load(ctx.home).connectors || []).some((x) => x.id === id && x.dir === p.dir);
      if (cur && !mine && !sameEntry(cur, entry)) { ctx.out(say(ctx, 'taken', { client: p.client, id })); continue; }
      if (!which('claude', { env: ctx.env, platform: ctx.platform })) { ctx.out(say(ctx, 'no_claude', { cmd: cpack.snippets(c)['claude-code'] })); continue; }
      const env = { ...ctx.env, CLAUDE_CONFIG_DIR: p.dir };
      if (cur) await ctx.run('claude', ['mcp', 'remove', '-s', 'user', id], { env });
      const r = await ctx.run('claude', ['mcp', 'add-json', '-s', 'user', id, JSON.stringify(entry)], { env });
      if (r.code !== 0 || !sameEntry(claudeCurrent(p.dir, id), entry)) { ctx.out(say(ctx, 'failed', { code: 'claude ' + r.code })); continue; }
      st.connectors.push({ id, digest: got.digest, client: p.client, dir: p.dir, entry });
      done.push(p);
    } else {
      if (handWritten(files.readText(p.file), id)) { ctx.out(say(ctx, 'taken', { client: p.client, id })); continue; }
      const rec = files.upsertBlock(p.file, `mevvcrew-connector-${id}`, cpack.codexBlock(c));
      st.connectors.push({ id, digest: got.digest, client: p.client, block: rec });
      done.push(p);
    }
  }
  stateLib.save(ctx.home, st);
  for (const p of done) {
    try { await withToken(ctx, st, (token) => request(got.base, 'POST', `/api/connectors/${id}/report`, { json: { digest: got.digest, client: p.client, status: 'added' }, token })); } catch { /* next report catches up */ }
  }
  if (!done.length) return 1;
  ctx.out(say(ctx, 'added', { id, where: done.map((p) => p.client).join(', ') }));
  return 0;
}

async function remove(ctx, id) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  if (!cpack.ID_RE.test(String(id || ''))) { ctx.err(say(ctx, 'bad_id', { id })); return 2; }
  const recs = (st.connectors || []).filter((x) => x.id === id);
  if (!recs.length) { ctx.out(say(ctx, 'not_added', { id })); return 1; }
  let n = 0;
  for (const r of recs) {
    if (r.block) { if (files.removeBlock(r.block)) n++; continue; }
    // Claude Code: only while the entry is still the one we wrote.
    if (r.dir && sameEntry(claudeCurrent(r.dir, id), r.entry)) {
      if (which('claude', { env: ctx.env, platform: ctx.platform })) {
        const x = await ctx.run('claude', ['mcp', 'remove', '-s', 'user', id], { env: { ...ctx.env, CLAUDE_CONFIG_DIR: r.dir } });
        if (x.code === 0) { n++; continue; }
      }
      if (files.jsonDelete({ file: claudeConfigOf(r.dir), pointer: ['mcpServers', id] }, (v) => sameEntry(v, r.entry))) n++;
    }
  }
  st.connectors = (st.connectors || []).filter((x) => x.id !== id);
  stateLib.save(ctx.home, st);
  const base = normalizeUrl(st.url);
  for (const r of recs) { try { await withToken(ctx, st, (token) => request(base, 'POST', `/api/connectors/${id}/report`, { json: { client: r.client, status: 'removed' }, token })); } catch { /* fine */ } }
  ctx.out(say(ctx, 'removed', { id, n }));
  return 0;
}

async function list(ctx) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) { ctx.out(say(ctx, 'not_connected')); return 1; }
  let r;
  try { r = await withToken(ctx, st, (token) => request(normalizeUrl(st.url), 'GET', '/api/connectors', { token })); } catch (e) { if (e instanceof UnreachableError) { ctx.err(say(ctx, 'unreachable', { url: st.url })); return 2; } throw e; }
  if (!r || r.status !== 200 || !r.body) { ctx.err(say(ctx, 'no_token')); return 1; }
  const list = r.body.connectors || [];
  if (!list.length) { ctx.out(say(ctx, 'list_none')); return 0; }
  for (const x of list) {
    const here = (st.connectors || []).filter((y) => y.id === x.id).map((y) => y.client);
    ctx.out(say(ctx, 'list_line', { id: x.id, version: x.version, name: x.connector ? x.connector.name : '-', here: here.length ? say(ctx, 'list_here', { where: here.join(', ') }) : '' }));
  }
  return 0;
}

async function main(ctx, args) {
  const [sub, arg] = args;
  if (sub === 'list') return list(ctx);
  if (sub === 'add' && arg) return add(ctx, arg);
  if (sub === 'remove' && arg) return remove(ctx, arg);
  ctx.err(say(ctx, 'usage'));
  return 2;
}

module.exports = { main, add, remove, list, handWritten };
