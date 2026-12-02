'use strict';
/* SHIP-18 Part A — SHIP-18 Closed Autonomous Delivery Engine (local CLI):
 * Stage 1: Pre-Flight Checkup & Change Impact (runCheckup)
 * Stage 2: Story Handoff Memory JSON + Markdown + optional Crew sync (loadHandoff / saveHandoff)
 * Stage 3 & 4: Headless Coder + Cheapest-First Gate & Auto-Fix Loop (runStoryDevAndGateLoop)
 * Stage 5: Local Static Security Guard + Cross-Model Independent Review (runCrossModelReview)
 * Stage 6: Acceptance Compliance + Optional Browser QA Polish Loop (runQaPolishLoop)
 * Stage 7: Auto-Changelog, Release Notes & Handoff Persistence (appendChangelog)
 * Stage 8: Risk-Gated Merge Queue & DAG Batch Runner (executeStoryClosedLoop / runAutopilotBatch) */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const shipRunner = require('./ship-runner.cjs');
const qaWorker = require('./qa-worker.cjs');
const { scrubSecrets } = require('./conversation-mirror.cjs');
const { which } = require('./detect.cjs');
const { request: httpRequest, normalizeUrl, DEFAULT_URL } = require('./http.cjs');

const DEFAULT_CODER = 'claude';
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_REVIEW_ROUNDS = 2;
const DEFAULT_MAX_QA_ROUNDS = 2;
const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
const DEFAULT_MIN_FREE_RAM_MB = 512;
const DEFAULT_CLI_TIMEOUT_MS = 300000;
const MAX_PROMPT_OUTPUT_CHARS = 4000;

const KNOWN_CLIS = ['claude', 'codex', 'agy', 'cursor', 'grok', 'opencode'];
const CLI_BINARIES = {
  claude: ['claude'],
  codex: ['codex'],
  agy: ['agy'],
  antigravity: ['agy'],
  cursor: ['cursor-agent', 'cursor'],
  grok: ['grok'],
  opencode: ['opencode'],
};

const VALID_VERDICTS = new Set(['approve', 'request_changes', 'block']);
const SENSITIVE_FILE_RE = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /(?:^|\/)(?:id_rsa|id_dsa|id_ed25519|id_ecdsa)(?:\.pub)?$/i,
  /(?:^|\/)(?:credentials|secrets)\.json$/i,
  /(?:^|\/)\.(?:npmrc|netrc|pypirc|aws\/credentials)$/i,
];
const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;

/** Normalize CLI identifier aliases (e.g. antigravity -> agy) for consistent pairing & checks. */
function normalizeAgentId(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return DEFAULT_CODER;
  if (s === 'antigravity' || s === 'agy') return 'agy';
  if (s === 'claude-code' || s === 'claude') return 'claude';
  if (s === 'cursor-agent' || s === 'cursor') return 'cursor';
  return s;
}

/** Pick an independent cross-model reviewer CLI by default (claude <-> codex). */
function defaultReviewerFor(coder) {
  const c = normalizeAgentId(coder);
  if (c === 'claude') return 'codex';
  if (c === 'codex') return 'claude';
  return 'codex';
}

/** Find an executable binary for a supported CLI using `whichFn`. */
function resolveCliBinary(cli, { whichFn = which, env = process.env, platform = process.platform } = {}) {
  const id = normalizeAgentId(cli);
  const bins = CLI_BINARIES[id] || CLI_BINARIES[String(cli || '').toLowerCase()] || [id];
  for (const bin of bins) {
    const found = whichFn(bin, { env, platform });
    if (found) return { cli: id, bin, path: found };
  }
  return { cli: id, bin: bins[0] || id, path: null };
}

/**
 * Build argv invocation for a headless coder or reviewer CLI (never shell-interpolates prompts).
 */
function buildCoderCommand(coder, prompt, cwd = process.cwd()) {
  const id = normalizeAgentId(coder);
  const text = String(prompt || '');
  const workDir = cwd ? path.resolve(cwd) : process.cwd();
  switch (id) {
    case 'claude':
      return { cli: 'claude', bin: 'claude', args: ['-p', text, '--output-format', 'json'], cwd: workDir };
    case 'codex':
      return { cli: 'codex', bin: 'codex', args: ['exec', text], cwd: workDir };
    case 'agy':
      return { cli: 'agy', bin: 'agy', args: ['-p', text], cwd: workDir };
    case 'cursor':
      return { cli: 'cursor', bin: 'cursor-agent', args: ['-p', text], cwd: workDir };
    case 'grok':
      return { cli: 'grok', bin: 'grok', args: ['-p', text], cwd: workDir };
    case 'opencode':
      return { cli: 'opencode', bin: 'opencode', args: ['run', text], cwd: workDir };
    default:
      throw new Error(`unsupported CLI: ${coder}`);
  }
}

/** Extract assistant text from CLI output (unwraps claude --output-format json when present). */
function extractCliOutputText(cli, stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return '';
  if (normalizeAgentId(cli) === 'claude') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.result === 'string') return parsed.result;
        if (typeof parsed.text === 'string') return parsed.text;
        if (typeof parsed.output === 'string') return parsed.output;
      }
    } catch { /* raw text */ }
  }
  return raw;
}

/** Default headless CLI executor backed by child_process.spawnSync (argv-safe). */
function defaultCliExec({ cli, prompt, cwd, timeoutMs = DEFAULT_CLI_TIMEOUT_MS, env = {} }) {
  const cmd = buildCoderCommand(cli, prompt, cwd);
  const started = Date.now();
  const r = spawnSync(cmd.bin, cmd.args, {
    cwd: cmd.cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  const durationMs = Math.max(0, Date.now() - started);
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
  const exitCode = r.status === null ? 1 : r.status;
  const stdout = String(r.stdout || '');
  const stderr = String(r.stderr || '');
  return {
    ok: !timedOut && !r.error && exitCode === 0,
    exitCode,
    timedOut,
    durationMs,
    stdout,
    stderr,
    text: extractCliOutputText(cli, stdout),
    error: timedOut
      ? 'timeout'
      : (r.error ? r.error.message : (exitCode !== 0 ? (stderr.trim() || stdout.trim() || `exit_${exitCode}`).slice(-1000) : null)),
    command: cmd,
  };
}

/** Extended Ship API client adding graceful REST helpers (handoff, review-verdict, spec stories). */
function createAutopilotApi({ baseUrl = DEFAULT_URL, token = null, request = httpRequest } = {}) {
  const base = normalizeUrl(baseUrl);
  const baseApi = shipRunner.createShipApi({ baseUrl: base, token, request });

  async function rest(method, urlPath, json = undefined) {
    const res = await request(base, method, urlPath, { token, json });
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      notFound: res.status === 404,
      body: res.body,
      text: res.text,
    };
  }

  return {
    ...baseApi,
    baseUrl: base,
    rest,
    async getHandoff(specId) {
      if (!specId) return null;
      const r = await rest('GET', `/api/ship/specs/${encodeURIComponent(String(specId))}/handoff`).catch(() => ({ status: 0, ok: false, notFound: true }));
      if (r.notFound || !r.ok) return null;
      return (r.body && (r.body.handoff || r.body)) || null;
    },
    async saveHandoff(specId, payload) {
      if (!specId) return { ok: false, skipped: true, status: 0 };
      const r = await rest('POST', `/api/ship/specs/${encodeURIComponent(String(specId))}/handoff`, payload).catch((err) => ({ status: 0, ok: false, error: err && err.message }));
      if (r.notFound) return { ok: false, skipped: true, status: 404 };
      return { ok: Boolean(r.ok), status: r.status || 0, body: r.body || null };
    },
    async reportReviewVerdict(storyId, payload) {
      if (!storyId) return { ok: false, skipped: true, status: 0 };
      const r = await rest('POST', `/api/ship/stories/${encodeURIComponent(String(storyId))}/review-verdict`, payload).catch((err) => ({ status: 0, ok: false, error: err && err.message }));
      if (r.notFound) return { ok: false, skipped: true, status: 404 };
      return { ok: Boolean(r.ok), status: r.status || 0, body: r.body || null };
    },
    async listSpecStories(specId) {
      if (!specId) return [];
      const r = await rest('GET', `/api/ship/specs/${encodeURIComponent(String(specId))}/stories`).catch(() => ({ status: 0, ok: false, notFound: true }));
      if (r.ok && r.body) {
        if (Array.isArray(r.body)) return r.body;
        if (Array.isArray(r.body.stories)) return r.body.stories;
      }
      if (typeof baseApi.planRunnable === 'function') {
        const plan = await baseApi.planRunnable({ spec_id: String(specId) }).catch(() => null);
        if (plan && Array.isArray(plan.runnable)) return plan.runnable;
      }
      return [];
    },
  };
}

/** Helper to call optional Crew REST endpoints gracefully (ignoring 404 on older servers). */
async function callOptionalApi(api, { methodName, httpMethod, urlPath, payload }) {
  if (!api) return { attempted: false, ok: false, skipped: true, status: 0, data: null };
  try {
    if (methodName && typeof api[methodName] === 'function') {
      const data = await api[methodName](payload);
      if (data && data.status === 404) return { attempted: true, ok: false, skipped: true, status: 404, data: null };
      return { attempted: true, ok: data !== false && !(data && data.ok === false), skipped: Boolean(data && data.skipped), status: (data && data.status) || 200, data };
    }
    if (typeof api.rest === 'function') {
      const r = await api.rest(httpMethod, urlPath, payload);
      if (r && r.status === 404) return { attempted: true, ok: false, skipped: true, status: 404, data: null };
      return { attempted: true, ok: Boolean(r && r.ok), skipped: false, status: (r && r.status) || 0, data: (r && r.body) || null };
    }
    if (typeof api.request === 'function' && api.baseUrl) {
      const r = await api.request(api.baseUrl, httpMethod, urlPath, { token: api.token || null, json: payload });
      if (r && r.status === 404) return { attempted: true, ok: false, skipped: true, status: 404, data: null };
      return { attempted: true, ok: Boolean(r && r.status >= 200 && r.status < 300), skipped: false, status: (r && r.status) || 0, data: (r && r.body) || null };
    }
  } catch (err) {
    if (err && Number(err.status) === 404) return { attempted: true, ok: false, skipped: true, status: 404, data: null };
    return { attempted: true, ok: false, skipped: true, status: 0, error: (err && err.message) || 'api_error', data: null };
  }
  return { attempted: false, ok: false, skipped: true, status: 0, data: null };
}

/* ============================================================================
 * STAGE 1 — Pre-Flight Checkup & Change Impact
 * ============================================================================ */

function parsePorcelainFiles(porcelainOut) {
  const files = [];
  for (const rawLine of String(porcelainOut || '').split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let filePath = rawLine.slice(3).trim();
    const arrow = filePath.indexOf(' -> ');
    if (arrow >= 0) filePath = filePath.slice(arrow + 4).trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1);
    if (!filePath || filePath === '.ship-worktrees' || filePath.startsWith('.ship-worktrees/')) continue;
    files.push(filePath);
  }
  return [...new Set(files)];
}

function runCheckup({
  repoDir = process.cwd(),
  baseRef = 'HEAD',
  coder = DEFAULT_CODER,
  reviewer = null,
  allowDirty = false,
  requireCrossModel = false,
  allowMissingCli = false,
  minFreeRamMb = DEFAULT_MIN_FREE_RAM_MB,
  freeMemBytes = os.freemem(),
  gitExec = shipRunner.defaultGit,
  whichFn = which,
  env = process.env,
  platform = process.platform,
} = {}) {
  const resolvedRepo = path.resolve(repoDir || process.cwd());
  const chosenCoder = normalizeAgentId(coder || DEFAULT_CODER);
  const chosenReviewer = normalizeAgentId(reviewer || defaultReviewerFor(chosenCoder));

  const checks = [];
  const warnings = [];
  const blockers = [];

  const addPass = (name, message, detail = null) => {
    checks.push({ name, status: 'pass', message, ...(detail ? { detail } : {}) });
  };
  const addWarn = (name, code, message, detail = null) => {
    checks.push({ name, status: 'warn', code, message, ...(detail ? { detail } : {}) });
    warnings.push({ code, message, ...(detail ? { detail } : {}) });
  };
  const addBlock = (name, code, message, detail = null) => {
    checks.push({ name, status: 'fail', code, message, ...(detail ? { detail } : {}) });
    blockers.push({ code, message, ...(detail ? { detail } : {}) });
  };

  // 1. Git repository validity
  let isGitRepo = false;
  if (!fs.existsSync(resolvedRepo)) {
    addBlock('git_repo', 'repo_not_found', `Repository directory does not exist: ${resolvedRepo}`);
  } else {
    const inside = gitExec(['rev-parse', '--is-inside-work-tree'], resolvedRepo);
    if (inside.code === 0 && inside.out === 'true') {
      isGitRepo = true;
      addPass('git_repo', `Valid git repository: ${resolvedRepo}`);
    } else {
      addBlock('git_repo', 'not_a_git_repo', `Not a git repository: ${resolvedRepo}`, { err: inside.err || null });
    }
  }

  // 2. Working tree cleanliness + 3. Base ref + Change impact
  let branch = null;
  let baseSha = null;
  const impactFiles = new Set();

  if (isGitRepo) {
    const status = gitExec(['status', '--porcelain'], resolvedRepo);
    const dirtyFiles = status.code === 0 ? parsePorcelainFiles(status.out) : [];
    for (const f of dirtyFiles) impactFiles.add(f);

    if (status.code !== 0) {
      addBlock('working_tree', 'git_status_failed', 'Could not inspect git working tree', { err: status.err || null });
    } else if (dirtyFiles.length > 0) {
      if (allowDirty) {
        addWarn('working_tree', 'dirty_working_tree', `Working tree has ${dirtyFiles.length} uncommitted file(s) (allowed via --allow-dirty)`, { files: dirtyFiles });
      } else {
        addBlock('working_tree', 'dirty_working_tree', `Working tree is dirty (${dirtyFiles.length} file(s)); commit/stash changes or pass allowDirty`, { files: dirtyFiles });
      }
    } else {
      addPass('working_tree', 'Working tree is clean');
    }

    const br = gitExec(['symbolic-ref', '--short', 'HEAD'], resolvedRepo);
    if (br.code === 0 && br.out) {
      branch = br.out;
    } else {
      const abbr = gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], resolvedRepo);
      branch = abbr.code === 0 && abbr.out ? abbr.out : 'HEAD';
    }

    const baseRev = gitExec(['rev-parse', '--verify', String(baseRef || 'HEAD')], resolvedRepo);
    if (baseRev.code === 0 && baseRev.out) {
      baseSha = baseRev.out;
      addPass('base_ref', `Base ref '${baseRef}' resolved to ${baseSha.slice(0, 12)}`, { baseRef, baseSha, branch });
      const diffNames = gitExec(['diff', '--name-only', baseSha], resolvedRepo);
      if (diffNames.code === 0 && diffNames.out) {
        for (const line of diffNames.out.split(/\r?\n/)) {
          const f = line.trim();
          if (f && !f.startsWith('.ship-worktrees/')) impactFiles.add(f);
        }
      }
    } else {
      addBlock('base_ref', 'base_ref_not_found', `Base ref '${baseRef}' could not be resolved`, { baseRef, err: baseRev.err || null });
    }
  }

  // 4. Free RAM check
  const freeMb = Math.max(0, Math.floor(Number(freeMemBytes || 0) / (1024 * 1024)));
  const minRam = Math.max(0, Number(minFreeRamMb || 0));
  if (freeMb < minRam) {
    addWarn('free_ram', 'low_free_ram', `Low free RAM: ${freeMb}MB available (recommended >= ${minRam}MB)`, { freeMb, minFreeRamMb: minRam });
  } else {
    addPass('free_ram', `Free RAM sufficient: ${freeMb}MB available`, { freeMb, minFreeRamMb: minRam });
  }

  // 5. CLI binary availability scan
  const availableClis = {};
  for (const id of KNOWN_CLIS) {
    availableClis[id] = resolveCliBinary(id, { whichFn, env, platform }).path;
  }

  const coderBin = resolveCliBinary(chosenCoder, { whichFn, env, platform });
  if (coderBin.path) {
    addPass('coder_cli', `Coder CLI '${chosenCoder}' available (${coderBin.path})`, coderBin);
  } else if (allowMissingCli) {
    addWarn('coder_cli', 'coder_cli_not_found', `Coder CLI '${chosenCoder}' binary '${coderBin.bin}' not found on PATH`, coderBin);
  } else {
    addBlock('coder_cli', 'coder_cli_not_found', `Coder CLI '${chosenCoder}' binary '${coderBin.bin}' not found on PATH`, coderBin);
  }

  const reviewerBin = resolveCliBinary(chosenReviewer, { whichFn, env, platform });
  if (reviewerBin.path) {
    addPass('reviewer_cli', `Reviewer CLI '${chosenReviewer}' available (${reviewerBin.path})`, reviewerBin);
  } else if (allowMissingCli) {
    addWarn('reviewer_cli', 'reviewer_cli_not_found', `Reviewer CLI '${chosenReviewer}' binary '${reviewerBin.bin}' not found on PATH`, reviewerBin);
  } else {
    addBlock('reviewer_cli', 'reviewer_cli_not_found', `Reviewer CLI '${chosenReviewer}' binary '${reviewerBin.bin}' not found on PATH`, reviewerBin);
  }

  // 6. Cross-model diversity check
  const isCrossModel = chosenCoder !== chosenReviewer;
  if (isCrossModel) {
    addPass('cross_model', `Cross-model diversity verified: coder='${chosenCoder}', reviewer='${chosenReviewer}'`, { coder: chosenCoder, reviewer: chosenReviewer });
  } else if (requireCrossModel) {
    addBlock('cross_model', 'same_model_coder_and_reviewer', `Coder and reviewer are both '${chosenCoder}', but requireCrossModel is enabled`, { coder: chosenCoder, reviewer: chosenReviewer });
  } else {
    addWarn('cross_model', 'same_model_coder_and_reviewer', `Coder and reviewer are both '${chosenCoder}'; use distinct CLIs for independent review`, { coder: chosenCoder, reviewer: chosenReviewer });
  }

  return {
    ok: blockers.length === 0,
    coder: chosenCoder,
    reviewer: chosenReviewer,
    crossModel: isCrossModel,
    checks,
    warnings,
    blockers,
    availableClis,
    impact: {
      files: [...impactFiles].sort(),
      branch,
      baseSha,
    },
  };
}

/* ============================================================================
 * STAGE 2 — Story Handoff Memory (SESSION.json + SESSION.md + optional API sync)
 * ============================================================================ */

function resolveStateDir({ repoDir = process.cwd(), stateDir = null } = {}) {
  return stateDir ? path.resolve(stateDir) : path.join(path.resolve(repoDir || process.cwd()), '.ship-worktrees');
}

function emptyHandoff(specId = null) {
  return {
    version: 1,
    specId: specId || null,
    updatedAt: null,
    completedStories: [],
    keyDecisions: [],
    knownPitfalls: [],
    touchedFiles: [],
    lastGateOutputs: [],
    acceptanceChecklist: [],
  };
}

function normalizeHandoff(raw, specId = null) {
  const base = emptyHandoff(specId || (raw && raw.specId) || null);
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: Number(raw.version || 1),
    specId: specId || raw.specId || null,
    updatedAt: raw.updatedAt || null,
    completedStories: Array.isArray(raw.completedStories) ? raw.completedStories : [],
    keyDecisions: Array.isArray(raw.keyDecisions) ? [...new Set(raw.keyDecisions.map(String).filter(Boolean))] : [],
    knownPitfalls: Array.isArray(raw.knownPitfalls) ? [...new Set(raw.knownPitfalls.map(String).filter(Boolean))] : [],
    touchedFiles: Array.isArray(raw.touchedFiles) ? [...new Set(raw.touchedFiles.map(String).filter(Boolean))] : [],
    lastGateOutputs: Array.isArray(raw.lastGateOutputs) ? raw.lastGateOutputs : [],
    acceptanceChecklist: Array.isArray(raw.acceptanceChecklist) ? raw.acceptanceChecklist : [],
  };
}

function deepScrub(val) {
  if (typeof val === 'string') return scrubSecrets(val);
  if (Array.isArray(val)) return val.map(deepScrub);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = deepScrub(v);
    return out;
  }
  return val;
}

function mergeHandoffs(local, remote) {
  const a = normalizeHandoff(local);
  const b = normalizeHandoff(remote, a.specId);
  const storiesById = new Map();
  for (const s of [...b.completedStories, ...a.completedStories]) {
    if (s && s.id) storiesById.set(s.id, s);
  }
  return {
    version: Math.max(a.version, b.version),
    specId: a.specId || b.specId || null,
    updatedAt: a.updatedAt || b.updatedAt || null,
    completedStories: [...storiesById.values()],
    keyDecisions: [...new Set([...b.keyDecisions, ...a.keyDecisions])],
    knownPitfalls: [...new Set([...b.knownPitfalls, ...a.knownPitfalls])],
    touchedFiles: [...new Set([...b.touchedFiles, ...a.touchedFiles])].sort(),
    lastGateOutputs: a.lastGateOutputs.length ? a.lastGateOutputs : b.lastGateOutputs,
    acceptanceChecklist: a.acceptanceChecklist.length ? a.acceptanceChecklist : b.acceptanceChecklist,
  };
}

function formatHandoffMarkdown(handoff) {
  const h = normalizeHandoff(handoff);
  const lines = [];
  lines.push(`# Ship Session Handoff${h.specId ? `: ${h.specId}` : ''}`);
  lines.push('');
  if (h.updatedAt) lines.push(`- **Updated:** ${h.updatedAt}`);
  lines.push(`- **Completed Stories:** ${h.completedStories.length}`);
  lines.push(`- **Touched Files:** ${h.touchedFiles.length}`);
  lines.push('');

  lines.push('## Completed Stories');
  if (h.completedStories.length) {
    for (const s of h.completedStories) {
      const badge = s.merged ? 'merged' : (s.status || 'done');
      const rev = s.reviewer ? ` | review: ${s.reviewVerdict || 'n/a'} (${s.reviewer})` : '';
      lines.push(`- **${s.id}** (${badge}${rev}): ${s.title || ''}${s.summary ? ` — ${s.summary}` : ''}`);
    }
  } else {
    lines.push('- _None yet_');
  }
  lines.push('');

  lines.push('## Key Decisions');
  if (h.keyDecisions.length) {
    for (const d of h.keyDecisions) lines.push(`- ${d}`);
  } else {
    lines.push('- _None recorded_');
  }
  lines.push('');

  lines.push('## Known Pitfalls');
  if (h.knownPitfalls.length) {
    for (const p of h.knownPitfalls) lines.push(`- ${p}`);
  } else {
    lines.push('- _None recorded_');
  }
  lines.push('');

  lines.push('## Touched Files');
  if (h.touchedFiles.length) {
    for (const f of h.touchedFiles) lines.push(`- \`${f}\``);
  } else {
    lines.push('- _None yet_');
  }
  lines.push('');

  lines.push('## Last Gate Outputs');
  if (h.lastGateOutputs.length) {
    for (const g of h.lastGateOutputs.slice(-5)) {
      lines.push(`- **${g.storyId || 'story'}**: ${g.passed ? 'PASS' : `FAIL (${g.failedGate || 'gate'})`} — ${g.summary || ''}`);
    }
  } else {
    lines.push('- _None yet_');
  }
  lines.push('');

  lines.push('## Acceptance Checklist');
  if (h.acceptanceChecklist.length) {
    for (const a of h.acceptanceChecklist) {
      const mark = a.met ? 'x' : ' ';
      lines.push(`- [${mark}] (${a.storyId || 'story'}) ${a.criterion}${a.evidence ? ` — ${a.evidence}` : ''}`);
    }
  } else {
    lines.push('- _None yet_');
  }
  lines.push('');

  return lines.join('\n');
}

async function loadHandoff({ repoDir = process.cwd(), stateDir = null, specId = null, api = null } = {}) {
  const dir = resolveStateDir({ repoDir, stateDir });
  const jsonPath = path.join(dir, 'SESSION.json');
  let local = null;
  if (fs.existsSync(jsonPath)) {
    try {
      local = normalizeHandoff(JSON.parse(fs.readFileSync(jsonPath, 'utf8')), specId);
    } catch {
      local = emptyHandoff(specId);
    }
  }

  let remote = null;
  if (api && specId) {
    const res = await callOptionalApi(api, {
      methodName: 'getHandoff',
      httpMethod: 'GET',
      urlPath: `/api/ship/specs/${encodeURIComponent(String(specId))}/handoff`,
      payload: specId,
    });
    if (res.ok && res.data && typeof res.data === 'object') {
      remote = normalizeHandoff(res.data.handoff || res.data, specId);
    }
  }

  if (local && remote) return mergeHandoffs(local, remote);
  if (local) return local;
  if (remote) return remote;
  return emptyHandoff(specId);
}

async function saveHandoff({
  repoDir = process.cwd(),
  stateDir = null,
  specId = null,
  handoff = {},
  api = null,
  now = () => Date.now(),
} = {}) {
  const dir = resolveStateDir({ repoDir, stateDir });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clean = deepScrub(normalizeHandoff({
    ...handoff,
    specId: specId || handoff.specId || null,
    updatedAt: new Date(now()).toISOString(),
  }, specId));
  const markdown = formatHandoffMarkdown(clean);

  const jsonPath = path.join(dir, 'SESSION.json');
  const mdPath = path.join(dir, 'SESSION.md');
  fs.writeFileSync(jsonPath, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdPath, markdown, 'utf8');

  let remoteSynced = false;
  let remoteStatus = 0;
  if (api && clean.specId) {
    const payload = { spec_id: clean.specId, handoff: clean, markdown };
    const res = await (typeof api.saveHandoff === 'function'
      ? Promise.resolve(api.saveHandoff(clean.specId, payload)).then((r) => ({ ok: Boolean(r && r.ok !== false && r.status !== 404), status: (r && r.status) || 200 })).catch(() => ({ ok: false, status: 0 }))
      : callOptionalApi(api, {
        httpMethod: 'POST',
        urlPath: `/api/ship/specs/${encodeURIComponent(String(clean.specId))}/handoff`,
        payload,
      }));
    remoteSynced = Boolean(res && res.ok);
    remoteStatus = (res && res.status) || 0;
  }

  return { jsonPath, mdPath, handoff: clean, markdown, remoteSynced, remoteStatus };
}

function updateHandoffFromStory(handoff, {
  story,
  status,
  summary = '',
  branch = null,
  headSha = null,
  gateResult = null,
  review = null,
  qa = null,
  merged = false,
  touchedFiles = [],
  decisions = [],
  pitfalls = [],
  now = () => Date.now(),
} = {}) {
  const h = normalizeHandoff(handoff);
  const storyId = story && story.id ? String(story.id) : 'story';

  if (merged || status === 'merged' || status === 'completed' || status === 'waiting_human_approval') {
    const entry = {
      id: storyId,
      title: (story && story.title) || storyId,
      status: status || (merged ? 'merged' : 'completed'),
      summary: scrubSecrets(String(summary || (review && review.summary) || '')),
      branch,
      headSha,
      gatesPassed: gateResult ? (gateResult.results || []).filter((g) => g.passed).map((g) => g.cmd_kind) : [],
      reviewVerdict: review ? review.verdict : null,
      reviewer: review ? review.reviewer : null,
      qaPassed: qa ? Boolean(qa.ok) : null,
      merged: Boolean(merged),
      finishedAt: new Date(now()).toISOString(),
    };
    const existingIdx = h.completedStories.findIndex((s) => s.id === storyId);
    if (existingIdx >= 0) h.completedStories[existingIdx] = entry;
    else h.completedStories.push(entry);
  }

  for (const f of touchedFiles || []) {
    if (f && !h.touchedFiles.includes(f)) h.touchedFiles.push(f);
  }
  h.touchedFiles.sort();

  for (const d of decisions || []) {
    const s = scrubSecrets(String(d || '').trim());
    if (s && !h.keyDecisions.includes(s)) h.keyDecisions.push(s);
  }
  for (const p of pitfalls || []) {
    const s = scrubSecrets(String(p || '').trim());
    if (s && !h.knownPitfalls.includes(s)) h.knownPitfalls.push(s);
  }

  if (gateResult) {
    const passedList = (gateResult.results || []).filter((g) => g.passed).map((g) => g.cmd_kind);
    const failedKind = gateResult.failedGate ? gateResult.failedGate.cmd_kind : null;
    h.lastGateOutputs.push({
      storyId,
      passed: Boolean(gateResult.passed),
      failedGate: failedKind,
      gates: (gateResult.results || []).map((g) => ({ cmd_kind: g.cmd_kind, passed: g.passed, duration_ms: g.duration_ms })),
      summary: gateResult.passed
        ? `Passed: ${passedList.join(', ') || 'none'}`
        : `Failed at ${failedKind}: ${scrubSecrets(String((gateResult.failedGate && gateResult.failedGate.error) || 'gate_failed')).slice(0, 300)}`,
      recordedAt: new Date(now()).toISOString(),
    });
    if (h.lastGateOutputs.length > 20) h.lastGateOutputs = h.lastGateOutputs.slice(-20);
  }

  if (review && Array.isArray(review.acceptance) && review.acceptance.length) {
    h.acceptanceChecklist = h.acceptanceChecklist.filter((a) => a.storyId !== storyId);
    for (const item of review.acceptance) {
      h.acceptanceChecklist.push({
        storyId,
        criterion: scrubSecrets(String(item.criterion || '')),
        met: Boolean(item.met),
        evidence: scrubSecrets(String(item.evidence || '')),
      });
    }
  }

  return h;
}

/* ============================================================================
 * STAGE 3 & 4 — Headless Coder + Cheapest-First Gate & Auto-Fix Loop
 * ============================================================================ */

function getAcceptanceCriteria(story) {
  if (!story) return [];
  const raw = story.acceptance_criteria || story.acceptanceCriteria || [];
  if (Array.isArray(raw)) return raw.map((c) => String(c || '').trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  return [];
}

function buildStoryPrompt({
  story,
  handoff = null,
  worktreePath = '',
  attempt = 1,
  retryFeedback = null,
  constraints = [],
} = {}) {
  const lines = [];
  lines.push(`# Autonomous Delivery Task — Story ${story.id}`);
  lines.push(`**Title:** ${story.title || story.id}`);
  if (story.description) {
    lines.push('');
    lines.push('## Description');
    lines.push(String(story.description));
  }

  const criteria = getAcceptanceCriteria(story);
  if (criteria.length) {
    lines.push('');
    lines.push('## Acceptance Criteria');
    criteria.forEach((c, idx) => lines.push(`${idx + 1}. ${c}`));
  }

  if (handoff) {
    const h = normalizeHandoff(handoff);
    if (h.completedStories.length || h.keyDecisions.length || h.knownPitfalls.length || h.touchedFiles.length) {
      lines.push('');
      lines.push('## Prior Session Handoff Memory');
      if (h.completedStories.length) {
        lines.push('### Completed Stories');
        for (const s of h.completedStories) {
          lines.push(`- ${s.id}: ${s.title || ''}${s.summary ? ` — ${s.summary}` : ''}`);
        }
      }
      if (h.keyDecisions.length) {
        lines.push('### Key Decisions');
        for (const d of h.keyDecisions) lines.push(`- ${d}`);
      }
      if (h.knownPitfalls.length) {
        lines.push('### Known Pitfalls (Avoid Repeating)');
        for (const p of h.knownPitfalls) lines.push(`- ${p}`);
      }
      if (h.touchedFiles.length) {
        lines.push('### Recently Touched Files');
        lines.push(h.touchedFiles.slice(-30).map((f) => `- ${f}`).join('\n'));
      }
    }
  }

  lines.push('');
  lines.push('## Immutable Constraints');
  lines.push(`- Work strictly inside the isolated workspace: ${worktreePath || '(current worktree)'}`);
  lines.push('- Never write, commit, or print secrets, API tokens, private keys, or .env files.');
  lines.push('- Keep edits minimal, follow existing codebase conventions, and ensure all verification gates pass.');
  for (const c of constraints || []) {
    if (c) lines.push(`- ${c}`);
  }

  if (retryFeedback) {
    lines.push('');
    lines.push(`## Fix Required (Attempt ${attempt})`);
    if (retryFeedback.source === 'gate_failed') {
      lines.push(`The verification gate **${retryFeedback.gateKind || 'gate'}** failed (exit code ${retryFeedback.exitCode ?? 1}).`);
      if (retryFeedback.error) lines.push(`Error: ${scrubSecrets(String(retryFeedback.error)).slice(-1500)}`);
      if (retryFeedback.stderr) {
        lines.push('### Failing Gate STDERR');
        lines.push('```');
        lines.push(scrubSecrets(String(retryFeedback.stderr)).slice(-MAX_PROMPT_OUTPUT_CHARS));
        lines.push('```');
      }
      if (retryFeedback.stdout) {
        lines.push('### Failing Gate STDOUT');
        lines.push('```');
        lines.push(scrubSecrets(String(retryFeedback.stdout)).slice(-MAX_PROMPT_OUTPUT_CHARS));
        lines.push('```');
      }
      lines.push('Fix the root cause of this gate failure directly without disabling tests or weakening assertions.');
    } else if (retryFeedback.source === 'review_findings') {
      lines.push(`Cross-model reviewer (${retryFeedback.reviewer || 'reviewer'}) requested changes:`);
      if (retryFeedback.summary) lines.push(`Summary: ${scrubSecrets(String(retryFeedback.summary))}`);
      for (const f of retryFeedback.findings || []) {
        lines.push(`- [${f.severity || 'medium'}] ${f.file ? `${f.file}: ` : ''}${scrubSecrets(String(f.message || ''))}`);
      }
      lines.push('Address every finding cleanly and ensure all gates continue to pass.');
    } else if (retryFeedback.source === 'qa_defects') {
      lines.push(`Browser QA (${retryFeedback.url || 'target'}) reported defects:`);
      for (const f of retryFeedback.failures || []) {
        lines.push(`- [${f.check || 'qa'}] ${scrubSecrets(String(f.message || ''))}`);
      }
      lines.push('Fix all UI/runtime QA defects cleanly and verify.');
    } else {
      lines.push(scrubSecrets(String(retryFeedback.message || JSON.stringify(retryFeedback))).slice(-MAX_PROMPT_OUTPUT_CHARS));
    }
  }

  return lines.join('\n');
}

async function runStoryDevAndGateLoop({
  story,
  worktreePath,
  gates = null,
  handoff = null,
  coder = DEFAULT_CODER,
  maxRetries = DEFAULT_MAX_RETRIES,
  budgetCapUsd = null,
  budgetSpentUsd = 0,
  attemptCostUsd = 0,
  initialFeedback = null,
  constraints = [],
  coderExec = null,
  execGate = null,
  shellExec = null,
  uploadEvidence = null,
  api = null,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  if (!story || !story.id) throw new Error('story with id required');
  const limit = Math.max(1, Number(maxRetries) || DEFAULT_MAX_RETRIES);
  const chosenCoder = normalizeAgentId(coder || DEFAULT_CODER);
  const storyGates = Array.isArray(gates) ? gates : (Array.isArray(story.gates) ? story.gates : []);

  const resolvedExecGate = typeof execGate === 'function'
    ? execGate
    : (typeof shellExec === 'function'
      ? (gate, ctx) => shellExec(gate.cmd, { cwd: ctx.cwd, gate, storyId: ctx.storyId })
      : null);

  let spent = Number(budgetSpentUsd || 0);
  const hasCap = budgetCapUsd !== null && budgetCapUsd !== undefined && Number.isFinite(Number(budgetCapUsd));
  const cap = hasCap ? Number(budgetCapUsd) : Infinity;

  let feedback = initialFeedback || null;
  const attempts = [];
  let lastGateResult = null;
  let lastCoderResult = null;

  for (let attempt = 1; attempt <= limit; attempt++) {
    if (hasCap && (spent >= cap || spent + Number(attemptCostUsd || 0) > cap)) {
      return {
        ok: false,
        status: 'paused_budget',
        storyId: story.id,
        coder: chosenCoder,
        attempts,
        spentUsd: spent,
        gateResult: lastGateResult,
        lastCoderResult,
      };
    }

    if (api && typeof api.checkBudget === 'function' && !dryRun) {
      const b = await api.checkBudget({ story_id: story.id, projected_cost_usd: Number(attemptCostUsd || 0) }).catch(() => null);
      if (b && (b.allowed === false || b.exceeded === true || b.paused === true)) {
        return {
          ok: false,
          status: 'paused_budget',
          storyId: story.id,
          coder: chosenCoder,
          attempts,
          spentUsd: spent,
          gateResult: lastGateResult,
          lastCoderResult,
          budgetCheck: b,
        };
      }
    }

    const prompt = buildStoryPrompt({
      story,
      handoff,
      worktreePath,
      attempt,
      retryFeedback: feedback,
      constraints,
    });

    let coderRes;
    if (dryRun) {
      coderRes = { ok: true, dryRun: true, exitCode: 0, stdout: '[dry-run]', stderr: '', text: '[dry-run]', costUsd: 0 };
    } else if (typeof coderExec === 'function') {
      const raw = await coderExec({
        coder: chosenCoder,
        prompt,
        cwd: worktreePath,
        story,
        attempt,
        retryFeedback: feedback,
        command: buildCoderCommand(chosenCoder, prompt, worktreePath),
      });
      coderRes = raw && typeof raw === 'object'
        ? { ok: raw.ok !== false, exitCode: raw.exitCode ?? (raw.ok === false ? 1 : 0), stdout: String(raw.stdout || ''), stderr: String(raw.stderr || ''), text: String(raw.text || raw.stdout || ''), costUsd: Number(raw.costUsd || 0), error: raw.error || null, ...raw }
        : { ok: Boolean(raw), exitCode: raw ? 0 : 1, stdout: '', stderr: '', text: '', costUsd: 0 };
    } else {
      coderRes = defaultCliExec({ cli: chosenCoder, prompt, cwd: worktreePath });
    }

    const stepCost = Number(coderRes.costUsd || attemptCostUsd || 0);
    spent += stepCost;
    lastCoderResult = coderRes;

    if (!coderRes.ok) {
      attempts.push({ attempt, coderResult: coderRes, gateResult: null, prompt, costUsd: stepCost });
      if (hasCap && spent >= cap) {
        return { ok: false, status: 'paused_budget', storyId: story.id, coder: chosenCoder, attempts, spentUsd: spent, gateResult: lastGateResult, lastCoderResult };
      }
      if (attempt < limit) {
        feedback = {
          source: 'coder_error',
          message: coderRes.error || coderRes.stderr || 'coder_failed',
          stdout: coderRes.stdout,
          stderr: coderRes.stderr,
        };
        continue;
      }
      return {
        ok: false,
        status: 'paused_coder_failed',
        storyId: story.id,
        coder: chosenCoder,
        attempts,
        spentUsd: spent,
        gateResult: lastGateResult,
        lastCoderResult,
        error: coderRes.error || 'coder_failed',
      };
    }

    const gateResult = await shipRunner.runGateChain({
      storyId: story.id,
      worktreePath,
      gates: storyGates,
      api,
      execGate: resolvedExecGate,
      uploadEvidence,
      dryRun,
      now,
    });
    lastGateResult = gateResult;
    attempts.push({ attempt, coderResult: coderRes, gateResult, prompt, costUsd: stepCost });

    if (gateResult.passed) {
      return {
        ok: true,
        status: 'gates_passed',
        storyId: story.id,
        coder: chosenCoder,
        attempts,
        spentUsd: spent,
        gateResult,
        lastCoderResult,
      };
    }

    const fg = gateResult.failedGate || {};
    feedback = {
      source: 'gate_failed',
      gateKind: fg.cmd_kind || 'gate',
      exitCode: fg.exit_code ?? 1,
      error: fg.error || 'gate_failed',
      stderr: fg.stderr || '',
      stdout: fg.stdout || '',
    };

    if (hasCap && spent >= cap) {
      return {
        ok: false,
        status: 'paused_budget',
        storyId: story.id,
        coder: chosenCoder,
        attempts,
        spentUsd: spent,
        gateResult,
        lastCoderResult,
        failedGate: fg,
      };
    }
  }

  return {
    ok: false,
    status: 'paused_gate_failed',
    storyId: story.id,
    coder: chosenCoder,
    attempts,
    spentUsd: spent,
    gateResult: lastGateResult,
    lastCoderResult,
    failedGate: (lastGateResult && lastGateResult.failedGate) || null,
  };
}

/* ============================================================================
 * STAGE 5 — Local Static Security Guard + Cross-Model Independent Review
 * ============================================================================ */

function isSensitiveFilePath(filePath) {
  const normalized = String(filePath || '').trim().replace(/\\/g, '/');
  if (!normalized || SAFE_ENV_TEMPLATE_RE.test(normalized)) return false;
  return SENSITIVE_FILE_RE.some((re) => re.test(normalized));
}

function collectDiffContext({ worktreePath, baseSha, maxDiffBytes = DEFAULT_MAX_DIFF_BYTES, gitExec = shipRunner.defaultGit }) {
  const diffRes = gitExec(['diff', baseSha], worktreePath);
  const namesRes = gitExec(['diff', '--name-only', baseSha], worktreePath);
  const numstatRes = gitExec(['diff', '--numstat', baseSha], worktreePath);
  const untrackedRes = gitExec(['ls-files', '--others', '--exclude-standard'], worktreePath);

  const changedFiles = new Set();
  if (namesRes.code === 0 && namesRes.out) {
    for (const line of namesRes.out.split(/\r?\n/)) {
      const f = line.trim();
      if (f && !f.startsWith('.ship-worktrees/')) changedFiles.add(f);
    }
  }

  const untrackedFiles = [];
  if (untrackedRes.code === 0 && untrackedRes.out) {
    for (const line of untrackedRes.out.split(/\r?\n/)) {
      const f = line.trim();
      if (f && !f.startsWith('.ship-worktrees/')) {
        changedFiles.add(f);
        untrackedFiles.push(f);
      }
    }
  }

  let insertions = 0;
  let deletions = 0;
  if (numstatRes.code === 0 && numstatRes.out) {
    for (const line of numstatRes.out.split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts.length >= 2) {
        const ins = Number(parts[0]);
        const del = Number(parts[1]);
        if (Number.isFinite(ins)) insertions += ins;
        if (Number.isFinite(del)) deletions += del;
      }
    }
  }

  let rawDiff = diffRes.code === 0 ? String(diffRes.out || '') : '';
  const untrackedContents = [];
  for (const rel of untrackedFiles) {
    const abs = path.join(worktreePath, rel);
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.size <= 256 * 1024) {
        const content = fs.readFileSync(abs, 'utf8');
        const lineCount = content ? content.split(/\r?\n/).length : 0;
        insertions += lineCount;
        untrackedContents.push({ file: rel, content });
        rawDiff += `\ndiff --git a/${rel} b/${rel}\nnew file\n+++ b/${rel}\n` + content.split(/\r?\n/).map((l) => `+${l}`).join('\n') + '\n';
      }
    } catch { /* ignore unreadable untracked file */ }
  }

  const cap = Math.max(1024, Number(maxDiffBytes) || DEFAULT_MAX_DIFF_BYTES);
  const fullBytes = Buffer.byteLength(rawDiff, 'utf8');
  let diffText = rawDiff;
  let truncated = false;
  if (fullBytes > cap) {
    diffText = Buffer.from(rawDiff, 'utf8').subarray(0, cap).toString('utf8') + `\n\n... [diff truncated at ${cap} of ${fullBytes} bytes] ...\n`;
    truncated = true;
  }

  return {
    diffText,
    rawDiff,
    truncated,
    diffBytes: fullBytes,
    changedFiles: [...changedFiles].sort(),
    untrackedContents,
    diffStats: { filesChanged: changedFiles.size, insertions, deletions },
  };
}

/** Local pre-review security & compliance guard: catches leaked secrets and unintended .env/key files. */
function runStaticSecurityCheck({ rawDiff = '', diffText = '', changedFiles = [], untrackedContents = [] } = {}) {
  const findings = [];
  const seen = new Set();

  for (const file of changedFiles || []) {
    if (isSensitiveFilePath(file)) {
      const key = `file:${file}`;
      if (!seen.has(key)) {
        seen.add(key);
        findings.push({
          severity: 'critical',
          code: 'sensitive_file_added',
          file,
          message: `Sensitive or credential file must not be added to the repository: ${file}`,
        });
      }
    }
  }

  const textToScan = String(rawDiff || diffText || '');
  let currentFile = null;
  let addedIndex = 0;
  for (const line of textToScan.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      addedIndex = 0;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      addedIndex++;
      const addedContent = line.slice(1);
      if (scrubSecrets(addedContent) !== addedContent) {
        const key = `secret:${currentFile || 'diff'}:${addedIndex}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push({
            severity: 'critical',
            code: 'secret_detected',
            file: currentFile || 'diff',
            message: `Potential leaked secret or token detected in added line (content redacted for safety).`,
          });
        }
      }
    }
  }

  for (const item of untrackedContents || []) {
    if (!item || !item.content) continue;
    if (scrubSecrets(item.content) !== item.content) {
      const key = `secret:${item.file}:untracked`;
      if (!seen.has(key) && !findings.some((f) => f.code === 'secret_detected' && f.file === item.file)) {
        seen.add(key);
        findings.push({
          severity: 'critical',
          code: 'secret_detected',
          file: item.file,
          message: `Potential leaked secret or token detected in untracked file (content redacted for safety).`,
        });
      }
    }
  }

  return { ok: findings.length === 0, findings };
}

/** Robustly parse structured review JSON verdict even when wrapped in markdown fences or prose. */
function parseReviewVerdict(raw) {
  let candidate = raw;

  if (candidate && typeof candidate === 'object') {
    if (typeof candidate.verdict === 'string') return normalizeParsedVerdict(candidate);
    if (typeof candidate.result === 'string') candidate = candidate.result;
    else if (typeof candidate.text === 'string') candidate = candidate.text;
    else if (typeof candidate.stdout === 'string') candidate = candidate.stdout;
    else candidate = JSON.stringify(candidate);
  }

  const text = String(candidate || '').trim();
  if (!text) {
    return {
      verdict: 'request_changes',
      summary: 'Reviewer returned empty output.',
      findings: [{ severity: 'high', file: '', message: 'Reviewer produced empty output; cannot approve.' }],
      acceptance: [],
      parseError: 'empty_output',
    };
  }

  // 1. Direct JSON parse (and unwrap claude --output-format json if needed)
  const tryJson = (str) => {
    try {
      const obj = JSON.parse(str);
      if (obj && typeof obj === 'object') {
        if (typeof obj.verdict === 'string') return obj;
        if (typeof obj.result === 'string') return tryExtractFromString(obj.result);
      }
    } catch { /* fall through */ }
    return null;
  };

  const tryExtractFromString = (str) => {
    const s = String(str || '').trim();
    const direct = tryJson(s);
    if (direct) return direct;

    // 2. Markdown code fences ```json ... ``` or ``` ... ```
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let m;
    while ((m = fenceRe.exec(s)) !== null) {
      const inner = tryJson(m[1].trim());
      if (inner) return inner;
    }

    // 3. Balanced brace extraction searching for object with "verdict"
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && start >= 0) {
          const slice = s.slice(start, i + 1);
          const parsed = tryJson(slice);
          if (parsed) return parsed;
          start = -1;
        }
      }
    }
    return null;
  };

  const extracted = tryExtractFromString(text);
  if (extracted) return normalizeParsedVerdict(extracted);

  return {
    verdict: 'request_changes',
    summary: 'Reviewer output was not valid JSON verdict.',
    findings: [{ severity: 'high', file: '', message: 'Could not parse structured JSON verdict from reviewer output.' }],
    acceptance: [],
    parseError: 'invalid_json',
  };
}

function normalizeParsedVerdict(obj) {
  const rawVerdict = String(obj.verdict || '').trim().toLowerCase();
  const verdict = VALID_VERDICTS.has(rawVerdict) ? rawVerdict : 'request_changes';
  const findings = Array.isArray(obj.findings)
    ? obj.findings.map((f) => ({
      severity: String((f && f.severity) || 'medium').toLowerCase(),
      file: String((f && f.file) || ''),
      message: scrubSecrets(String((f && f.message) || '')),
    })).filter((f) => f.message)
    : [];
  if (!VALID_VERDICTS.has(rawVerdict)) {
    findings.unshift({ severity: 'high', file: '', message: `Invalid reviewer verdict value: ${rawVerdict || 'missing'}` });
  }
  const acceptance = Array.isArray(obj.acceptance)
    ? obj.acceptance.map((a) => ({
      criterion: scrubSecrets(String((a && a.criterion) || '')),
      met: Boolean(a && a.met),
      evidence: scrubSecrets(String((a && a.evidence) || '')),
    })).filter((a) => a.criterion)
    : [];
  return {
    verdict,
    summary: scrubSecrets(String(obj.summary || '')),
    findings,
    acceptance,
  };
}

function buildReviewPrompt({ story, changedFiles, diffText, diffStats, acceptanceCriteria }) {
  const lines = [];
  lines.push('# Independent Cross-Model Code Review');
  if (story) {
    lines.push(`**Story:** ${story.id}${story.title ? ` — ${story.title}` : ''}`);
    if (story.description) lines.push(`**Description:** ${story.description}`);
  }
  if (acceptanceCriteria && acceptanceCriteria.length) {
    lines.push('');
    lines.push('## Acceptance Criteria');
    acceptanceCriteria.forEach((c, idx) => lines.push(`${idx + 1}. ${c}`));
  }
  lines.push('');
  lines.push(`## Changed Files (${diffStats.filesChanged} files, +${diffStats.insertions} / -${diffStats.deletions})`);
  lines.push((changedFiles || []).map((f) => `- ${f}`).join('\n') || '- (none)');
  lines.push('');
  lines.push('## Diff');
  lines.push('```diff');
  lines.push(diffText || '(empty diff)');
  lines.push('```');
  lines.push('');
  lines.push('## Required Output Format');
  lines.push('Respond ONLY with a valid JSON object matching this exact schema:');
  lines.push('```json');
  lines.push('{');
  lines.push('  "verdict": "approve" | "request_changes" | "block",');
  lines.push('  "summary": "concise summary of review",');
  lines.push('  "findings": [{ "severity": "critical|high|medium|low", "file": "path", "message": "issue detail" }],');
  lines.push('  "acceptance": [{ "criterion": "criterion text", "met": true, "evidence": "why met or missing" }]');
  lines.push('}');
  lines.push('```');
  return lines.join('\n');
}

async function runCrossModelReview({
  repoDir = null,
  worktreePath = null,
  baseSha = null,
  baseRef = 'HEAD',
  story = null,
  coder = DEFAULT_CODER,
  reviewer = null,
  maxDiffBytes = DEFAULT_MAX_DIFF_BYTES,
  gitExec = shipRunner.defaultGit,
  reviewerExec = null,
  api = null,
  dryRun = false,
} = {}) {
  const targetDir = path.resolve(worktreePath || repoDir || process.cwd());
  const chosenCoder = normalizeAgentId(coder || DEFAULT_CODER);
  const chosenReviewer = normalizeAgentId(reviewer || defaultReviewerFor(chosenCoder));
  const isCrossModel = chosenCoder !== chosenReviewer;

  let resolvedBaseSha = baseSha;
  if (!resolvedBaseSha) {
    const rev = gitExec(['rev-parse', '--verify', String(baseRef || 'HEAD')], targetDir);
    if (rev.code !== 0 || !rev.out) {
      return {
        ok: false,
        verdict: 'block',
        summary: `Could not resolve base ref '${baseRef}'`,
        findings: [{ severity: 'critical', code: 'base_ref_not_found', file: '', message: rev.err || `Unknown base ref: ${baseRef}` }],
        acceptance: [],
        reviewer: chosenReviewer,
        coder: chosenCoder,
        crossModel: isCrossModel,
        blockedByStaticCheck: false,
        changedFiles: [],
        diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
      };
    }
    resolvedBaseSha = rev.out;
  }

  const diffCtx = collectDiffContext({ worktreePath: targetDir, baseSha: resolvedBaseSha, maxDiffBytes, gitExec });
  const staticCheck = runStaticSecurityCheck(diffCtx);

  const reportVerdictToCrew = async (verdictPayload) => {
    const storyId = story && story.id ? String(story.id) : null;
    if (!api || !storyId || dryRun) return { reported: false, status: 0 };
    const body = {
      story_id: storyId,
      coder: chosenCoder,
      reviewer: chosenReviewer,
      cross_model: isCrossModel,
      verdict: verdictPayload.verdict,
      summary: verdictPayload.summary,
      findings: verdictPayload.findings,
      acceptance: verdictPayload.acceptance,
      blocked_by_static_check: Boolean(verdictPayload.blockedByStaticCheck),
    };
    const res = await (typeof api.reportReviewVerdict === 'function'
      ? Promise.resolve(api.reportReviewVerdict(storyId, body)).then((r) => ({ ok: Boolean(r && r.ok !== false && r.status !== 404), status: (r && r.status) || 200 })).catch(() => ({ ok: false, status: 0 }))
      : callOptionalApi(api, {
        httpMethod: 'POST',
        urlPath: `/api/ship/stories/${encodeURIComponent(storyId)}/review-verdict`,
        payload: body,
      }));
    return { reported: Boolean(res && res.ok), status: (res && res.status) || 0 };
  };

  // Block immediately on local static security/compliance findings — never send raw secrets out!
  if (!staticCheck.ok) {
    const blockedResult = {
      ok: false,
      verdict: 'block',
      summary: `Blocked by local static security/compliance check (${staticCheck.findings.length} finding(s))`,
      findings: staticCheck.findings,
      acceptance: [],
      reviewer: chosenReviewer,
      coder: chosenCoder,
      crossModel: isCrossModel,
      blockedByStaticCheck: true,
      staticCheck,
      changedFiles: diffCtx.changedFiles,
      diffStats: diffCtx.diffStats,
      truncated: diffCtx.truncated,
    };
    const rep = await reportVerdictToCrew(blockedResult);
    return { ...blockedResult, remoteReported: rep.reported, remoteStatus: rep.status };
  }

  const acceptanceCriteria = getAcceptanceCriteria(story);
  const prompt = buildReviewPrompt({
    story,
    changedFiles: diffCtx.changedFiles,
    diffText: diffCtx.diffText,
    diffStats: diffCtx.diffStats,
    acceptanceCriteria,
  });

  let rawOutput;
  if (dryRun) {
    rawOutput = {
      verdict: 'approve',
      summary: '[dry-run] Static security check passed; external reviewer skipped.',
      findings: [],
      acceptance: acceptanceCriteria.map((c) => ({ criterion: c, met: true, evidence: 'dry-run' })),
    };
  } else if (typeof reviewerExec === 'function') {
    rawOutput = await reviewerExec({
      reviewer: chosenReviewer,
      coder: chosenCoder,
      prompt,
      cwd: targetDir,
      story,
      baseSha: resolvedBaseSha,
      changedFiles: diffCtx.changedFiles,
      diffText: diffCtx.diffText,
      diffStats: diffCtx.diffStats,
      acceptanceCriteria,
      command: buildCoderCommand(chosenReviewer, prompt, targetDir),
    });
  } else {
    const cliRes = defaultCliExec({ cli: chosenReviewer, prompt, cwd: targetDir });
    if (!cliRes.ok && !cliRes.text) {
      rawOutput = {
        verdict: 'request_changes',
        summary: `Reviewer CLI '${chosenReviewer}' failed: ${cliRes.error || 'cli_failed'}`,
        findings: [{ severity: 'high', file: '', message: cliRes.error || cliRes.stderr || 'reviewer_cli_failed' }],
        acceptance: [],
      };
    } else {
      rawOutput = cliRes.text || cliRes.stdout;
    }
  }

  const parsed = parseReviewVerdict(rawOutput);
  const result = {
    ok: parsed.verdict === 'approve',
    verdict: parsed.verdict,
    summary: parsed.summary,
    findings: parsed.findings,
    acceptance: parsed.acceptance,
    reviewer: chosenReviewer,
    coder: chosenCoder,
    crossModel: isCrossModel,
    blockedByStaticCheck: false,
    staticCheck,
    changedFiles: diffCtx.changedFiles,
    diffStats: diffCtx.diffStats,
    truncated: diffCtx.truncated,
    ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
  };

  const rep = await reportVerdictToCrew(result);
  return { ...result, remoteReported: rep.reported, remoteStatus: rep.status };
}

/* ============================================================================
 * STAGE 6 — Acceptance Compliance + Optional Browser QA Polish Loop
 * ============================================================================ */

function verifyAcceptanceCompliance({ story, review = null, gateResult = null } = {}) {
  const expected = getAcceptanceCriteria(story);
  const reviewItems = (review && Array.isArray(review.acceptance)) ? review.acceptance : [];
  const checklist = [];
  const unmet = [];

  if (expected.length) {
    for (const criterion of expected) {
      const match = reviewItems.find((a) => a.criterion && (
        a.criterion.toLowerCase() === criterion.toLowerCase()
        || a.criterion.toLowerCase().includes(criterion.toLowerCase())
        || criterion.toLowerCase().includes(a.criterion.toLowerCase())
      ));
      const met = match ? Boolean(match.met) : Boolean(review && review.verdict === 'approve');
      const evidence = (match && match.evidence) || (met ? 'Approved by cross-model review & gates' : 'Unmet acceptance criterion');
      const row = { criterion, met, evidence };
      checklist.push(row);
      if (!met) unmet.push(row);
    }
  } else {
    for (const item of reviewItems) {
      const row = { criterion: item.criterion, met: Boolean(item.met), evidence: item.evidence || '' };
      checklist.push(row);
      if (!row.met) unmet.push(row);
    }
  }

  const gatesOk = !gateResult || Boolean(gateResult.passed);
  return {
    ok: gatesOk && unmet.length === 0,
    gatesOk,
    total: checklist.length,
    metCount: checklist.filter((c) => c.met).length,
    unmet,
    checklist,
  };
}

async function runQaPolishLoop({
  story,
  worktreePath,
  qaUrl = null,
  qaExec = null,
  coder = DEFAULT_CODER,
  coderExec = null,
  gates = null,
  execGate = null,
  shellExec = null,
  uploadEvidence = null,
  api = null,
  handoff = null,
  review = null,
  gateResult = null,
  maxQaRounds = DEFAULT_MAX_QA_ROUNDS,
  maxRetries = DEFAULT_MAX_RETRIES,
  budgetCapUsd = null,
  budgetSpentUsd = 0,
  attemptCostUsd = 0,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  const acceptance = verifyAcceptanceCompliance({ story, review, gateResult });
  let spent = Number(budgetSpentUsd || 0);
  let latestGateResult = gateResult;

  if (!qaUrl) {
    return {
      ok: acceptance.ok,
      status: acceptance.ok ? 'qa_passed' : 'paused_acceptance_unmet',
      qaSkipped: true,
      acceptance,
      rounds: [],
      report: null,
      gateResult: latestGateResult,
      spentUsd: spent,
    };
  }

  const limit = Math.max(1, Number(maxQaRounds) || DEFAULT_MAX_QA_ROUNDS);
  const rounds = [];
  let lastReport = null;

  for (let round = 1; round <= limit; round++) {
    let report;
    if (dryRun) {
      report = { url: qaUrl, engine: 'dry-run', passed: true, failures: [], checks: [], markdownSummary: '[dry-run]' };
    } else if (typeof qaExec === 'function') {
      const raw = await qaExec({ url: qaUrl, story, worktreePath, round });
      report = raw && typeof raw === 'object'
        ? { url: qaUrl, passed: Boolean(raw.passed), failures: Array.isArray(raw.failures) ? raw.failures : [], checks: Array.isArray(raw.checks) ? raw.checks : [], ...raw }
        : { url: qaUrl, passed: Boolean(raw), failures: raw ? [] : [{ check: 'qa', message: 'QA check failed' }], checks: [] };
    } else {
      report = await qaWorker.runQaCheck({
        url: qaUrl,
        headless: true,
        taskId: story && story.id ? String(story.id) : null,
        title: story && story.title ? `QA: ${story.title}` : null,
        uploadEvidence,
      });
    }

    lastReport = report;
    rounds.push({ round, passed: Boolean(report.passed), failures: report.failures || [], report });

    if (report.passed) {
      return {
        ok: acceptance.ok,
        status: acceptance.ok ? 'qa_passed' : 'paused_acceptance_unmet',
        qaSkipped: false,
        acceptance,
        rounds,
        report,
        gateResult: latestGateResult,
        spentUsd: spent,
      };
    }

    if (round < limit) {
      const qaFeedback = {
        source: 'qa_defects',
        url: qaUrl,
        failures: report.failures && report.failures.length
          ? report.failures
          : [{ check: 'qa', message: 'Browser QA reported failures' }],
      };
      const fixRes = await runStoryDevAndGateLoop({
        story,
        worktreePath,
        gates,
        handoff,
        coder,
        maxRetries,
        budgetCapUsd,
        budgetSpentUsd: spent,
        attemptCostUsd,
        initialFeedback: qaFeedback,
        coderExec,
        execGate,
        shellExec,
        uploadEvidence,
        api,
        dryRun,
        now,
      });
      spent = fixRes.spentUsd;
      if (fixRes.gateResult) latestGateResult = fixRes.gateResult;
      if (!fixRes.ok) {
        return {
          ok: false,
          status: fixRes.status,
          qaSkipped: false,
          acceptance,
          rounds,
          report,
          fixResult: fixRes,
          gateResult: latestGateResult,
          spentUsd: spent,
        };
      }
    }
  }

  return {
    ok: false,
    status: 'paused_qa_failed',
    qaSkipped: false,
    acceptance,
    rounds,
    report: lastReport,
    failures: (lastReport && lastReport.failures) || [],
    gateResult: latestGateResult,
    spentUsd: spent,
  };
}

/* ============================================================================
 * STAGE 7 — Auto-Changelog & Release Notes
 * ============================================================================ */

function formatChangelogEntry({
  story,
  summary = '',
  gatesPassed = [],
  coder = DEFAULT_CODER,
  reviewer = null,
  reviewVerdict = 'approve',
  diffStats = null,
  qa = null,
  merged = false,
  mergedSha = null,
  now = () => Date.now(),
} = {}) {
  const dateStr = new Date(now()).toISOString().slice(0, 10);
  const id = (story && story.id) || 'STORY';
  const title = (story && story.title) || id;
  const rev = reviewer || defaultReviewerFor(coder);
  const crossBadge = normalizeAgentId(coder) !== normalizeAgentId(rev)
    ? `cross-model \`${normalizeAgentId(coder)} -> ${normalizeAgentId(rev)}\` (${reviewVerdict})`
    : `\`${normalizeAgentId(rev)}\` (${reviewVerdict})`;

  const lines = [];
  lines.push(`## [${id}] ${title} (${dateStr})`);
  if (summary) lines.push(`- **Summary:** ${scrubSecrets(String(summary))}`);
  lines.push(`- **Gates Passed:** ${gatesPassed.length ? gatesPassed.map((g) => `\`${g}\``).join(', ') : 'none'}`);
  lines.push(`- **Review:** ${crossBadge}`);
  if (diffStats) {
    lines.push(`- **Diff Stats:** ${diffStats.filesChanged || 0} file(s), +${diffStats.insertions || 0} / -${diffStats.deletions || 0}`);
  }
  if (qa && !qa.qaSkipped) {
    lines.push(`- **Browser QA:** ${qa.ok ? 'PASSED' : 'FAILED'}${qa.report && qa.report.url ? ` (${qa.report.url})` : ''}`);
  }
  if (merged) {
    lines.push(`- **Merged:** yes${mergedSha ? ` (\`${String(mergedSha).slice(0, 12)}\`)` : ''}`);
  }
  lines.push('');
  return lines.join('\n');
}

function appendChangelog({
  repoDir = process.cwd(),
  stateDir = null,
  changelogPath = null,
  entry,
} = {}) {
  const targetPath = changelogPath
    ? path.resolve(changelogPath)
    : path.join(resolveStateDir({ repoDir, stateDir }), 'CHANGELOG.ship.md');
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const exists = fs.existsSync(targetPath);
  const prefix = exists ? '\n' : '# Ship Changelog\n\n';
  fs.appendFileSync(targetPath, prefix + String(entry || '').trimEnd() + '\n', 'utf8');
  return { path: targetPath, entry };
}

/* ============================================================================
 * STAGE 8 — Risk-Gated Merge Queue & Closed-Loop Orchestration
 * ============================================================================ */

function planParallelBatch(stories = [], opts = {}) {
  return shipRunner.selectRunnableStoriesLocal(stories, opts);
}

/** Commit any uncommitted changes in the story worktree right before rebase+merge. */
function commitWorktreeIfDirty({ worktreePath, story, gitExec = shipRunner.defaultGit }) {
  const st = gitExec(['status', '--porcelain'], worktreePath);
  if (st.code !== 0 || !st.out) return { committed: false, clean: st.code === 0 };
  const add = gitExec(['add', '-A'], worktreePath);
  if (add.code !== 0) return { committed: false, error: add.err || 'git_add_failed' };
  const msg = `ship(${story.id}): ${String(story.title || story.id).slice(0, 100)}`;
  const hasName = gitExec(['config', 'user.name'], worktreePath);
  const commitArgs = hasName.code === 0 && hasName.out
    ? ['commit', '-m', msg]
    : ['-c', 'user.name=mevvCrew Ship', '-c', 'user.email=ship@mevvcrew.local', 'commit', '-m', msg];
  const cm = gitExec(commitArgs, worktreePath);
  if (cm.code !== 0) return { committed: false, error: cm.err || cm.out || 'git_commit_failed' };
  const rev = gitExec(['rev-parse', 'HEAD'], worktreePath);
  return { committed: true, sha: rev.code === 0 ? rev.out : null };
}

/**
 * Execute one story through the full SHIP-18 8-stage closed loop:
 * worktree -> handoff -> coder+gate auto-fix -> static security + cross-model review loop ->
 * acceptance + browser QA polish -> risk gate (R2/R3 pause vs R0/R1 rebase+ff-merge) ->
 * changelog + handoff persistence.
 */
async function executeStoryClosedLoop({
  story,
  repoDir,
  workdir = null,
  stateDir = null,
  specId = null,
  baseRef = 'main',
  gates = null,
  handoff = null,
  coder = DEFAULT_CODER,
  reviewer = null,
  maxRetries = DEFAULT_MAX_RETRIES,
  maxReviewRounds = DEFAULT_MAX_REVIEW_ROUNDS,
  maxQaRounds = DEFAULT_MAX_QA_ROUNDS,
  budgetCapUsd = null,
  budgetSpentUsd = 0,
  attemptCostUsd = 0,
  qaUrl = null,
  changelogPath = null,
  writeChangelog = true,
  coderExec = null,
  reviewerExec = null,
  qaExec = null,
  execGate = null,
  shellExec = null,
  gitExec = shipRunner.defaultGit,
  uploadEvidence = null,
  api = null,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  if (!story || !story.id) throw new Error('story with id required');
  const resolvedRepo = path.resolve(repoDir);
  const chosenCoder = normalizeAgentId(coder || DEFAULT_CODER);
  const chosenReviewer = normalizeAgentId(reviewer || defaultReviewerFor(chosenCoder));
  const resolvedSpecId = specId || story.spec_id || story.specId || null;
  const storyGates = Array.isArray(gates) ? gates : (Array.isArray(story.gates) ? story.gates : []);
  const riskClass = String(story.risk_class || story.riskClass || 'R1').toUpperCase();

  let currentHandoff = handoff ? normalizeHandoff(handoff, resolvedSpecId) : await loadHandoff({
    repoDir: resolvedRepo,
    stateDir,
    specId: resolvedSpecId,
    api,
  });

  // Worktree setup
  const wt = dryRun
    ? { ...shipRunner.worktreePlan({ repoDir: resolvedRepo, workdir, storyId: story.id, branch: story.branch || null, baseRef: story.base_ref || baseRef }), baseSha: 'HEAD', dryRun: true }
    : shipRunner.ensureStoryWorktree({
      repoDir: resolvedRepo,
      workdir,
      storyId: story.id,
      branch: story.branch || null,
      baseRef: story.base_ref || baseRef,
      gitExec,
    });

  if (wt.error) {
    return { ok: false, paused: true, status: 'paused_worktree_failed', storyId: story.id, error: wt.error, detail: wt.detail, worktree: wt, handoff: currentHandoff };
  }

  if (api && typeof api.transitionStory === 'function' && !dryRun) {
    await api.transitionStory(story.id, 'running', {
      branch: wt.branch,
      base_sha: wt.baseSha || undefined,
      worktree_path: wt.worktreePath,
    }).catch(() => null);
  }

  const pitfalls = [];
  const decisions = [];
  let spent = Number(budgetSpentUsd || 0);

  // Stage 3 & 4: Dev + Gate Auto-Fix Loop
  let devResult = await runStoryDevAndGateLoop({
    story,
    worktreePath: wt.worktreePath,
    gates: storyGates,
    handoff: currentHandoff,
    coder: chosenCoder,
    maxRetries,
    budgetCapUsd,
    budgetSpentUsd: spent,
    attemptCostUsd,
    coderExec,
    execGate,
    shellExec,
    uploadEvidence,
    api,
    dryRun,
    now,
  });
  spent = devResult.spentUsd;

  if (devResult.attempts.length > 1) {
    for (const a of devResult.attempts) {
      if (a.gateResult && a.gateResult.failedGate) {
        pitfalls.push(`${story.id}: ${a.gateResult.failedGate.cmd_kind} failed on attempt ${a.attempt} (${a.gateResult.failedGate.error || 'gate_failed'})`);
      }
    }
  }

  if (!devResult.ok) {
    currentHandoff = updateHandoffFromStory(currentHandoff, {
      story,
      status: devResult.status,
      branch: wt.branch,
      gateResult: devResult.gateResult,
      pitfalls,
      now,
    });
    const saved = await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });
    return {
      ok: false,
      paused: true,
      status: devResult.status,
      storyId: story.id,
      riskClass,
      worktree: wt,
      devResult,
      gateResult: devResult.gateResult,
      spentUsd: spent,
      handoff: saved.handoff,
      handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
    };
  }

  // Stage 5: Mandatory Cross-Model Independent Review (with auto-fix rounds)
  const reviewLimit = Math.max(1, Number(maxReviewRounds) || DEFAULT_MAX_REVIEW_ROUNDS);
  const reviewRounds = [];
  let lastReview = null;
  let latestGateResult = devResult.gateResult;

  for (let round = 1; round <= reviewLimit; round++) {
    const rev = await runCrossModelReview({
      repoDir: resolvedRepo,
      worktreePath: wt.worktreePath,
      baseSha: wt.baseSha,
      baseRef: story.base_ref || baseRef,
      story,
      coder: chosenCoder,
      reviewer: chosenReviewer,
      gitExec,
      reviewerExec,
      api,
      dryRun,
    });
    lastReview = rev;
    reviewRounds.push({ round, ...rev });

    if (rev.verdict === 'approve') {
      if (rev.summary) decisions.push(`${story.id}: ${rev.summary}`);
      break;
    }

    if (rev.blockedByStaticCheck || rev.verdict === 'block') {
      for (const f of rev.findings || []) pitfalls.push(`${story.id}: review block (${f.file || 'diff'}) — ${f.message}`);
      currentHandoff = updateHandoffFromStory(currentHandoff, {
        story,
        status: 'paused_review_blocked',
        branch: wt.branch,
        gateResult: latestGateResult,
        review: rev,
        touchedFiles: rev.changedFiles,
        pitfalls,
        now,
      });
      const saved = await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });
      return {
        ok: false,
        paused: true,
        status: 'paused_review_blocked',
        storyId: story.id,
        riskClass,
        worktree: wt,
        devResult,
        gateResult: latestGateResult,
        review: rev,
        reviewRounds,
        findings: rev.findings,
        spentUsd: spent,
        handoff: saved.handoff,
        handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
      };
    }

    // verdict === 'request_changes'
    for (const f of rev.findings || []) pitfalls.push(`${story.id}: reviewer finding (${f.file || 'diff'}) — ${f.message}`);
    if (round < reviewLimit) {
      const fixRes = await runStoryDevAndGateLoop({
        story,
        worktreePath: wt.worktreePath,
        gates: storyGates,
        handoff: currentHandoff,
        coder: chosenCoder,
        maxRetries,
        budgetCapUsd,
        budgetSpentUsd: spent,
        attemptCostUsd,
        initialFeedback: {
          source: 'review_findings',
          reviewer: chosenReviewer,
          summary: rev.summary,
          findings: rev.findings,
        },
        coderExec,
        execGate,
        shellExec,
        uploadEvidence,
        api,
        dryRun,
        now,
      });
      spent = fixRes.spentUsd;
      if (fixRes.gateResult) latestGateResult = fixRes.gateResult;
      if (!fixRes.ok) {
        currentHandoff = updateHandoffFromStory(currentHandoff, {
          story,
          status: fixRes.status,
          branch: wt.branch,
          gateResult: latestGateResult,
          review: rev,
          touchedFiles: rev.changedFiles,
          pitfalls,
          now,
        });
        const saved = await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });
        return {
          ok: false,
          paused: true,
          status: fixRes.status,
          storyId: story.id,
          riskClass,
          worktree: wt,
          devResult: fixRes,
          gateResult: latestGateResult,
          review: rev,
          reviewRounds,
          spentUsd: spent,
          handoff: saved.handoff,
          handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
        };
      }
    }
  }

  if (!lastReview || lastReview.verdict !== 'approve') {
    currentHandoff = updateHandoffFromStory(currentHandoff, {
      story,
      status: 'paused_review_blocked',
      branch: wt.branch,
      gateResult: latestGateResult,
      review: lastReview,
      touchedFiles: (lastReview && lastReview.changedFiles) || [],
      pitfalls,
      now,
    });
    const saved = await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });
    return {
      ok: false,
      paused: true,
      status: 'paused_review_blocked',
      storyId: story.id,
      riskClass,
      worktree: wt,
      devResult,
      gateResult: latestGateResult,
      review: lastReview,
      reviewRounds,
      findings: (lastReview && lastReview.findings) || [],
      spentUsd: spent,
      handoff: saved.handoff,
      handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
    };
  }

  // Stage 6: Acceptance Compliance + Optional Browser QA Polish Loop
  const qaResult = await runQaPolishLoop({
    story,
    worktreePath: wt.worktreePath,
    qaUrl: story.qa_url || story.qaUrl || qaUrl,
    qaExec,
    coder: chosenCoder,
    coderExec,
    gates: storyGates,
    execGate,
    shellExec,
    uploadEvidence,
    api,
    handoff: currentHandoff,
    review: lastReview,
    gateResult: latestGateResult,
    maxQaRounds,
    maxRetries,
    budgetCapUsd,
    budgetSpentUsd: spent,
    attemptCostUsd,
    dryRun,
    now,
  });
  spent = qaResult.spentUsd;
  if (qaResult.gateResult) latestGateResult = qaResult.gateResult;

  if (!qaResult.ok) {
    for (const f of qaResult.failures || []) pitfalls.push(`${story.id}: QA failure (${f.check || 'qa'}) — ${f.message}`);
    currentHandoff = updateHandoffFromStory(currentHandoff, {
      story,
      status: qaResult.status,
      branch: wt.branch,
      gateResult: latestGateResult,
      review: lastReview,
      qa: qaResult,
      touchedFiles: lastReview.changedFiles,
      pitfalls,
      now,
    });
    const saved = await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });
    return {
      ok: false,
      paused: true,
      status: qaResult.status,
      storyId: story.id,
      riskClass,
      worktree: wt,
      devResult,
      gateResult: latestGateResult,
      review: lastReview,
      reviewRounds,
      qa: qaResult,
      spentUsd: spent,
      handoff: saved.handoff,
      handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
    };
  }

  // Stage 8a: Risk Gate — R2/R3 stories require human approval before merge
  const isHumanGate = shipRunner.HUMAN_GATE_RISKS.has(riskClass) && !story.approved_by && !story.approvedBy;
  if (isHumanGate) {
    let evidence = null;
    const evidenceBundle = {
      story_id: story.id,
      title: story.title || story.id,
      risk_class: riskClass,
      branch: wt.branch,
      coder: chosenCoder,
      reviewer: chosenReviewer,
      review_verdict: lastReview.verdict,
      review_summary: lastReview.summary,
      gates_passed: (latestGateResult.results || []).filter((g) => g.passed).map((g) => g.cmd_kind),
      diff_stats: lastReview.diffStats,
      qa_passed: qaResult.ok,
      recorded_at: new Date(now()).toISOString(),
    };
    const uploader = typeof uploadEvidence === 'function'
      ? uploadEvidence
      : (api && typeof api.uploadEvidence === 'function' ? api.uploadEvidence.bind(api) : null);
    if (uploader && !dryRun) {
      evidence = await uploader({
        name: `ship-approval-evidence-${story.id}.json`,
        content: JSON.stringify(evidenceBundle, null, 2),
        storyId: story.id,
        payload: evidenceBundle,
      }).catch(() => null);
    }

    currentHandoff = updateHandoffFromStory(currentHandoff, {
      story,
      status: 'waiting_human_approval',
      summary: lastReview.summary,
      branch: wt.branch,
      gateResult: latestGateResult,
      review: lastReview,
      qa: qaResult,
      merged: false,
      touchedFiles: lastReview.changedFiles,
      decisions,
      pitfalls,
      now,
    });
    const saved = await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });
    return {
      ok: false,
      paused: true,
      status: 'waiting_human_approval',
      storyId: story.id,
      riskClass,
      worktree: wt,
      devResult,
      gateResult: latestGateResult,
      review: lastReview,
      reviewRounds,
      qa: qaResult,
      evidence,
      evidenceBundle,
      spentUsd: spent,
      handoff: saved.handoff,
      handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
    };
  }

  // Stage 8b: R0/R1 (or approved R2/R3) -> commit clean edits if needed & serialized rebase+ff-merge
  let mergeResult = null;
  let mergedSha = null;
  if (!dryRun) {
    const commitRes = commitWorktreeIfDirty({ worktreePath: wt.worktreePath, story, gitExec });
    if (commitRes.error) {
      return {
        ok: false,
        paused: true,
        status: 'paused_commit_failed',
        storyId: story.id,
        riskClass,
        error: commitRes.error,
        worktree: wt,
        gateResult: latestGateResult,
        review: lastReview,
        qa: qaResult,
        spentUsd: spent,
        handoff: currentHandoff,
      };
    }

    const resolvedExecGate = typeof execGate === 'function'
      ? execGate
      : (typeof shellExec === 'function'
        ? (gate, ctx) => shellExec(gate.cmd, { cwd: ctx.cwd, gate, storyId: ctx.storyId })
        : null);

    const mergeFn = typeof shipRunner.processMergeQueueItem === 'function'
      ? shipRunner.processMergeQueueItem
      : shipRunner.processMergeQueue;

    mergeResult = await mergeFn({
      repoDir: resolvedRepo,
      workdir,
      baseRef: story.base_ref || baseRef,
      projectId: Number(story.project_id || 0),
      api,
      queueItem: { id: story.queue_id || null, story_id: story.id, branch: wt.branch },
      storyBranch: wt.branch,
      gates: storyGates,
      execGate: resolvedExecGate,
      uploadEvidence,
      gitExec,
      fastForwardBase: true,
      dryRun: false,
      now,
    });

    if (!mergeResult || mergeResult.outcome !== 'merged') {
      const pauseStatus = mergeResult && mergeResult.outcome === 'conflict' ? 'paused_merge_conflict' : 'paused_gate_failed';
      pitfalls.push(`${story.id}: merge queue ${mergeResult ? mergeResult.outcome : 'error'}`);
      currentHandoff = updateHandoffFromStory(currentHandoff, {
        story,
        status: pauseStatus,
        branch: wt.branch,
        gateResult: latestGateResult,
        review: lastReview,
        qa: qaResult,
        merged: false,
        touchedFiles: lastReview.changedFiles,
        decisions,
        pitfalls,
        now,
      });
      const saved = await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });
      return {
        ok: false,
        paused: true,
        status: pauseStatus,
        storyId: story.id,
        riskClass,
        worktree: wt,
        devResult,
        gateResult: latestGateResult,
        review: lastReview,
        reviewRounds,
        qa: qaResult,
        merge: mergeResult,
        spentUsd: spent,
        handoff: saved.handoff,
        handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
      };
    }
    mergedSha = mergeResult.rebasedSha || null;
  } else {
    mergeResult = { processed: true, outcome: 'dry_run', storyId: story.id, branch: wt.branch, baseRef: story.base_ref || baseRef };
  }

  // Stage 7: Auto-Changelog + Handoff Persistence
  const gatesPassed = (latestGateResult.results || []).filter((g) => g.passed).map((g) => g.cmd_kind);
  let changelog = null;
  if (writeChangelog && !dryRun) {
    const entry = formatChangelogEntry({
      story,
      summary: lastReview.summary,
      gatesPassed,
      coder: chosenCoder,
      reviewer: chosenReviewer,
      reviewVerdict: lastReview.verdict,
      diffStats: lastReview.diffStats,
      qa: qaResult,
      merged: true,
      mergedSha,
      now,
    });
    changelog = appendChangelog({ repoDir: resolvedRepo, stateDir, changelogPath, entry });
  }

  currentHandoff = updateHandoffFromStory(currentHandoff, {
    story,
    status: dryRun ? 'dry_run' : 'merged',
    summary: lastReview.summary,
    branch: wt.branch,
    headSha: mergedSha,
    gateResult: latestGateResult,
    review: lastReview,
    qa: qaResult,
    merged: !dryRun,
    touchedFiles: lastReview.changedFiles,
    decisions,
    pitfalls,
    now,
  });

  const saved = dryRun
    ? { jsonPath: null, mdPath: null, handoff: currentHandoff }
    : await saveHandoff({ repoDir: resolvedRepo, stateDir, specId: resolvedSpecId, handoff: currentHandoff, api, now });

  return {
    ok: true,
    paused: false,
    status: dryRun ? 'dry_run' : 'merged',
    storyId: story.id,
    riskClass,
    worktree: wt,
    devResult,
    gateResult: latestGateResult,
    review: lastReview,
    reviewRounds,
    qa: qaResult,
    merge: mergeResult,
    changelog,
    spentUsd: spent,
    handoff: saved.handoff,
    handoffFiles: { jsonPath: saved.jsonPath, mdPath: saved.mdPath },
  };
}

/**
 * Run a full DAG phase / batch of stories across waves using shipRunner's parallel batch planner,
 * carrying SESSION.json/SESSION.md handoff across stories and waves, and pausing cleanly on any
 * phase gate failure, review block, QA failure, budget cap, or R2/R3 human approval gate.
 */
async function runAutopilotBatch({
  repoDir = process.cwd(),
  workdir = null,
  stateDir = null,
  specId = null,
  baseRef = 'main',
  stories = null,
  gatesByStory = {},
  maxParallel = 1,
  coder = DEFAULT_CODER,
  reviewer = null,
  maxRetries = DEFAULT_MAX_RETRIES,
  maxReviewRounds = DEFAULT_MAX_REVIEW_ROUNDS,
  maxQaRounds = DEFAULT_MAX_QA_ROUNDS,
  budgetCapUsd = null,
  attemptCostUsd = 0,
  qaUrl = null,
  changelogPath = null,
  writeChangelog = true,
  allowDirty = false,
  requireCrossModel = false,
  skipCheckup = false,
  coderExec = null,
  reviewerExec = null,
  qaExec = null,
  execGate = null,
  shellExec = null,
  gitExec = shipRunner.defaultGit,
  whichFn = which,
  uploadEvidence = null,
  api = null,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  const resolvedRepo = path.resolve(repoDir || process.cwd());
  const chosenCoder = normalizeAgentId(coder || DEFAULT_CODER);
  const chosenReviewer = normalizeAgentId(reviewer || defaultReviewerFor(chosenCoder));

  let checkup = null;
  if (!skipCheckup) {
    checkup = runCheckup({
      repoDir: resolvedRepo,
      baseRef,
      coder: chosenCoder,
      reviewer: chosenReviewer,
      allowDirty,
      requireCrossModel,
      allowMissingCli: Boolean(dryRun || coderExec || reviewerExec),
      gitExec,
      whichFn,
    });
    if (!checkup.ok) {
      return {
        ok: false,
        paused: true,
        status: 'checkup_failed',
        pauseReason: (checkup.blockers[0] && checkup.blockers[0].code) || 'checkup_failed',
        specId,
        coder: chosenCoder,
        reviewer: chosenReviewer,
        checkup,
        waves: [],
        storyResults: [],
        handoff: null,
      };
    }
  }

  let storyList = Array.isArray(stories) ? stories.map((s) => ({ ...s, exec_state: s.exec_state || 'pending' })) : null;
  if (!storyList && api && specId && typeof api.listSpecStories === 'function' && !dryRun) {
    const fetched = await api.listSpecStories(specId).catch(() => []);
    storyList = (fetched || []).map((s) => ({ ...s, exec_state: s.exec_state || 'pending' }));
  }
  if (!storyList) storyList = [];

  let handoff = await loadHandoff({ repoDir: resolvedRepo, stateDir, specId, api });
  const waves = [];
  const storyResults = [];
  let spentUsd = 0;
  let paused = false;
  let pauseReason = null;

  const maxWaves = Math.max(1, storyList.length + 1);
  for (let waveNum = 1; waveNum <= maxWaves; waveNum++) {
    const planned = planParallelBatch(storyList, { maxParallel });
    if (!planned.runnable.length) break;

    const waveResults = [];
    for (const st of planned.runnable) {
      const storyGates = Array.isArray(gatesByStory[st.id]) ? gatesByStory[st.id] : (Array.isArray(st.gates) ? st.gates : []);
      const res = await executeStoryClosedLoop({
        story: st,
        repoDir: resolvedRepo,
        workdir,
        stateDir,
        specId,
        baseRef,
        gates: storyGates,
        handoff,
        coder: chosenCoder,
        reviewer: chosenReviewer,
        maxRetries,
        maxReviewRounds,
        maxQaRounds,
        budgetCapUsd,
        budgetSpentUsd: spentUsd,
        attemptCostUsd,
        qaUrl,
        changelogPath,
        writeChangelog,
        coderExec,
        reviewerExec,
        qaExec,
        execGate,
        shellExec,
        gitExec,
        uploadEvidence,
        api,
        dryRun,
        now,
      });

      spentUsd = res.spentUsd ?? spentUsd;
      if (res.handoff) handoff = res.handoff;
      waveResults.push(res);
      storyResults.push(res);

      const target = storyList.find((item) => item.id === st.id);
      if (target) {
        target.exec_state = res.ok ? 'merged' : (res.status || 'failed');
      }

      if (!res.ok) {
        paused = true;
        pauseReason = res.status || 'story_failed';
        break;
      }
    }

    waves.push({ wave: waveNum, planned: planned.runnable.map((s) => s.id), skipped: planned.skipped, results: waveResults });
    if (paused) break;
  }

  return {
    ok: !paused,
    paused,
    status: paused ? pauseReason : (dryRun ? 'dry_run' : 'completed'),
    pauseReason,
    specId,
    coder: chosenCoder,
    reviewer: chosenReviewer,
    dryRun: Boolean(dryRun),
    checkup,
    waves,
    storyResults,
    spentUsd,
    handoff,
  };
}

module.exports = {
  DEFAULT_CODER,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MAX_QA_ROUNDS,
  DEFAULT_MAX_DIFF_BYTES,
  DEFAULT_MIN_FREE_RAM_MB,
  KNOWN_CLIS,
  CLI_BINARIES,
  normalizeAgentId,
  defaultReviewerFor,
  resolveCliBinary,
  buildCoderCommand,
  defaultCliExec,
  createAutopilotApi,
  runCheckup,
  resolveStateDir,
  emptyHandoff,
  formatHandoffMarkdown,
  loadHandoff,
  saveHandoff,
  updateHandoffFromStory,
  buildStoryPrompt,
  runStoryDevAndGateLoop,
  isSensitiveFilePath,
  runStaticSecurityCheck,
  parseReviewVerdict,
  runCrossModelReview,
  verifyAcceptanceCompliance,
  runQaPolishLoop,
  formatChangelogEntry,
  appendChangelog,
  planParallelBatch,
  executeStoryClosedLoop,
  runAutopilotBatch,
};
