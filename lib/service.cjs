'use strict';
/* The pulse service (spec 5.17): every minute one `crew pulse once` from the runtime copy in ~/.mevvcrew/app/<version>/
 * (an npx cache can disappear). darwin launchd, linux systemd user timer, win32 Task Scheduler. plan() is pure (tests
 * compare it); install()/remove() run its commands. No unit, launcher or task holds a token.
 *
 * The OS entry runs a launcher in ~/.mevvcrew/bin that only crew update rewrites (it names the new runtime copy). The
 * plist, the units and the task stay byte for byte the same across updates, so an update never reloads the job it is
 * running in, and macOS does not list the item again:
 *  - darwin: ~/.mevvcrew/bin/mevvCrew.app, a small signed and notarized app (bundle id com.mevvsoft.crew.pulse, built by
 *    tools/build-macos-helper.sh, shipped in macos/). Its program reads node and cli from mevvcrew-pulse.conf next to it
 *    and runs `node cli pulse once`; crew update rewrites only that file, and copies the app again only when the
 *    package carries a different one. Login Items names a legacy agent after the app its program lives in and the
 *    developer of its signature (0.1.47's sh launcher was "mevvCrew" from "Unknown Developer"). With
 *    AssociatedBundleIdentifiers and the app known to LaunchServices, the item sits under the app itself, as
 *    GoogleUpdater's does (sfltool dumpbtm). 0.1.47's sh launcher ~/.mevvcrew/bin/mevvCrew goes at the first
 *    update: the plist changes once, after that never again.
 *  - linux: ~/.mevvcrew/bin/mevvcrew-pulse, the same script, run by /bin/sh (a home mounted noexec still works);
 *    Description names mevvCrew.
 *  - win32: node.exe is a console program, so a task that starts it opens a console window every minute.
 *    The task starts conhost.exe --headless instead: the console host itself,
 *    with no window. --headless exists in every conhost that has ConPTY (Windows 10 1809, build 17763, and later):
 *    CreatePseudoConsole starts conhost.exe --headless, so it cannot go away while ConPTY stays. Without pipes it makes
 *    no pseudo terminal either, just no window (microsoft/terminal, ConsoleArguments.cpp, windowio.cpp). An older
 *    build gets wscript.exe //B and a .vbs launcher that starts node with window style 0. Not powershell
 *    -WindowStyle Hidden (its own window opens before it hides it) and not "whether the user is logged on or not"
 *    (S4U has no logon session, so no Credential Manager: Win32 error 1312).
 *    The task is defined by XML: every minute, no overlap (IgnoreNew), also on battery, a missed run as soon as
 *    possible, at most an hour per run. If schtasks refuses the XML, the plain /SC MINUTE task with the same hidden
 *    action is made instead. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const LABEL = 'com.mevvsoft.mevvcrew-pulse';
const UNIT = 'mevvcrew-pulse';
const TASK = 'MevvCrew Pulse';
// The repo's hand-installed pulse (Task 14 Step 10). Its plist is never touched; connect only mentions it.
const LEGACY_LABEL = 'com.mevvsoft.crew-pulse';
// The first Windows build with ConPTY, so with conhost.exe --headless (Windows 10 1809, LTSC 2019).
const HEADLESS_BUILD = 17763;
// The macOS helper app (tools/macos-helper/): its folder in the package and in ~/.mevvcrew/bin, its bundle id, the
// file it reads node and cli from.
const HELPER_APP = 'mevvCrew.app';
const HELPER_ID = 'com.mevvsoft.crew.pulse';
const HELPER_CONF = 'mevvcrew-pulse.conf';
// LaunchServices' own tool: it makes the app's bundle id known, so Login Items can file the pulse under the app. Only
// crew connect and crew update --finish pass it (cli.cjs); a test never registers anything on the computer it runs on.
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// systemd: quote an argument for ExecStart (spaces, quotes, backslashes, %).
const sd = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// A Windows path never holds a double quote.
const win = (s) => `"${String(s).replace(/"/g, '')}"`;
// A VBScript string literal: quotes doubled.
const vbs = (s) => `"${String(s).replace(/"/g, '""')}"`;
// UTF-16 LE with a byte order mark: what schtasks /XML and Windows Script Host read without guessing a code page.
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf16le')]);

// The build of a Windows release string ("10.0.22631" -> 22631). null when it is not one (then the build is new enough).
function windowsBuild(release = os.release()) {
  const m = /^10\.0\.(\d+)/.exec(String(release || ''));
  return m ? Number(m[1]) : null;
}

const shLauncher = (node, cli, what) => `#!/bin/sh
# mevvCrew: ${what}
# crew connect wrote this file, crew update points it at the new version, crew disconnect removes it.
exec ${sh(node)} ${sh(cli)} pulse once
`;

// What mevvCrew.app reads: the first two lines that are not comments are node and cli (tools/macos-helper/main.c).
// install() refuses a path the app cannot read (relative, or with a line break); plan() never throws, so an old record
// can always be removed.
const confPath = (p) => path.isAbsolute(String(p)) && !/[\r\n]/.test(String(p));
function helperConf(node, cli) {
  return `# mevvCrew: one pulse of this computer to Crew. launchd runs ${HELPER_APP} every minute, and it runs: <node> <cli> pulse once
# crew connect wrote this file, crew update points it at the new version, crew disconnect removes it.
${node}
${cli}
`;
}

function taskXml(command, args, cwd) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>mevvCrew</Author>
    <Description>mevvCrew: sends this computer's pulse to Crew every minute. Opens no window. crew disconnect removes it.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(command)}</Command>
      <Arguments>${xml(args)}</Arguments>${cwd ? `
      <WorkingDirectory>${xml(cwd)}</WorkingDirectory>` : ''}
    </Exec>
  </Actions>
</Task>
`;
}

/* -> {files, launchers, bundles?, register?, install, check, remove, legacy?, action?}. files: what the OS entry is made
 * of, unchanged across updates; launchers: what names the runtime copy, rewritten every time; bundles: folders copied
 * from the runtime copy (the macOS app), only when they differ; register: run after a bundle was copied. check: exits 0
 * when the entry is in place, so an install with unchanged files runs nothing. */
function plan(platform, { home, node, cli, uid = 501, build = null, systemRoot = 'C:\\Windows', helper = null, lsregister = null }) {
  // Paths of the target platform: a Windows home gets Windows separators wherever this runs (tests run on macOS).
  const P = /^[A-Za-z]:[\\/]/.test(String(home)) ? path.win32 : path;
  const bin = P.join(home, '.mevvcrew', 'bin');
  if (platform === 'darwin') {
    const file = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const log = path.join(home, 'Library', 'Logs', 'mevvcrew-pulse.log');
    const app = path.join(bin, HELPER_APP);
    const program = path.join(app, 'Contents', 'MacOS', 'mevvCrew');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(program)}</string>
  </array>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${HELPER_ID}</string>
  </array>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
    return {
      files: [{ path: file, content, mode: 0o644 }],
      launchers: [{ path: path.join(bin, HELPER_CONF), content: helperConf(node, cli), mode: 0o644 }],
      // The app ships in the package (macos/), so it comes from the runtime copy the cli belongs to.
      bundles: [{ path: app, from: helper || path.join(path.dirname(String(cli)), 'macos', HELPER_APP), program }],
      register: lsregister ? [[lsregister, ['-f', app], { ignoreFailure: true }]] : [],
      // launchctl bootstrap can refuse while the job it replaces is still going away: tried again a few times.
      install: [['launchctl', ['bootout', `gui/${uid}`, file], { ignoreFailure: true }], ['launchctl', ['bootstrap', `gui/${uid}`, file], { retries: 3 }]],
      check: ['launchctl', ['print', `gui/${uid}/${LABEL}`]],
      remove: [['launchctl', ['bootout', `gui/${uid}`, file], { ignoreFailure: true }], ...(lsregister ? [[lsregister, ['-u', app], { ignoreFailure: true }]] : [])],
      legacy: path.join(home, 'Library', 'LaunchAgents', `${LEGACY_LABEL}.plist`),
    };
  }
  if (platform === 'linux') {
    const dir = path.join(home, '.config', 'systemd', 'user');
    const launcher = path.join(bin, 'mevvcrew-pulse');
    const service = `[Unit]
Description=mevvCrew machine pulse

[Service]
Type=oneshot
ExecStart=/bin/sh ${sd(launcher)}
`;
    // AccuracySec=1s: systemd's default window of 1 minute made an every-minute timer fire every 2 minutes (RES-04,
    // measured 23.11 in a systemd container).
    const timer = `[Unit]
Description=mevvCrew machine pulse every minute

[Timer]
OnBootSec=60
OnUnitActiveSec=60
AccuracySec=1s
Unit=${UNIT}.service

[Install]
WantedBy=timers.target
`;
    return {
      files: [{ path: path.join(dir, `${UNIT}.service`), content: service, mode: 0o644 }, { path: path.join(dir, `${UNIT}.timer`), content: timer, mode: 0o644 }],
      launchers: [{ path: launcher, content: shLauncher(node, cli, 'one pulse of this computer to Crew. A systemd user timer runs it every minute.'), mode: 0o755 }],
      install: [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', '--now', `${UNIT}.timer`]]],
      check: ['systemctl', ['--user', 'is-active', '--quiet', `${UNIT}.timer`]],
      remove: [['systemctl', ['--user', 'disable', '--now', `${UNIT}.timer`], { ignoreFailure: true }], ['systemctl', ['--user', 'daemon-reload'], { ignoreFailure: true, after: true }]],
    };
  }
  if (platform === 'win32') {
    const W = path.win32;
    const shim = P.join(bin, 'mevvcrew-pulse.cjs');
    const xmlFile = P.join(bin, 'mevvcrew-pulse-task.xml');
    const sys32 = W.join(String(systemRoot || 'C:\\Windows'), 'System32');
    const files = [];
    let action;
    if (!build || build >= HEADLESS_BUILD) {
      // The launcher by its bare name from the task's working folder: conhost splits its arguments and joins them again
      // for CreateProcess, and before Windows 10 2004 it dropped the quotes (microsoft/terminal#1090, fixed July 2019),
      // so a home folder with a space ("C:\Users\Jane Doe") would break the path. node.exe's own path is still found
      // then, by CreateProcess's search for the first existing program in an unquoted path.
      action = { kind: 'conhost', command: W.join(sys32, 'conhost.exe'), args: `--headless ${win(node)} ${W.basename(shim)} pulse once`, cwd: bin,
        tr: `--headless ${win(node)} ${win(shim)} pulse once` };
    } else {
      const launcher = P.join(bin, 'mevvcrew-pulse.vbs');
      files.push({ path: launcher, mode: 0o644, content: utf16(`' mevvCrew: one pulse of this computer to Crew, with no window (this Windows build has no conhost --headless).
' crew connect wrote this file, crew disconnect removes it.
WScript.Quit CreateObject("WScript.Shell").Run(${vbs(`${win(node)} ${win(shim)} pulse once`)}, 0, True)
`) });
      action = { kind: 'wscript', command: W.join(sys32, 'wscript.exe'), args: `//B //Nologo ${win(launcher)}` };
    }
    files.unshift({ path: xmlFile, content: utf16(taskXml(action.command, action.args, action.cwd)), mode: 0o644 });
    return {
      files,
      launchers: [{ path: shim, mode: 0o644, content: `'use strict';
// mevvCrew: one pulse of this computer to Crew. Task Scheduler runs it every minute through ${action.kind === 'conhost' ? 'conhost.exe --headless' : 'wscript.exe'}, with no window.
// crew connect wrote this file, crew update points it at the new version, crew disconnect removes it.
require(${JSON.stringify(cli)});
` }],
      action,
      install: [['schtasks', ['/Create', '/F', '/TN', TASK, '/XML', xmlFile], {
        // /TR has no working folder: the launcher's full path.
        fallback: ['schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', '1', '/TN', TASK, '/TR', `${win(action.command)} ${action.tr || action.args}`]],
      }]],
      check: ['schtasks', ['/Query', '/TN', TASK]],
      remove: [['schtasks', ['/Delete', '/F', '/TN', TASK], { ignoreFailure: true }]],
    };
  }
  throw new Error(`unsupported platform ${platform}`);
}

const same = (file, content) => { try { return fs.readFileSync(file).equals(Buffer.from(content)); } catch { return false; } };
// Next to the old file, then renamed over it: a pulse starting meanwhile reads the old launcher or the new one.
function writeFile(f) {
  fs.mkdirSync(path.dirname(f.path), { recursive: true });
  const tmp = `${f.path}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, f.content, { mode: f.mode });
    fs.renameSync(tmp, f.path);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ }
    fs.writeFileSync(f.path, f.content, { mode: f.mode });
  }
  try { fs.chmodSync(f.path, f.mode); } catch { /* windows */ }
}

// A folder's files by relative path and content, in a fixed order: two copies of the app compare equal or not.
function treeDigest(dir) {
  const h = crypto.createHash('sha256');
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) { h.update(`d ${r}\0`); walk(r); } else if (e.isSymbolicLink()) h.update(`l ${r}\0${fs.readlinkSync(path.join(dir, r))}\0`);
      else h.update(`f ${r}\0`).update(fs.readFileSync(path.join(dir, r))).update('\0');
    }
  };
  walk('');
  return h.digest('hex');
}

/* The app from the runtime copy into ~/.mevvcrew/bin, only when it differs. Copied next to the old one, then swapped:
 * a pulse starting meanwhile runs the old app or the new one (a running program keeps its old file). The program's
 * mode is set again every time: a packer that drops the executable bit cannot stop the pulse. -> true when copied. */
function copyBundle(b) {
  if (!fs.existsSync(path.join(b.from, 'Contents', 'Info.plist'))) throw Object.assign(new Error(`the pulse app is missing from the package (${b.from})`), { code: 'helper_missing' });
  let copied = false;
  if (!fs.existsSync(b.path) || treeDigest(b.path) !== treeDigest(b.from)) {
    fs.mkdirSync(path.dirname(b.path), { recursive: true });
    const tmp = `${b.path}.tmp-${process.pid}`;
    const old = `${b.path}.old-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.cpSync(b.from, tmp, { recursive: true, verbatimSymlinks: true });
    if (treeDigest(tmp) !== treeDigest(b.from)) { fs.rmSync(tmp, { recursive: true, force: true }); throw Object.assign(new Error('the pulse app did not copy whole'), { code: 'helper_copy_failed' }); }
    if (fs.existsSync(b.path)) fs.renameSync(b.path, old);
    fs.renameSync(tmp, b.path);
    fs.rmSync(old, { recursive: true, force: true });
    copied = true;
  }
  fs.chmodSync(b.program, 0o755);
  return copied;
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/* Copies the app (macOS) and writes the unit files and the launcher, then registers the entry, unless the files are
 * what is already registered and the entry is in place (crew update: only the launcher changes). Nothing is written
 * when the app cannot be copied, so the entry in place keeps working. Returns the record crew disconnect needs. */
async function install(platform, opts, run, { sleep = pause } = {}) {
  const p = plan(platform, opts);
  const bundles = p.bundles || [];
  if (bundles.length) for (const v of [opts.node, opts.cli]) if (!confPath(v)) throw new Error(`not a path the pulse app can read: ${v}`);
  const copied = bundles.map(copyBundle).some(Boolean);
  // Before the plist: Login Items reads the app's bundle id from LaunchServices when it sees the plist.
  if (copied) for (const [cmd, args] of p.register || []) await run(cmd, args);
  const unchanged = p.files.every((f) => same(f.path, f.content));
  for (const f of [...p.files, ...p.launchers]) writeFile(f);
  const { home, node, cli, uid, build = null, systemRoot, lsregister } = opts;
  const record = { kind: 'service', platform, files: [...p.files, ...p.launchers, ...bundles].map((f) => f.path),
    opts: { home, node, cli, uid, build, ...(systemRoot ? { systemRoot } : {}), ...(lsregister ? { lsregister } : {}) } };
  let skip = false;
  if (unchanged && p.check) skip = (await run(p.check[0], p.check[1])).code === 0;
  if (!skip) {
    for (const [cmd, args, o = {}] of p.install) {
      let r = await run(cmd, args);
      for (let i = 0; r.code !== 0 && i < (o.retries || 0); i++) { await sleep(1000 * (i + 1)); r = await run(cmd, args); }
      if (r.code !== 0 && o.fallback) r = await run(o.fallback[0], o.fallback[1]);
      // The files are written by now: the error names them, so crew disconnect still removes them.
      if (r.code !== 0 && !o.ignoreFailure) throw Object.assign(new Error(`${cmd} ${args[0]} failed (exit ${r.code})`), { written: record.files });
    }
  }
  return record;
}

async function remove(record, run) {
  const p = plan(record.platform, record.opts);
  for (const [cmd, args, o = {}] of p.remove.filter((c) => !(c[2] && c[2].after))) {
    const r = await run(cmd, args);
    if (r.code !== 0 && !o.ignoreFailure) return false;
  }
  // The app is a folder; only the one this plan names is removed as a folder.
  const apps = new Set((p.bundles || []).map((b) => b.path));
  for (const f of record.files) { try { if (apps.has(f)) fs.rmSync(f, { recursive: true, force: true }); else fs.unlinkSync(f); } catch { /* gone */ } }
  for (const [cmd, args] of p.remove.filter((c) => c[2] && c[2].after)) await run(cmd, args);
  return true;
}

module.exports = { LABEL, UNIT, TASK, LEGACY_LABEL, HEADLESS_BUILD, HELPER_APP, HELPER_ID, HELPER_CONF, LSREGISTER, windowsBuild, taskXml, helperConf, treeDigest, plan, install, remove };
