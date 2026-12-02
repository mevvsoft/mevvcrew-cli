'use strict';
/* Grok Build's safe permission policy.
 * Grok Build 1.0.92 also loads ~/.claude/settings.json and settings.local.json: their defaultMode (e.g. auto)
 * and their allow rules. Then a Crew-started session never asks, so Crew's permission card never fires
 * (measured 23.11.2026: ln, rm and a Crew task_update ran without session/request_permission). No Grok setting turns that
 * off (measured: CLAUDE_CONFIG_DIR, GROK_CLAUDE_*_ENABLED, [ui] permission_mode, the GROK_CONFIG overlay, session
 * _meta autoMode). The lever that works: Grok merges every rule source and evaluates deny > ask > allow
 * (docs.x.ai, Grok's 22-permissions-and-safety.md), so an `ask` rule in Grok's own config.toml beats any Claude allow
 * rule and any mode. Measured 23.11.2026 over ACP: `ask = ["Bash", ...]` sent session/request_permission for `ln`, and
 * `MCPTool(mevvcrew__task_update)` for Crew's task_update, while task_get stayed silent.
 * crew connect and crew launch write this marked block into $GROK_HOME/config.toml: shell commands (deletes, git push,
 * network tools), web fetches and every Crew tool that changes something ask first. The person loosens it on purpose
 * with `crew permission off --client grok` (a marker keeps crew from writing it again); `on` brings it back. */
const fs = require('node:fs');
const path = require('node:path');
const files = require('./files.cjs');

const BLOCK = 'mevvcrew-permission';
// Crew's MCP tools that change something (lib/tools.js: every tool whose description does not say "Changes nothing"),
// without the ones that only read or wait (approval_status, chat_read, chat_wait, session_inbox, resume, tool_gate)
// or keep a session alive (heartbeat, ack). test/grok-policy.test.cjs keeps this list in step with lib/tools.js.
const CREW_WRITE_TOOLS = [
  'agent_reporting_set', 'agent_set_status', 'approval_file_begin', 'approval_file_chunk', 'approval_request',
  'budget_charge', 'budget_reconcile', 'budget_revenue', 'chat_dm', 'chat_post', 'codemap_upsert',
  'connection_access_token', 'connection_publish', 'connection_report_upload', 'connection_video_status',
  'connector_report', 'dev_link_add', 'eval_result', 'eval_run_finish', 'eval_run_start', 'event_draft',
  'factory_outcome_record', 'flow_run', 'hosted_agent_ask', 'hosted_agent_result', 'lease_acquire', 'lease_release',
  'mail_draft', 'memory_forget', 'memory_write', 'message_send', 'path_release', 'path_reserve', 'pipeline_report_run',
  'pipeline_toggle', 'pipeline_upsert', 'project_post',
  'qa_run_record', 'review_finding_add', 'review_finding_fix', 'roadmap_epic_create', 'roadmap_item_create',
  'roadmap_item_update', 'roadmap_shared_update', 'run_event', 'run_finish', 'run_start', 'session_steer',
  'ship_arch_item_upsert', 'ship_arch_version_approve', 'ship_arch_version_create', 'ship_autonomy_record',
  'ship_autopilot_resume', 'ship_autopilot_start', 'ship_autopilot_step', 'ship_budget_check', 'ship_budget_set',
  'ship_build_create', 'ship_cost_record', 'ship_criterion_upsert', 'ship_design_adopt', 'ship_design_propose',
  'ship_gate_add', 'ship_gate_record', 'ship_human_test_verdict', 'ship_merge_claim', 'ship_merge_enqueue',
  'ship_merge_finish', 'ship_merge_rebase_gate', 'ship_request_answer', 'ship_request_approve',
  'ship_request_decompose', 'ship_spec_create', 'ship_state_record', 'ship_story_transition', 'ship_story_upsert',
  'ship_task_context_link', 'ship_tunnel_create', 'ship_tunnel_revoke', 'skill_propose', 'skill_publish',
  'skill_report', 'task_claim', 'task_create', 'task_link', 'task_update', 'telemetry_baseline',
  'telemetry_measure', 'x_follow_suggest', 'x_post_create', 'x_reply_create', 'youtube_post_create',
  'youtube_uploaded',
];
const CREW_QUIET_TOOLS = ['ack', 'approval_status', 'chat_read', 'chat_wait', 'heartbeat', 'resume', 'session_inbox', 'tool_gate'];
// Every shell command (rm, git push, curl ...), every web fetch, every Crew write.
const ASK = ['Bash', 'WebFetch', ...CREW_WRITE_TOOLS.map((t) => `MCPTool(mevvcrew__${t})`)];

const grokHome = (ctx) => (ctx.env.GROK_HOME ? path.resolve(ctx.env.GROK_HOME) : path.join(ctx.home, '.grok'));
const fileOf = (ctx) => path.join(grokHome(ctx), 'config.toml');
const offFile = (ctx) => path.join(ctx.home, '.mevvcrew', 'grok-permission-off');
const tomlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function body() {
  return `# Written by crew (mevvCrew): Grok asks before these, whatever ~/.claude says (ask beats allow).
# To loosen it on purpose: crew permission off --client grok. No token is stored here.
[permission]
ask = [
${ASK.map((r) => `  ${tomlString(r)},`).join('\n')}
]`;
}

// A [permission] table (or permission.* keys) of the person's own, outside crew's block: a second table would break
// the file, so crew leaves it and prints the rules instead.
const ownTable = (text) => {
  const t = files.withoutBlock(text || '', BLOCK);
  return /^\s*\[\s*permission\s*\]/m.test(t) || /^\s*permission\s*\.\s*[A-Za-z_]+\s*=/m.test(t);
};

// The marker of `crew permission off --client grok` (the older file, or the shared ~/.mevvcrew/permission-off.json).
const isOff = (ctx) => fs.existsSync(offFile(ctx)) || (() => { try { return (JSON.parse(fs.readFileSync(path.join(ctx.home, '.mevvcrew', 'permission-off.json'), 'utf8')).clients || []).includes('grok'); } catch { return false; } })();
function setOffMarker(ctx, off) {
  const f = offFile(ctx);
  if (off) { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); files.writeText(f, 'crew permission off --client grok\n'); }
  else fs.rmSync(f, { force: true });
}
/** present(ctx) -> true when crew's block is in Grok's config.toml. */
const present = (ctx) => files.hasBlock(fileOf(ctx), BLOCK);

/** write(ctx, {force}) -> {record} | {kept: true} | {conflict: file, print} | {off: true}. force: also when marked off. */
function write(ctx, { force = false } = {}) {
  if (!force && isOff(ctx)) return { off: true };
  const file = fileOf(ctx);
  const text = files.readText(file);
  if (ownTable(text)) return { conflict: file, print: body() };
  if (text !== null && present(ctx) && text.includes(body())) {
    return { kept: true, record: { kind: 'block', file, name: BLOCK, comment: '#', created: false, adapter: 'grok' } };
  }
  return { record: { ...files.upsertBlock(file, BLOCK, body()), adapter: 'grok' } };
}
function remove(ctx) {
  return files.removeBlock({ kind: 'block', file: fileOf(ctx), name: BLOCK, comment: '#', created: false });
}

module.exports = { BLOCK, ASK, CREW_WRITE_TOOLS, CREW_QUIET_TOOLS, fileOf, offFile, body, ownTable, isOff, setOffMarker, present, write, remove };
