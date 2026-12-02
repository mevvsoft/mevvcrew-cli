'use strict';
/* prepack: copies the repo's task CLI (bin/crew, client/crew-client.cjs and client/tool-match.cjs) into vendor/, so the published package
 * runs `crew whoami`, `crew task …` and the other task commands without the repo. vendor/ is git-ignored. */
const fs = require('node:fs');
const path = require('node:path');

const pkg = path.join(__dirname, '..');
const repo = path.join(pkg, '..', '..');
const copied = [];
for (const rel of ['bin/crew', 'client/crew-client.cjs', 'client/tool-match.cjs', 'client/project-gate.cjs']) {
  const src = path.join(repo, rel);
  const dst = path.join(pkg, 'vendor', rel);
  if (fs.existsSync(src)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (rel === 'bin/crew') fs.chmodSync(dst, 0o755);
    copied.push(rel);
  } else if (!fs.existsSync(dst)) {
    throw new Error(`vendor source missing: ${rel}`);
  }
}
if (copied.length) process.stderr.write(`vendored ${copied.join(', ')}\n`); // stderr: npm pack --json owns stdout
