'use strict';
/* Finds programs on PATH by looking at the file system only: nothing found here is ever executed to detect it. */
const fs = require('node:fs');
const path = require('node:path');

function which(bin, { env = process.env, platform = process.platform } = {}) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(bin || ''))) return null;
  const dirs = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const p = path.join(d, bin + ext);
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        if (platform !== 'win32' && !(st.mode & 0o111)) continue;
        return p;
      } catch { /* not here */ }
    }
  }
  return null;
}

module.exports = { which };
