# Security & Privacy Policy

`mevvcrew` is designed to be auditable from top to bottom: zero runtime npm dependencies, Node.js `>= 22` built-ins only, and strict local-first privacy boundaries.

## Local-First Privacy Architecture

### 1. Folder Privacy Wall (0 Bytes Sent from Unlinked Directories)

Every hook, permission bridge, and conversation mirror passes through a local project gate before any network call is allowed:

- **Implementation:** `lib/folder-gate.cjs`, `lib/project-match.cjs`, `lib/session.cjs`, `lib/conversation-mirror.cjs`.
- **How matching works:** The CLI matches the current working directory strictly on your machine against a cached project index (`~/.mevvcrew/projects/*.json`) in this order:
  1. Explicit `CREW_PROJECT` env var (only if present in the cached index).
  2. Git repository remote host/path key (worktree-aware via `git rev-parse --git-common-dir`).
  3. An explicit `.crew/project` file created by `crew project link <slug>`.
  4. Exact repository/folder slug match against the cached index.
- **Unlinked directories send 0 bytes:** If a folder or git repository does not match a linked Crew project (for example, an employer or private repository on the same machine), hooks exit immediately with **zero HTTP requests** — no folder path, no git remote URL, no repo name, no tool name, and no prompt text leaves the machine.
- **Permission questions never fall back:** Tool permission prompts only route to Crew when the active directory matches a linked project; unlinked folders always prompt locally in your terminal/IDE.

### 2. Local Secret Scrubbing Before Upload

Before any mirrored conversation text, summary, or hand-off note leaves the machine (`lib/conversation-mirror.cjs`, `lib/handoff.cjs`, `lib/codemap.cjs`), a local redaction pass strips common secret formats:

- PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----`)
- API keys & tokens (`sk-*`, `sk-proj-*`, `sk-ant-*`, `sk_live_*`, `sk_test_*`, `ghp_*`, `gho_*`, `github_pat_*`, `glpat-*`, `polar_oat_*`, `AIza*`, `AKIA*`, `xai-*`, `xox*`, `whsec_*`, `mc_*`)
- `Authorization: Bearer <token>` headers
- Inline key-value assignments matching `password`, `passwd`, `secret`, `api_key`, `access_token`, and `auth_token`

### 3. OS Keychain & Token Isolation

- Agent and device tokens (`mc_*`) are stored exclusively in the operating system keychain (`lib/keychain.cjs`):
  - **macOS:** Keychain (`security`)
  - **Linux:** Secret Service (`secret-tool`)
  - **Windows:** Credential Manager (`CredWrite`/`CredRead`)
- Tokens are passed over stdin pipes — never in CLI arguments (`argv`), never in config files, and never printed to a terminal (`crew mcp-headers` and `crew mcp-token` refuse interactive TTYs).
- `lib/state.cjs` enforces a defense-in-depth `TOKENISH` check that refuses to write any token-shaped string into `~/.mevvcrew/device.json`.

### 4. Optional End-to-End Encryption

- `crew e2e on` enables client-side E2E encryption (`lib/e2e.cjs`, `lib/e2e-send.cjs`) using Node.js native `crypto`: X25519 key agreement, HKDF-SHA256, AES-256-GCM session envelopes, and Ed25519-signed viewer grants verified by 6-digit safety codes.
- Private E2E keys remain in the OS keychain; the server never receives plaintext or private keys.

### 5. Supply-Chain & Local Network Boundaries

- **Zero runtime dependencies:** Only Node.js standard library modules are loaded at runtime.
- **Loopback-only preview tunnels (`lib/tunnel.cjs`):** Proxies strictly to `127.0.0.1:<localPort>` and strips sensitive headers (`authorization`, `cookie`, `x-tunnel-token`).
- **Signed skill packs (`lib/skill-keys.cjs`, `lib/minisign.cjs`):** Verified locally against pinned Minisign public keys before installation.
- **Checksum-verified updates (`lib/update.cjs`):** SHA-256 verified prior to extracting or activating a runtime update.
- **Signed & notarized macOS pulse helper (`macos/mevvCrew.app`):** Apple Developer ID signed and notarized so macOS Login Items displays verified publisher identity (`tools/macos-helper/SIGNED`).

## Reporting a Vulnerability

If you discover a security vulnerability or privacy bypass in `mevvcrew`:

- **Email:** `iletisim@mevvsoft.com`
- **Please include:** affected version (`crew --version`), OS and Node.js version, minimal reproduction steps, and expected vs. actual impact.
- **Do not** open a public GitHub issue for undisclosed security vulnerabilities.

We aim to acknowledge reports within **48 hours** and coordinate a fix and disclosure timeline with the reporter.
