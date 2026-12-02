'use strict';
/* Unit tests for remote `ship_autopilot` device-action execution in packages/crew-cli/lib/workspaces.cjs.
 * Verifies strict linked-workspace privacy wall, input validation allowlists, shell-free argv,
 * 0600 launch logging, detached spawn via injectable spawnFn, and pulse action result reporting. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const PKG = path.join(__dirname, '..');
const pkgJson = require(path.join(PKG, 'package.json'));
const ws = require(path.join(PKG, 'lib', 'workspaces.cjs'));
const connect = require(path.join(PKG, 'lib', 'connect.cjs'));
const stateLib = require(path.join(PKG, 'lib', 'state.cjs'));

const tmpDirs = [];
function makeHome(prefix = 'crew-ship-remote-') {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(h);
  return h;
}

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
      const entry = { method: req.method, path: urlPath, headers: req.headers, body };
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

function makeFakeSpawn({ pid = 42424, failWith = null } = {}) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts: { ...opts } });
    const ee = new EventEmitter();
    ee.pid = failWith ? undefined : pid;
    ee.unrefCalled = false;
    ee.unref = () => { ee.unrefCalled = true; };
    setImmediate(() => {
      if (failWith) ee.emit('error', new Error(failWith));
      else ee.emit('spawn');
    });
    return ee;
  };
  return { spawnFn, calls };
}

function makeCtx(home, { spawnFn, crewBin = '/usr/local/bin/crew', now = () => 1700000000123, lang = 'en_US.UTF-8', consentAns = 'yes' } = {}) {
  const asked = [];
  const ctx = connect.createContext({
    env: { HOME: home, PATH: path.join(home, 'bin'), LANG: lang },
    platform: 'darwin',
    home,
    run: async () => ({ code: 1, stdout: '', stderr: '' }),
    out: () => {},
    err: () => {},
    keychain: { get: async () => null, set: async () => {}, remove: async () => {} },
  });
  ctx.noLoginShell = true;
  ctx.fullPath = path.join(home, 'bin');
  ctx.crewBin = crewBin;
  ctx.spawnFn = spawnFn;
  ctx.now = now;
  ctx.askConsent = async (text) => { asked.push(text); return consentAns; };
  ctx.asked = asked;
  return ctx;
}

let stub;
test.before(async () => { stub = await startStub(); });
test.after(() => {
  stub.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('package.json version is at least 0.1.54 and KINDS includes ship_autopilot', () => {
  const [maj, min, pat] = String(pkgJson.version).split('.').map(Number);
  assert.ok(maj > 0 || min > 1 || pat >= 54, `expected version >= 0.1.54, got ${pkgJson.version}`);
  assert.ok(ws.KINDS.includes('ship_autopilot'));
});

test('queued ship_autopilot via pulse resolves linked project folder, spawns exact safe argv, writes 0600 log, and reports done with PID + log summary', async () => {
  stub.reset();
  const home = makeHome();
  const repoDir = path.join(home, 'Repos', 'alpha-app');
  fs.mkdirSync(repoDir, { recursive: true });
  const linked = ws.link(home, 'alpha-app', repoDir);
  assert.equal(linked.error, undefined);

  const st = {
    connected: true,
    url: stub.url,
    agents: [{ name: 'pulse-1', tool: 'pulse' }],
    actions_consent: { allowed: true, at: new Date().toISOString() },
  };
  stateLib.save(home, st);

  const { spawnFn, calls } = makeFakeSpawn({ pid: 42424 });
  const ctx = makeCtx(home, { spawnFn, crewBin: '/opt/crew/bin/crew', now: () => 1760000001234 });

  stub.reply('POST', '/api/device/state', () => [200, {
    unmatched: 'off',
    actions: [{
      id: 101,
      kind: 'ship_autopilot',
      by: 'operator',
      // Include raw host paths on payload/action to prove privacy wall ignores them completely!
      folder: '/etc',
      payload: {
        project: 'alpha-app',
        spec_id: 'SHIP-18.1',
        coder: 'claude',
        reviewer: 'codex',
        repo: '/etc/passwd',
        folder: '/tmp/untrusted',
      },
    }],
  }]);
  stub.reply('POST', '/api/device/actions/101', () => [200, { ok: true }]);

  const out = await ws.pulse(ctx, st, 'tok_pulse_test');
  assert.equal(out.actions.length, 1);
  assert.equal(calls.length, 1);

  const call = calls[0];
  assert.equal(call.cmd, '/opt/crew/bin/crew');
  assert.deepEqual(call.args, [
    'ship',
    'autopilot',
    '--spec', 'SHIP-18.1',
    '--repo', repoDir,
    '--coder', 'claude',
    '--reviewer', 'codex',
  ]);
  assert.equal(call.opts.cwd, repoDir);
  assert.equal(call.opts.detached, true);
  assert.equal(call.opts.shell, false);
  assert.equal(call.opts.windowsHide, true);
  assert.equal(call.opts.env.CREW_PROJECT, 'alpha-app');
  assert.equal(call.opts.stdio[0], 'ignore');
  assert.equal(typeof call.opts.stdio[1], 'number');
  assert.equal(call.opts.stdio[1], call.opts.stdio[2]);

  const expectedLog = path.join(home, '.mevvcrew', 'launch', 'ship-SHIP-18.1-1760000001234.log');
  assert.ok(fs.existsSync(expectedLog), 'launch log file should exist');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(expectedLog).mode & 0o777, 0o600, 'log file mode must be 0600');
  }

  const reported = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/device/actions/101');
  assert.ok(reported, 'pulse should POST result to /api/device/actions/101');
  assert.equal(reported.body.status, 'done');
  assert.equal(reported.body.code, 'ship_autopilot');
  assert.equal(reported.body.agent, 'claude');
  assert.equal(reported.body.pid, 42424);
  assert.equal(reported.body.log_path, expectedLog);
  assert.match(reported.body.note, /pid=42424/);
  assert.ok(reported.body.note.includes(expectedLog));
});

test('ship_autopilot appends --qa-url when valid and accepts all allowlisted coder/reviewer CLIs and JSON payload', async () => {
  const home = makeHome();
  const repoDir = path.join(home, 'Work', 'beta');
  fs.mkdirSync(repoDir, { recursive: true });
  ws.link(home, 'beta', repoDir);

  const st = { connected: true, url: stub.url, actions_consent: { allowed: true } };
  const { spawnFn, calls } = makeFakeSpawn({ pid: 7777 });
  const ctx = makeCtx(home, { spawnFn, crewBin: '/usr/local/bin/crew', now: () => 1760000002000 });

  const res = await ws.runAction(ctx, st, {
    id: 202,
    kind: 'ship_autopilot',
    payload: JSON.stringify({
      project: 'beta',
      spec_id: 'spec_02-rc1',
      coder: 'antigravity',
      reviewer: 'opencode',
      qa_url: 'https://staging.example.com/health?v=1',
    }),
  }, {});

  assert.equal(res.status, 'done');
  assert.equal(res.code, 'ship_autopilot');
  assert.equal(res.pid, 7777);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    'ship',
    'autopilot',
    '--spec', 'spec_02-rc1',
    '--repo', repoDir,
    '--coder', 'antigravity',
    '--reviewer', 'opencode',
    '--qa-url', 'https://staging.example.com/health?v=1',
  ]);

  // Verify remaining allowlisted CLIs (cursor, windsurf, grok) + http:// qa_url
  for (const [coder, reviewer] of [['cursor', 'windsurf'], ['grok', 'claude']]) {
    const r = await ws.runAction(ctx, st, {
      id: 203,
      kind: 'ship_autopilot',
      payload: {
        project: 'beta',
        spec_id: 'SPEC-9',
        coder,
        reviewer,
        qa_url: 'http://127.0.0.1:3000',
      },
    }, {});
    assert.equal(r.status, 'done');
    assert.equal(r.agent, coder);
  }
  assert.equal(calls.length, 3);
});

test('PRIVACY WALL: unlinked project refuses with project_not_linked_on_device without spawning or creating folders', async () => {
  stub.reset();
  const home = makeHome();
  // Even if an unrelated directory exists on disk and server tries passing its raw path:
  const decoyDir = path.join(home, 'Work', 'secret-employer-repo');
  fs.mkdirSync(decoyDir, { recursive: true });

  const st = {
    connected: true,
    url: stub.url,
    agents: [{ name: 'pulse-1', tool: 'pulse' }],
    actions_consent: { allowed: true },
  };
  stateLib.save(home, st);

  const { spawnFn, calls } = makeFakeSpawn();
  const ctx = makeCtx(home, { spawnFn });

  stub.reply('POST', '/api/device/state', () => [200, {
    unmatched: 'off',
    actions: [{
      id: 303,
      kind: 'ship_autopilot',
      folder: decoyDir,
      payload: {
        project: 'unlinked-proj',
        spec_id: 'SPEC-404',
        coder: 'claude',
        reviewer: 'codex',
        repo: decoyDir,
        cwd: '/etc',
      },
    }],
  }]);
  stub.reply('POST', '/api/device/actions/303', () => [200, { ok: true }]);

  const out = await ws.pulse(ctx, st, 'tok_pulse_test');
  assert.equal(calls.length, 0, 'must NOT spawn for an unlinked project');
  assert.equal(fs.existsSync(path.join(home, 'Crew', 'unlinked-proj')), false, 'must NOT auto-create ~/Crew/<slug>');
  assert.equal(out.actions[0].status, 'failed');
  assert.equal(out.actions[0].code, 'project_not_linked_on_device');
  assert.match(out.actions[0].note, /project_not_linked_on_device/);

  const reported = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/device/actions/303');
  assert.ok(reported);
  assert.equal(reported.body.status, 'failed');
  assert.equal(reported.body.code, 'project_not_linked_on_device');
  assert.match(reported.body.note, /project_not_linked_on_device/);

  // Tampered workspaces.json pointing outside home (/etc) or to deleted dir must also refuse without spawning
  fs.mkdirSync(path.join(home, '.mevvcrew'), { recursive: true });
  fs.writeFileSync(ws.mapFile(home), JSON.stringify({
    'outside-proj': { dir: '/etc' },
    'deleted-proj': { dir: path.join(home, 'Work', 'does-not-exist') },
  }));
  for (const slug of ['outside-proj', 'deleted-proj']) {
    const r = await ws.runAction(ctx, st, {
      id: 304,
      kind: 'ship_autopilot',
      payload: { project: slug, spec_id: 'SPEC-1', coder: 'claude', reviewer: 'codex' },
    }, {});
    assert.equal(r.status, 'failed');
    assert.equal(r.code, 'project_not_linked_on_device');
  }
  assert.equal(calls.length, 0);
});

test('invalid coder, reviewer, spec_id, qa_url, and project slug are rejected cleanly without spawning or asking consent', async () => {
  const home = makeHome();
  const repoDir = path.join(home, 'Repos', 'gamma');
  fs.mkdirSync(repoDir, { recursive: true });
  ws.link(home, 'gamma', repoDir);

  const st = { connected: true, url: stub.url }; // consent unasked!
  const { spawnFn, calls } = makeFakeSpawn();
  const ctx = makeCtx(home, { spawnFn });

  // Invalid coder values
  for (const badCoder of ['bash', 'sh', 'claude; rm -rf /', '$(id)', '', null, 123, 'CLAUDE']) {
    const r = await ws.runAction(ctx, st, {
      id: 401,
      kind: 'ship_autopilot',
      payload: { project: 'gamma', spec_id: 'SPEC-1', coder: badCoder, reviewer: 'codex' },
    }, {});
    assert.equal(r.status, 'refused', `bad coder ${JSON.stringify(badCoder)}`);
    assert.equal(r.code, 'bad_coder', `bad coder ${JSON.stringify(badCoder)}`);
  }

  // Invalid reviewer values
  for (const badReviewer of ['python3', 'codex && id', '', null, 'evil']) {
    const r = await ws.runAction(ctx, st, {
      id: 402,
      kind: 'ship_autopilot',
      payload: { project: 'gamma', spec_id: 'SPEC-1', coder: 'claude', reviewer: badReviewer },
    }, {});
    assert.equal(r.status, 'refused', `bad reviewer ${JSON.stringify(badReviewer)}`);
    assert.equal(r.code, 'bad_reviewer', `bad reviewer ${JSON.stringify(badReviewer)}`);
  }

  // Invalid spec_id values
  for (const badSpec of ['', null, undefined, '../etc/passwd', '-leading-dash', '.hidden', 'has spaces', 'SPEC;whoami', 'a'.repeat(65), 'SPEC\n1']) {
    const r = await ws.runAction(ctx, st, {
      id: 403,
      kind: 'ship_autopilot',
      payload: { project: 'gamma', spec_id: badSpec, coder: 'claude', reviewer: 'codex' },
    }, {});
    assert.equal(r.status, 'refused', `bad spec_id ${JSON.stringify(badSpec)}`);
    assert.equal(r.code, 'bad_spec_id', `bad spec_id ${JSON.stringify(badSpec)}`);
  }

  // Invalid qa_url values
  for (const badUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://example.com', 'http://bad host', 'https://ok.test\nid', 'not-a-url', 'http://', 42]) {
    const r = await ws.runAction(ctx, st, {
      id: 404,
      kind: 'ship_autopilot',
      payload: { project: 'gamma', spec_id: 'SPEC-1', coder: 'claude', reviewer: 'codex', qa_url: badUrl },
    }, {});
    assert.equal(r.status, 'refused', `bad qa_url ${JSON.stringify(badUrl)}`);
    assert.equal(r.code, 'bad_qa_url', `bad qa_url ${JSON.stringify(badUrl)}`);
  }

  // Invalid project slugs
  for (const badSlug of ['', '../etc', 'UPPER_CASE', 'a/b', null]) {
    const r = await ws.runAction(ctx, st, {
      id: 405,
      kind: 'ship_autopilot',
      payload: { project: badSlug, spec_id: 'SPEC-1', coder: 'claude', reviewer: 'codex' },
    }, {});
    assert.equal(r.status, 'refused', `bad project ${JSON.stringify(badSlug)}`);
    assert.equal(r.code, 'bad_slug', `bad project ${JSON.stringify(badSlug)}`);
  }

  assert.equal(calls.length, 0, 'invalid actions must never spawn');
  assert.equal(ctx.asked.length, 0, 'invalid actions must be refused before asking consent');
});

test('consent denial refuses ship_autopilot without spawning, and spawn error reports failed/start_failed', async () => {
  const home = makeHome();
  const repoDir = path.join(home, 'Repos', 'delta');
  fs.mkdirSync(repoDir, { recursive: true });
  ws.link(home, 'delta', repoDir);

  const stDeny = { connected: true, url: stub.url };
  const { spawnFn: spawnNo, calls: callsNo } = makeFakeSpawn();
  const ctxDeny = makeCtx(home, { spawnFn: spawnNo, consentAns: 'no', lang: 'tr_TR.UTF-8' });

  const denied = await ws.runAction(ctxDeny, stDeny, {
    id: 501,
    kind: 'ship_autopilot',
    by: 'operator',
    payload: { project: 'delta', spec_id: 'SPEC-5', coder: 'claude', reviewer: 'codex' },
  }, {});
  assert.equal(denied.status, 'refused');
  assert.equal(denied.code, 'device_refused');
  assert.equal(ctxDeny.asked.length, 1);
  assert.match(ctxDeny.asked[0], /delta projesinde Ship autopilot/);
  assert.equal(callsNo.length, 0);

  const stAllow = { connected: true, url: stub.url, actions_consent: { allowed: true } };
  const { spawnFn: spawnErr, calls: callsErr } = makeFakeSpawn({ failWith: 'ENOENT' });
  const ctxErr = makeCtx(home, { spawnFn: spawnErr });
  const failed = await ws.runAction(ctxErr, stAllow, {
    id: 502,
    kind: 'ship_autopilot',
    payload: { project: 'delta', spec_id: 'SPEC-5', coder: 'claude', reviewer: 'codex' },
  }, {});
  assert.equal(callsErr.length, 1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'start_failed');
  assert.match(failed.note, /ENOENT/);
});
