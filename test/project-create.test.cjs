'use strict';
/* Unit tests for `crew project create` (packages/crew-cli/lib/workspaces.cjs, cli.cjs, messages.cjs).
 * Self-contained stub HTTP server, temp HOME, real git repos. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const PKG = path.join(__dirname, '..');
const cli = require(path.join(PKG, 'cli.cjs'));
const ws = require(path.join(PKG, 'lib', 'workspaces.cjs'));
const connect = require(path.join(PKG, 'lib', 'connect.cjs'));
const stateLib = require(path.join(PKG, 'lib', 'state.cjs'));
const pm = require(path.join(PKG, 'lib', 'project-match.cjs'));

const makeToken = () => 'mc_' + crypto.randomBytes(24).toString('base64url');

function startStub() {
  const requests = [];
  const handlers = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const urlPath = new URL('http://localhost' + req.url).pathname;
      const entry = { method: req.method, path: urlPath, url: req.url, headers: req.headers, body };
      requests.push(entry);
      const hit = handlers.find((h) => h.method === req.method && h.path === urlPath);
      const [status, out] = hit ? hit.fn(entry) : [404, { error: 'not_found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        reset() { requests.length = 0; handlers.length = 0; },
        reply(method, p, fn) { handlers.push({ method, path: p, fn }); },
        close() { server.close(); },
      });
    });
  });
}

function makeGitRepo(dir, remotes = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const run = (...args) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  run('init', '-q');
  for (const [name, url] of Object.entries(remotes)) run('remote', 'add', name, url);
  run('commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

let stub;
const tmpDirs = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function makeCtx(home, { lang = 'en_US.UTF-8', tokens = {}, cwd = null, opts = {} } = {}) {
  const lines = [];
  const ctx = connect.createContext({
    env: { HOME: home, LANG: lang, PATH: process.env.PATH },
    platform: 'darwin',
    home,
    opts,
    out: (s) => lines.push(s),
    err: (s) => lines.push(s),
    keychain: {
      get: async (name) => (typeof tokens === 'string' ? tokens : (tokens[name] || null)),
      set: async () => {},
      remove: async () => {},
    },
  });
  if (cwd) ctx.cwd = cwd;
  ctx.lines = lines;
  return ctx;
}

test.before(async () => { stub = await startStub(); });
test.after(() => {
  stub.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('cli.cjs parse handles --slug, --repo, --desc, --no-repo, and optional-value --link', () => {
  const p1 = cli.parse(['project', 'create', 'Nova App', '--slug', 'nova-app', '--repo', 'https://github.com/org/nova', '--desc', 'Core service', '--link']);
  assert.deepEqual(p1.pos, ['project', 'create', 'Nova App']);
  assert.equal(p1.opts.slug, 'nova-app');
  assert.equal(p1.opts.repo, 'https://github.com/org/nova');
  assert.equal(p1.opts.desc, 'Core service');
  assert.equal(p1.opts.link, true);

  const p2 = cli.parse(['project', 'create', 'Nova App', '--link', '/tmp/nova', '--no-repo']);
  assert.deepEqual(p2.pos, ['project', 'create', 'Nova App']);
  assert.equal(p2.opts.link, '/tmp/nova');
  assert.equal(p2.opts['no-repo'], true);

  const p3 = cli.parse(['project', 'create', 'Nova App', '--link', '--desc', 'After link']);
  assert.equal(p3.opts.link, true);
  assert.equal(p3.opts.desc, 'After link');

  const p4 = cli.parse(['project', 'create', 'Nova App', '--link=/tmp/eq']);
  assert.equal(p4.opts.link, '/tmp/eq');

  assert.match(cli.USAGE, /crew project create/);
});

test('crew project create: HTTP 200 creation with explicit options prints title, slug, URL, and repo_url', async () => {
  stub.reset();
  const home = makeTmp('crew-create-200-');
  const workDir = path.join(home, 'plain-dir');
  fs.mkdirSync(workDir);
  const tok = makeToken();

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [
      { name: 'mbp-pulse', tool: 'pulse' },
      { name: 'mbp-claude', tool: 'claude' },
    ],
    writes: [],
  });

  stub.reply('POST', '/api/projects', (req) => {
    assert.equal(req.headers.authorization, `Bearer ${tok}`);
    return [200, {
      project: {
        slug: req.body.slug,
        title: req.body.title,
        description: req.body.description,
        repo_url: 'https://github.com/mevvsoft/apollo',
      },
    }];
  });
  stub.reply('GET', '/api/session/projects', () => [200, {
    projects: [{ slug: 'apollo', repos: ['github.com/mevvsoft/apollo'] }],
  }]);

  const ctx = makeCtx(home, { tokens: { 'mbp-claude': tok }, cwd: workDir });
  const code = await ws.projectCommand(ctx, ['project', 'create', 'Apollo'], {
    slug: 'apollo',
    desc: 'Main platform',
    repo: 'git@github.com:mevvsoft/apollo.git',
  });

  assert.equal(code, 0, ctx.lines.join('\n'));
  const postReq = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/projects');
  assert.ok(postReq);
  assert.deepEqual(postReq.body, {
    title: 'Apollo',
    slug: 'apollo',
    description: 'Main platform',
    repo_url: 'git@github.com:mevvsoft/apollo.git',
  });

  const output = ctx.lines.join('\n');
  assert.match(output, /Apollo/);
  assert.match(output, /apollo/);
  assert.match(output, new RegExp(`${stub.url}/projects/apollo`));
  assert.match(output, /https:\/\/github\.com\/mevvsoft\/apollo/);
  assert.equal(fs.existsSync(path.join(workDir, '.crew', 'project')), false, 'without --link, .crew/project is not written');
});

test('crew project create: auto-detects git origin remote, --link writes .crew/project and refreshes index for mirror', async () => {
  stub.reset();
  const home = makeTmp('crew-create-link-');
  const repoDir = makeGitRepo(path.join(home, 'Repos', 'nova'), {
    upstream: 'https://github.com/other/nova.git',
    origin: 'git@github.com:mevvsoft/nova.git',
  });
  const tok = makeToken();

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [
      { name: 'mbp-antigravity', tool: 'antigravity' },
      { name: 'mbp-claude', tool: 'claude' },
    ],
    writes: [],
  });

  stub.reply('POST', '/api/projects', (req) => [201, {
    project: {
      slug: 'nova-app',
      title: req.body.title,
      repo_url: 'https://github.com/mevvsoft/nova',
    },
  }]);
  stub.reply('GET', '/api/session/projects', () => [200, {
    projects: [{ slug: 'nova-app', repos: ['github.com/mevvsoft/nova'] }],
  }]);

  // 1) --link as boolean in git repo cwd
  const ctx = makeCtx(home, { tokens: { 'mbp-claude': tok, 'mbp-antigravity': tok }, cwd: repoDir });
  const code = await ws.projectCommand(ctx, ['project', 'create', 'Nova App'], { link: true });
  assert.equal(code, 0, ctx.lines.join('\n'));

  const postReq = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/projects');
  assert.equal(postReq.body.title, 'Nova App');
  assert.equal(postReq.body.repo_url, 'git@github.com:mevvsoft/nova.git', 'auto-detected origin remote first');

  // .crew/project written and excluded from git status
  assert.equal(fs.readFileSync(path.join(repoDir, '.crew', 'project'), 'utf8'), 'nova-app\n');
  assert.equal(spawnSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, '');
  assert.equal(ws.readMap(home)['nova-app'].dir, repoDir);

  // Local project index refreshed with force: true so mirror matches immediately without network
  const cached = await pm.loadIndex({ home, url: stub.url, agent: 'mbp-claude', fetch: false });
  assert.ok(cached && cached.projects.some((p) => p.slug === 'nova-app'));
  const cachedAg = await pm.loadIndex({ home, url: stub.url, agent: 'mbp-antigravity', fetch: false });
  assert.ok(cachedAg && cachedAg.projects.some((p) => p.slug === 'nova-app'));
  assert.equal(pm.match({ cwd: repoDir, index: cached.projects, home }).project, 'nova-app');

  // 2) --link <folder> from a different cwd detects remote from target folder & writes .crew/project there
  stub.reset();
  const repo2 = makeGitRepo(path.join(home, 'Repos', 'orion'), {
    origin: 'https://github.com/mevvsoft/orion.git',
  });
  const otherCwd = path.join(home, 'Elsewhere');
  fs.mkdirSync(otherCwd);
  stub.reply('POST', '/api/projects', (req) => [200, {
    project: { slug: 'orion', title: req.body.title, repo_url: 'https://github.com/mevvsoft/orion' },
  }]);
  stub.reply('GET', '/api/session/projects', () => [200, {
    projects: [{ slug: 'orion', repos: ['github.com/mevvsoft/orion'] }],
  }]);

  const ctx2 = makeCtx(home, { tokens: { 'mbp-claude': tok, 'mbp-antigravity': tok }, cwd: otherCwd });
  assert.equal(await ws.projectCommand(ctx2, ['project', 'create', 'Orion'], { link: repo2 }), 0, ctx2.lines.join('\n'));
  const post2 = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/projects');
  assert.equal(post2.body.repo_url, 'https://github.com/mevvsoft/orion.git');
  assert.equal(fs.readFileSync(path.join(repo2, '.crew', 'project'), 'utf8'), 'orion\n');

  // 3) --no-repo suppresses auto-detected git remote
  stub.reset();
  stub.reply('POST', '/api/projects', (req) => [200, {
    project: { slug: 'no-repo-proj', title: req.body.title, repo_url: null },
  }]);
  stub.reply('GET', '/api/session/projects', () => [200, { projects: [{ slug: 'no-repo-proj', repos: [] }] }]);
  const ctx3 = makeCtx(home, { tokens: { 'mbp-claude': tok }, cwd: repoDir });
  assert.equal(await ws.projectCommand(ctx3, ['project', 'create', 'No Repo Proj'], { 'no-repo': true }), 0);
  const post3 = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/projects');
  assert.equal('repo_url' in post3.body, false, '--no-repo omits repo_url even inside a git repo');
});

test('crew project create: falls back cleanly across connected agents on 403 and prefers coordinator / claude / codex / antigravity', async () => {
  stub.reset();
  const home = makeTmp('crew-create-fallback-');
  const dir = path.join(home, 'work');
  fs.mkdirSync(dir);
  const tokClaude = makeToken();
  const tokCodex = makeToken();
  const tokCursor = makeToken();

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [
      { name: 'mbp-pulse', tool: 'pulse' },
      { name: 'mbp-cursor', tool: 'cursor' },
      { name: 'mbp-codex', tool: 'codex' },
      { name: 'mbp-claude', tool: 'claude' },
    ],
    writes: [],
  });

  const seenTokens = [];
  stub.reply('POST', '/api/projects', (req) => {
    const auth = req.headers.authorization;
    seenTokens.push(auth);
    if (auth === `Bearer ${tokClaude}`) return [403, { error: 'forbidden' }];
    if (auth === `Bearer ${tokCodex}`) return [200, { project: { slug: 'fallback-ok', title: 'Fallback OK', repo_url: null } }];
    return [403, { error: 'forbidden' }];
  });
  stub.reply('GET', '/api/session/projects', () => [200, { projects: [{ slug: 'fallback-ok', repos: [] }] }]);

  const ctx = makeCtx(home, {
    tokens: { 'mbp-claude': tokClaude, 'mbp-codex': tokCodex, 'mbp-cursor': tokCursor },
    cwd: dir,
  });
  const code = await ws.projectCommand(ctx, ['project', 'create', 'Fallback OK'], {});
  assert.equal(code, 0, ctx.lines.join('\n'));
  assert.deepEqual(seenTokens, [`Bearer ${tokClaude}`, `Bearer ${tokCodex}`], 'tried claude first, fell back to codex on 403');

  // Verify coordinator preference ordering helper
  const ranked = ws.createAgentCandidates({
    agents: [
      { name: 'mbp-pulse', tool: 'pulse' },
      { name: 'mbp-cursor', tool: 'cursor' },
      { name: 'mbp-antigravity', tool: 'antigravity' },
      { name: 'mbp-claude', tool: 'claude' },
      { name: 'mbp-coordinator', tool: 'codex' },
    ],
  });
  assert.deepEqual(ranked.map((a) => a.name), ['mbp-coordinator', 'mbp-claude', 'mbp-antigravity', 'mbp-cursor']);
});

test('crew project create: 409 exists prints clear EN/TR message naming the existing slug and does not retry', async () => {
  stub.reset();
  const home = makeTmp('crew-create-409-');
  const dir = path.join(home, 'work');
  fs.mkdirSync(dir);
  const tok1 = makeToken();
  const tok2 = makeToken();

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [
      { name: 'mbp-claude', tool: 'claude' },
      { name: 'mbp-codex', tool: 'codex' },
    ],
    writes: [],
  });

  stub.reply('POST', '/api/projects', () => [409, { error: 'exists', slug: 'mevvcrew' }]);

  const ctxEn = makeCtx(home, { lang: 'en_US.UTF-8', tokens: { 'mbp-claude': tok1, 'mbp-codex': tok2 }, cwd: dir });
  assert.equal(await ws.projectCommand(ctxEn, ['project', 'create', 'mevvCrew'], {}), 1);
  assert.equal(stub.requests.filter((r) => r.method === 'POST' && r.path === '/api/projects').length, 1, 'stops immediately on 409');
  assert.match(ctxEn.lines.join('\n'), /mevvcrew/i);
  assert.match(ctxEn.lines.join('\n'), /already exists/i);

  const ctxTr = makeCtx(home, { lang: 'tr_TR.UTF-8', tokens: { 'mbp-claude': tok1, 'mbp-codex': tok2 }, cwd: dir });
  assert.equal(await ws.projectCommand(ctxTr, ['project', 'create', 'mevvCrew'], {}), 1);
  assert.match(ctxTr.lines.join('\n'), /mevvcrew/i);
  assert.match(ctxTr.lines.join('\n'), /zaten var/i);
});

test('crew project create: 403 across all agents prints clear EN/TR admin/coordinator role message', async () => {
  stub.reset();
  const home = makeTmp('crew-create-403-');
  const dir = path.join(home, 'work');
  fs.mkdirSync(dir);
  const tok1 = makeToken();
  const tok2 = makeToken();

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [
      { name: 'mbp-claude', tool: 'claude' },
      { name: 'mbp-codex', tool: 'codex' },
    ],
    writes: [],
  });

  stub.reply('POST', '/api/projects', () => [403, { error: 'forbidden' }]);

  const ctxEn = makeCtx(home, { lang: 'en_US.UTF-8', tokens: { 'mbp-claude': tok1, 'mbp-codex': tok2 }, cwd: dir });
  assert.equal(await ws.projectCommand(ctxEn, ['project', 'create', 'Secret Project'], {}), 1);
  assert.equal(stub.requests.filter((r) => r.method === 'POST' && r.path === '/api/projects').length, 2, 'tried every connected agent before failing');
  assert.match(ctxEn.lines.join('\n'), /admin.*coordinator/i);

  const ctxTr = makeCtx(home, { lang: 'tr_TR.UTF-8', tokens: { 'mbp-claude': tok1, 'mbp-codex': tok2 }, cwd: dir });
  assert.equal(await ws.projectCommand(ctxTr, ['project', 'create', 'Secret Project'], {}), 1);
  assert.match(ctxTr.lines.join('\n'), /yönetici.*koordinatör/i);
});

test('crew project create: usage, bad slug, and not connected return clear codes', async () => {
  const home = makeTmp('crew-create-val-');
  const ctx = makeCtx(home, { lang: 'en_US.UTF-8', cwd: home });

  assert.equal(await ws.projectCommand(ctx, ['project', 'create'], {}), 2);
  assert.match(ctx.lines.pop(), /crew project create/);

  assert.equal(await ws.projectCommand(ctx, ['project', 'create', 'Bad Slug'], { slug: 'NOT_VALID!' }), 2);
  assert.match(ctx.lines.pop(), /Invalid slug/);

  assert.equal(await ws.projectCommand(ctx, ['project', 'create', 'Offline'], {}), 1);
  assert.match(ctx.lines.pop(), /not connected/i);
});
