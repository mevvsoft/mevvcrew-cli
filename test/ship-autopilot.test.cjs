'use strict';
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const autopilot = require('../lib/ship-autopilot.cjs');
const shipRunner = require('../lib/ship-runner.cjs');
const cli = require('../cli.cjs');
const { messages } = require('../lib/messages.cjs');

const tempDirs = [];

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ship-autopilot-'));
  tempDirs.push(dir);
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return String(r.stdout || '').trim();
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test Bot']);
  git(['config', 'user.email', 'test@mevvcrew.local']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo Repo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'app.js'), 'exports.greet = () => "hello";\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial commit']);
  return { dir, git };
}

function fakeWhichAll(bin) {
  return `/usr/local/bin/${bin}`;
}

async function captureMain(argv) {
  let out = '';
  let err = '';
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => { out += String(chunk); return true; };
  process.stderr.write = (chunk) => { err += String(chunk); return true; };
  try {
    const code = await cli.main(argv);
    return { code, out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('SHIP-18 Part A: SHIP-18 Closed Autonomous Delivery Engine', () => {
  it('1. runCheckup passes on clean repo, catches dirty tree, and flags same coder/reviewer when requireCrossModel is true', () => {
    const { dir } = makeTempGitRepo();

    // Clean repo + distinct coder/reviewer
    const clean = autopilot.runCheckup({
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'codex',
      freeMemBytes: 4 * 1024 * 1024 * 1024,
      whichFn: fakeWhichAll,
    });
    assert.equal(clean.ok, true);
    assert.equal(clean.blockers.length, 0);
    assert.equal(clean.warnings.length, 0);
    assert.equal(clean.coder, 'claude');
    assert.equal(clean.reviewer, 'codex');
    assert.equal(clean.impact.branch, 'main');
    assert.match(clean.impact.baseSha, /^[0-9a-f]{40}$/);
    assert.deepEqual(clean.impact.files, []);

    // Verify CLI command builders
    assert.deepEqual(autopilot.buildCoderCommand('claude', 'hi', dir).args, ['-p', 'hi', '--output-format', 'json']);
    assert.deepEqual(autopilot.buildCoderCommand('codex', 'hi', dir).args, ['exec', 'hi']);
    assert.deepEqual(autopilot.buildCoderCommand('antigravity', 'hi', dir).args, ['-p', 'hi']);
    assert.equal(autopilot.buildCoderCommand('antigravity', 'hi', dir).bin, 'agy');
    assert.deepEqual(autopilot.buildCoderCommand('grok', 'hi', dir).args, ['-p', 'hi']);
    assert.deepEqual(autopilot.buildCoderCommand('opencode', 'hi', dir).args, ['run', 'hi']);

    // Same coder & reviewer warns by default, blocks when requireCrossModel: true
    const sameWarn = autopilot.runCheckup({
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'claude',
      freeMemBytes: 4 * 1024 * 1024 * 1024,
      whichFn: fakeWhichAll,
    });
    assert.equal(sameWarn.ok, true);
    assert.ok(sameWarn.warnings.some((w) => w.code === 'same_model_coder_and_reviewer'));

    const sameBlock = autopilot.runCheckup({
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'claude',
      requireCrossModel: true,
      freeMemBytes: 4 * 1024 * 1024 * 1024,
      whichFn: fakeWhichAll,
    });
    assert.equal(sameBlock.ok, false);
    assert.ok(sameBlock.blockers.some((b) => b.code === 'same_model_coder_and_reviewer'));

    // Dirty working tree blocks unless allowDirty
    fs.writeFileSync(path.join(dir, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirtyBlocked = autopilot.runCheckup({
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'codex',
      freeMemBytes: 4 * 1024 * 1024 * 1024,
      whichFn: fakeWhichAll,
    });
    assert.equal(dirtyBlocked.ok, false);
    assert.ok(dirtyBlocked.blockers.some((b) => b.code === 'dirty_working_tree'));
    assert.ok(dirtyBlocked.impact.files.includes('dirty.txt'));

    const dirtyAllowed = autopilot.runCheckup({
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'codex',
      allowDirty: true,
      freeMemBytes: 4 * 1024 * 1024 * 1024,
      whichFn: fakeWhichAll,
    });
    assert.equal(dirtyAllowed.ok, true);
    assert.ok(dirtyAllowed.warnings.some((w) => w.code === 'dirty_working_tree'));
  });

  it('2. Gate fail -> auto-fix retry loop passes on attempt 2 with failure logs injected into coder prompt', async () => {
    const { dir } = makeTempGitRepo();
    const wt = shipRunner.ensureStoryWorktree({ repoDir: dir, storyId: 'SHIP-101', baseRef: 'main' });
    assert.ok(!wt.error);

    const seenPrompts = [];
    const gateOrder = [];
    const coderExec = async ({ attempt, prompt, cwd }) => {
      seenPrompts.push(prompt);
      if (attempt === 1) {
        fs.writeFileSync(path.join(cwd, 'math.js'), 'exports.add = (a, b) => a - b;\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(cwd, 'math.js'), 'exports.add = (a, b) => a + b;\n', 'utf8');
      }
      return { ok: true, stdout: `wrote attempt ${attempt}`, costUsd: 0.25 };
    };

    const execGate = async (gate, { cwd }) => {
      gateOrder.push(gate.cmd_kind);
      if (gate.cmd_kind === 'lint') return { passed: true, exitCode: 0, stdout: 'lint ok', stderr: '' };
      if (gate.cmd_kind === 'unit') {
        const code = fs.readFileSync(path.join(cwd, 'math.js'), 'utf8');
        if (code.includes('a + b')) return { passed: true, exitCode: 0, stdout: '2 tests passed', stderr: '' };
        return { passed: false, exitCode: 1, stdout: 'FAIL math.test.js', stderr: 'AssertionError: expected 5 got -1', error: 'unit_assert_failed' };
      }
      return { passed: true, exitCode: 0, stdout: 'ok', stderr: '' };
    };

    const res = await autopilot.runStoryDevAndGateLoop({
      story: { id: 'SHIP-101', title: 'Add math helper', acceptance_criteria: ['add(2, 3) returns 5'] },
      worktreePath: wt.worktreePath,
      gates: [
        { id: 2, cmd_kind: 'unit', cmd: 'npm test' },
        { id: 1, cmd_kind: 'lint', cmd: 'npm run lint' },
      ],
      coder: 'claude',
      maxRetries: 3,
      coderExec,
      execGate,
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, 'gates_passed');
    assert.equal(res.attempts.length, 2);
    // Cheapest-first order: lint before unit on both attempts
    assert.deepEqual(gateOrder, ['lint', 'unit', 'lint', 'unit']);
    // Attempt 2 prompt must include failing gate name and stderr/stdout logs
    assert.match(seenPrompts[1], /unit/);
    assert.match(seenPrompts[1], /AssertionError: expected 5 got -1/);
    assert.match(seenPrompts[1], /FAIL math\.test\.js/);

    // Budget cap pauses safely
    const budgetRes = await autopilot.runStoryDevAndGateLoop({
      story: { id: 'SHIP-101', title: 'Budget check' },
      worktreePath: wt.worktreePath,
      gates: [{ id: 1, cmd_kind: 'unit', cmd: 'false' }],
      budgetCapUsd: 0.5,
      attemptCostUsd: 0.3,
      coderExec: async () => ({ ok: true, costUsd: 0.3 }),
      execGate: async () => ({ passed: false, exitCode: 1, stderr: 'boom' }),
    });
    assert.equal(budgetRes.ok, false);
    assert.equal(budgetRes.status, 'paused_budget');
  });

  it('3. Cross-model review request_changes -> coder auto-fix -> gate re-verify -> review approve', async () => {
    const { dir } = makeTempGitRepo();
    const story = {
      id: 'SHIP-201',
      title: 'Add greeting formatter',
      risk_class: 'R1',
      acceptance_criteria: ['Handles empty name safely'],
      gates: [{ id: 1, cmd_kind: 'unit', cmd: 'node -e "process.exit(0)"' }],
    };

    const coderPrompts = [];
    const reviewerCalls = [];
    const reportedVerdicts = [];
    let gateRuns = 0;

    const mockApi = {
      async rest(method, urlPath, body) {
        if (urlPath.endsWith('/review-verdict')) {
          reportedVerdicts.push({ method, urlPath, body });
          return { status: 404, ok: false, notFound: true }; // graceful 404 on older servers
        }
        return { status: 404, ok: false, notFound: true };
      },
    };

    const coderExec = async ({ cwd, prompt, retryFeedback }) => {
      coderPrompts.push({ prompt, retryFeedback });
      if (!retryFeedback) {
        fs.writeFileSync(path.join(cwd, 'greet.js'), 'exports.fmt = (n) => `Hi ${n.trim()}`;\n', 'utf8');
      } else {
        fs.writeFileSync(path.join(cwd, 'greet.js'), 'exports.fmt = (n) => `Hi ${String(n || "guest").trim()}`;\n', 'utf8');
      }
      return { ok: true, stdout: 'done' };
    };

    const reviewerExec = async ({ reviewer, coder, diffText }) => {
      reviewerCalls.push({ reviewer, coder, diffText });
      if (!diffText.includes('String(n || "guest")')) {
        // Return verdict wrapped in markdown fences to test robust parser
        return 'Here is my review:\n```json\n' + JSON.stringify({
          verdict: 'request_changes',
          summary: 'Missing null guard on n.trim()',
          findings: [{ severity: 'high', file: 'greet.js', message: 'Guard against null/empty name before calling trim()' }],
          acceptance: [{ criterion: 'Handles empty name safely', met: false, evidence: 'n.trim() throws on null' }],
        }) + '\n```';
      }
      return JSON.stringify({
        verdict: 'approve',
        summary: 'Null guard added cleanly.',
        findings: [],
        acceptance: [{ criterion: 'Handles empty name safely', met: true, evidence: 'Defaults empty/null name to guest' }],
      });
    };

    const execGate = async () => {
      gateRuns++;
      return { passed: true, exitCode: 0, stdout: 'ok', stderr: '' };
    };

    const res = await autopilot.executeStoryClosedLoop({
      story,
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'codex',
      coderExec,
      reviewerExec,
      execGate,
      api: mockApi,
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, 'merged');
    assert.equal(reviewerCalls.length, 2);
    assert.equal(reviewerCalls[0].coder, 'claude');
    assert.equal(reviewerCalls[0].reviewer, 'codex');
    assert.equal(coderPrompts.length, 2);
    assert.match(coderPrompts[1].prompt, /Guard against null\/empty name/);
    // Gates ran on initial dev, after review fix, and post-rebase in merge queue
    assert.ok(gateRuns >= 3);
    assert.equal(reportedVerdicts.length, 2);
    assert.equal(reportedVerdicts[0].body.verdict, 'request_changes');
    assert.equal(reportedVerdicts[1].body.verdict, 'approve');
  });

  it('4. Static secret/compliance guard blocks diff containing leaked token (polar_oat_ / sk-) without calling external reviewer', async () => {
    const { dir } = makeTempGitRepo();
    const wt = shipRunner.ensureStoryWorktree({ repoDir: dir, storyId: 'SHIP-301', baseRef: 'main' });
    assert.ok(!wt.error);

    const leakedPolar = 'polar_oat_' + 'abc1234567890XYZ';
    const leakedSk = 'sk-proj-' + 'secret9876543210ABC';
    fs.writeFileSync(
      path.join(wt.worktreePath, 'config.js'),
      `exports.a = "${leakedPolar}";\nexports.b = "${leakedSk}";\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(wt.worktreePath, '.env.production'), 'DB_URL=postgres://x\n', 'utf8');

    let reviewerInvoked = false;
    const review = await autopilot.runCrossModelReview({
      repoDir: dir,
      worktreePath: wt.worktreePath,
      baseSha: wt.baseSha,
      story: { id: 'SHIP-301', title: 'Secret leak test' },
      coder: 'claude',
      reviewer: 'codex',
      reviewerExec: async () => {
        reviewerInvoked = true;
        return { verdict: 'approve', summary: 'should never run', findings: [], acceptance: [] };
      },
    });

    assert.equal(review.ok, false);
    assert.equal(review.verdict, 'block');
    assert.equal(review.blockedByStaticCheck, true);
    assert.equal(reviewerInvoked, false);
    assert.ok(review.findings.some((f) => f.code === 'secret_detected'));
    assert.ok(review.findings.some((f) => f.code === 'sensitive_file_added' && f.file === '.env.production'));
    // Ensure raw secrets are NEVER echoed in findings or summary
    const serialized = JSON.stringify(review);
    assert.equal(serialized.includes(leakedPolar), false);
    assert.equal(serialized.includes(leakedSk), false);
  });

  it('5. Browser QA defect -> polish fix -> QA re-verify pass', async () => {
    const { dir } = makeTempGitRepo();
    const wt = shipRunner.ensureStoryWorktree({ repoDir: dir, storyId: 'SHIP-401', baseRef: 'main' });
    assert.ok(!wt.error);

    fs.writeFileSync(path.join(wt.worktreePath, 'page.html'), '<div style="width:900px">broken</div>\n', 'utf8');
    const coderPrompts = [];
    let qaCalls = 0;

    const qaExec = async ({ url, worktreePath }) => {
      qaCalls++;
      const html = fs.readFileSync(path.join(worktreePath, 'page.html'), 'utf8');
      if (html.includes('width:900px')) {
        return {
          url,
          passed: false,
          failures: [
            { check: 'console_errors', message: '1 console error(s): Uncaught TypeError: null' },
            { check: 'viewport_mobile', message: 'Mobile 390px horizontal overflow (900px > 390px)' },
          ],
          checks: [],
        };
      }
      return { url, passed: true, failures: [], checks: [{ name: 'viewport_mobile', status: 'pass' }] };
    };

    const coderExec = async ({ cwd, prompt }) => {
      coderPrompts.push(prompt);
      fs.writeFileSync(path.join(cwd, 'page.html'), '<div style="max-width:100%">fixed</div>\n', 'utf8');
      return { ok: true, stdout: 'fixed layout' };
    };

    const res = await autopilot.runQaPolishLoop({
      story: { id: 'SHIP-401', title: 'Responsive card', acceptance_criteria: ['No mobile overflow'] },
      worktreePath: wt.worktreePath,
      qaUrl: 'http://127.0.0.1:4123/preview',
      qaExec,
      coder: 'claude',
      coderExec,
      gates: [{ id: 1, cmd_kind: 'unit', cmd: 'ok' }],
      execGate: async () => ({ passed: true, exitCode: 0, stdout: 'ok', stderr: '' }),
      review: { verdict: 'approve', acceptance: [{ criterion: 'No mobile overflow', met: true, evidence: 'ok' }] },
      gateResult: { passed: true, results: [{ cmd_kind: 'unit', passed: true }] },
      maxQaRounds: 2,
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, 'qa_passed');
    assert.equal(qaCalls, 2);
    assert.equal(res.rounds.length, 2);
    assert.equal(res.rounds[0].passed, false);
    assert.equal(res.rounds[1].passed, true);
    assert.equal(coderPrompts.length, 1);
    assert.match(coderPrompts[0], /Mobile 390px horizontal overflow/);
    assert.match(coderPrompts[0], /Uncaught TypeError/);
  });

  it('6. R2 story pauses at human approval gate (no auto-merge); R1 batch completes rebase + ff-merge + changelog + SESSION handoff carried into Story 2', async () => {
    const { dir, git } = makeTempGitRepo();
    const initialSha = git(['rev-parse', 'main']);

    // Part A: R2 story pauses cleanly at human approval gate & uploads evidence, without mutating main
    const uploaded = [];
    const r2Res = await autopilot.executeStoryClosedLoop({
      story: { id: 'SHIP-R2', title: 'Billing migration', risk_class: 'R2', gates: [{ id: 1, cmd_kind: 'unit', cmd: 'ok' }] },
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'codex',
      coderExec: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'billing.js'), 'exports.migrate = () => true;\n', 'utf8');
        return { ok: true };
      },
      reviewerExec: async () => ({ verdict: 'approve', summary: 'Looks safe pending human signoff', findings: [], acceptance: [] }),
      execGate: async () => ({ passed: true, exitCode: 0 }),
      uploadEvidence: async (ev) => {
        uploaded.push(ev);
        return { file_id: 77 };
      },
    });

    assert.equal(r2Res.ok, false);
    assert.equal(r2Res.paused, true);
    assert.equal(r2Res.status, 'waiting_human_approval');
    assert.equal(r2Res.riskClass, 'R2');
    assert.ok(uploaded.some((u) => u.name === 'ship-approval-evidence-SHIP-R2.json'), 'R2 approval evidence bundle uploaded');
    assert.ok(uploaded.some((u) => u.name.startsWith('ship-gate-SHIP-R2-unit-')), 'Gate evidence also uploaded');
    assert.equal(git(['rev-parse', 'main']), initialSha, 'R2 story must NOT auto-merge onto main');

    // Part B: Two-story R1 DAG batch (STORY-1 -> STORY-2) with changelog & SESSION.json/SESSION.md handoff
    const changelogFile = path.join(dir, '.ship-worktrees', 'RELEASE_CHANGELOG.md');
    const storyPrompts = {};
    const batch = await autopilot.runAutopilotBatch({
      specId: 'SPEC-18',
      repoDir: dir,
      baseRef: 'main',
      coder: 'claude',
      reviewer: 'codex',
      changelogPath: changelogFile,
      whichFn: fakeWhichAll,
      stories: [
        {
          id: 'STORY-1',
          title: 'Create token util',
          risk_class: 'R1',
          acceptance_criteria: ['Exports formatToken helper'],
          gates: [{ id: 1, cmd_kind: 'lint', cmd: 'ok' }, { id: 2, cmd_kind: 'unit', cmd: 'ok' }],
        },
        {
          id: 'STORY-2',
          title: 'Use token util in app',
          risk_class: 'R1',
          depends_on: ['STORY-1'],
          acceptance_criteria: ['Imports formatToken from token.js'],
          gates: [{ id: 3, cmd_kind: 'unit', cmd: 'ok' }],
        },
      ],
      coderExec: async ({ story, cwd, prompt }) => {
        storyPrompts[story.id] = prompt;
        if (story.id === 'STORY-1') {
          fs.writeFileSync(path.join(cwd, 'token.js'), 'exports.formatToken = (s) => `[${s}]`;\n', 'utf8');
        } else {
          // Verify STORY-1's merged file is present on main in STORY-2's fresh worktree!
          assert.equal(fs.existsSync(path.join(cwd, 'token.js')), true);
          fs.writeFileSync(path.join(cwd, 'app.js'), 'const { formatToken } = require("./token");\nexports.greet = () => formatToken("hello");\n', 'utf8');
        }
        return { ok: true };
      },
      reviewerExec: async ({ story }) => ({
        verdict: 'approve',
        summary: `${story.id} approved cleanly`,
        findings: [],
        acceptance: (story.acceptance_criteria || []).map((c) => ({ criterion: c, met: true, evidence: 'verified' })),
      }),
      execGate: async () => ({ passed: true, exitCode: 0, stdout: 'pass', stderr: '' }),
    });

    assert.equal(batch.ok, true);
    assert.equal(batch.status, 'completed');
    assert.equal(batch.waves.length, 2);
    assert.equal(batch.storyResults.length, 2);
    assert.equal(batch.storyResults[0].status, 'merged');
    assert.equal(batch.storyResults[1].status, 'merged');

    // Verify main advanced and contains both merged files
    assert.notEqual(git(['rev-parse', 'main']), initialSha);
    assert.equal(fs.existsSync(path.join(dir, 'token.js')), true);
    assert.match(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), /formatToken/);

    // Verify STORY-2 prompt received STORY-1 handoff continuity
    assert.match(storyPrompts['STORY-2'], /Prior Session Handoff Memory/);
    assert.match(storyPrompts['STORY-2'], /STORY-1/);
    assert.match(storyPrompts['STORY-2'], /token\.js/);

    // Verify SESSION.json, SESSION.md, and Changelog were written
    const sessionJsonPath = path.join(dir, '.ship-worktrees', 'SESSION.json');
    const sessionMdPath = path.join(dir, '.ship-worktrees', 'SESSION.md');
    assert.equal(fs.existsSync(sessionJsonPath), true);
    assert.equal(fs.existsSync(sessionMdPath), true);
    assert.equal(fs.existsSync(changelogFile), true);

    const sessionData = JSON.parse(fs.readFileSync(sessionJsonPath, 'utf8'));
    assert.equal(sessionData.specId, 'SPEC-18');
    assert.ok(sessionData.completedStories.some((s) => s.id === 'STORY-1' && s.merged));
    assert.ok(sessionData.completedStories.some((s) => s.id === 'STORY-2' && s.merged));
    assert.ok(sessionData.touchedFiles.includes('token.js'));
    assert.ok(sessionData.touchedFiles.includes('app.js'));

    const sessionMd = fs.readFileSync(sessionMdPath, 'utf8');
    assert.match(sessionMd, /# Ship Session Handoff: SPEC-18/);
    assert.match(sessionMd, /STORY-1/);
    assert.match(sessionMd, /STORY-2/);

    const changelogText = fs.readFileSync(changelogFile, 'utf8');
    assert.match(changelogText, /## \[STORY-1\] Create token util/);
    assert.match(changelogText, /## \[STORY-2\] Use token util in app/);
    assert.match(changelogText, /cross-model `claude -> codex`/);
  });

  it('7. CLI parser & command handlers support crew ship checkup, crew ship review, and crew ship autopilot --dry-run (EN & TR messages)', async () => {
    const { dir } = makeTempGitRepo();

    // Parse checks
    const p1 = cli.parse(['ship', 'checkup', '--repo', dir, '--coder', 'claude', '--reviewer', 'codex', '--allow-dirty', '--require-cross-model']);
    assert.deepEqual(p1.pos, ['ship', 'checkup']);
    assert.equal(p1.opts.repo, dir);
    assert.equal(p1.opts.coder, 'claude');
    assert.equal(p1.opts.reviewer, 'codex');
    assert.equal(p1.opts['allow-dirty'], true);
    assert.equal(p1.opts['require-cross-model'], true);

    const p2 = cli.parse(['ship', 'review', '--base', 'main', '--repo', dir, '--reviewer', 'codex']);
    assert.deepEqual(p2.pos, ['ship', 'review']);
    assert.equal(p2.opts.base, 'main');
    assert.equal(p2.opts.reviewer, 'codex');

    const p3 = cli.parse(['ship', 'autopilot', '--spec', 'SPEC-99', '--repo', dir, '--coder', 'claude', '--reviewer', 'codex', '--max-retries', '3', '--qa-url', 'http://127.0.0.1:3000', '--changelog', 'CHANGELOG.md', '--dry-run']);
    assert.deepEqual(p3.pos, ['ship', 'autopilot']);
    assert.equal(p3.opts.spec, 'SPEC-99');
    assert.equal(p3.opts['max-retries'], '3');
    assert.equal(p3.opts['qa-url'], 'http://127.0.0.1:3000');
    assert.equal(p3.opts.changelog, 'CHANGELOG.md');
    assert.equal(p3.opts['dry-run'], true);

    // Execute crew ship checkup --json
    const chk = await captureMain(['ship', 'checkup', '--repo', dir, '--coder', 'claude', '--reviewer', 'codex', '--json']);
    const chkBody = JSON.parse(chk.out);
    assert.equal(chkBody.coder, 'claude');
    assert.equal(chkBody.reviewer, 'codex');
    assert.equal(chkBody.impact.branch, 'main');

    // Execute crew ship review --base main --dry-run --json
    const rev = await captureMain(['ship', 'review', '--base', 'main', '--repo', dir, '--reviewer', 'codex', '--dry-run', '--json']);
    assert.equal(rev.code, 0);
    const revBody = JSON.parse(rev.out);
    assert.equal(revBody.verdict, 'approve');
    assert.equal(revBody.reviewer, 'codex');

    // Missing --base returns exit 2
    const revErr = await captureMain(['ship', 'review', '--repo', dir]);
    assert.equal(revErr.code, 2);

    // Execute crew ship autopilot --spec SPEC-99 --dry-run --json
    const auto = await captureMain(['ship', 'autopilot', '--spec', 'SPEC-99', '--repo', dir, '--coder', 'claude', '--reviewer', 'codex', '--max-retries', '3', '--dry-run', '--json']);
    assert.equal(auto.code, 0);
    const autoBody = JSON.parse(auto.out);
    assert.equal(autoBody.ok, true);
    assert.equal(autoBody.dryRun, true);
    assert.equal(autoBody.specId, 'SPEC-99');
    assert.equal(autoBody.coder, 'claude');
    assert.equal(autoBody.reviewer, 'codex');

    // Missing --spec returns exit 2
    const autoErr = await captureMain(['ship', 'autopilot', '--repo', dir]);
    assert.equal(autoErr.code, 2);

    // Verify TR & EN messages exist
    const mTr = messages({ LANG: 'tr_TR.UTF-8' });
    const mEn = messages({ LANG: 'en_US.UTF-8' });
    assert.match(mTr('ship_checkup_ok', { coder: 'claude', reviewer: 'codex', branch: 'main' }), /Ön kontrol geçti/);
    assert.match(mEn('ship_checkup_ok', { coder: 'claude', reviewer: 'codex', branch: 'main' }), /Pre-flight checkup passed/);
    assert.match(mTr('ship_autopilot_dry_run', { spec: 'S1', coder: 'claude', reviewer: 'codex', retries: 3 }), /Otopilot kuru çalıştırma/);
    assert.match(mEn('ship_autopilot_dry_run', { spec: 'S1', coder: 'claude', reviewer: 'codex', retries: 3 }), /Autopilot dry-run/);
  });
});
