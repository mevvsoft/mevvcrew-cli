'use strict';
/* Multi-IDE Live Conversation Mirroring tests (packages/crew-cli/lib/conversation-mirror.cjs,
 * session.cjs, agent-hooks.cjs, cli.cjs). Self-contained stub HTTP server, temp HOME, real git repos. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const PKG = path.join(__dirname, '..');
const cm = require(path.join(PKG, 'lib', 'conversation-mirror.cjs'));
const session = require(path.join(PKG, 'lib', 'session.cjs'));
const agentHooks = require(path.join(PKG, 'lib', 'agent-hooks.cjs'));
const connect = require(path.join(PKG, 'lib', 'connect.cjs'));
const stateLib = require(path.join(PKG, 'lib', 'state.cjs'));
const projectMatch = require(path.join(PKG, 'lib', 'project-match.cjs'));

const TOKEN = 'mc_' + crypto.randomBytes(24).toString('base64url');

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

function makeGitRepo(dir, remote) {
  fs.mkdirSync(dir, { recursive: true });
  const run = (...args) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  run('init', '-q');
  if (remote) run('remote', 'add', 'origin', remote);
  run('commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

function seedProjectIndex(home, url, agents, projects) {
  for (const agent of agents) {
    const file = projectMatch.indexFile(home, agent);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ url, agent, at: Date.now(), projects }), { mode: 0o600 });
  }
}

let stub;
const tmpDirs = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

test.before(async () => { stub = await startStub(); });
test.after(() => {
  stub.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function setupCrewStub() {
  stub.reset();
  stub.reply('POST', '/api/runs', () => [200, { run: { id: 77 } }]);
  stub.reply('POST', '/api/runs/77/events', () => [200, { event: { id: 1 } }]);
  stub.reply('POST', '/api/runs/77/finish', () => [200, { run: { id: 77 } }]);
  stub.reply('POST', '/api/session/live', () => [200, { ok: true }]);
  stub.reply('POST', '/api/session/turn', () => [200, { ok: true, id: 1 }]);
  stub.reply('GET', '/api/session/steer', () => [200, { cursor: 0, messages: [] }]);
  stub.reply('GET', '/api/session/inbox', () => [200, { items: [], more: false, limited: false }]);
}

function makeCtx(home, opts = {}) {
  const lines = [];
  const ctx = connect.createContext({
    env: { HOME: home, LANG: 'en_US.UTF-8', PATH: process.env.PATH },
    platform: 'darwin',
    home,
    opts,
    out: (s) => lines.push(s),
    err: (s) => lines.push(s),
    keychain: { get: async () => TOKEN, set: async () => {}, remove: async () => {} },
  });
  ctx.lines = lines;
  return ctx;
}

test('scrubSecrets redacts polar_oat_, sk-, ghp_, glpat-, Bearer, whsec_, AIza, PEM keys, and password=', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestkeydata123456\n-----END RSA PRIVATE KEY-----';
  const raw = [
    'polar=polar_oat_1234567890abcdef',
    'openai=sk-proj-abcdefghijklmnopqrstuvwxyz1234',
    'github=ghp_1234567890abcdefghij123456',
    'gitlab=glpat-abcdef1234567890_xyz',
    'auth=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
    'hook=whsec_abcdef0123456789xyz',
    'google=AIzaSyD1234567890abcdefghijklmno',
    'db password=superSecret99 and {"api_key": "my_secret_val"}',
    pem,
    'Normal sentence about password reset flows stays intact.',
  ].join('\n');

  const out = cm.scrubSecrets(raw);
  assert.doesNotMatch(out, /polar_oat_/);
  assert.doesNotMatch(out, /sk-proj-/);
  assert.doesNotMatch(out, /ghp_1234/);
  assert.doesNotMatch(out, /glpat-abcdef/);
  assert.doesNotMatch(out, /eyJhbGci/);
  assert.doesNotMatch(out, /whsec_abcdef/);
  assert.doesNotMatch(out, /AIzaSyD/);
  assert.doesNotMatch(out, /superSecret99/);
  assert.doesNotMatch(out, /my_secret_val/);
  assert.doesNotMatch(out, /MIIEpAIBAAK/);
  assert.match(out, /Bearer \[REDACTED\]/);
  assert.match(out, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(out, /Normal sentence about password reset flows stays intact\./);
});

test('Antigravity camelCase PreInvocation + PostToolUse + Stop with transcript.jsonl, dedupe, and {} stdout', async () => {
  const home = makeTmp('crew-agy-');
  const reposRoot = path.join(home, 'Repos');
  const crewRepo = makeGitRepo(path.join(reposRoot, 'mev', 'mevvcrew'), 'git@gitlab.com:mevvsoft/mevvcrew.git');
  const transcript = path.join(home, 'transcript.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'USER_INPUT', content: 'Please deploy with sk-live-1234567890abcdef' }),
    JSON.stringify({ type: 'TOOL_CALL', toolCall: { name: 'read_file', args: { Path: path.join(crewRepo, 'package.json') } } }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Checked package.json and ready. Token glpat-secret1234567890 scrubbed.' }),
  ].join('\n') + '\n');

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [{ name: 'mbp-antigravity', tool: 'antigravity' }],
    writes: [],
  });
  seedProjectIndex(home, stub.url, ['mbp-antigravity'], [{ slug: 'mevvcrew', repos: ['gitlab.com/mevvsoft/mevvcrew'] }]);
  setupCrewStub();

  const ctx = makeCtx(home, { client: 'antigravity' });
  const convId = '4c2d7ba9-d58c-441f-a3cf-0f109a8a0c5b';
  const prompt = 'Please deploy with sk-live-1234567890abcdef';

  // PreInvocation from parent /Repos resolves via transcriptPath tail -> mevvcrew!
  const out1 = await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: prompt,
    modelName: 'gemini-3-pro',
    transcriptPath: transcript,
  }));
  assert.equal(out1, '{}', 'Antigravity hook must always output valid JSON {}');

  // PostToolUse repeats lastUserInput: MUST NOT duplicate the user turn!
  const out2 = await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: prompt,
    toolCall: { name: 'read_file', args: { Path: path.join(crewRepo, 'packages', 'crew-cli', 'cli.cjs') } },
    transcriptPath: transcript,
  }));
  assert.equal(out2, '{}');

  // Stop reads PLANNER_RESPONSE from transcript.jsonl tail and posts assistant reply (scrubbed) ONCE.
  const out3 = await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'Stop',
    conversationId: convId,
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: prompt,
    modelName: 'gemini-3-pro',
    transcriptPath: transcript,
  }));
  assert.equal(out3, '{}');

  const turns = stub.requests.filter((r) => r.method === 'POST' && r.path === '/api/session/turn');
  assert.equal(turns.length, 2, 'exactly one user turn + one assistant turn (deduped)');
  assert.equal(turns[0].body.role, 'user');
  assert.equal(turns[0].body.client, 'antigravity');
  assert.equal(turns[0].body.project, 'mevvcrew');
  assert.equal(turns[0].body.model, 'gemini-3-pro');
  assert.equal(turns[0].body.post_to_chat, true);
  assert.doesNotMatch(turns[0].body.text, /sk-live-/);
  assert.match(turns[0].body.text, /\[REDACTED\]/);

  assert.equal(turns[1].body.role, 'assistant');
  assert.equal(turns[1].body.state, 'waiting');
  assert.equal(turns[1].body.project, 'mevvcrew');
  assert.match(turns[1].body.text, /Checked package\.json/);
  assert.doesNotMatch(turns[1].body.text, /glpat-secret/);
});

test('PRIVACY WALL: Antigravity parent /Repos rejects employer repos (/Repos/acme-wt-deploy-notes) with ZERO API calls and clears cached project', async () => {
  const home = makeTmp('crew-priv-wall-');
  const reposRoot = path.join(home, 'Repos');
  const crewRepo = makeGitRepo(path.join(reposRoot, 'mev', 'mevvcrew'), 'git@gitlab.com:mevvsoft/mevvcrew.git');
  const employerRepo = makeGitRepo(path.join(reposRoot, 'acme-wt-deploy-notes'), 'git@gitlab.com:employer/acme-app.git');
  const privateRepo = makeGitRepo(path.join(reposRoot, 'acme', 'private-crm'), 'git@gitlab.com:acme/private-crm.git');

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [{ name: 'mbp-antigravity', tool: 'antigravity' }],
    writes: [],
  });
  seedProjectIndex(home, stub.url, ['mbp-antigravity'], [{ slug: 'mevvcrew', repos: ['gitlab.com/mevvsoft/mevvcrew'] }]);
  setupCrewStub();

  const ctx = makeCtx(home, { client: 'antigravity' });
  const convId = 'aaaaaaaa-1111-2222-3333-444444444444';

  // 1. Direct employer repo session: ZERO requests at all!
  const closedOut = await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'bbbbbbbb-1111-2222-3333-444444444444',
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: 'Confidential employer deployment notes',
    toolCall: { name: 'read_file', args: { Path: path.join(employerRepo, 'README.md') } },
  }));
  assert.equal(closedOut, '{}');
  assert.equal(stub.requests.length, 0, 'ZERO bytes must leave machine for acme-wt-deploy-notes');

  // 2. Same for acme/private-crm via CommandLine!
  await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'PostToolUse',
    conversationId: 'cccccccc-1111-2222-3333-444444444444',
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: 'Check acme repo',
    toolCall: { name: 'run_command', args: { CommandLine: `git -C ${privateRepo} status` } },
  }));
  assert.equal(stub.requests.length, 0, 'ZERO bytes must leave machine for acme/private-crm');

  // 3. Session first matches mevvcrew, then switches to employer repo -> MUST clear cached project and send NOTHING!
  await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: 'Work on mevvcrew',
    toolCall: { name: 'read_file', args: { Path: path.join(crewRepo, 'package.json') } },
  }));
  const countAfterCrew = stub.requests.length;
  assert.ok(countAfterCrew > 0);

  // Now active path is in acme-wt-deploy-notes!
  const switchOut = await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: 'Secret employer work',
    toolCall: { name: 'read_file', args: { Path: path.join(employerRepo, 'deploy.yaml') } },
  }));
  assert.equal(switchOut, '{}');
  assert.equal(stub.requests.length, countAfterCrew, 'ZERO new API calls when active path is non-Crew git repo');

  // Subsequent PreInvocation with only parent /Repos (no toolPath) MUST remain closed because cache was cleared!
  await session.hook(ctx, 'mbp-antigravity', JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    cwd: reposRoot,
    workspacePaths: [reposRoot],
    lastUserInput: 'Still secret employer work',
  }));
  assert.equal(stub.requests.length, countAfterCrew, 'cached Crew project must stay cleared after non-Crew repo');
  assert.ok(!JSON.stringify(stub.requests).includes('Secret employer'));
  assert.ok(!JSON.stringify(stub.requests).includes('acme-app'));
});

test('Cursor beforeSubmitPrompt & stop, Claude Code, Codex CLI, Windsurf, and Grok CLI forward turns cleanly', async () => {
  const home = makeTmp('crew-multi-cli-');
  const crewRepo = makeGitRepo(path.join(home, 'mevvcrew'), 'git@gitlab.com:mevvsoft/mevvcrew.git');
  const agents = [
    { name: 'mbp-cursor', tool: 'cursor' },
    { name: 'mbp-claude', tool: 'claude' },
    { name: 'mbp-codex', tool: 'codex' },
    { name: 'mbp-windsurf', tool: 'windsurf' },
    { name: 'mbp-grok', tool: 'grok' },
  ];
  stateLib.save(home, { connected: true, url: stub.url, machine: 'mbp', agents, writes: [] });
  seedProjectIndex(home, stub.url, agents.map((a) => a.name), [{ slug: 'mevvcrew', repos: ['gitlab.com/mevvsoft/mevvcrew'] }]);
  setupCrewStub();

  // Cursor: beforeSubmitPrompt + stop
  const curCtx = makeCtx(home, { client: 'cursor' });
  await session.hook(curCtx, 'mbp-cursor', JSON.stringify({
    hook_event_name: 'beforeSubmitPrompt',
    conversation_id: 'cursor-conv-0001',
    workspace_roots: [crewRepo],
    prompt: 'Refactor auth middleware in Cursor',
  }));
  await session.hook(curCtx, 'mbp-cursor', JSON.stringify({
    hook_event_name: 'stop',
    conversation_id: 'cursor-conv-0001',
    workspace_roots: [crewRepo],
    response: 'Done refactoring auth middleware.',
  }));

  // Claude Code: UserPromptSubmit + Stop (via transcript_path fallback!)
  const claudeTranscript = path.join(home, 'claude.jsonl');
  fs.writeFileSync(claudeTranscript, JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Claude reply from transcript.' }] },
  }) + '\n');
  const claudeCtx = makeCtx(home, { client: 'claude' });
  await session.hook(claudeCtx, 'mbp-claude', JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'claude-sess-0001',
    cwd: crewRepo,
    prompt: 'Fix lint warnings in Claude',
  }));
  await session.hook(claudeCtx, 'mbp-claude', JSON.stringify({
    hook_event_name: 'Stop',
    session_id: 'claude-sess-0001',
    cwd: crewRepo,
    transcript_path: claudeTranscript,
  }));

  // Codex CLI: UserPromptSubmit + Stop (last_assistant_message)
  const codexCtx = makeCtx(home, { client: 'codex' });
  await session.hook(codexCtx, 'mbp-codex', JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'codex-sess-0001',
    cwd: crewRepo,
    prompt: 'Add unit test in Codex',
  }));
  const codexStopOut = await session.hook(codexCtx, 'mbp-codex', JSON.stringify({
    hook_event_name: 'Stop',
    session_id: 'codex-sess-0001',
    cwd: crewRepo,
    last_assistant_message: 'Codex added the unit test.',
  }));
  assert.equal(codexStopOut, '{}');

  // Grok CLI: camelCase + snake_case payload
  const grokCtx = makeCtx(home, { client: 'grok' });
  await session.hook(grokCtx, 'mbp-grok', JSON.stringify({
    hookEventName: 'user_prompt_submit',
    hook_event_name: 'UserPromptSubmit',
    sessionId: 'grok-sess-0001',
    cwd: crewRepo,
    prompt: 'Check performance in Grok',
  }));
  await session.hook(grokCtx, 'mbp-grok', JSON.stringify({
    hookEventName: 'stop',
    hook_event_name: 'Stop',
    sessionId: 'grok-sess-0001',
    cwd: crewRepo,
    lastAssistantMessage: 'Grok checked performance.',
  }));

  const turns = stub.requests.filter((r) => r.method === 'POST' && r.path === '/api/session/turn').map((r) => r.body);
  assert.equal(turns.length, 8);
  assert.deepEqual(turns.map((t) => `${t.client}:${t.role}`), [
    'cursor:user', 'cursor:assistant',
    'claude:user', 'claude:assistant',
    'codex:user', 'codex:assistant',
    'grok:user', 'grok:assistant',
  ]);
  assert.equal(turns[3].text, 'Claude reply from transcript.');
  assert.equal(turns[5].text, 'Codex added the unit test.');
  assert.equal(turns[7].text, 'Grok checked performance.');
});

test('Idempotent install/remove/backup preserving user hooks byte-for-byte on Antigravity, Cursor, Windsurf, and Grok', () => {
  const home = makeTmp('crew-hooks-install-');

  // 1. Antigravity: existing user hook preserved byte-for-byte + backup created
  const agyFile = path.join(home, '.gemini', 'config', 'hooks.json');
  fs.mkdirSync(path.dirname(agyFile), { recursive: true });
  const agyUser = '{\n  "hooks": {\n    "PreToolUse": [\n      {\n        "matcher": "Bash",\n        "hooks": [\n          {\n            "name": "my-guard",\n            "type": "command",\n            "command": "echo guard"\n          }\n        ]\n      }\n    ]\n  }\n}\n';
  fs.writeFileSync(agyFile, agyUser);

  const agyCmd = "'/tmp/crew' session-hook mbp-antigravity --client antigravity";
  const r1 = agentHooks.installAntigravityHooks(agyFile, agyCmd);
  assert.ok(r1.record && !r1.error);
  assert.ok(fs.existsSync(`${agyFile}.mevvcrew-backup`));
  assert.equal(fs.readFileSync(`${agyFile}.mevvcrew-backup`, 'utf8'), agyUser);
  // Idempotent second install: still 1 entry per event!
  const r2 = agentHooks.installAntigravityHooks(agyFile, agyCmd);
  assert.ok(r2.record && !r2.error);
  const agyDoc = JSON.parse(fs.readFileSync(agyFile, 'utf8'));
  assert.equal(agyDoc.hooks.PreToolUse.length, 1);
  assert.equal(agyDoc.hooks.PreToolUse[0].hooks[0].name, 'my-guard');
  for (const ev of ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop']) {
    assert.equal(agyDoc.hooks[ev].length, 1, `Antigravity ${ev} single entry`);
    assert.equal(agyDoc.hooks[ev][0].hooks[0].name, 'mevvcrew-mirror');
    assert.equal(agyDoc.hooks[ev][0].hooks[0].timeout, 10);
  }
  assert.equal(agyDoc.hooks.PostToolUse[0].matcher, '*');
  assert.equal(agentHooks.removeAntigravityHooks(agyFile, r1.record), true);
  assert.equal(fs.readFileSync(agyFile, 'utf8'), agyUser, 'Antigravity file restored byte-for-byte');

  // 2. Cursor: existing hooks.json merged cleanly with version: 1 + backup
  const curFile = path.join(home, '.cursor', 'hooks.json');
  fs.mkdirSync(path.dirname(curFile), { recursive: true });
  const curUser = '{\n  "version": 1,\n  "hooks": {\n    "afterFileEdit": [\n      {\n        "command": "prettier --write"\n      }\n    ]\n  }\n}\n';
  fs.writeFileSync(curFile, curUser);
  const curCmd = "'/tmp/crew' session-hook mbp-cursor --client cursor";
  const c1 = agentHooks.installCursorHooks(curFile, curCmd);
  assert.ok(c1.record && !c1.error);
  assert.ok(fs.existsSync(`${curFile}.mevvcrew-backup`));
  agentHooks.installCursorHooks(curFile, curCmd);
  const curDoc = JSON.parse(fs.readFileSync(curFile, 'utf8'));
  assert.equal(curDoc.version, 1);
  assert.equal(curDoc.hooks.afterFileEdit.length, 1);
  assert.equal(curDoc.hooks.beforeSubmitPrompt.length, 1);
  assert.equal(curDoc.hooks.stop.length, 1);
  assert.equal(agentHooks.removeCursorHooks(curFile, c1.record), true);
  assert.equal(fs.readFileSync(curFile, 'utf8'), curUser, 'Cursor file restored byte-for-byte');

  // 3. Windsurf / Devin: preserves existing PermissionRequest hook byte-for-byte!
  const wsFile = path.join(home, '.config', 'devin', 'config.json');
  fs.mkdirSync(path.dirname(wsFile), { recursive: true });
  const wsUser = '{\n  "hooks": {\n    "PermissionRequest": [\n      {\n        "matcher": "*",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "\'/tmp/crew\' session-hook mbp-windsurf --client windsurf --timeout 90",\n            "timeout": 120\n          }\n        ]\n      }\n    ]\n  }\n}\n';
  fs.writeFileSync(wsFile, wsUser);
  const wsCmd = "'/tmp/crew' session-hook mbp-windsurf --client windsurf";
  const w1 = agentHooks.installWindsurfMirrorHooks(wsFile, wsCmd);
  assert.ok(w1.record && !w1.error);
  assert.ok(fs.existsSync(`${wsFile}.mevvcrew-backup`));
  agentHooks.installWindsurfMirrorHooks(wsFile, wsCmd);
  const wsDoc = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  assert.equal(wsDoc.hooks.PermissionRequest.length, 1, 'PermissionRequest untouched');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']) {
    assert.equal(wsDoc.hooks[ev].length, 1);
  }
  assert.equal(agentHooks.removeWindsurfMirrorHooks(wsFile, w1.record), true);
  assert.equal(fs.readFileSync(wsFile, 'utf8'), wsUser, 'Windsurf file restored with PermissionRequest intact');

  // 4. Grok CLI: creates ~/.grok/hooks/mevvcrew-mirror.json and deletes cleanly on remove
  const grokFile = path.join(home, '.grok', 'hooks', 'mevvcrew-mirror.json');
  const grokCmd = "'/tmp/crew' session-hook mbp-grok --client grok";
  const g1 = agentHooks.installGrokMirrorHooks(grokFile, grokCmd);
  assert.ok(g1.record && !g1.error);
  const grokDoc = JSON.parse(fs.readFileSync(grokFile, 'utf8'));
  assert.equal(grokDoc.hooks.UserPromptSubmit.length, 1);
  assert.equal(grokDoc.hooks.PostToolUse[0].matcher, '*');
  assert.equal(agentHooks.removeGrokMirrorHooks(grokFile, g1.record), true);
  assert.equal(fs.existsSync(grokFile), false, 'freshly created grok hook file deleted on remove');
});

test('crew mirror on --all, status, off --all, and crew mirror log (with secret scrubbing)', async () => {
  const home = makeTmp('crew-mirror-all-');
  const claudeDir = path.join(home, '.claude-personal');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), '{}\n');

  stateLib.save(home, {
    connected: true,
    url: stub.url,
    machine: 'mbp',
    agents: [
      { name: 'mbp-antigravity', tool: 'antigravity' },
      { name: 'mbp-claude', tool: 'claude' },
      { name: 'mbp-codex', tool: 'codex' },
      { name: 'mbp-cursor', tool: 'cursor' },
      { name: 'mbp-windsurf', tool: 'windsurf' },
      { name: 'mbp-grok', tool: 'grok' },
      { name: 'mbp-pulse', tool: 'pulse' },
    ],
    writes: [{ kind: 'claude-mcp', dir: claudeDir, isDefault: false }],
  });
  setupCrewStub();

  // on --all
  const onCtx = makeCtx(home, { all: true });
  assert.equal(await agentHooks.mirrorCommand(onCtx, 'on'), 0, onCtx.lines.join('\n'));
  const onOut = onCtx.lines.join('\n');
  for (const c of ['antigravity', 'claude', 'codex', 'cursor', 'windsurf', 'grok']) {
    assert.match(onOut, new RegExp(`✓ ${c}\\b`), `${c} enabled by --all`);
  }

  // status shows all 6 on
  const stCtx = makeCtx(home);
  assert.equal(await agentHooks.mirrorCommand(stCtx, 'status'), 0);
  const stOut = stCtx.lines.join('\n');
  for (const c of ['antigravity', 'claude', 'codex', 'cursor', 'windsurf', 'grok']) {
    assert.match(stOut, new RegExp(`● ${c}\\b`), `${c} shows on in status`);
  }

  // mirror log --project mevvcrew --role user --text "...polar_oat_..." --client vscode
  const logCtx = makeCtx(home, { project: 'mevvcrew', role: 'user', text: 'Manual log with polar_oat_999988887777', client: 'vscode' });
  assert.equal(await agentHooks.mirrorCommand(logCtx, 'log'), 0, logCtx.lines.join('\n'));
  const logReq = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/session/turn');
  assert.ok(logReq);
  assert.equal(logReq.body.project, 'mevvcrew');
  assert.equal(logReq.body.client, 'vscode');
  assert.equal(logReq.body.role, 'user');
  assert.doesNotMatch(logReq.body.text, /polar_oat_/);
  assert.match(logReq.body.text, /\[REDACTED\]/);

  // off --all cleanly removes everything
  const offCtx = makeCtx(home, { all: true });
  assert.equal(await agentHooks.mirrorCommand(offCtx, 'off'), 0);
  const st2 = makeCtx(home);
  await agentHooks.mirrorCommand(st2, 'status');
  for (const c of ['antigravity', 'claude', 'codex', 'cursor', 'windsurf', 'grok']) {
    assert.match(st2.lines.join('\n'), new RegExp(`○ ${c}\\b`), `${c} shows off after off --all`);
  }
});
