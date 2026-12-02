'use strict';
/* Multi-IDE Live Conversation Mirroring (crew-cli):
 * - Local secret scrubbing before any text leaves the machine.
 * - Normalization of hook JSON payloads from Antigravity, Claude Code, Codex CLI,
 *   Cursor, Windsurf (Devin Desktop), Grok CLI, and generic clients.
 * - Multi-repo project matching with an unbreakable privacy wall: any folder or active
 *   git repository that does not match a Crew project stays closed (zero bytes sent).
 * - Deduplicated turn posting to POST /api/session/turn (never throws or blocks). */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const projectMatch = require('./project-match.cjs');
const e2eSend = require('./e2e-send.cjs');

const MAX_TURN_TEXT = 32000;
const MAX_HASHES = 30;
const REPLY_TAIL_BYTES = 128 * 1024;
const PATH_TAIL_BYTES = 64 * 1024;

/* --- Local secret scrubber --- */
const SECRET_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bpolar_(?:oat|pat|sec)_[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g, '[REDACTED]'],
  [/\bsk_(?:live|test)_[A-Za-z0-9_-]{12,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9_]{12,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[REDACTED]'],
  [/\bgl(?:pat|dt|rt|cbt)-[A-Za-z0-9_=-]{12,}/g, '[REDACTED]'],
  [/\bwhsec_[A-Za-z0-9_+/=-]{10,}/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bxai-[A-Za-z0-9_-]{12,}/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\bmc_[A-Za-z0-9_-]{20,}/g, '[REDACTED]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1[REDACTED]'],
  [/\b(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)(["']?\s*[:=]\s*["']?)([^\s"'`,;}\])]{4,})(["']?)/gi, '$1$2[REDACTED]$4'],
];

function scrubSecrets(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  for (const [re, rep] of SECRET_RULES) out = out.replace(re, rep);
  return out;
}

/* --- Tail file reader (bounded memory, safe on large transcripts) --- */
function readTail(filePath, maxBytes = REPLY_TAIL_BYTES) {
  if (typeof filePath !== 'string' || !filePath) return '';
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return '';
    const size = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - size);
    const buf = Buffer.allocUnsafe(size);
    const read = fs.readSync(fd, buf, 0, size, offset);
    let text = buf.subarray(0, read).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function extractTextContent(val) {
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) {
    const parts = [];
    for (const p of val) {
      if (typeof p === 'string' && p.trim()) parts.push(p.trim());
      else if (p && typeof p === 'object' && !p.thought) {
        const t = typeof p.text === 'string' ? p.text : typeof p.content === 'string' ? p.content : '';
        if (t.trim()) parts.push(t.trim());
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function replyFromTranscriptRow(row) {
  if (!row || typeof row !== 'object') return '';
  const type = String(row.type || row.stepType || row.kind || '').toUpperCase();
  const role = String(row.role || '').toLowerCase();
  if (type === 'PLANNER_RESPONSE' || type === 'ASSISTANT' || type === 'ASSISTANT_MESSAGE' || role === 'assistant' || role === 'model') {
    const direct = extractTextContent(row.content);
    if (direct) return direct;
    const text = extractTextContent(row.text || row.response || row.output);
    if (text) return text;
    if (row.message && typeof row.message === 'object') {
      const m = extractTextContent(row.message.content || row.message.text);
      if (m) return m;
    }
  }
  if (row.plannerResponse && typeof row.plannerResponse === 'object') {
    const pr = row.plannerResponse;
    const t = extractTextContent(pr.modifiedResponse || pr.response || pr.content || pr.text);
    if (t) return t;
  }
  if (row.message && typeof row.message === 'object' && (row.message.role === 'assistant' || row.message.role === 'model')) {
    const m = extractTextContent(row.message.content || row.message.text);
    if (m) return m;
  }
  return '';
}

function readAntigravityReply(transcriptPath, maxBytes = REPLY_TAIL_BYTES) {
  const tail = readTail(transcriptPath, maxBytes);
  if (!tail) return '';
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const text = replyFromTranscriptRow(row);
    if (text) return text;
  }
  return '';
}

/* --- Path extraction for multi-repo workspace matching --- */
const PATH_KEYS = ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'DirectoryPath', 'SearchPath', 'Cwd', 'cwd', 'workdir', 'repoDir', 'target_file', 'workspaceRoot'];
const CMD_KEYS = ['CommandLine', 'command', 'cmd'];
const ABS_PATH_RE = /(?:^|[\s"'`(=:])((?:\/(?:Users|home|var|tmp|opt|srv|mnt|Volumes|workspace|private\/var|private\/tmp)\/[^\s"'`<>|;,)\\]+)|(?:[A-Za-z]:\\[^\s"'`<>|;,)]+))/g;

function cleanCandidatePath(p) {
  if (typeof p !== 'string') return null;
  let s = p.trim().replace(/^["'`]+|["'`,;.)]+$/g, '');
  if (!s || s.length > 512) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null;
  if (!path.isAbsolute(s)) return null;
  return s;
}

function extractPathsFromCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd) return [];
  const out = [];
  let m;
  ABS_PATH_RE.lastIndex = 0;
  while ((m = ABS_PATH_RE.exec(cmd)) !== null) {
    const p = cleanCandidatePath(m[1]);
    if (p) out.push(p);
  }
  return out;
}

function extractPathsFromArgs(args) {
  let obj = args;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return extractPathsFromCommand(obj); }
  }
  if (!obj || typeof obj !== 'object') return [];
  const out = [];
  const push = (v) => { const p = cleanCandidatePath(v); if (p && !out.includes(p)) out.push(p); };
  for (const k of PATH_KEYS) {
    if (typeof obj[k] === 'string') push(obj[k]);
  }
  for (const k of ['paths', 'ImagePaths', 'files', 'workspacePaths', 'workspace_roots']) {
    if (Array.isArray(obj[k])) for (const v of obj[k]) push(v);
  }
  for (const k of CMD_KEYS) {
    if (typeof obj[k] === 'string') for (const p of extractPathsFromCommand(obj[k])) push(p);
  }
  return out;
}

function existingDirOf(p) {
  const clean = cleanCandidatePath(p);
  if (!clean) return null;
  try {
    const st = fs.statSync(clean);
    return st.isDirectory() ? clean : path.dirname(clean);
  } catch {
    const parent = path.dirname(clean);
    if (parent && parent !== clean) {
      try {
        if (fs.statSync(parent).isDirectory()) return parent;
      } catch { /* ignore */ }
    }
    return null;
  }
}

function dirCandidateOf(p) {
  const clean = cleanCandidatePath(p);
  if (!clean) return null;
  const ex = existingDirOf(clean);
  if (ex) return ex;
  // Synthetic path in tests or deleted leaf: strip obvious file extension leaf.
  return /\.[A-Za-z0-9]{1,8}$/.test(path.basename(clean)) ? path.dirname(clean) : clean;
}

function extractRecentPathsFromTranscript(transcriptPath, maxBytes = PATH_TAIL_BYTES) {
  const tail = readTail(transcriptPath, maxBytes);
  if (!tail) return [];
  const lines = tail.split('\n');
  const dirs = [];
  const addDir = (rawPath) => {
    const d = existingDirOf(rawPath);
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const rawPaths = [];
    if (row.toolCall && typeof row.toolCall === 'object') rawPaths.push(...extractPathsFromArgs(row.toolCall.args || row.toolCall.input));
    if (row.tool_call && typeof row.tool_call === 'object') rawPaths.push(...extractPathsFromArgs(row.tool_call.args || row.tool_call.input));
    if (row.args && typeof row.args === 'object') rawPaths.push(...extractPathsFromArgs(row.args));
    if (row.tool_input && typeof row.tool_input === 'object') rawPaths.push(...extractPathsFromArgs(row.tool_input));
    if (row.input && typeof row.input === 'object') rawPaths.push(...extractPathsFromArgs(row.input));
    rawPaths.push(...extractPathsFromArgs(row));
    for (const p of rawPaths) addDir(p);
  }
  return dirs;
}

/* --- Event normalization across all supported clients --- */
const CURSOR_EVENT_MAP = {
  sessionstart: 'SessionStart',
  sessionend: 'SessionEnd',
  beforesubmitprompt: 'UserPromptSubmit',
  userpromptsubmit: 'UserPromptSubmit',
  afterfileedit: 'PostToolUse',
  aftershellexecution: 'PostToolUse',
  aftermcpexecution: 'PostToolUse',
  posttooluse: 'PostToolUse',
  stop: 'Stop',
  subagentstart: 'SubagentStart',
  subagentstop: 'SubagentStop',
};

const GROK_EVENT_MAP = {
  session_start: 'SessionStart',
  session_end: 'SessionEnd',
  user_prompt_submit: 'UserPromptSubmit',
  post_tool_use: 'PostToolUse',
  pre_tool_use: 'PreToolUse',
  stop: 'Stop',
  stop_failure: 'StopFailure',
  subagent_start: 'SubagentStart',
  subagent_stop: 'SubagentStop',
  permission_request: 'PermissionRequest',
};

function normalizeEventName(client, raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (client === 'cursor') return CURSOR_EVENT_MAP[s.toLowerCase()] || s;
  if (client === 'grok') return GROK_EVENT_MAP[s.toLowerCase()] || s;
  return CURSOR_EVENT_MAP[s.toLowerCase()] || GROK_EVENT_MAP[s.toLowerCase()] || s;
}

function normalizeHookEvent(client, input) {
  const raw = input && typeof input === 'object' ? input : {};
  const c = String(client || 'claude').toLowerCase();

  if (c === 'antigravity') {
    const rawEvent = String(raw.hookEventName || raw.hook_event_name || '');
    const event = normalizeEventName(c, rawEvent);
    const sid = String(raw.conversationId || raw.session_id || raw.sessionId || '');
    const cwd = typeof raw.cwd === 'string' ? raw.cwd : '';
    const toolCall = raw.toolCall && typeof raw.toolCall === 'object' ? raw.toolCall : {};
    const toolPaths = extractPathsFromArgs(toolCall.args || raw.tool_input || {});
    const workspacePaths = (Array.isArray(raw.workspacePaths) ? raw.workspacePaths : []).map(cleanCandidatePath).filter(Boolean);
    const paths = [...new Set([...toolPaths, ...workspacePaths])];
    const prompt = typeof raw.lastUserInput === 'string' ? raw.lastUserInput : (typeof raw.prompt === 'string' ? raw.prompt : '');
    const transcriptPath = typeof raw.transcriptPath === 'string' ? raw.transcriptPath : (typeof raw.transcript_path === 'string' ? raw.transcript_path : '');
    let reply = typeof raw.lastAssistantMessage === 'string' && raw.lastAssistantMessage
      ? raw.lastAssistantMessage
      : (typeof raw.last_assistant_message === 'string' && raw.last_assistant_message ? raw.last_assistant_message : (typeof raw.response === 'string' ? raw.response : ''));
    if (!reply && event === 'Stop' && transcriptPath) reply = readAntigravityReply(transcriptPath);
    const toolName = String(toolCall.name || raw.tool_name || raw.toolName || '');
    const model = String(raw.modelName || raw.model || '');
    return { event, rawEvent, sid, cwd, paths, toolPaths, workspacePaths, prompt, reply, toolName, model, transcriptPath };
  }

  if (c === 'cursor') {
    const rawEvent = String(raw.hook_event_name || raw.hookEventName || raw.event || '');
    const event = normalizeEventName(c, rawEvent);
    const sid = String(raw.conversation_id || raw.session_id || raw.generation_id || '');
    const workspacePaths = (Array.isArray(raw.workspace_roots) ? raw.workspace_roots : (Array.isArray(raw.workspacePaths) ? raw.workspacePaths : [])).map(cleanCandidatePath).filter(Boolean);
    const cwd = typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : (workspacePaths[0] || '');
    const toolPaths = extractPathsFromArgs({ ...raw, ...(raw.tool_input && typeof raw.tool_input === 'object' ? raw.tool_input : {}) });
    const paths = [...new Set([...toolPaths, ...workspacePaths])];
    const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
    const transcriptPath = typeof raw.transcript_path === 'string' ? raw.transcript_path : (typeof raw.transcriptPath === 'string' ? raw.transcriptPath : '');
    let reply = typeof raw.response === 'string' && raw.response
      ? raw.response
      : (typeof raw.last_assistant_message === 'string' && raw.last_assistant_message ? raw.last_assistant_message : (typeof raw.lastAssistantMessage === 'string' ? raw.lastAssistantMessage : ''));
    if (!reply && event === 'Stop' && transcriptPath) reply = readAntigravityReply(transcriptPath) || e2eSend.lastReply({ transcript_path: transcriptPath });
    const toolName = String(raw.tool_name || raw.toolName || (rawEvent === 'afterFileEdit' ? 'Edit' : rawEvent === 'afterShellExecution' ? 'Shell' : ''));
    const model = String(raw.model || raw.model_name || raw.modelName || '');
    return { event, rawEvent, sid, cwd, paths, toolPaths, workspacePaths, prompt, reply, toolName, model, transcriptPath };
  }

  // Claude Code, Codex CLI, Windsurf / Devin Desktop, Grok CLI, and other Claude-compatible hooks.
  const rawEvent = String(raw.hook_event_name || raw.hookEventName || '');
  const event = normalizeEventName(c, rawEvent);
  const sid = String(raw.session_id || raw.sessionId || raw.conversation_id || raw.conversationId || '');
  const cwd = typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : (typeof raw.workspaceRoot === 'string' ? raw.workspaceRoot : '');
  const toolInput = raw.tool_input && typeof raw.tool_input === 'object' ? raw.tool_input : (raw.toolInput && typeof raw.toolInput === 'object' ? raw.toolInput : {});
  const toolPaths = extractPathsFromArgs(toolInput);
  const workspacePaths = (Array.isArray(raw.workspacePaths) ? raw.workspacePaths : (Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [])).map(cleanCandidatePath).filter(Boolean);
  const paths = [...new Set([...toolPaths, ...workspacePaths])];
  const prompt = typeof raw.prompt === 'string' ? raw.prompt : (typeof raw.user_prompt === 'string' ? raw.user_prompt : '');
  const transcriptPath = typeof raw.transcript_path === 'string' ? raw.transcript_path : (typeof raw.transcriptPath === 'string' ? raw.transcriptPath : '');
  let reply = typeof raw.last_assistant_message === 'string' && raw.last_assistant_message
    ? raw.last_assistant_message
    : (typeof raw.lastAssistantMessage === 'string' && raw.lastAssistantMessage ? raw.lastAssistantMessage : (typeof raw.response === 'string' ? raw.response : ''));
  if (!reply && event === 'Stop' && transcriptPath) reply = e2eSend.lastReply({ transcript_path: transcriptPath });
  const toolName = String(raw.tool_name || raw.toolName || '');
  const model = String(raw.model || raw.modelName || raw.model_name || '');
  return { event, rawEvent, sid, cwd, paths, toolPaths, workspacePaths, prompt, reply, toolName, model, transcriptPath };
}

/* --- Multi-repo project matching with unbreakable privacy wall --- */
function clearMatched(s) {
  if (!s || typeof s !== 'object') return;
  delete s.matched_project;
  delete s.matched_lane;
  delete s.place;
}

function classifyDir(dir, { env, projects, git, home }) {
  if (!dir) return { state: 'skip' };
  const gi = projectMatch.gitInfo(dir, { git });
  const m = projectMatch.match({ cwd: dir, env, index: projects, git, home });
  if (!m.closed && m.project) return { state: 'match', project: m.project, lane: m.lane || null, by: m.by };
  if (gi.repo) return { state: 'non_crew_repo' };
  return { state: 'skip' };
}

async function resolvePlace({ home, url, agent, env = {}, git, now = Date.now(), unmatched = 'off', client = 'claude', norm = null }, s) {
  const n = norm || {};
  const useMultiRepo = client === 'antigravity' || client === 'cursor';
  if (!useMultiRepo) {
    return projectMatch.place({ home, url, agent, env, git, now, unmatched }, s, n.cwd);
  }
  const index = await projectMatch.loadIndex({ home, url, agent, now, fetch: false });
  if (!index) {
    clearMatched(s);
    if (unmatched === 'general') return { project: projectMatch.UNMATCHED_GENERAL, lane: null, closed: false };
    return { project: null, lane: null, closed: true };
  }
  const projects = index.projects || [];
  const known = new Set(projects.map((p) => p.slug));
  const opts = { env, projects, git, home };

  const accept = (hit) => {
    s.matched_project = hit.project;
    s.matched_lane = hit.lane || null;
    return { project: hit.project, lane: hit.lane || null, closed: false };
  };
  const rejectNonCrew = () => {
    clearMatched(s);
    return { project: null, lane: null, closed: true };
  };

  // 1. Direct cwd match (or immediate reject if cwd is a non-Crew git repo).
  if (n.cwd) {
    const r = classifyDir(n.cwd, opts);
    if (r.state === 'match') return accept(r);
    if (r.state === 'non_crew_repo') return rejectNonCrew();
  }

  // 2. Active tool call paths (Path, Cwd, absolute paths inside CommandLine).
  for (const p of Array.isArray(n.toolPaths) ? n.toolPaths : []) {
    const dir = dirCandidateOf(p);
    if (!dir) continue;
    const r = classifyDir(dir, opts);
    if (r.state === 'match') return accept(r);
    if (r.state === 'non_crew_repo') return rejectNonCrew();
  }

  // 3. Recent edited/read file paths in the tail of transcriptPath (existing dirs on disk, most recent first).
  if (n.transcriptPath) {
    for (const dir of extractRecentPathsFromTranscript(n.transcriptPath, PATH_TAIL_BYTES)) {
      const r = classifyDir(dir, opts);
      if (r.state === 'match') return accept(r);
      if (r.state === 'non_crew_repo') return rejectNonCrew();
    }
  }

  // 4. workspacePaths entries.
  for (const p of Array.isArray(n.workspacePaths) ? n.workspacePaths : []) {
    const dir = dirCandidateOf(p);
    if (!dir) continue;
    const r = classifyDir(dir, opts);
    if (r.state === 'match') return accept(r);
    if (r.state === 'non_crew_repo') return rejectNonCrew();
  }

  // 5. Remembered session match (only if still in Crew's project index and no non-Crew git repo was active).
  if (s && typeof s.matched_project === 'string' && known.has(s.matched_project)) {
    return { project: s.matched_project, lane: s.matched_lane || null, closed: false };
  }

  if (unmatched === 'general') return { project: projectMatch.UNMATCHED_GENERAL, lane: null, closed: false };
  return { project: null, lane: null, closed: true };
}

/* --- Deduplicated turn sender --- */
function hashTurn(role, text) {
  return crypto.createHash('sha256').update(`${role}\n${text}`).digest('hex');
}

async function sendTurn(api, s, payload = {}) {
  try {
    if (typeof api !== 'function' || !s || typeof s !== 'object') return { sent: false, reason: 'invalid' };
    const role = payload.role === 'assistant' ? 'assistant' : 'user';
    const rawText = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!rawText) return { sent: false, reason: 'empty' };
    let scrubbed = scrubSecrets(rawText);
    if (scrubbed.length > MAX_TURN_TEXT) scrubbed = scrubbed.slice(0, MAX_TURN_TEXT - 1) + '…';
    const contentHash = hashTurn(role, scrubbed);
    if (!Array.isArray(s.sent_hashes)) s.sent_hashes = [];
    if (s.sent_hashes.includes(contentHash)) return { sent: false, reason: 'duplicate', hash: contentHash };

    const body = {
      session_key: String(payload.session_key || ''),
      client: String(payload.client || 'claude'),
      role,
      text: scrubbed,
      post_to_chat: payload.post_to_chat !== false,
    };
    if (payload.project) body.project = String(payload.project);
    if (payload.lane) body.lane = String(payload.lane);
    if (payload.machine) body.machine = String(payload.machine);
    if (payload.model) body.model = String(payload.model);
    if (payload.state) body.state = String(payload.state);

    const r = await api('POST', '/api/session/turn', body);
    if (!r || r.status < 200 || r.status >= 300) {
      return { sent: false, reason: r ? `http_${r.status}` : 'network', hash: contentHash };
    }
    s.sent_hashes.push(contentHash);
    if (s.sent_hashes.length > MAX_HASHES) s.sent_hashes = s.sent_hashes.slice(-MAX_HASHES);
    return { sent: true, hash: contentHash };
  } catch {
    return { sent: false, reason: 'error' };
  }
}

module.exports = {
  MAX_TURN_TEXT,
  MAX_HASHES,
  REPLY_TAIL_BYTES,
  PATH_TAIL_BYTES,
  scrubSecrets,
  readTail,
  readAntigravityReply,
  extractPathsFromArgs,
  extractRecentPathsFromTranscript,
  normalizeHookEvent,
  resolvePlace,
  hashTurn,
  sendTurn,
};
