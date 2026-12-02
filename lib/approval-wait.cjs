'use strict';
/* Sub-second approval wait command: `crew approval wait <id> [--timeout 600]`.
 * Uses structured.waitForApproval (GET /api/approvals/<id>/wait?wait=25) with configured Crew credentials.
 * Prints JSON `{ id, status, chosen_option, option_id, decision_note, decided_by }` to stdout and exits:
 *   0 = approved, 2 = rejected (or other non-approved decision), 3 = timed out while still pending. */
const os = require('node:os');
const stateLib = require('./state.cjs');
const { normalizeUrl, request, DEFAULT_URL } = require('./http.cjs');
const structured = require('./structured.cjs');

const PULSE = 'pulse';
const APPROVAL_USAGE = `usage: crew approval wait <id> [--timeout 600] [--pano ID] [--server URL] [--agent NAME]
       crew approval request --title t (--body b | --body-file f|-) [--attach file]...
       crew approval status [--ids 1,2] [--refs a,b] [--since iso] [--mine]
       crew approval files <id> | crew approval attach <file>...
Exit codes (wait): 0 approved, 2 rejected, 3 timeout.`;

async function resolveCredentials(ctx) {
  const opts = (ctx && ctx.opts) || {};
  const env = (ctx && ctx.env) || process.env;
  const home = (ctx && ctx.home) || os.homedir();
  const pano = opts.pano || env.CREW_PANO || null;
  const st = stateLib.selectPano(home, pano);
  const baseUrl = normalizeUrl(opts.server || opts.url || env.CREW_URL || (st && st.url) || DEFAULT_URL);
  let token = env.CREW_TOKEN || env.MEVVCREW_TOKEN || null;
  const agentName = opts.agent || env.CREW_AGENT || (((st && st.agents) || []).find((a) => a.tool !== PULSE) || {}).name || null;
  if (!token && agentName && ctx && ctx.keychain) {
    token = await ctx.keychain.get(agentName).catch(() => null);
  }
  return { baseUrl, token, agentName };
}

function formatResult(id, res) {
  const a = (res && res.approval && typeof res.approval === 'object') ? res.approval : {};
  const meta = (a.meta && typeof a.meta === 'object') ? a.meta : {};
  const chosenOption = a.chosen_option !== undefined ? a.chosen_option : (meta.chosen_option !== undefined ? meta.chosen_option : null);
  const chosenId = chosenOption && typeof chosenOption === 'object' ? (chosenOption.id || null) : (typeof chosenOption === 'string' ? chosenOption : null);
  const optionId = a.option_id || chosenId || (res && res.optionId) || meta.option_id || null;
  const status = res && res.timedOut
    ? 'pending'
    : (a.status || (res && res.decision === 'allow' ? 'approved' : res && res.decision === 'deny' ? 'rejected' : 'unknown'));
  return {
    id: Number(a.id || id),
    status,
    chosen_option: chosenOption,
    option_id: optionId ? String(optionId) : null,
    decision_note: a.decision_note !== undefined ? a.decision_note : null,
    decided_by: a.decided_by !== undefined ? a.decided_by : null,
  };
}

/** waitApproval({ id, timeoutS, waitS, pollMs, api, sleep, now }) -> { exitCode, payload, raw }. */
async function waitApproval({
  id,
  timeoutS = 600,
  waitS = 25,
  pollMs = 1500,
  api,
  sleep,
  now,
} = {}) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) {
    throw new Error('approval id must be a positive integer');
  }
  const res = await structured.waitForApproval(api, numId, {
    timeoutS,
    waitS,
    pollMs,
    ...(sleep ? { sleep } : {}),
    ...(now ? { now } : {}),
  });
  const payload = formatResult(numId, res);
  if (res.timedOut) return { exitCode: 3, payload, raw: res };
  if (payload.status === 'approved') return { exitCode: 0, payload, raw: res };
  return { exitCode: 2, payload, raw: res };
}

async function approvalWaitCommand(ctx, sub, idArg, deps = {}) {
  const opts = (ctx && ctx.opts) || {};
  const out = (ctx && ctx.out) || ((s) => process.stdout.write(s + '\n'));
  const err = (ctx && ctx.err) || ((s) => process.stderr.write(s + '\n'));

  if (!sub || sub === 'help' || opts.help) {
    out(APPROVAL_USAGE);
    return 0;
  }
  if (sub !== 'wait') {
    err(APPROVAL_USAGE);
    return 2;
  }
  const numId = Number(idArg);
  if (!idArg || !Number.isInteger(numId) || numId <= 0) {
    err('crew approval wait: <id> must be a positive integer\n' + APPROVAL_USAGE);
    return 2;
  }
  const rawTimeout = opts.timeout !== undefined ? Number(opts.timeout) : 600;
  if (!Number.isFinite(rawTimeout) || rawTimeout <= 0) {
    err('crew approval wait: --timeout must be a positive number');
    return 2;
  }

  let api = deps.api || null;
  if (!api) {
    const creds = await resolveCredentials(ctx);
    if (!creds.token) {
      const msg = (ctx && typeof ctx.m === 'function')
        ? ctx.m('no_token', { name: creds.agentName || 'agent' })
        : `No Crew token found for ${creds.agentName || 'agent'}. Run crew connect or set CREW_TOKEN.`;
      err(msg);
      return 1;
    }
    const reqFn = deps.request || request;
    api = async (method, urlPath, json, extra = {}) => {
      try {
        return await reqFn(creds.baseUrl, method, urlPath, {
          json,
          token: creds.token,
          timeoutMs: extra.timeoutMs || 35000,
        });
      } catch {
        return null;
      }
    };
  }

  const { exitCode, payload } = await waitApproval({
    id: numId,
    timeoutS: rawTimeout,
    waitS: deps.waitS || 25,
    pollMs: deps.pollMs || 1500,
    api,
    sleep: deps.sleep,
    now: deps.now,
  });
  out(JSON.stringify(payload));
  return exitCode;
}

module.exports = {
  APPROVAL_USAGE,
  resolveCredentials,
  formatResult,
  waitApproval,
  approvalWaitCommand,
};
