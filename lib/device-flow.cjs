'use strict';
/* Client side of RFC 8628: ask for a code (3.1), then poll the token endpoint (3.4) until the user decides.
 * authorization_pending -> keep polling; slow_down -> interval + 5 s for every later poll (3.5);
 * access_denied / expired_token / invalid_grant -> stop. A network error is retried until the code expires. */
const { request, UnreachableError } = require('./http.cjs');

const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const CLIENT_ID = 'crew-cli';

class DeviceFlowError extends Error {
  constructor(code) { super(code); this.name = 'DeviceFlowError'; this.code = code; }
}

async function requestCode(base, info) {
  const r = await request(base, 'POST', '/api/device/code', { json: { client_id: CLIENT_ID, ...info } });
  if (r.status !== 200 || !r.body || !r.body.device_code) throw new DeviceFlowError((r.body && r.body.error) || `http_${r.status}`);
  return r.body;
}

// immediate: the code is approved already (a pairing code, crew connect --pair), so the first poll goes at once.
async function pollToken(base, code, { sleep = (ms) => new Promise((res) => setTimeout(res, ms)), now = Date.now, onWait, immediate = false } = {}) {
  let interval = Number(code.interval) || 5;
  const deadline = now() + (Number(code.expires_in) || 600) * 1000;
  for (let first = true; ; first = false) {
    if (!(first && immediate)) await sleep(interval * 1000);
    if (now() > deadline) throw new DeviceFlowError('expired_token');
    let r;
    try {
      r = await request(base, 'POST', '/api/device/token', { json: { grant_type: GRANT_TYPE, device_code: code.device_code, client_id: CLIENT_ID } });
    } catch (err) {
      if (err instanceof UnreachableError) { if (onWait) onWait('unreachable'); continue; }
      throw err;
    }
    if (r.status === 200 && r.body && Array.isArray(r.body.agents)) return r.body;
    const e = (r.body && r.body.error) || `http_${r.status}`;
    if (e === 'authorization_pending') { if (onWait) onWait(e); continue; }
    if (e === 'slow_down' || r.status === 429) { interval += 5; if (onWait) onWait('slow_down'); continue; }
    throw new DeviceFlowError(e);
  }
}

module.exports = { GRANT_TYPE, CLIENT_ID, DeviceFlowError, requestCode, pollToken };
