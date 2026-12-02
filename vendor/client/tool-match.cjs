'use strict';
/* Tool call rules (CORE-08, CORE-11), shared by the server (lib/tool-gate.js) and `crew guard` (bin/crew).
 * Node built-ins only: this file ships inside the CLI package.
 *
 * A rule is "Name" or "Name(arg)". Name is the tool name as the agent's CLI reports it (Bash, Write,
 * mcp__<server>__<tool>); arg is matched against the call's main value (Bash: the command, Write/Edit/Read: the
 * file path, WebFetch: the url, any other tool: its input as JSON). "*" matches any text, case is ignored.
 *
 * decide() order: Crew's own tools are never held (a wait on them would deadlock the agent) -> a Pano "deny" rule
 * -> a Pano "allow" rule (an admin's explicit exemption) -> a Pano "approve" rule -> the built-in outward rule
 * (CORE-11: an MCP tool whose name says it posts, sends, publishes, uploads, deploys or pays, and a few shell
 * commands that push or publish) while the Pano keeps it on -> allow. */

const MODES = ['approve', 'deny', 'allow'];
const PATTERN_RE = /^[A-Za-z0-9_*.:-]{1,120}(?:\([^()\n]{1,200}\))?$/;
const CREW_TOOL_RE = /^mcp__(?:crew|mevvcrew)(?:[_-][A-Za-z0-9-]+)?__/i;
const OUTWARD_VERBS = ['post', 'publish', 'upload', 'send', 'tweet', 'reply', 'comment', 'deploy', 'email', 'mail',
  'invite', 'share', 'release', 'submit', 'pay', 'payment', 'charge', 'transfer', 'push', 'merge', 'broadcast'];
const SHELL_OUTWARD = [
  { name: 'git push', re: /(?:^|[\s;&|(])git\s+(?:-[^\s]+\s+)*push\b/ },
  { name: 'package publish', re: /(?:^|[\s;&|(])(?:npm|pnpm|yarn|cargo|gem)\s+publish\b/ },
  { name: 'twine upload', re: /(?:^|[\s;&|(])twine\s+upload\b/ },
  { name: 'docker push', re: /(?:^|[\s;&|(])docker\s+push\b/ },
  { name: 'pr or release', re: /(?:^|[\s;&|(])(?:gh|glab)\s+(?:pr|mr|release)\s+(?:create|merge)\b/ },
];

const globRe = (g) => new RegExp('^' + String(g).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'is');

function mainValue(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  if (tool === 'Bash' && typeof i.command === 'string') return i.command;
  if (typeof i.file_path === 'string') return i.file_path;
  if (tool === 'WebFetch' && typeof i.url === 'string') return i.url;
  try { return JSON.stringify(i); } catch { return ''; }
}

function validPattern(p) { return typeof p === 'string' && PATTERN_RE.test(p); }

function matches(pattern, tool, input) {
  const m = /^([^()]+)(?:\((.*)\))?$/s.exec(pattern);
  if (!m || !globRe(m[1]).test(tool)) return false;
  return m[2] === undefined || globRe(m[2]).test(mainValue(tool, input));
}

// Words of an MCP tool's own name: mcp__x__create_post -> ['create', 'post']; sendMessage -> ['send', 'message'].
function toolWords(tool) {
  const last = String(tool).split('__').pop();
  return last.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** The built-in outward reason for a call, or null: "outward:<verb>" or "outward:<shell rule>". */
function outwardReason(tool, input) {
  if (/^mcp__/i.test(tool)) {
    const verb = toolWords(tool).find((w) => OUTWARD_VERBS.includes(w));
    return verb ? `outward:${verb}` : null;
  }
  if (tool === 'Bash') {
    const cmd = mainValue(tool, input);
    const hit = SHELL_OUTWARD.find((r) => r.re.test(cmd));
    return hit ? `outward:${hit.name}` : null;
  }
  return null;
}

/** decide({rules: [{pattern, mode}], outward_default}, tool, input) -> {mode: 'allow'|'deny'|'approve', rule, outward} */
function decide(policy, tool, input) {
  if (CREW_TOOL_RE.test(tool)) return { mode: 'allow', rule: null, outward: false };
  const rules = Array.isArray(policy && policy.rules) ? policy.rules : [];
  for (const mode of ['deny', 'allow', 'approve']) {
    const r = rules.find((x) => x.mode === mode && validPattern(x.pattern) && matches(x.pattern, tool, input));
    if (r) return { mode, rule: r.pattern, outward: !!outwardReason(tool, input) };
  }
  const why = !policy || policy.outward_default !== false ? outwardReason(tool, input) : null;
  if (why) return { mode: 'approve', rule: why, outward: true };
  return { mode: 'allow', rule: null, outward: false };
}

module.exports = { MODES, PATTERN_RE, OUTWARD_VERBS, SHELL_OUTWARD, validPattern, matches, mainValue, toolWords, outwardReason, decide };
