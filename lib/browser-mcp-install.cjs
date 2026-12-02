'use strict';
/* Installer & status reporter for Crew-Gated Browser MCP (`crew browser-mcp install|status`).
 * Supports: antigravity, claude, cursor, codex, windsurf, zed, crush (and `all`).
 * Safety guarantees:
 *   - `install all` ONLY updates clients whose config directory already exists (never litters dotfiles).
 *   - Preserves EVERY existing MCP server, comment (JSONC), and sibling TOML table untouched.
 *   - Idempotent: re-running produces identical config files with zero duplicate entries.
 *   - Creates `<file>.mevvcrew-browser-backup` once before modifying any existing config file. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const files = require('./files.cjs');
const jt = require('./json-text.cjs');
const { which } = require('./detect.cjs');
const browserMcp = require('./browser-mcp.cjs');

const SERVER_NAME = 'crew-browser';
const TOML_BLOCK_NAME = 'crew-browser';

const BROWSER_MCP_USAGE = `usage: crew browser-mcp [--project <slug>] [--timeout <sec>] [--cdp-url <url>] [--profile-dir <dir>] [--headless]
       crew browser-mcp install [all|antigravity|claude|cursor|codex|windsurf|zed|crush]
       crew browser-mcp status [--json]
       crew browser-mcp --help`;

const xdgConfig = (home, env) => (env && env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(home, '.config'));
const tomlString = (s) => JSON.stringify(String(s));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function resolveCrewBin({ home = os.homedir(), env = process.env, platform = process.platform, opts = {} } = {}) {
  if (opts && opts['crew-bin']) return String(opts['crew-bin']);
  const shim = path.join(home, '.mevvcrew', 'bin', platform === 'win32' ? 'crew.cmd' : 'crew');
  if (fs.existsSync(shim)) return shim;
  const found = which('crew', { env, platform });
  if (found) return found;
  return 'crew';
}

function backupOnce(file) {
  if (!fs.existsSync(file)) return null;
  const backup = `${file}.mevvcrew-browser-backup`;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  return backup;
}

const stdEntry = (crewBin) => ({ command: crewBin, args: ['browser-mcp'] });
const zedEntry = (crewBin) => ({ command: crewBin, args: ['browser-mcp'], env: {} });
const crushEntry = (crewBin) => ({ type: 'stdio', command: crewBin, args: ['browser-mcp'] });

function codexTomlBody(crewBin) {
  return [
    '# Written by crew browser-mcp install (mevvCrew). No token is stored here.',
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(crewBin)}`,
    'args = ["browser-mcp"]',
  ].join('\n');
}

function codexHasServer(text) {
  if (!text) return false;
  const re = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${escapeRe(SERVER_NAME)}|"${escapeRe(SERVER_NAME)}"|'${escapeRe(SERVER_NAME)}')\\s*\\]`, 'm');
  return re.test(text);
}

function codexHasHandWrittenServer(text) {
  if (!text) return false;
  return codexHasServer(files.withoutBlock(text, TOML_BLOCK_NAME));
}

function getClientSpecs({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const xdg = xdgConfig(home, env);
  const codexDir = env && env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex');
  const devinDir = platform === 'win32'
    ? path.join(env && env.APPDATA ? path.resolve(env.APPDATA) : path.join(home, 'AppData', 'Roaming'), 'devin')
    : path.join(home, '.config', 'devin');
  const zedDir = platform === 'win32'
    ? path.join(env && env.APPDATA ? path.resolve(env.APPDATA) : path.join(home, 'AppData', 'Roaming'), 'Zed')
    : path.join(xdg, 'zed');
  const crushDir = path.join(xdg, 'crush');

  return [
    {
      id: 'antigravity',
      label: 'Antigravity',
      format: 'json',
      pointer: ['mcpServers', SERVER_NAME],
      entry: stdEntry,
      targets: () => {
        const list = [{
          file: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
          dir: path.join(home, '.gemini', 'antigravity'),
          primary: true,
        }];
        const v2Dir = path.join(home, '.gemini', 'config');
        if (fs.existsSync(v2Dir)) {
          list.push({
            file: path.join(v2Dir, 'mcp_config.json'),
            dir: v2Dir,
            primary: false,
          });
        }
        return list;
      },
    },
    {
      id: 'claude',
      label: 'Claude Code',
      format: 'json',
      pointer: ['mcpServers', SERVER_NAME],
      entry: stdEntry,
      targets: () => {
        const list = [{
          file: path.join(home, '.claude.json'),
          dir: path.join(home, '.claude'),
          existsCheck: () => fs.existsSync(path.join(home, '.claude')) || fs.existsSync(path.join(home, '.claude.json')),
          primary: true,
        }];
        const personalDir = path.join(home, '.claude-personal');
        if (fs.existsSync(personalDir)) {
          list.push({
            file: path.join(personalDir, '.claude.json'),
            dir: personalDir,
            primary: false,
          });
        }
        return list;
      },
    },
    {
      id: 'cursor',
      label: 'Cursor',
      format: 'json',
      pointer: ['mcpServers', SERVER_NAME],
      entry: stdEntry,
      targets: () => [{
        file: path.join(home, '.cursor', 'mcp.json'),
        dir: path.join(home, '.cursor'),
        primary: true,
      }],
    },
    {
      id: 'codex',
      label: 'Codex',
      format: 'toml',
      targets: () => [{
        file: path.join(codexDir, 'config.toml'),
        dir: codexDir,
        primary: true,
      }],
    },
    {
      id: 'windsurf',
      label: 'Windsurf / Devin Desktop',
      format: 'json',
      pointer: ['mcpServers', SERVER_NAME],
      entry: stdEntry,
      targets: () => {
        const legacyDir = path.join(home, '.codeium', 'windsurf');
        if (fs.existsSync(devinDir) || !fs.existsSync(legacyDir)) {
          const list = [{ file: path.join(devinDir, 'mcp_config.json'), dir: devinDir, primary: true }];
          if (fs.existsSync(path.join(legacyDir, 'mcp_config.json'))) {
            list.push({ file: path.join(legacyDir, 'mcp_config.json'), dir: legacyDir, primary: false });
          }
          return list;
        }
        return [{ file: path.join(legacyDir, 'mcp_config.json'), dir: legacyDir, primary: true }];
      },
    },
    {
      id: 'zed',
      label: 'Zed',
      format: 'json',
      pointer: ['context_servers', SERVER_NAME],
      entry: zedEntry,
      targets: () => [{
        file: path.join(zedDir, 'settings.json'),
        dir: zedDir,
        primary: true,
      }],
    },
    {
      id: 'crush',
      label: 'Crush',
      format: 'json',
      pointer: ['mcp', SERVER_NAME],
      entry: crushEntry,
      targets: () => [{
        file: path.join(crushDir, 'crush.json'),
        dir: crushDir,
        primary: true,
      }],
    },
  ];
}

const CLIENT_IDS = ['antigravity', 'claude', 'cursor', 'codex', 'windsurf', 'zed', 'crush'];

function deepEqualJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function installJsonFile(file, pointer, entry) {
  const existingText = files.readText(file);
  if (existingText !== null && !jt.readable(existingText)) {
    return { ok: false, file, error: `${file} is not valid JSON/JSONC` };
  }
  const currentVal = existingText !== null ? jt.valueAt(existingText, pointer) : undefined;
  if (currentVal !== undefined && deepEqualJson(currentVal, entry)) {
    return { ok: true, file, unchanged: true, created: false };
  }

  let backup = null;
  if (existingText !== null) backup = backupOnce(file);

  let baseText = existingText;
  if (baseText !== null && currentVal !== undefined) {
    const removed = jt.removeMember(baseText, pointer, { prune: 0 });
    if (removed) baseText = removed.text;
  }

  const next = jt.setMissing(baseText, pointer, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  files.writeText(file, next.text);
  return { ok: true, file, unchanged: false, created: existingText === null, backup };
}

function installTomlFile(file, crewBin) {
  const existingText = files.readText(file);
  if (existingText !== null && codexHasHandWrittenServer(existingText)) {
    return { ok: true, file, unchanged: true, skippedReason: 'hand-written [mcp_servers.crew-browser] preserved' };
  }
  const body = codexTomlBody(crewBin);
  const m = files.markers(TOML_BLOCK_NAME);
  const expectedBlock = `${m.start}\n${body}\n${m.end}\n`;
  if (existingText !== null && existingText.includes(expectedBlock)) {
    return { ok: true, file, unchanged: true, created: false };
  }
  let backup = null;
  if (existingText !== null) backup = backupOnce(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rec = files.upsertBlock(file, TOML_BLOCK_NAME, body);
  return { ok: true, file, unchanged: false, created: rec.created, backup };
}

function inspectTargetRegistered(spec, file) {
  const text = files.readText(file);
  if (text === null) return { exists: false, registered: false, command: null };
  if (spec.format === 'toml') {
    const registered = codexHasServer(text);
    let command = null;
    if (registered) {
      const m = new RegExp(`\\[\\s*mcp_servers\\s*\\.\\s*(?:${escapeRe(SERVER_NAME)}|"${escapeRe(SERVER_NAME)}"|'${escapeRe(SERVER_NAME)}')\\s*\\][\\s\\S]*?^\\s*command\\s*=\\s*"([^"]+)"`, 'm').exec(text);
      if (m) command = m[1];
    }
    return { exists: true, registered, command };
  }
  const val = jt.valueAt(text, spec.pointer);
  const registered = Boolean(val && typeof val === 'object' && typeof val.command === 'string');
  return { exists: true, registered, command: registered ? val.command : null };
}

function installBrowserMcp({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  opts = {},
  target = 'all',
} = {}) {
  const requested = String(target || 'all').trim().toLowerCase();
  const isAll = requested === 'all' || requested === '';
  const specs = getClientSpecs({ home, env, platform });
  const selected = isAll ? specs : specs.filter((s) => s.id === requested);
  if (!selected.length) {
    return { ok: false, error: `Unknown client "${requested}". Supported: all, ${CLIENT_IDS.join(', ')}` };
  }

  const crewBin = resolveCrewBin({ home, env, platform, opts });
  const results = [];

  for (const spec of selected) {
    const targets = spec.targets();
    for (const t of targets) {
      const dirExists = typeof t.existsCheck === 'function' ? t.existsCheck() : fs.existsSync(t.dir);
      if (isAll && !dirExists) {
        results.push({ client: spec.id, label: spec.label, file: t.file, skipped: true, reason: 'config_dir_missing' });
        continue;
      }
      if (!isAll && !t.primary && !dirExists) continue;

      const res = spec.format === 'toml'
        ? installTomlFile(t.file, crewBin)
        : installJsonFile(t.file, spec.pointer, spec.entry(crewBin));
      results.push({ client: spec.id, label: spec.label, ...res });
    }
  }

  const ok = results.every((r) => r.skipped || r.ok);
  return { ok, crewBin, results };
}

function getBrowserMcpStatus({
  home = os.homedir(),
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  opts = {},
} = {}) {
  const pw = browserMcp.detectPlaywright({ cwd, home, env });
  const chromePath = browserMcp.detectChromeExecutable({ env });
  const crewBin = resolveCrewBin({ home, env, platform, opts });
  const specs = getClientSpecs({ home, env, platform });
  const clients = [];

  for (const spec of specs) {
    for (const t of spec.targets()) {
      const dirExists = typeof t.existsCheck === 'function' ? t.existsCheck() : fs.existsSync(t.dir);
      const info = inspectTargetRegistered(spec, t.file);
      clients.push({
        client: spec.id,
        label: spec.label,
        file: t.file,
        dirExists,
        fileExists: info.exists,
        registered: info.registered,
        command: info.command,
      });
    }
  }

  return {
    serverName: SERVER_NAME,
    crewBin,
    playwright: {
      available: pw.available,
      packageName: pw.packageName,
      resolvedPath: pw.resolvedPath,
    },
    chrome: {
      available: Boolean(chromePath),
      path: chromePath,
    },
    profileDir: path.join(home, '.mevvcrew', 'browser-profile'),
    cdpUrl: (env && env.CREW_BROWSER_CDP_URL) || null,
    clients,
  };
}

async function browserMcpCommand(ctx, sub, arg) {
  const opts = (ctx && ctx.opts) || {};
  const out = (ctx && ctx.out) || ((s) => process.stdout.write(s + '\n'));
  const err = (ctx && ctx.err) || ((s) => process.stderr.write(s + '\n'));

  if (opts.help || sub === 'help') {
    out(BROWSER_MCP_USAGE);
    return 0;
  }

  if (!sub) {
    return browserMcp.runStdioServer(ctx);
  }

  if (sub === 'install') {
    const res = installBrowserMcp({
      home: ctx.home,
      env: ctx.env,
      platform: ctx.platform,
      opts,
      target: arg || 'all',
    });
    if (!res.ok && res.error) {
      err(res.error);
      return 2;
    }
    if (opts.json) {
      out(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    out(`crew-browser MCP (${res.crewBin} browser-mcp):`);
    for (const r of res.results) {
      if (r.skipped) {
        out(`  - ${r.client}: skipped (${r.file} dir missing)`);
      } else if (!r.ok) {
        out(`  ✖ ${r.client}: ${r.error}`);
      } else if (r.unchanged) {
        out(`  ✔ ${r.client}: already configured (${r.file})`);
      } else {
        out(`  ✔ ${r.client}: installed (${r.file})`);
      }
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'status') {
    const st = getBrowserMcpStatus({
      home: ctx.home,
      cwd: process.cwd(),
      env: ctx.env,
      platform: ctx.platform,
      opts,
    });
    if (opts.json) {
      out(JSON.stringify(st, null, 2));
      return 0;
    }
    out(`Crew-Gated Browser MCP (${st.serverName})`);
    out(`  crew binary : ${st.crewBin}`);
    out(`  Playwright  : ${st.playwright.available ? `available (${st.playwright.packageName})` : 'not installed (npm i -g playwright-core)'}`);
    out(`  Chrome      : ${st.chrome.available ? st.chrome.path : 'not found'}`);
    out(`  Profile dir : ${st.profileDir}${st.cdpUrl ? ` (CDP override: ${st.cdpUrl})` : ''}`);
    out('  MCP configs :');
    for (const c of st.clients) {
      const mark = c.registered ? '✔' : (c.dirExists ? '○' : '-');
      const state = c.registered ? 'registered' : (c.dirExists ? 'not registered' : 'dir missing');
      out(`    ${mark} ${c.client.padEnd(12)} ${state.padEnd(15)} ${c.file}`);
    }
    return 0;
  }

  err(BROWSER_MCP_USAGE);
  return 2;
}

module.exports = {
  SERVER_NAME,
  TOML_BLOCK_NAME,
  CLIENT_IDS,
  BROWSER_MCP_USAGE,
  resolveCrewBin,
  getClientSpecs,
  installJsonFile,
  installTomlFile,
  installBrowserMcp,
  getBrowserMcpStatus,
  browserMcpCommand,
};
