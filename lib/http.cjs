'use strict';
/* Small JSON client over fetch (Node 22). Errors never carry a request body or a header value. */
const DEFAULT_URL = 'https://crew.mevvsoft.com';

class UnreachableError extends Error {
  constructor(reason) { super('mevvCrew unreachable' + (reason ? ` (${reason})` : '')); this.name = 'UnreachableError'; }
}

function normalizeUrl(u) {
  const s = String(u || DEFAULT_URL).trim().replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(s); } catch { throw new Error(`not a URL: ${s}`); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  // Tokens only travel over https; plain http only to this machine (tests, local development).
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) throw new Error('the server must be https');
  return parsed.origin;
}

async function request(base, method, path, { json, token, headers = {}, timeoutMs = 15000 } = {}) {
  const h = { accept: 'application/json', ...headers };
  if (token) h.authorization = 'Bearer ' + token;
  if (json !== undefined) h['content-type'] = 'application/json';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(base + path, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), signal: ctl.signal });
  } catch (err) {
    throw new UnreachableError(err && err.name === 'AbortError' ? 'timeout' : (err && err.cause && err.cause.code) || 'network');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, headers: res.headers, text };
}

module.exports = { DEFAULT_URL, UnreachableError, normalizeUrl, request };
