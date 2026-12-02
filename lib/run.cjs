'use strict';
/* Runs a program with arguments (never through a shell) and optional stdin. Secrets only ever travel on stdin,
 * so they are not visible in the process list and not in any argv a test or a log could see. */
const { spawn } = require('node:child_process');

function run(cmd, args = [], { input, env, cwd, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { env: env || process.env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: String(err && err.code || 'spawn failed') });
      return;
    }
    const out = [];
    const errOut = [];
    let done = false;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errOut).toString('utf8') }); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } finish(124); }, timeoutMs);
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => errOut.push(b));
    child.on('error', (err) => finish(err && err.code === 'ENOENT' ? 127 : 126));
    child.on('close', (code) => finish(code === null ? 1 : code));
    child.stdin.on('error', () => { /* the program may exit before reading */ });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

module.exports = { run };
