# mevvcrew (`crew`)

Local-first CLI, MCP bridge & privacy daemon for controlling 17+ AI coding agents from web, iOS, and Apple Watch — zero cloud microVMs.

Zero runtime npm dependencies. Node.js `>= 22`. MIT licensed.

---

## 60-Second Quickstart

### 1. Install & pair this computer

```bash
npm install -g mevvcrew
crew init
```

Or run without a global install:

```bash
npx mevvcrew init
```

*(Published on npm at [npmjs.com/package/mevvcrew](https://www.npmjs.com/package/mevvcrew); you can also install from your signed installer link on [crew.mevvsoft.com/connect](https://crew.mevvsoft.com/connect).)*

`crew init` (alias for `crew connect`) detects installed AI CLIs/IDEs, runs OAuth Device Flow (or instant `--pair <code>` from your Crew board), stores tokens in your OS keychain, and wires MCP/hook integrations.

### 2. Link a repository folder

Unlinked directories are invisible to Crew by default. Explicitly link any repo you want to control remotely:

```bash
cd /path/to/your-repo
crew project link my-project
```

Verify the Folder Privacy Wall for any directory:

```bash
crew mirror check .
```

### 3. Start the daemon & receive your first approval / Decision Card

```bash
crew permission-bridge enable all
crew daemon start
```

When an agent inside a linked project requests a sensitive command, file edit, or MCP action, Crew routes a permission / Decision Card to your web board, iOS app, or Apple Watch. You can also wait on any decision card from scripts or hooks:

```bash
crew approval wait <approval-id> --timeout 600
# Prints decision JSON to stdout. Exit codes: 0 approved, 2 rejected, 3 timeout.
```

---

## Architecture & Privacy Guarantees

`mevvcrew` runs entirely on your machine. Your agents execute locally against your own repos, tools, and credentials — no cloud containers or remote code sandboxes.

- **Folder Privacy Wall (0 bytes from unlinked folders):** Every hook, permission bridge, and session mirror evaluates `lib/folder-gate.cjs` and `lib/project-match.cjs` locally against a cached project index. Directories that do not match a linked Crew project emit **0 bytes** — no path, no git remote, no tool name, no prompt, and no HTTP call.
- **Local Secret Redaction:** Before any mirrored text leaves your device, `lib/conversation-mirror.cjs` scrubs PEM private keys, API keys (`sk-*`, `ghp_*`, `glpat-*`, `AIza*`, `AKIA*`, `xai-*`, `xox*`, `whsec_*`, `polar_oat_*`, `mc_*`), `Bearer` tokens, and inline `password`/`secret`/`api_key` values.
- **No Unapproved Source Code Uploads:** Permission prompts transmit minimal tool metadata by default. Session mirroring only activates on explicitly linked projects and supports optional client-side end-to-end encryption (`crew e2e on`, X25519 + AES-256-GCM).
- **OS Keychain Only:** Auth tokens stay in macOS Keychain, Linux Secret Service (`secret-tool`), or Windows Credential Manager — never written to `device.json` or passed in process `argv`.

### Exact Local Files & Endpoints Inspected

| Surface | Path / Endpoint | Purpose |
|---|---|---|
| Local state & cache | `~/.mevvcrew/device.json`, `~/.mevvcrew/projects*.json`, `~/.mevvcrew/workspaces.json` | Connected board metadata, cached project slugs/repo keys, linked workspace map (never tokens) |
| Daemon runtime | `~/.mevvcrew/daemon.pid`, `~/.mevvcrew/daemon.log`, `~/Library/LaunchAgents/com.mevvsoft.crew.daemon.plist` | Persistent sub-second remote control daemon |
| OS Keychain | Service `mevvcrew` | Per-agent bearer tokens and optional E2E device keys |
| CLI/IDE configs | Each agent's documented MCP / hooks config (backed up as `*.mevvcrew-backup` before edits) | Wires `crew mcp-bridge`, `crew mcp-headers`, or native permission hooks |
| Outbound API | `https://crew.mevvsoft.com` (or custom `--server URL`) | `/api/device/*`, `/mcp`, `/api/approvals/*`, `/api/session/*`, `/api/e2e/*`, `/tunnels/*` |

See [SECURITY.md](./SECURITY.md) for the full threat model and vulnerability disclosure policy.

---

## Supported 17+ AI Coding CLIs & IDEs

Declarative registry in `lib/cli-registry.cjs`, `adapters/`, and `lib/permission-clients.cjs`:

| # | Agent / IDE | Binary | Protocol / Transport | Permission Bridge / Hook |
|---|---|---|---|---|
| 1 | **Claude Code** | `claude` | `claude-stream` + HTTP MCP (`headersHelper`) | Native `PermissionRequest` hook (`~/.claude/settings.json`) |
| 2 | **Antigravity** | `agy` | ACP (`agy acp`) + stdio `mcp-bridge` | `PreToolUse` hook (`~/.gemini/config/hooks.json`) & ACP |
| 3 | **OpenAI Codex CLI** | `codex` | `codex-jsonl` + HTTP MCP (`http_headers_helper`) | Native `PermissionRequest` hook (`~/.codex/config.toml`) |
| 4 | **Gemini CLI** | `gemini` | ACP (`gemini --acp`) + HTTP MCP | `BeforeTool` hook (`~/.gemini/settings.json`) & ACP |
| 5 | **Cursor** | `cursor-agent` / `agent` | ACP (`agent acp`) + stdio `mcp-bridge` | `beforeShellExecution` / `beforeMCPExecution` (`~/.cursor/hooks.json`) & ACP |
| 6 | **Devin CLI** | `devin` | `generic-cli` + stdio `mcp-bridge` | `PreToolUse` hook (`~/.config/devin/config.json`) |
| 7 | **Windsurf (Cascade)** | `windsurf` | `generic-cli` + stdio `mcp-bridge` | `pre_run_command` / `pre_write_code` (`~/.codeium/windsurf/hooks.json`) |
| 8 | **Zed** | `zed` | `acp-bridge` + stdio `mcp-bridge` | Agent server wiring (`~/.config/zed/settings.json`) |
| 9 | **Kimi Code** | `kimi` | ACP (`kimi acp`) + HTTP MCP | `PreToolUse` hook (`~/.kimi/config.json`) & ACP |
| 10 | **Z.ai (GLM)** | `zai` / `glm` | `generic-cli` | `PreToolUse` hook (`~/.zai/hooks.json`) |
| 11 | **Crush** | `crush` | `generic-cli` + stdio `mcp-bridge` | `PreToolUse` hook (`~/.config/crush/crush.json`) |
| 12 | **Aider** | `aider` | `generic-cli` | Pre-exec approval gate (`gateBeforeExec`) |
| 13 | **OpenCode** | `opencode` | `generic-cli` / ACP + stdio `mcp-bridge` | Native plugin (`~/.config/opencode/plugins/mevvcrew.js`) |
| 14 | **Qwen Code** | `qwen` | `generic-cli` / ACP + stdio `mcp-bridge` | Native `PermissionRequest` hook (`~/.qwen/settings.json`) |
| 15 | **Grok Build** | `grok` | ACP (`grok agent stdio`) + stdio `mcp-bridge` | Safe `ask` policy + `PreToolUse` hook (`~/.grok/`) & ACP |
| 16 | **GitHub Copilot CLI** | `copilot` | `generic-cli` / ACP + stdio `mcp-bridge` | `PreToolUse` hook (`~/.copilot/hooks.json`) & ACP |
| 17 | **Goose** | `goose` | `generic-cli` / ACP + stdio `mcp-bridge` | `PreToolUse` hook (`~/.config/goose/hooks.json`) & ACP |

Additional adapters & launch targets included: **VS Code (Copilot)**, **Cline CLI**, **Kilo Code**, **Kiro CLI**, **OpenHands CLI**, **Mistral Vibe**, **n8n**, and custom `adapters.json` / `generic` MCP clients.

---

## Key Commands

```bash
# Setup & diagnostics
crew init [--server URL] [--tools claude,codex,...] [--pair CODE]   # Pair device & wire CLIs/IDEs (alias: crew connect)
crew doctor                                                          # Check connection status, adapter probes & permission audit
crew status                                                          # Show connected boards, agents, and daemon state
crew disconnect                                                      # Cleanly undo all config edits & remove keychain tokens

# Permissions, guard & decision cards
crew guard [--hold 90]                                               # PreToolUse hook: evaluate policy & hold risky tool calls for approval
crew approval wait <id> [--timeout 600]                              # Sub-second long-poll for a Decision Card (exit 0/2/3)
crew permission-bridge enable [all|<client>]                         # Wire universal permission bridge across installed CLIs/IDEs
crew permission audit                                                # Verify every connected CLI asks instead of auto-approving

# Remote daemon & project privacy wall
crew daemon start | stop | status | install | uninstall              # Persistent sub-second long-poll remote control daemon
crew project link <slug> [folder]                                    # Link a folder to a Crew project (.crew/project)
crew project unlink [folder]                                         # Remove folder link (re-closes privacy wall)
crew mirror check [folder]                                           # Inspect which project (if any) a folder resolves to

# MCP, E2E, browser & preview tunnels
crew mcp-bridge <agent>                                              # Local stdio <-> HTTP MCP bridge (keychain-backed)
crew browser-mcp install [all|<client>]                              # Crew-gated browser automation MCP server
crew e2e on | pair | rotate | status | off                           # End-to-end encryption keys & viewer pairing
crew tunnel open --project <slug> --port 3000                        # Loopback-only (127.0.0.1) preview tunnel
```

Run `crew --help` for the complete command reference (`launch`, `continue`, `history`, `accounts`, `usage`, `order`, `skill`, `connector`, `codemap`, `qa`, `ship`, and task commands).

---

## Contributing

1. Fork the repository and create a feature branch.
2. Keep runtime dependencies at **zero** (Node.js `>= 22` built-ins only).
3. Run the test suite:
   ```bash
   npm test
   ```
4. Never commit tokens, credentials, or personal paths — verify with `npm pack --dry-run`.
5. Open a pull request with tests covering your changes.

## License

[MIT](./LICENSE) © 2026 Mevvsoft / Mev E-Ticaret Limited Şirketi.
