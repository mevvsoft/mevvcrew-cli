'use strict';
/* Where each agent CLI lets crew in when it would ask the person for a tool permission (roadmap ADE-05).
 * `crew permission on|off|status --client <id>` reads this table.
 *   how 'hook'   a native hook command that runs exactly when the CLI would show its permission prompt, and whose
 *                answer decides; written into the CLI's own settings file, byte for byte next to what is there
 *                (lib/json-text.cjs), with a backup (<file>.mevvcrew-backup) before every write.
 *   how 'plugin' OpenCode's plugin file (lib/agent-hooks.cjs).
 *   how 'acp'    the CLI runs as an ACP agent (Agent Client Protocol) and crew is its client: `crew launch <id>` then
 *                starts it with these args and answers session/request_permission (lib/acp.cjs).
 *   how 'none'   no hook, plugin or ACP mode in its documentation or source: said plainly, nothing is faked.
 * Every row names where its facts come from: doc (the official page) and, when read on a real package, measured.
 * A CLI whose hook fires before EVERY tool call (PreToolUse style, no "would ask" signal) is not wired with it: the
 * phone would wait on every read. Such a CLI uses ACP when it has it, else it is 'none' for this feature. */
const fs = require('node:fs');
const path = require('node:path');
const claude = require('../adapters/claude.cjs');

const groupOf = (command, timeout) => ({ matcher: '*', hooks: [{ type: 'command', command, timeout }] });

// doc: the official page or source file each row is read from (21.11.2026). acp: the arguments that start the CLI as
// an ACP agent (acpBin when the ACP agent is another binary of the same package).
const TABLE = {
  claude: {
    // PermissionRequest runs only when Claude Code would show a permission prompt (also in -p); stdout
    // hookSpecificOutput.decision {behavior allow|deny, message}; empty stdout = no decision, the prompt shows; timeout in
    // seconds. Settings hooks wait for the folder's trust dialog in an interactive session.
    how: 'hook', event: 'PermissionRequest', keys: ['hooks', 'PermissionRequest'], timeoutUnit: 's', next: 'permission_next_claude',
    doc: 'https://code.claude.com/docs/en/hooks#permissionrequest',
    // The connected Claude Code profile (the one crew connect wired), never a denied one.
    file(ctx, st) {
      const rec = ((st && st.writes) || []).find((w) => w.kind === 'claude-mcp' && !w.binding);
      const dir = ctx.opts['claude-config-dir'] ? claude.expand(ctx.home, ctx.opts['claude-config-dir']) : rec ? rec.dir : null;
      if (!dir) return { error: ctx.m('permission_no_profile', { client: 'Claude Code' }) };
      if (claude.denied(ctx, dir)) return { error: ctx.m('claude_denied', { dir }) };
      return { file: path.join(dir, 'settings.json') };
    },
  },
  qwen: {
    // Measured 21.11.2026 on Qwen Code 0.13.0 (cli.js of @qwen-code/qwen-code): firePermissionRequestHook runs only when
    // a confirmation would be shown (not in plain -p, where the auto-deny comes first) and only with hooks on
    // (hooksConfig.enabled or --experimental-hooks; on by default from 0.28); the output is Claude Code's
    // hookSpecificOutput.decision; the timeout is used as milliseconds (0.13.0 default 60000; 0.28 reads 1000 or more
    // as milliseconds). User-level hooks need no trust step (only project hooks ask).
    how: 'hook', event: 'PermissionRequest', keys: ['hooks', 'PermissionRequest'], timeoutUnit: 'ms',
    enable: { keys: ['hooksConfig', 'enabled'], value: true }, acp: ['--acp'],
    doc: 'https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md',
    measured: 'Qwen Code 0.13.0, 21.11.2026',
    file(ctx) { return { file: path.join(ctx.env.QWEN_HOME ? path.resolve(ctx.env.QWEN_HOME) : path.join(ctx.home, '.qwen'), 'settings.json') }; },
  },
  // Devin Desktop 3.14.30833 (formerly Windsurf; docs.devin.ai/desktop/cascade/hooks, read 23.11.2026): its bundled devin
  // agent runs Claude-style hooks; PermissionRequest fires "when a permission decision is needed" and takes Claude Code's
  // decision JSON (ClaudePermissionRequestDecision in the binary). The user file is ~/.config/devin/config.json
  // ("hooks"). Belgeye göre: the phone round trip is not tested yet.
  windsurf: {
    how: 'hook', event: 'PermissionRequest', keys: ['hooks', 'PermissionRequest'], timeoutUnit: 's',
    doc: 'https://docs.devin.ai/desktop/cascade/hooks',
    file(ctx) { return { file: path.join(ctx.home, '.config', 'devin', 'config.json') }; },
  },
  // Codex CLI 0.155.1 (measured 20.11.2026, lib/codex-toml.cjs): PermissionRequest in config.toml or hooks.json, trust
  // through [hooks.state]. Source: codex-rs/hooks of rust-v0.155.1.
  codex: { how: 'hook', special: 'codex', doc: 'https://github.com/openai/codex/tree/rust-v0.155.1/codex-rs/hooks' },
  opencode: { how: 'plugin', special: 'opencode', doc: 'https://opencode.ai/docs/plugins/', acp: ['acp'] },
  // Gemini CLI 0.70.0: BeforeTool runs before every call and cannot approve (only deny or force the prompt): ACP.
  gemini: { how: 'acp', acp: ['--acp'], doc: 'https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md' },
  // Kimi Code 2.7.2: PreToolUse can only deny; PermissionRequest is observation only: ACP.
  kimi: { how: 'acp', acp: ['acp'], doc: 'https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-acp.md' },
  // Mistral Vibe 3.1.4: pre_tool can only skip a call: ACP, through the package's vibe-acp binary.
  vibe: { how: 'acp', acp: [], acpBin: ['vibe-acp'], doc: 'https://github.com/mistralai/mistral-vibe/blob/main/docs/acp-setup.md' },
  // Antigravity CLI 1.5.12: PreToolUse can auto_approve but runs before every matched call (the phone would wait on
  // calls the CLI allows by itself); `agy acp` asks only when it would ask: ACP.
  antigravity: { how: 'acp', acp: ['acp'], doc: 'https://antigravity.google/docs/cli/acp' },
  // Cursor CLI: its hooks run before every matching action (and the CLI's coverage of them is not settled); `agent acp`
  // (cursor-agent) sends session/request_permission: ACP.
  cursor: { how: 'acp', acp: ['acp'], doc: 'https://cursor.com/docs/cli/acp' },
  // GitHub Copilot CLI 1.0.114: permissionRequest runs for every request before its rules (input not documented);
  // `copilot --acp` (public preview) asks the client: ACP.
  copilot: { how: 'acp', acp: ['--acp'], doc: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server' },
  // Goose 1.60.2: PreToolUse can only block; `goose acp` sends session/request_permission: ACP.
  goose: { how: 'acp', acp: ['acp'], doc: 'https://github.com/aaif-goose/goose/blob/main/documentation/docs/oi-kit/acp/index.md' },
  // Cline CLI 3.0.74: a plugin hook gets 3 s (too short for a phone); `cline --acp` routes edits and commands through
  // the client's permission UI: ACP.
  cline: { how: 'acp', acp: ['--acp'], doc: 'https://docs.cline.bot/usage/acp' },
  // Kilo Code CLI 7.8.32 (an OpenCode fork): its plugin's permission.ask is never called; `kilo acp` asks the client: ACP.
  kilo: { how: 'acp', acp: ['acp'], doc: 'https://kilo.ai/docs/code-with-ai/platforms/cli-reference' },
  // Kiro CLI 3.x: a PermissionRequest hook exists (kiro.dev/docs/hooks/types), but its file format and place for the
  // CLI are not on that page and Kiro is not on this computer to measure; `kiro-cli acp --agent-engine=v3` is documented.
  kiro: { how: 'acp', acp: ['acp', '--agent-engine=v3'], doc: 'https://kiro.dev/docs/cli/v3/acp-migration/' },
  // OpenHands CLI 1.16.0: `openhands acp` sends request_permission (accept, reject, always_proceed): ACP.
  openhands: { how: 'acp', acp: ['acp'], doc: 'https://docs.openhands.dev/openhands/usage/cli/ide/overview' },
  // Grok Build 1.0.92 (xAI's official CLI): PreToolUse can only deny (5 s default, docs.x.ai/build/features/hooks), so
  // ACP: `grok agent stdio` (docs.x.ai/build/cli/headless-scripting#acp). Measured 23.11.2026: initialize answers
  // protocol 1; the binary sends session/request_permission with allow_once/allow_always/reject_once/reject_always.
  // Signed in (23.11.2026), no request came for ln, rm or a Crew task_update: Grok also loads ~/.claude/settings.json
  // (defaultMode auto) and its allow rules, and no Grok setting turns that off (measured: CLAUDE_CONFIG_DIR,
  // GROK_CLAUDE_*_ENABLED, [ui] permission_mode, session _meta autoMode false). crew's ask rule in config.toml
  // (lib/grok-policy.cjs) does: with it the request came for `ln` and for Crew's task_update, and reached the phone.
  // --no-auto-update keeps a scripted run from updating itself (the same page). acpAuth: as that page's own client,
  // xai.api_key when XAI_API_KEY is set, else cached_token (the `grok login` session).
  grok: { how: 'acp', acp: ['--no-auto-update', 'agent', 'stdio'], acpAuth: [{ id: 'xai.api_key', env: 'XAI_API_KEY' }, { id: 'cached_token' }], doc: 'https://docs.x.ai/build/cli/headless-scripting#acp', measured: 'Grok Build 1.0.92, 23.11.2026' },
  // Crush 0.102: PreToolUse runs before every call; PermissionRequest only watches; no ACP mode.
  crush: { how: 'none', why: 'permission_why_crush', doc: 'https://github.com/charmbracelet/crush/blob/main/docs/hooks/README.md' },
  // Factory Droid 1.16.0: PreToolUse before every call, no PermissionRequest; its ACP output names no permission request.
  droid: { how: 'none', why: 'permission_why_every_call', doc: 'https://docs.factory.com/reference/hooks-reference' },
  // Amp: since 06.05.2026 it does not ask before tools; the old "delegate" rule is legacy.
  amp: { how: 'none', why: 'permission_why_amp', doc: 'https://ampcode.com/notes/permissions' },
  // Augment Auggie 1.2.2: hooks can only deny; script-policy is allow/deny with no fallback; ACP permission undocumented.
  auggie: { how: 'none', why: 'permission_why_block_only', doc: 'https://docs.augmentcode.com/cli/hooks' },
  // Amazon Q Developer CLI 1.19.7: no longer maintained (now Kiro CLI); preToolUse can only block.
  amazonq: { how: 'none', why: 'permission_why_amazonq', doc: 'https://github.com/aws/amazon-q-developer-cli/blob/main/docs/hooks.md' },
  // Continue CLI 1.5.47: the repository is read-only; its hook types are not wired to tool calls; no ACP.
  continue: { how: 'none', why: 'permission_why_continue', doc: 'https://github.com/continuedev/continue/blob/main/docs/cli/tool-permissions.mdx' },
  // iFlow CLI: shut down on 17.04.2026 (its README); its hook can only block.
  iflow: { how: 'none', why: 'permission_why_iflow', doc: 'https://github.com/iflow-ai/iflow-cli' },
  // Aider 0.86.2: confirmations are its own terminal prompts (--yes-always only); no hook, plugin or ACP mode.
  aider: { how: 'none', why: 'permission_why_aider', doc: 'https://aider.chat/docs/config/options.html' },
};

const ids = () => Object.keys(TABLE);
const get = (id) => TABLE[id] || null;

// The hook's timeout in the CLI's unit: the wait plus 30 s, so the CLI never kills crew before crew gives up.
const hookTimeout = (spec, waitS) => (spec.timeoutUnit === 'ms' ? (waitS + 30) * 1000 : waitS + 30);

module.exports = { TABLE, ids, get, groupOf, hookTimeout, fs };
