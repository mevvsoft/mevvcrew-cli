'use strict';
/* SHIP-05 / SHIP-06 / SHIP-07 / SHIP-13 CLI autonomous delivery worker:
 * - Isolated git worktree planning & lifecycle per story
 * - RAM-constrained parallel gate concurrency capped by os.freemem()
 * - Cheapest-first gate chain execution with short-circuiting & evidence upload
 * - Serialized merge queue worker with real git rebase, gate re-verify, ff-merge, and clean conflict abort
 * - Autopilot state machine advancement & daemon loop */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { request: httpRequest, normalizeUrl, DEFAULT_URL } = require('./http.cjs');

const STORY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const DEFAULT_RAM_MB_PER_GATE = 512;
const DEFAULT_RESERVE_MB = 256;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_GATE_TIMEOUT_MS = 120000;
const MAX_OUTPUT_CHARS = 8000;
const EVIDENCE_CHUNK_BYTES = 128 * 1024;

const GATE_KIND_ORDER = ['lint', 'typecheck', 'unit', 'build', 'integration', 'e2e', 'security', 'custom'];
const GATE_KIND_COST = Object.fromEntries(GATE_KIND_ORDER.map((k, i) => [k, i + 1]));
const HUMAN_GATE_RISKS = new Set(['R2', 'R3']);
const CANDIDATE_STATES = new Set(['pending', 'ready']);
const ACTIVE_STATES = new Set(['running', 'gating', 'queued_merge']);
const SATISFIED_STATES = new Set(['merged', 'done']);

function defaultGit(args, cwd) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { code: r.status === null ? 1 : r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
}

function defaultShellExec(cmd, { cwd, timeoutMs = DEFAULT_GATE_TIMEOUT_MS, env = {} } = {}) {
  const started = Date.now();
  const r = spawnSync('/bin/sh', ['-c', String(cmd)], {
    cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  const durationMs = Date.now() - started;
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
  const exitCode = r.status === null ? 1 : r.status;
  return {
    passed: !timedOut && exitCode === 0,
    exitCode,
    timedOut,
    durationMs,
    stdout: String(r.stdout || '').slice(-MAX_OUTPUT_CHARS),
    stderr: String(r.stderr || '').slice(-MAX_OUTPUT_CHARS),
    error: timedOut ? 'timeout' : (r.error ? r.error.message : (exitCode !== 0 ? (String(r.stderr || r.stdout || '').trim().slice(-1000) || `exit_${exitCode}`) : null)),
  };
}

/** Compute deterministic worktree path, branch name, and git commands for a story. */
function worktreePlan({ repoDir, workdir = null, storyId, branch = null, baseRef = 'HEAD' } = {}) {
  if (!repoDir || typeof repoDir !== 'string') throw new Error('repoDir required');
  if (!STORY_ID_RE.test(String(storyId || ''))) throw new Error('invalid storyId');
  const branchName = branch || `ship/${storyId}`;
  if (!REF_RE.test(branchName) || branchName.includes('..')) throw new Error('invalid branch');
  const base = baseRef || 'HEAD';
  if (!REF_RE.test(base) || base.includes('..')) throw new Error('invalid baseRef');

  const resolvedRepo = path.resolve(repoDir);
  const baseRoot = workdir ? path.resolve(workdir) : path.join(resolvedRepo, '.ship-worktrees');
  const worktreePath = path.join(baseRoot, storyId);

  return {
    storyId,
    repoDir: resolvedRepo,
    worktreePath,
    branch: branchName,
    baseRef: base,
    commands: {
      add: ['worktree', 'add', '-b', branchName, worktreePath, base],
      reuse: ['worktree', 'add', worktreePath, branchName],
      remove: ['worktree', 'remove', worktreePath],
      deleteBranch: ['branch', '-d', branchName],
    },
  };
}

/** Create or reuse an isolated git worktree for one story and resolve its base_sha. */
function ensureStoryWorktree({ repoDir, workdir = null, storyId, branch = null, baseRef = 'HEAD', gitExec = defaultGit } = {}) {
  const plan = worktreePlan({ repoDir, workdir, storyId, branch, baseRef });
  if (fs.existsSync(path.join(plan.worktreePath, '.git'))) {
    const rev = gitExec(['rev-parse', 'HEAD'], plan.worktreePath);
    return { ...plan, baseSha: rev.code === 0 ? rev.out : null, reused: true };
  }
  fs.mkdirSync(path.dirname(plan.worktreePath), { recursive: true, mode: 0o700 });
  const baseRev = gitExec(['rev-parse', '--verify', plan.baseRef], plan.repoDir);
  if (baseRev.code !== 0) return { ...plan, error: 'base_ref_not_found', detail: baseRev.err };

  const hasBranch = gitExec(['rev-parse', '--verify', '--quiet', `refs/heads/${plan.branch}`], plan.repoDir).code === 0;
  const addArgs = hasBranch ? plan.commands.reuse : plan.commands.add;
  const added = gitExec(addArgs, plan.repoDir);
  if (added.code !== 0) return { ...plan, error: 'worktree_add_failed', detail: added.err };
  return { ...plan, baseSha: baseRev.out, reused: false };
}

/** Remove a story worktree cleanly only when clean and with no ahead commits (unless force=true). */
function cleanupStoryWorktree({ repoDir, worktreePath, branch, baseSha = null, force = false, gitExec = defaultGit } = {}) {
  if (!force) {
    const status = gitExec(['status', '--porcelain'], worktreePath);
    if (status.code !== 0 || status.out !== '') return { removed: false, reason: 'dirty' };
    if (baseSha) {
      const ahead = gitExec(['rev-list', '--count', `${baseSha}..HEAD`], worktreePath);
      if (ahead.code !== 0 || Number(ahead.out || '0') > 0) return { removed: false, reason: 'ahead_commits' };
    }
  }
  const rmArgs = force ? ['worktree', 'remove', '--force', worktreePath] : ['worktree', 'remove', worktreePath];
  const rm = gitExec(rmArgs, repoDir);
  if (rm.code !== 0) return { removed: false, reason: 'remove_failed', detail: rm.err };
  if (branch) gitExec([force ? 'branch' : 'branch', force ? '-D' : '-d', branch], repoDir);
  return { removed: true };
}

/**
 * Cap local parallel gate execution by available OS free memory (`os.freemem()`).
 * Reserves `reserveMb` for the OS and packs gates in order using each gate's `ram_mb_est`.
 */
function ramConstrainedConcurrency({
  gates = [],
  freeMemBytes = os.freemem(),
  ramMbPerGate = DEFAULT_RAM_MB_PER_GATE,
  reserveMb = DEFAULT_RESERVE_MB,
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
} = {}) {
  const freeMb = Math.max(0, Math.floor(Number(freeMemBytes || 0) / (1024 * 1024)));
  const reserve = Math.max(0, Number(reserveMb || 0));
  const usableMb = Math.max(0, freeMb - reserve);
  const perGate = Math.max(1, Number(ramMbPerGate || DEFAULT_RAM_MB_PER_GATE));
  const hardCap = Math.max(0, Number(maxConcurrency || DEFAULT_MAX_CONCURRENCY));

  const sorted = [...(gates || [])].sort((a, b) => (
    (Number(a.tier || 1) - Number(b.tier || 1))
    || (Number(a.ram_mb_est || perGate) - Number(b.ram_mb_est || perGate))
  ));

  if (!sorted.length) {
    const maxParallel = Math.min(hardCap, Math.floor(usableMb / perGate));
    return { maxParallel, freeMb, usableMb, reserveMb: reserve, selected: [], deferred: [] };
  }

  const selected = [];
  const deferred = [];
  let usedMb = 0;

  for (const g of sorted) {
    const need = Math.max(1, Number(g.ram_mb_est || perGate));
    if (selected.length < hardCap && usedMb + need <= usableMb) {
      selected.push(g);
      usedMb += need;
    } else {
      deferred.push(g);
    }
  }

  return {
    maxParallel: selected.length,
    freeMb,
    usableMb,
    usedMb,
    reserveMb: reserve,
    selected,
    deferred,
  };
}

/** Sort gates cheapest-first: explicit tier, then canonical cmd_kind cost (lint->typecheck->unit->build->integration->e2e->security), then RAM, then id. */
function sortGatesCheapestFirst(gates = []) {
  return [...(gates || [])].sort((a, b) => {
    const kindCostA = GATE_KIND_COST[String(a.cmd_kind || a.kind || 'custom').toLowerCase()] || 99;
    const kindCostB = GATE_KIND_COST[String(b.cmd_kind || b.kind || 'custom').toLowerCase()] || 99;
    const tierA = a.tier !== undefined && a.tier !== null ? Number(a.tier) : kindCostA;
    const tierB = b.tier !== undefined && b.tier !== null ? Number(b.tier) : kindCostB;
    return (tierA - tierB)
      || (kindCostA - kindCostB)
      || (Number(a.ram_mb_est || DEFAULT_RAM_MB_PER_GATE) - Number(b.ram_mb_est || DEFAULT_RAM_MB_PER_GATE))
      || (Number(a.id || 0) - Number(b.id || 0));
  });
}

/* --- Local DAG & predicted_files overlap resolution (mirrors lib/ship/scheduler.js) --- */
function normalizeRelPath(p) {
  let s = String(p || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  while (s.startsWith('/')) s = s.slice(1);
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function globPrefix(p) {
  const n = normalizeRelPath(p);
  if (n.endsWith('/**')) return n.slice(0, -3);
  if (n.endsWith('/*')) return n.slice(0, -2);
  return null;
}

function pathsOverlap(a, b) {
  const na = normalizeRelPath(a);
  const nb = normalizeRelPath(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pa = globPrefix(na);
  if (pa && (nb === pa || nb.startsWith(pa + '/'))) return true;
  const pb = globPrefix(nb);
  if (pb && (na === pb || na.startsWith(pb + '/'))) return true;
  return false;
}

function listsOverlap(listA, listB) {
  for (const a of listA || []) {
    for (const b of listB || []) {
      if (pathsOverlap(a, b)) return true;
    }
  }
  return false;
}

function selectRunnableStoriesLocal(stories = [], { maxParallel = DEFAULT_MAX_CONCURRENCY } = {}) {
  const list = (stories || []).map((s) => ({
    ...s,
    exec_state: s.exec_state || 'pending',
    depends_on: Array.isArray(s.depends_on) ? s.depends_on : [],
    predicted_files: Array.isArray(s.predicted_files) ? s.predicted_files.map(normalizeRelPath).filter(Boolean) : [],
  }));
  const byId = new Map(list.map((s) => [s.id, s]));
  const active = list.filter((s) => ACTIVE_STATES.has(s.exec_state));
  const runnable = [];
  const skipped = [];
  const cap = Number.isFinite(Number(maxParallel)) ? Math.max(0, Number(maxParallel)) : DEFAULT_MAX_CONCURRENCY;

  for (const s of list) {
    if (!CANDIDATE_STATES.has(s.exec_state)) continue;
    const waitingOn = s.depends_on.filter((depId) => {
      const dep = byId.get(depId);
      return !dep || !SATISFIED_STATES.has(dep.exec_state);
    });
    if (waitingOn.length) {
      skipped.push({ id: s.id, reason: 'unmet_dependencies', waiting_on: waitingOn });
      continue;
    }
    if (active.some((a) => listsOverlap(s.predicted_files, a.predicted_files))) {
      skipped.push({ id: s.id, reason: 'file_conflict_active' });
      continue;
    }
    if (runnable.some((r) => listsOverlap(s.predicted_files, r.predicted_files))) {
      skipped.push({ id: s.id, reason: 'file_conflict_batch' });
      continue;
    }
    if (runnable.length >= cap) {
      skipped.push({ id: s.id, reason: 'max_parallel_reached' });
      continue;
    }
    runnable.push(s);
  }
  return { runnable, skipped, active };
}

/** HTTP/MCP client adapter talking to mevvCrew server for SHIP operations + approval_files evidence upload. */
function createShipApi({ baseUrl = DEFAULT_URL, token = null, request = httpRequest } = {}) {
  const base = normalizeUrl(baseUrl);
  let rpcId = 1;

  async function callTool(name, args = {}) {
    const res = await request(base, 'POST', '/mcp', {
      token,
      headers: { accept: 'application/json, text/event-stream' },
      json: {
        jsonrpc: '2.0',
        id: rpcId++,
        method: 'tools/call',
        params: { name, arguments: args },
      },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`crew tool ${name} failed (${res.status})`);
    }
    const rpc = res.body || {};
    if (rpc.error) throw new Error(`crew tool ${name}: ${rpc.error.message || 'rpc_error'}`);
    const content = rpc.result && Array.isArray(rpc.result.content) ? rpc.result.content[0] : null;
    let parsed = rpc.result || {};
    if (content && typeof content.text === 'string') {
      try { parsed = JSON.parse(content.text); } catch { parsed = { text: content.text }; }
    }
    if (rpc.result && rpc.result.isError) {
      const err = new Error(`crew tool ${name}: ${(parsed && parsed.error) || 'tool_error'}`);
      err.code = parsed && parsed.error;
      err.detail = parsed;
      throw err;
    }
    return parsed;
  }

  async function uploadEvidence({ name, content }) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const safeName = String(name || 'gate-evidence.json').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    const begin = await request(base, 'POST', '/api/approval-files', {
      token,
      json: { name: safeName, size: buf.length, sha256 },
    });
    if (begin.status < 200 || begin.status >= 300 || !begin.body || !begin.body.file || !begin.body.file.id) {
      throw new Error(`evidence upload begin failed (${begin.status})`);
    }
    const fileId = Number(begin.body.file.id);
    for (let offset = 0; offset < buf.length; offset += EVIDENCE_CHUNK_BYTES) {
      const slice = buf.subarray(offset, Math.min(buf.length, offset + EVIDENCE_CHUNK_BYTES));
      const chunkRes = await request(base, 'POST', `/api/approval-files/${fileId}/chunk`, {
        token,
        json: { offset, data_base64: slice.toString('base64') },
      });
      if (chunkRes.status < 200 || chunkRes.status >= 300) {
        throw new Error(`evidence upload chunk failed (${chunkRes.status})`);
      }
    }
    return { file_id: fileId, sha256, size: buf.length, name: safeName };
  }

  return {
    callTool,
    uploadEvidence,
    planRunnable: (args = {}) => callTool('ship_schedule_plan', args),
    transitionStory: (story_id, to_state, opts = {}) => callTool('ship_story_transition', { story_id, to_state, ...opts }),
    recordGateResult: (gate_id, payload) => callTool('ship_gate_record', { gate_id: Number(gate_id), ...payload }),
    enqueueMerge: (args) => callTool('ship_merge_enqueue', args),
    claimMerge: (args = {}) => callTool('ship_merge_claim', args),
    recordRebaseAndGate: (queue_id, payload) => callTool('ship_merge_rebase_gate', { queue_id: Number(queue_id), ...payload }),
    finishMerge: (queue_id, payload) => callTool('ship_merge_finish', { queue_id: Number(queue_id), ...payload }),
    stepAutopilot: (id, payload = {}) => callTool('ship_autopilot_step', { id: Number(id), ...payload }),
    checkBudget: (args) => callTool('ship_budget_check', args),
  };
}

/**
 * Run a story's verification gates cheapest-first (`lint` -> `typecheck` -> `unit` -> `build` -> `integration` -> `e2e` -> `security`),
 * short-circuiting on first required failure, recording timing/output, and uploading structured evidence.
 */
async function runGateChain({
  storyId,
  worktreePath,
  gates = [],
  api = null,
  execGate = null,
  uploadEvidence = null,
  freeMemBytes = os.freemem(),
  reserveMb = DEFAULT_RESERVE_MB,
  maxConcurrency = DEFAULT_MAX_CONCURRENCY,
  stopOnFailure = true,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  const ordered = sortGatesCheapestFirst(gates);
  const concurrency = ramConstrainedConcurrency({
    gates: ordered,
    freeMemBytes,
    reserveMb,
    maxConcurrency,
  });

  const results = [];
  const skipped = [];
  const evidenceFileIds = [];
  let failedGate = null;
  let totalDurationMs = 0;

  const uploader = typeof uploadEvidence === 'function'
    ? uploadEvidence
    : (api && typeof api.uploadEvidence === 'function' ? api.uploadEvidence.bind(api) : null);

  for (let i = 0; i < ordered.length; i++) {
    const gate = ordered[i];
    const kind = String(gate.cmd_kind || gate.kind || 'custom').toLowerCase();
    const required = gate.required !== false;

    if (failedGate && stopOnFailure) {
      skipped.push({
        gate_id: gate.id ?? null,
        cmd_kind: kind,
        tier: gate.tier ?? GATE_KIND_COST[kind] ?? 99,
        reason: 'short_circuited',
        after_failed_gate: failedGate.cmd_kind,
      });
      continue;
    }

    const t0 = now();
    let res;
    if (dryRun) {
      res = { passed: true, exitCode: 0, durationMs: 0, stdout: '[dry-run]', stderr: '', error: null, dryRun: true };
    } else if (typeof execGate === 'function') {
      const raw = await execGate(gate, { cwd: worktreePath, storyId });
      const elapsed = raw && raw.durationMs !== undefined ? Number(raw.durationMs) : Math.max(0, now() - t0);
      res = {
        passed: Boolean(raw && raw.passed),
        exitCode: raw && raw.exitCode !== undefined ? Number(raw.exitCode) : (raw && raw.passed ? 0 : 1),
        durationMs: elapsed,
        stdout: String((raw && raw.stdout) || '').slice(-MAX_OUTPUT_CHARS),
        stderr: String((raw && raw.stderr) || '').slice(-MAX_OUTPUT_CHARS),
        error: raw && raw.error ? String(raw.error).slice(0, 2000) : (raw && raw.passed ? null : 'gate_failed'),
      };
    } else if (gate.cmd && typeof gate.cmd === 'string' && gate.cmd.trim()) {
      res = defaultShellExec(gate.cmd, {
        cwd: worktreePath,
        timeoutMs: Number(gate.timeout_ms) || DEFAULT_GATE_TIMEOUT_MS,
        env: { SHIP_STORY_ID: String(storyId || ''), SHIP_GATE_KIND: kind },
      });
    } else {
      res = { passed: false, exitCode: 127, durationMs: Math.max(0, now() - t0), stdout: '', stderr: '', error: 'missing_gate_cmd' };
    }

    totalDurationMs += Number(res.durationMs || 0);

    const evidencePayload = {
      story_id: storyId || null,
      gate_id: gate.id ?? null,
      cmd_kind: kind,
      tier: gate.tier ?? GATE_KIND_COST[kind] ?? null,
      cmd: gate.cmd || null,
      passed: res.passed,
      exit_code: res.exitCode,
      duration_ms: res.durationMs,
      error: res.error || null,
      stdout_tail: res.stdout.slice(-2000),
      stderr_tail: res.stderr.slice(-2000),
      recorded_at: new Date(now()).toISOString(),
    };

    let evidenceFileId = null;
    if (uploader && !dryRun) {
      const up = await uploader({
        name: `ship-gate-${storyId || 'story'}-${kind}-${gate.id || i + 1}.json`,
        content: JSON.stringify(evidencePayload, null, 2),
        storyId,
        gateId: gate.id ?? null,
        payload: evidencePayload,
      });
      if (up && (up.file_id || up.id)) {
        evidenceFileId = Number(up.file_id || up.id);
        evidenceFileIds.push(evidenceFileId);
      }
    }

    let apiRecord = null;
    if (api && typeof api.recordGateResult === 'function' && gate.id && !dryRun) {
      apiRecord = await api.recordGateResult(gate.id, {
        passed: res.passed,
        evidence_file_id: evidenceFileId,
        error: res.passed ? null : (res.error || 'gate_failed'),
      });
    }

    const entry = {
      gate_id: gate.id ?? null,
      cmd_kind: kind,
      tier: gate.tier ?? GATE_KIND_COST[kind] ?? null,
      required,
      passed: res.passed,
      exit_code: res.exitCode,
      duration_ms: res.durationMs,
      error: res.error || null,
      stdout: res.stdout,
      stderr: res.stderr,
      evidence_file_id: evidenceFileId,
      evidence: evidencePayload,
      api_record: apiRecord,
    };
    results.push(entry);

    if (!res.passed && required && !failedGate) {
      failedGate = entry;
    }
  }

  return {
    storyId: storyId || null,
    passed: failedGate === null,
    results,
    skipped,
    failedGate,
    evidenceFileIds,
    totalDurationMs,
    concurrency,
  };
}

/**
 * Execute one story end-to-end inside an isolated git worktree:
 * worktree setup -> transition running -> pluggable executor -> transition gating -> cheapest-first gate chain -> optional merge enqueue.
 */
async function runStory({
  story,
  repoDir,
  workdir = null,
  baseRef = 'HEAD',
  gates = null,
  api = null,
  executor = null,
  execGate = null,
  gitExec = defaultGit,
  uploadEvidence = null,
  enqueueOnPass = false,
  prRef = null,
  projectId = null,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  if (!story || !story.id) throw new Error('story with id required');
  const wt = ensureStoryWorktree({
    repoDir,
    workdir,
    storyId: story.id,
    branch: story.branch || null,
    baseRef: story.base_ref || baseRef,
    gitExec,
  });
  if (wt.error) {
    return { ok: false, storyId: story.id, phase: 'worktree', error: wt.error, detail: wt.detail, worktree: wt };
  }

  if (api && typeof api.transitionStory === 'function' && !dryRun) {
    await api.transitionStory(story.id, 'running', {
      branch: wt.branch,
      base_sha: wt.baseSha || undefined,
      worktree_path: wt.worktreePath,
    });
  }

  let execResult;
  if (dryRun) {
    execResult = { ok: true, dryRun: true, output: '[dry-run]' };
  } else if (typeof executor === 'function') {
    const out = await executor({
      story,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseSha: wt.baseSha,
      repoDir: wt.repoDir,
    });
    execResult = out && typeof out === 'object' ? { ok: out.ok !== false, ...out } : { ok: Boolean(out) };
  } else if (typeof executor === 'string' && executor.trim()) {
    const sh = defaultShellExec(executor, {
      cwd: wt.worktreePath,
      env: {
        SHIP_STORY_ID: story.id,
        SHIP_BRANCH: wt.branch,
        SHIP_WORKTREE: wt.worktreePath,
        SHIP_BASE_SHA: wt.baseSha || '',
      },
    });
    execResult = { ok: sh.passed, ...sh };
  } else {
    execResult = { ok: false, error: 'no_executor_configured' };
  }

  if (!execResult.ok) {
    if (api && typeof api.transitionStory === 'function' && !dryRun) {
      await api.transitionStory(story.id, 'failed').catch(() => null);
    }
    return {
      ok: false,
      storyId: story.id,
      phase: 'execute',
      error: execResult.error || 'executor_failed',
      worktree: wt,
      execResult,
    };
  }

  if (api && typeof api.transitionStory === 'function' && !dryRun) {
    await api.transitionStory(story.id, 'gating');
  }

  let storyGates = Array.isArray(gates) ? gates : (Array.isArray(story.gates) ? story.gates : []);
  if (!storyGates.length && api && typeof api.listGates === 'function') {
    storyGates = await api.listGates(story.id);
  }

  const gateResult = await runGateChain({
    storyId: story.id,
    worktreePath: wt.worktreePath,
    gates: storyGates,
    api,
    execGate,
    uploadEvidence,
    dryRun,
    now,
  });

  const headRev = gitExec(['rev-parse', 'HEAD'], wt.worktreePath);
  const headSha = headRev.code === 0 ? headRev.out : null;

  if (!gateResult.passed) {
    return {
      ok: false,
      storyId: story.id,
      phase: 'gates',
      error: (gateResult.failedGate && gateResult.failedGate.error) || 'gate_failed',
      worktree: wt,
      headSha,
      execResult,
      gateResult,
    };
  }

  let mergeItem = null;
  if (enqueueOnPass && api && typeof api.enqueueMerge === 'function' && !dryRun) {
    const ref = prRef || execResult.prRef || `branch:${wt.branch}`;
    const enq = await api.enqueueMerge({
      project_id: projectId !== null ? Number(projectId) : Number(story.project_id || 0),
      story_id: story.id,
      pr_ref: ref,
    });
    mergeItem = enq && enq.item ? enq.item : enq;
  }

  return {
    ok: true,
    storyId: story.id,
    phase: 'completed',
    worktree: wt,
    headSha,
    execResult,
    gateResult,
    mergeItem,
  };
}

/** Collect conflicting file paths during an active git rebase conflict. */
function collectConflictFiles(worktreePath, gitExec = defaultGit) {
  const diff = gitExec(['diff', '--name-only', '--diff-filter=U'], worktreePath);
  const files = new Set();
  if (diff.code === 0 && diff.out) {
    for (const line of diff.out.split(/\r?\n/)) {
      const f = line.trim();
      if (f) files.add(f);
    }
  }
  if (!files.size) {
    const st = gitExec(['status', '--porcelain'], worktreePath);
    if (st.code === 0 && st.out) {
      for (const line of st.out.split(/\r?\n/)) {
        const code = line.slice(0, 2);
        if (['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD'].includes(code)) {
          const f = line.slice(3).trim();
          if (f) files.add(f);
        }
      }
    }
  }
  return [...files];
}

/**
 * Process one item from ship_merge_queue:
 * claim -> ensure worktree -> git rebase <baseRef> -> (abort cleanly on conflict + report files) ->
 * re-run gates -> fast-forward/merge onto baseRef -> mark merged in Crew.
 */
async function processMergeQueue({
  repoDir,
  workdir = null,
  baseRef = 'main',
  projectId = 0,
  worker = 'ship-worker',
  api = null,
  queueItem = null,
  storyBranch = null,
  gates = null,
  execGate = null,
  uploadEvidence = null,
  gitExec = defaultGit,
  fastForwardBase = true,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  if (!repoDir || typeof repoDir !== 'string') throw new Error('repoDir required');
  const resolvedRepo = path.resolve(repoDir);

  let item = queueItem;
  if (!item && api && typeof api.claimMerge === 'function') {
    const claimed = await api.claimMerge({ project_id: Number(projectId || 0), worker });
    if (!claimed || !claimed.item) {
      return { processed: false, reason: claimed && claimed.busy ? 'queue_busy' : 'empty_queue', active: claimed && claimed.active ? claimed.active : null };
    }
    item = claimed.item;
  }
  if (!item) return { processed: false, reason: 'empty_queue' };

  const storyId = item.story_id;
  const branch = storyBranch || item.branch || `ship/${storyId}`;
  if (!REF_RE.test(baseRef) || baseRef.includes('..')) throw new Error('invalid baseRef');

  const baseCheck = gitExec(['rev-parse', '--verify', baseRef], resolvedRepo);
  if (baseCheck.code !== 0) {
    return { processed: false, reason: 'base_ref_not_found', baseRef, detail: baseCheck.err };
  }

  const wt = ensureStoryWorktree({
    repoDir: resolvedRepo,
    workdir,
    storyId,
    branch,
    baseRef,
    gitExec,
  });
  if (wt.error) {
    return { processed: true, outcome: 'worktree_error', queueId: item.id, storyId, error: wt.error, detail: wt.detail };
  }

  if (dryRun) {
    return { processed: true, outcome: 'dry_run', queueId: item.id, storyId, branch: wt.branch, baseRef };
  }

  // Real git rebase onto baseRef inside the story worktree
  const rebase = gitExec(['rebase', baseRef], wt.worktreePath);
  if (rebase.code !== 0) {
    const conflictFiles = collectConflictFiles(wt.worktreePath, gitExec);
    const abort = gitExec(['rebase', '--abort'], wt.worktreePath);
    const errText = (rebase.err || rebase.out || 'rebase_conflict').slice(0, 1000);
    let apiRes = null;
    if (api && typeof api.finishMerge === 'function' && item.id) {
      apiRes = await api.finishMerge(item.id, {
        outcome: 'conflict',
        error: errText,
        conflict_files: conflictFiles,
      });
    }
    return {
      processed: true,
      outcome: 'conflict',
      queueId: item.id ?? null,
      storyId,
      branch: wt.branch,
      baseRef,
      conflictFiles,
      aborted: abort.code === 0,
      error: errText,
      replanTaskId: (apiRes && apiRes.replan_task_id) || null,
    };
  }

  const rev = gitExec(['rev-parse', 'HEAD'], wt.worktreePath);
  if (rev.code !== 0 || !rev.out) {
    return { processed: true, outcome: 'error', queueId: item.id ?? null, storyId, error: 'rev_parse_failed' };
  }
  const rebasedSha = rev.out;

  // Post-rebase gate re-verification
  let verifyGates = Array.isArray(gates) ? gates : [];
  if (!verifyGates.length && api && typeof api.listGates === 'function') {
    verifyGates = await api.listGates(storyId);
  }
  const gateResult = verifyGates.length
    ? await runGateChain({
      storyId,
      worktreePath: wt.worktreePath,
      gates: verifyGates,
      api: null, // gate outcome is recorded on merge queue below to avoid double-counting retries
      execGate,
      uploadEvidence,
      now,
    })
    : { storyId, passed: true, results: [], skipped: [], failedGate: null, evidenceFileIds: [], totalDurationMs: 0 };

  if (api && typeof api.recordRebaseAndGate === 'function' && item.id) {
    await api.recordRebaseAndGate(item.id, {
      rebased_sha: rebasedSha,
      gate_passed: gateResult.passed,
      error: gateResult.passed ? null : ((gateResult.failedGate && gateResult.failedGate.error) || 'post_rebase_gate_failed'),
    });
  }

  if (!gateResult.passed) {
    return {
      processed: true,
      outcome: 'gate_failed',
      queueId: item.id ?? null,
      storyId,
      branch: wt.branch,
      baseRef,
      rebasedSha,
      gateResult,
    };
  }

  // Fast-forward baseRef to rebasedSha in the main repository
  let mergedBase = false;
  if (fastForwardBase) {
    const curHead = gitExec(['symbolic-ref', '--short', 'HEAD'], resolvedRepo);
    if (curHead.code === 0 && curHead.out === baseRef) {
      const ff = gitExec(['merge', '--ff-only', rebasedSha], resolvedRepo);
      if (ff.code !== 0) {
        const errText = (ff.err || ff.out || 'ff_merge_failed').slice(0, 1000);
        if (api && typeof api.finishMerge === 'function' && item.id) {
          await api.finishMerge(item.id, { outcome: 'conflict', error: errText, conflict_files: [] });
        }
        return { processed: true, outcome: 'conflict', queueId: item.id ?? null, storyId, baseRef, rebasedSha, error: errText, aborted: true };
      }
      mergedBase = true;
    } else {
      const isAnc = gitExec(['merge-base', '--is-ancestor', baseRef, rebasedSha], resolvedRepo);
      if (isAnc.code !== 0) {
        const errText = 'base_ref_diverged_before_ff';
        if (api && typeof api.finishMerge === 'function' && item.id) {
          await api.finishMerge(item.id, { outcome: 'conflict', error: errText, conflict_files: [] });
        }
        return { processed: true, outcome: 'conflict', queueId: item.id ?? null, storyId, baseRef, rebasedSha, error: errText, aborted: true };
      }
      const upd = gitExec(['update-ref', `refs/heads/${baseRef}`, rebasedSha], resolvedRepo);
      if (upd.code !== 0) {
        return { processed: true, outcome: 'error', queueId: item.id ?? null, storyId, baseRef, rebasedSha, error: upd.err || 'update_ref_failed' };
      }
      mergedBase = true;
    }
  }

  let mergedItem = null;
  if (api && typeof api.finishMerge === 'function' && item.id) {
    const fin = await api.finishMerge(item.id, { outcome: 'merged', rebased_sha: rebasedSha });
    mergedItem = fin && fin.item ? fin.item : fin;
  }

  return {
    processed: true,
    outcome: 'merged',
    queueId: item.id ?? null,
    storyId,
    branch: wt.branch,
    baseRef,
    rebasedSha,
    mergedBase,
    gateResult,
    item: mergedItem,
  };
}

/**
 * Run one full SHIP autopilot cycle:
 * 1. Check autopilot safety boundaries (high risk class R2/R3 human gate, budget cap).
 * 2. Fetch runnable stories respecting DAG depends_on + disjoint predicted_files + concurrency cap.
 * 3. Execute runnable stories in isolated worktrees + run cheapest-first gates.
 * 4. Process queued merge items (rebase + re-verify + ff-merge).
 * 5. Advance ship_autopilot_runs state machine, pausing cleanly with pause_reason on boundary breach.
 */
async function runAutopilotCycle({
  repoDir,
  workdir = null,
  baseRef = 'main',
  specId = null,
  projectId = 0,
  run = null,
  stories = null,
  gatesByStory = {},
  maxParallel = DEFAULT_MAX_CONCURRENCY,
  api = null,
  executor = null,
  execGate = null,
  uploadEvidence = null,
  gitExec = defaultGit,
  enqueueOnPass = true,
  processQueue = true,
  stepCostUsd = 0,
  budgetRemainingUsd = null,
  dryRun = false,
  now = () => Date.now(),
} = {}) {
  const currentRun = run ? { ...run } : null;

  // Helper to pause/advance autopilot state consistently locally + remotely
  const advanceRun = async ({ gatePassed, costUsd = 0, note = null, forcePauseReason = null }) => {
    if (currentRun && api && typeof api.stepAutopilot === 'function' && currentRun.id && !dryRun) {
      const stepped = await api.stepAutopilot(currentRun.id, {
        step_cost_usd: Number(costUsd || 0),
        gate_passed: gatePassed,
        note: note ? String(note).slice(0, 500) : undefined,
      });
      return {
        run: (stepped && stepped.run) || currentRun,
        paused: Boolean(stepped && stepped.paused),
        pause_reason: (stepped && (stepped.reason || (stepped.run && stepped.run.pause_reason))) || forcePauseReason || null,
      };
    }
    if (!currentRun) {
      return { run: null, paused: Boolean(forcePauseReason), pause_reason: forcePauseReason };
    }
    const spent = Number(currentRun.budget_spent_usd || 0) + Number(costUsd || 0);
    if (forcePauseReason) {
      return {
        run: { ...currentRun, state: 'paused', budget_spent_usd: spent, pause_reason: forcePauseReason, paused_at: new Date(now()).toISOString(), last_step_note: note },
        paused: true,
        pause_reason: forcePauseReason,
      };
    }
    const ORDER = ['queued', 'planning', 'implementing', 'verifying', 'preview', 'completed'];
    const idx = ORDER.indexOf(currentRun.state || 'queued');
    const nextState = idx >= 0 && idx < ORDER.length - 1 ? ORDER[idx + 1] : 'completed';
    return {
      run: { ...currentRun, state: nextState, budget_spent_usd: spent, last_step_note: note || `Advanced to ${nextState}` },
      paused: false,
      pause_reason: null,
    };
  };

  // Boundary 1: Already paused / terminal autopilot run
  if (currentRun && currentRun.state === 'paused') {
    return { ok: false, paused: true, pause_reason: currentRun.pause_reason || 'manual_pause', run: currentRun, storyResults: [], mergeResults: [] };
  }
  if (currentRun && (currentRun.state === 'completed' || currentRun.state === 'cancelled')) {
    return { ok: true, paused: false, pause_reason: null, completed: currentRun.state === 'completed', run: currentRun, storyResults: [], mergeResults: [] };
  }

  // Boundary 2: High risk class (R2/R3) human gate before execution/preview when unapproved
  if (currentRun && HUMAN_GATE_RISKS.has(String(currentRun.risk_class || '').toUpperCase()) && !currentRun.approved_by) {
    const risk = String(currentRun.risk_class).toUpperCase();
    const pauseReason = risk === 'R3' ? 'human_gate_r3' : 'human_gate_r2';
    const adv = await advanceRun({
      gatePassed: true,
      costUsd: 0,
      note: `Paused for ${risk} human approval gate`,
      forcePauseReason: pauseReason,
    });
    return {
      ok: false,
      paused: true,
      pause_reason: adv.pause_reason || pauseReason,
      run: adv.run,
      storyResults: [],
      mergeResults: [],
    };
  }

  // Boundary 3: Budget cap hit
  const projectedSpent = currentRun ? Number(currentRun.budget_spent_usd || 0) + Number(stepCostUsd || 0) : Number(stepCostUsd || 0);
  const runCapHit = currentRun && currentRun.budget_cap_usd !== null && currentRun.budget_cap_usd !== undefined && projectedSpent > Number(currentRun.budget_cap_usd);
  const externalCapHit = budgetRemainingUsd !== null && budgetRemainingUsd !== undefined && (Number(budgetRemainingUsd) <= 0 || Number(stepCostUsd || 0) > Number(budgetRemainingUsd));
  if (runCapHit || externalCapHit) {
    const adv = await advanceRun({
      gatePassed: true,
      costUsd: Number(stepCostUsd || 0),
      note: 'Budget cap exceeded before executing cycle',
      forcePauseReason: 'budget_breach',
    });
    return {
      ok: false,
      paused: true,
      pause_reason: adv.pause_reason || 'budget_breach',
      run: adv.run,
      storyResults: [],
      mergeResults: [],
    };
  }

  // Plan runnable stories respecting DAG + disjoint files + concurrency cap
  let plan;
  if (Array.isArray(stories)) {
    plan = selectRunnableStoriesLocal(stories, { maxParallel });
  } else if (api && typeof api.planRunnable === 'function') {
    plan = await api.planRunnable({
      spec_id: specId || undefined,
      project_id: projectId !== null && projectId !== undefined ? Number(projectId) : undefined,
      max_parallel: Number(maxParallel) || DEFAULT_MAX_CONCURRENCY,
    });
  } else {
    plan = { runnable: [], skipped: [], active: [] };
  }

  const runnable = Array.isArray(plan.runnable) ? plan.runnable.slice(0, Number(maxParallel) || DEFAULT_MAX_CONCURRENCY) : [];
  const storyResults = [];

  for (const story of runnable) {
    const storyGates = Array.isArray(gatesByStory[story.id]) ? gatesByStory[story.id] : (Array.isArray(story.gates) ? story.gates : []);
    const res = await runStory({
      story,
      repoDir,
      workdir,
      baseRef,
      gates: storyGates,
      api,
      executor,
      execGate,
      uploadEvidence,
      gitExec,
      enqueueOnPass,
      projectId,
      dryRun,
      now,
    });
    storyResults.push(res);
  }

  const anyFailed = storyResults.some((r) => !r.ok);
  const failedStory = storyResults.find((r) => !r.ok) || null;
  if (anyFailed) {
    const adv = await advanceRun({
      gatePassed: false,
      costUsd: Number(stepCostUsd || 0),
      note: `Story ${failedStory.storyId} failed during ${failedStory.phase}: ${failedStory.error || 'failed'}`,
      forcePauseReason: failedStory.phase === 'gates' ? 'gate_failed' : 'story_failed',
    });
    return {
      ok: false,
      paused: adv.paused || true,
      pause_reason: adv.pause_reason || (failedStory.phase === 'gates' ? 'gate_failed' : 'story_failed'),
      run: adv.run,
      runnableCount: runnable.length,
      skipped: plan.skipped || [],
      storyResults,
      mergeResults: [],
    };
  }

  // Process merge queue if enabled
  const mergeResults = [];
  if (processQueue && api && typeof api.claimMerge === 'function') {
    const maxDrains = Math.max(1, runnable.length || 1);
    for (let i = 0; i < maxDrains; i++) {
      const m = await processMergeQueue({
        repoDir,
        workdir,
        baseRef,
        projectId,
        api,
        execGate,
        uploadEvidence,
        gitExec,
        dryRun,
        now,
      });
      if (!m.processed) break;
      mergeResults.push(m);
      if (m.outcome === 'conflict' || m.outcome === 'gate_failed') break;
    }
  }

  const mergeProblem = mergeResults.find((m) => m.outcome === 'conflict' || m.outcome === 'gate_failed') || null;
  if (mergeProblem) {
    const adv = await advanceRun({
      gatePassed: false,
      costUsd: Number(stepCostUsd || 0),
      note: `Merge queue ${mergeProblem.outcome} for ${mergeProblem.storyId}`,
      forcePauseReason: mergeProblem.outcome === 'conflict' ? 'merge_conflict' : 'gate_failed',
    });
    return {
      ok: false,
      paused: adv.paused || true,
      pause_reason: adv.pause_reason || (mergeProblem.outcome === 'conflict' ? 'merge_conflict' : 'gate_failed'),
      run: adv.run,
      runnableCount: runnable.length,
      skipped: plan.skipped || [],
      storyResults,
      mergeResults,
    };
  }

  const adv = await advanceRun({
    gatePassed: true,
    costUsd: Number(stepCostUsd || 0),
    note: `Cycle completed: ${storyResults.length} stories, ${mergeResults.length} merges`,
  });

  return {
    ok: !adv.paused,
    paused: adv.paused,
    pause_reason: adv.pause_reason,
    run: adv.run,
    runnableCount: runnable.length,
    skipped: plan.skipped || [],
    storyResults,
    mergeResults,
  };
}

/**
 * Start a continuous SHIP autopilot daemon loop with graceful stop handle.
 */
function startShipDaemon({
  intervalMs = 5000,
  maxCycles = Infinity,
  stopOnPause = true,
  cycleFn = null,
  onCycle = () => {},
  onError = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  ...cycleOpts
} = {}) {
  let stopped = false;
  let stopTimer = null;
  const stats = { cycles: 0, errors: 0, lastResult: null, stopReason: null };

  const stop = (reason = 'stopped') => {
    if (stopped) return;
    stopped = true;
    stats.stopReason = reason;
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  const runLoop = async () => {
    while (!stopped && stats.cycles < maxCycles) {
      stats.cycles++;
      try {
        const res = cycleFn ? await cycleFn(cycleOpts, stats.cycles) : await runAutopilotCycle(cycleOpts);
        stats.lastResult = res;
        onCycle(res, stats);
        if (stopOnPause && res && res.paused) {
          stop(res.pause_reason || 'paused');
          break;
        }
        if (res && res.run && (res.run.state === 'completed' || res.run.state === 'cancelled')) {
          stop(res.run.state);
          break;
        }
      } catch (err) {
        stats.errors++;
        onError(err, stats);
      }
      if (stopped || stats.cycles >= maxCycles) break;
      await sleep(Math.max(10, Number(intervalMs) || 5000));
    }
    if (!stats.stopReason) stats.stopReason = stats.cycles >= maxCycles ? 'max_cycles' : 'stopped';
    return stats;
  };

  const promise = runLoop();
  return { stop, promise, stats };
}

module.exports = {
  STORY_ID_RE,
  REF_RE,
  DEFAULT_RAM_MB_PER_GATE,
  DEFAULT_RESERVE_MB,
  DEFAULT_MAX_CONCURRENCY,
  GATE_KIND_ORDER,
  GATE_KIND_COST,
  HUMAN_GATE_RISKS,
  defaultGit,
  worktreePlan,
  ensureStoryWorktree,
  cleanupStoryWorktree,
  ramConstrainedConcurrency,
  sortGatesCheapestFirst,
  selectRunnableStoriesLocal,
  createShipApi,
  runGateChain,
  runStory,
  processMergeQueue,
  runAutopilotCycle,
  startShipDaemon,
};
