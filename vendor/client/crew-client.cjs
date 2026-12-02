'use strict';
/* mevvCrew HTTP client for bin/crew and bin/crew-pulse. Node built-ins only.
 * The token is read from env or the macOS Keychain and is never printed. */
const { execFileSync } = require('node:child_process');

const DEFAULT_URL = 'https://crew.mevvsoft.com';

class UnreachableError extends Error {
  constructor(reason) { super('mevvCrew unreachable' + (reason ? ` (${reason})` : '')); this.name = 'UnreachableError'; }
}

function readKeychain(service, account) {
  if (!account) return null;
  try {
    const out = execFileSync('security', ['find-generic-password', '-s', service, '-a', account, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return out.trim() || null;
  } catch {
    return null;
  }
}

function resolveConfig(env = process.env, keychain = readKeychain) {
  const url = (env.CREW_URL || DEFAULT_URL).replace(/\/+$/, '');
  const token = env.CREW_TOKEN || env.MEVVCREW_TOKEN || (env.CREW_AGENT ? keychain('mevvcrew', env.CREW_AGENT) : null) || null;
  return { url, token };
}

// A Buffer body goes as raw bytes (approval files), anything else as JSON.
async function request(cfg, method, path, body, { timeoutMs = 10000, auth = true } = {}) {
  const headers = { accept: 'application/json' };
  if (auth && cfg.token) headers.authorization = 'Bearer ' + cfg.token;
  const raw = Buffer.isBuffer(body);
  if (body !== undefined && body !== null) headers['content-type'] = raw ? 'application/octet-stream' : 'application/json';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(cfg.url + path, { method, headers, body: body === undefined || body === null ? undefined : raw ? body : JSON.stringify(body), signal: ctl.signal });
  } catch (err) {
    throw new UnreachableError(err && err.name === 'AbortError' ? 'timeout' : (err && err.cause && err.cause.code) || 'network');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, body: json };
}

module.exports = { DEFAULT_URL, UnreachableError, readKeychain, resolveConfig, request };
