'use strict';
/* Machine pulse: memory readings and the heartbeat payload (mirrors coordinator/coordinator/memory.py on macOS).
 * darwin: memory_pressure, ps, sysctl. linux: /proc/meminfo, ps, os.loadavg. win32: os.freemem/totalmem, tasklist.
 * mevvCrew never kills a process; the pulse only reports. */
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const BIG_PROCESS_MB = 5120;
const FREE_RE = /System-wide memory free percentage:\s*(\d+)%/;
const SWAP_USED_RE = /used\s*=\s*([\d.]+)([KMG])/;
const SWAP_TO_MB = { K: 1 / 1024, M: 1, G: 1024 };

/* --- darwin --- */
function parseFreePercent(text) {
  const m = FREE_RE.exec(String(text));
  if (!m) throw new Error('no free percentage line in memory_pressure output');
  return Number(m[1]);
}
// `ps -axo pid=,rss=,comm=` (darwin) or `ps -eo pid=,rss=,comm=` (linux) -> [{pid, name, mb}] (rss is in KB)
function parsePs(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), name: m[3], mb: Math.floor(Number(m[2]) / 1024) });
  }
  return rows;
}
function parseSwapUsedMb(text) {
  const m = SWAP_USED_RE.exec(String(text));
  if (!m) throw new Error('no used value in vm.swapusage output');
  return Math.trunc(Number(m[1]) * SWAP_TO_MB[m[2]]);
}
// `sysctl -n vm.loadavg` -> "{ 2.53 2.18 2.07 }"
function parseLoad1(text) {
  const m = /([\d.]+)/.exec(String(text));
  if (!m) throw new Error('no load average');
  return Number(m[1]);
}

/* --- linux --- */
// /proc/meminfo -> {free, swap} (free % from MemAvailable, swap used in MB).
function parseMeminfo(text) {
  const kb = (k) => { const m = new RegExp(`^${k}:\\s+(\\d+)\\s*kB`, 'm').exec(String(text)); return m ? Number(m[1]) : null; };
  const total = kb('MemTotal');
  const avail = kb('MemAvailable');
  if (!total || avail === null) throw new Error('no MemTotal/MemAvailable in /proc/meminfo');
  const swapTotal = kb('SwapTotal') || 0;
  const swapFree = kb('SwapFree') || 0;
  return { free: Math.round((avail / total) * 100), swap: Math.max(0, Math.trunc((swapTotal - swapFree) / 1024)) };
}

/* --- win32 --- */
// `tasklist /FO CSV /NH` -> [{pid, name, mb}]; memory looks like "1,234,567 K" (separators vary by locale).
function parseTasklist(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const cells = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"'));
    if (cells.length < 5) continue;
    const pid = Number(cells[1]);
    const kb = Number(cells[4].replace(/[^\d]/g, ''));
    if (!Number.isFinite(pid) || !Number.isFinite(kb)) continue;
    rows.push({ pid, name: cells[0], mb: Math.floor(kb / 1024) });
  }
  return rows;
}

// AGT-10: the client CLIs that run here, by process name only (never arguments or paths). Crew then shows the
// device's agent of that client as "open in a terminal" while it has not talked to Crew for 2 minutes.
const CLIENT_PROCS = { claude: 'claude', 'claude.exe': 'claude', codex: 'codex', 'codex.exe': 'codex', kimi: 'kimi', 'kimi.exe': 'kimi', agy: 'antigravity', 'agy.exe': 'antigravity' };
function runningClients(procs) {
  const seen = new Set();
  for (const p of procs || []) {
    const base = path.basename(String(p.name || '').replace(/\\/g, '/')).toLowerCase();
    if (CLIENT_PROCS[base]) seen.add(CLIENT_PROCS[base]);
  }
  return [...seen].sort();
}

// AGT-09: `sessions` are the herdr agent panes (lib/herdr.cjs); their clients join the process list's.
// ADE-01: `usage` are the usage windows per provider and account (lib/usage.cjs), numbers only.
function buildHeartbeat(machine, { free, procs, swap, load }, { sessions, usage } = {}) {
  const big = (procs || [])
    .filter((p) => p.mb > BIG_PROCESS_MB)
    .sort((a, b) => b.mb - a.mb)
    .slice(0, 50)
    .map((p) => ({ name: path.basename(String(p.name).replace(/\\/g, '/')).slice(0, 100), pid: p.pid, mb: p.mb }));
  const fromPanes = Array.isArray(sessions) ? sessions.map((s) => s.client).filter((c) => c && c !== 'other') : [];
  const clients = [...new Set([...runningClients(procs), ...fromPanes])].sort();
  const hb = { machine, free_pct: free, swap_mb: swap, load1: load, big_procs: big, ...(clients.length ? { clients } : {}), ...(Array.isArray(sessions) ? { sessions } : {}), ...(Array.isArray(usage) ? { usage } : {}) };
  for (const k of Object.keys(hb)) if (hb[k] === null || hb[k] === undefined) delete hb[k];
  return hb;
}

// Readings for this platform. `run(cmd, args)` returns stdout (tests pass a fake).
async function readings(platform, run, { readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  if (platform === 'darwin') {
    return {
      free: parseFreePercent(await run('memory_pressure', [])),
      procs: parsePs(await run('ps', ['-axo', 'pid=,rss=,comm='])),
      swap: parseSwapUsedMb(await run('sysctl', ['-n', 'vm.swapusage'])),
      load: parseLoad1(await run('sysctl', ['-n', 'vm.loadavg'])),
    };
  }
  if (platform === 'linux') {
    const mem = parseMeminfo(readFile('/proc/meminfo'));
    return { free: mem.free, swap: mem.swap, procs: parsePs(await run('ps', ['-eo', 'pid=,rss=,comm='])), load: Math.round(os.loadavg()[0] * 100) / 100 };
  }
  if (platform === 'win32') {
    return { free: Math.round((os.freemem() / os.totalmem()) * 100), swap: null, procs: parseTasklist(await run('tasklist', ['/FO', 'CSV', '/NH'])), load: null };
  }
  throw new Error(`unsupported platform ${platform}`);
}

module.exports = {
  runningClients, CLIENT_PROCS, BIG_PROCESS_MB, parseFreePercent, parsePs, parseSwapUsedMb, parseLoad1, parseMeminfo, parseTasklist, buildHeartbeat, readings };
