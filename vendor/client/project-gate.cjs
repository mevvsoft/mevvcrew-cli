'use strict';
/* The project-folder gate for the task CLI's older permission paths (`crew hook permission`, `crew guard`
 * 18:26: employer work on this laptop must never reach Crew). It is packages/crew-cli/lib/folder-gate.cjs: in this repo
 * at ../packages/crew-cli/lib, in the published package (vendor/client) at ../../lib. Without it, every folder is closed. */
const path = require('node:path');
const os = require('node:os');

function load() {
  for (const p of [path.join(__dirname, '..', 'packages', 'crew-cli', 'lib', 'folder-gate.cjs'), path.join(__dirname, '..', '..', 'lib', 'folder-gate.cjs')]) {
    try { return require(p); } catch { /* the other layout */ }
  }
  return null;
}

/** open(url, cwd) -> true only when cwd matches a Crew project in this computer's cached index. */
function open(url, cwd) {
  const g = load();
  if (!g || !cwd) return false;
  try { return g.gate({ home: process.env.HOME || os.homedir(), url: String(url || '').replace(/\/+$/, ''), cwd, env: process.env }).open; } catch { return false; }
}

module.exports = { open };
