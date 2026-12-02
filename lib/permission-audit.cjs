'use strict';
/* crew permission audit: for each connected
 * client, whether its tool permission question can reach Crew, from what is on this computer. Only files are read.
 *   crew     the question goes to Crew: its hook, plugin or ACP choice is on and the client's own mode asks;
 *   auto     the client approves by itself, so Crew's card never fires (the reason says which setting);
 *   local    it asks, but only in its own terminal or window (Crew's permission is off, or an editor has no way in);
 *   unknown  not looked into.
 * Measured 23.11.2026 by reading each installed client's code for ~/.claude/settings*.json: Grok Build 1.0.92 loads
 * their defaultMode and allow rules (lib/grok-policy.cjs is the fix); cursor-agent 2026.11.22 reads them for hooks and
 * plugins only; agy 1.5.15, OpenCode 1.19.3, Zed, VS Code's Copilot Chat, Devin Desktop and the Antigravity app do not.
 * The other auto-approve sources are each client's own documented setting. Reasons are codes (the server words them in
 * 11 languages); a fix is one crew command, or null when none exists. Never a path, a rule or a value leaves. */
const fs = require('node:fs');
const path = require('node:path');
const jsonText = require('./json-text.cjs');

const MODES = ['crew', 'auto', 'local', 'unknown'];
const REASONS = ['crew_hook', 'crew_acp', 'crew_plugin', 'grok_policy', 'grok_claude', 'claude_launch_default', 'claude_default_profile', 'codex_trust', 'claude_auto', 'claude_bypass',
  'claude_accept_edits', 'claude_dont_ask', 'codex_never', 'opencode_allow', 'gemini_yolo', 'zed_always_allow',
  'vscode_auto_approve', 'cursor_mode', 'cursor_cli_acp', 'crew_hook_docs', 'opencode_tui', 'no_own_agent', 'perm_off', 'ide_own', 'ide_no_hook', 'ide_block_only', 'ide_every_call', 'not_looked'];

const readJson = (file) => { try { const t = fs.readFileSync(file, 'utf8'); const v = jsonText.valueAt(t, []); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const at = (o, keys) => keys.reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);
const has = (st, kind, client) => (st.writes || []).some((w) => w.kind === kind && (!client || w.client === client));

// Claude Code's own mode in the settings of the profile crew connect wired.
function claudeMode(dir) {
  const s = readJson(path.join(dir, 'settings.json')) || {};
  const local = readJson(path.join(dir, 'settings.local.json')) || {};
  return String(at(local, ['permissions', 'defaultMode']) || at(s, ['permissions', 'defaultMode']) || s.defaultMode || 'default');
}
const CLAUDE_MODE = { auto: 'claude_auto', bypassPermissions: 'claude_bypass', acceptEdits: 'claude_accept_edits', dontAsk: 'claude_dont_ask' };

function row(client, mode, reason, fix = null) { return { client, mode, reason, fix }; }

// The editors (Zed, VS Code, Devin Desktop, the Cursor editor): what their own settings decide.
const IDE = {
  zed: (ctx) => {
    const s = readJson(path.join(ctx.home, '.config', 'zed', 'settings.json')) || {};
    // Zed 1.29.3: approval only from agent.tool_permissions and the click in the tool card; no hook (zed.dev/docs/ai/tool-permissions).
    return at(s, ['agent', 'always_allow_tool_actions']) === true ? row('zed', 'auto', 'zed_always_allow') : row('zed', 'local', 'ide_no_hook');
  },
  vscode: (ctx) => {
    const dir = ctx.platform === 'darwin' ? path.join(ctx.home, 'Library', 'Application Support', 'Code', 'User') : path.join(ctx.home, '.config', 'Code', 'User');
    const s = readJson(path.join(dir, 'settings.json')) || {};
    // VS Code 1.147.0 / Copilot Chat 0.75.0: its preToolUse and permissionRequest hooks can decide, but they run before
    // every request (before its own rules and auto-approvals), so the phone would wait on calls VS Code passes by itself.
    return s['chat.tools.autoApprove'] === true || s['chat.tools.global.autoApprove'] === true ? row('vscode', 'auto', 'vscode_auto_approve') : row('vscode', 'local', 'ide_every_call');
  },
  // Devin Desktop (Windsurf): its PermissionRequest hook in ~/.config/devin/config.json (belgeye göre, not tested yet).
  windsurf: (ctx, st) => (has(st, 'perm-hook', 'windsurf') ? row('windsurf', 'crew', 'crew_hook_docs') : row('windsurf', 'local', 'perm_off', fixOf('windsurf'))),
};

// One-tap fixes (a device action on Cihazlar, `crew permission on --client <id>` on the computer).
const FIX_CLIENTS = ['claude', 'codex', 'antigravity', 'cursor', 'grok', 'gemini', 'kimi', 'opencode', 'windsurf'];
const fixOf = (client) => (FIX_CLIENTS.includes(client) ? 'perm_' + client : null);
const commandOf = (fix) => (fix && fix.startsWith('perm_') ? `crew permission on --client ${fix.slice(5)}` : null);

/** audit(ctx, st) -> [{client, mode, reason, fix}] for every connected client (not the pulse). fix: a one-tap code. */
function audit(ctx, st) {
  const out = [];
  const tools = [...new Set(((st && st.agents) || []).map((a) => a.tool).filter((t) => t && t !== 'pulse' && t !== 'generic'))];
  // OpenCode's plugin without an OpenCode agent asks Crew under another agent's name (the ADE-05 live tour, 23.11):
  // its row says so; `crew connect --add opencode` gives it its own (an approval on the web, so no one-tap fix).
  if (!tools.includes('opencode') && has(st || {}, 'opencode-plugin')) out.push(row('opencode', 'crew', 'no_own_agent'));
  for (const t of tools) {
    if (t === 'claude') {
      const rec = (st.writes || []).find((w) => w.kind === 'claude-mcp' && !w.binding);
      const dir = rec && rec.dir ? rec.dir : path.join(ctx.home, '.claude');
      const mode = claudeMode(dir);
      const hook = has(st, 'perm-hook', 'claude');
      const isDefault = path.resolve(dir) === path.resolve(path.join(ctx.home, '.claude'));
      // crew launch and "Bu bilgisayarda aç" start in permission mode default (lib/launch.cjs, lib/headless.cjs).
      if (hook) out.push(row(t, 'crew', CLAUDE_MODE[mode] ? 'claude_launch_default' : 'crew_hook'));
      else if (isDefault) out.push(row(t, 'local', 'claude_default_profile'));
      else out.push(row(t, 'local', 'perm_off', fixOf(t)));
    } else if (t === 'grok') {
      const policy = require('./grok-policy.cjs');
      const acp = has(st, 'acp-permission', 'grok');
      if (!policy.present(ctx)) out.push(row(t, 'auto', 'grok_claude', fixOf(t)));
      else out.push(acp ? row(t, 'crew', 'grok_policy') : row(t, 'local', 'perm_off', fixOf(t)));
    } else if (t === 'codex') {
      const file = path.join(ctx.env.CODEX_HOME ? path.resolve(ctx.env.CODEX_HOME) : path.join(ctx.home, '.codex'), 'config.toml');
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch { /* none */ }
      if (/^\s*approval_policy\s*=\s*["']never["']/m.test(text)) out.push(row(t, 'auto', 'codex_never'));
      else if (!has(st, 'codex-permission')) out.push(row(t, 'local', 'perm_off', fixOf(t)));
      else {
        const rec = (st.writes || []).find((w) => w.kind === 'codex-permission');
        let trusted = true;
        try {
          const toml = require('./codex-toml.cjs');
          const tr = toml.trustOf({ hookFile: rec.file, configFile: file, ev: 'PermissionRequest' });
          trusted = !tr || tr.trust === 'trusted';
        } catch { /* unknown: counted as trusted */ }
        out.push(trusted ? row(t, 'crew', 'crew_hook') : row(t, 'local', 'codex_trust'));
      }
    } else if (t === 'opencode') {
      // OpenCode's base policy allows everything but .env reads (opencode.ai/docs/permissions) unless a rule asks.
      const cfg = ['opencode.json', 'opencode.jsonc'].map((f) => readJson(path.join(ctx.home, '.config', 'opencode', f))).find(Boolean) || {};
      const asks = JSON.stringify(cfg.permission || {}).includes('"ask"');
      if (!asks) out.push(row(t, 'auto', 'opencode_allow'));
      // The plugin reaches OpenCode's screen (TUI); headless `opencode run` refuses an ask by itself: 1.19.3's run
      // command prints "auto-rejecting" and replies reject unless --auto (ADE-05 tour 23.11, read in the binary).
      else out.push(has(st, 'opencode-plugin') ? row(t, 'crew', 'opencode_tui') : row(t, 'local', 'perm_off', fixOf(t)));
    } else if (t === 'gemini') {
      const s = readJson(path.join(ctx.home, '.gemini', 'settings.json')) || {};
      if (at(s, ['general', 'defaultApprovalMode']) === 'yolo' || at(s, ['tools', 'autoAccept']) === true) out.push(row(t, 'auto', 'gemini_yolo'));
      else out.push(has(st, 'acp-permission', t) ? row(t, 'crew', 'crew_acp') : row(t, 'local', 'perm_off', fixOf(t)));
    } else if (t === 'cursor') {
      const s = readJson(path.join(ctx.home, '.cursor', 'cli-config.json')) || {};
      const mode = s.approvalMode;
      if (mode && mode !== 'allowlist') out.push(row(t, 'unknown', 'cursor_mode'));
      // The CLI asks over ACP through crew launch; the editor's hooks.json can only block or open its own prompt.
      else out.push(has(st, 'acp-permission', t) ? row(t, 'crew', 'cursor_cli_acp') : row(t, 'local', 'perm_off', fixOf(t)));
    } else if (['antigravity', 'kimi'].includes(t)) {
      out.push(has(st, 'acp-permission', t) ? row(t, 'crew', 'crew_acp') : row(t, 'local', 'perm_off', fixOf(t)));
    } else if (IDE[t]) {
      out.push(IDE[t](ctx, st));
    } else {
      out.push(row(t, 'unknown', 'not_looked'));
    }
  }
  return out;
}

/** command(ctx) -> exit code: `crew permission audit`. */
function command(ctx) {
  const { m, out } = ctx;
  const st = require('./state.cjs').load(ctx.home);
  const rows = st && st.connected ? audit(ctx, st) : [];
  if (!rows.length) { out(m('audit_none')); return 0; }
  out(m('audit_head'));
  const name = (c) => require('./structured.cjs').CLIENTS[c] || c;
  for (const r of rows) {
    out(m('audit_line', { mark: r.mode === 'crew' ? '●' : r.mode === 'auto' ? '!' : '○', client: name(r.client), mode: m('audit_mode_' + r.mode), reason: m('audit_reason_' + r.reason) }));
    if (r.fix) out(m('audit_fix', { fix: commandOf(r.fix) }));
  }
  return rows.some((r) => r.mode === 'auto') ? 1 : 0;
}

/** forPulse(ctx, st) -> the rows as the device state carries them (codes only). */
function forPulse(ctx, st) {
  try { return audit(ctx, st).slice(0, 20).map((r) => ({ c: r.client, m: r.mode, r: r.reason, f: r.fix })); } catch { return []; }
}

module.exports = { MODES, REASONS, FIX_CLIENTS, fixOf, commandOf, audit, command, forPulse, claudeMode };
