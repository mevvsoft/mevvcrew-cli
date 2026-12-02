'use strict';
/* SHIP-15 CLI reverse-tunnel client:
 * - Polls a scoped mevvCrew tunnel endpoint and forwards authenticated HTTP preview requests
 *   strictly to 127.0.0.1:<localPort> (with chunked streaming for larger responses + safe size caps).
 * - Maintains a raw RFC 6455 WebSocket relay channel (/tunnels/:id/ws) so Vite/Next.js HMR WebSockets
 *   tunnel end-to-end strictly to 127.0.0.1:<localPort> with ZERO external npm dependencies. */
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const { normalizeUrl, request } = require('./http.cjs');

const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);
const BLOCKED_REQ_HEADERS = new Set([...HOP_HEADERS, 'authorization', 'cookie', 'x-tunnel-token']);
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MB cap
const DEFAULT_STREAM_THRESHOLD_BYTES = 512 * 1024;   // 512 KB -> switch to chunked /stream
const DEFAULT_STREAM_CHUNK_BYTES = 512 * 1024;       // 512 KB per streamed POST chunk
const DEFAULT_MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;  // 4 MB per WS frame

function validateLocalPort(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('local_port must be an integer 1..65535');
  return n;
}

function normalizeForwardPath(rawPath) {
  const s = String(rawPath || '/');
  if (!s.startsWith('/') || s.startsWith('//')) return '/';
  return s;
}

function sanitizeForwardHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = String(k).toLowerCase();
    if (BLOCKED_REQ_HEADERS.has(lower) || v === undefined) continue;
    out[lower] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/* --- Pure Node RFC 6455 WebSocket codec (zero external dependencies) --- */
function computeAcceptKey(secKey) {
  return crypto.createHash('sha1').update(String(secKey || '') + WS_MAGIC).digest('base64');
}

function encodeWsFrame(opcode, payload = Buffer.alloc(0), { mask = true, fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  const maskLen = mask ? 4 : 0;

  const out = Buffer.allocUnsafe(headerLen + maskLen + len);
  out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    out[1] = (mask ? 0x80 : 0x00) | len;
  } else if (len < 65536) {
    out[1] = (mask ? 0x80 : 0x00) | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = (mask ? 0x80 : 0x00) | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      out[offset + i] = data[i] ^ maskKey[i & 3];
    }
  } else if (len > 0) {
    data.copy(out, offset);
  }
  return out;
}

function encodeClosePayload(code = 1000, reason = '') {
  const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
  const out = Buffer.allocUnsafe(2 + reasonBuf.length);
  out.writeUInt16BE(Number(code) || 1000, 0);
  reasonBuf.copy(out, 2);
  return out;
}

function createWsFrameParser(onFrame, { maxFrameBytes = DEFAULT_MAX_WS_FRAME_BYTES, onError = () => {} } = {}) {
  let buf = Buffer.alloc(0);
  let failed = false;

  return function push(chunk) {
    if (failed || !chunk || !chunk.length) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);

    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(maxFrameBytes)) {
          failed = true;
          buf = Buffer.alloc(0);
          onError(new Error('ws_frame_too_large'));
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > maxFrameBytes) {
        failed = true;
        buf = Buffer.alloc(0);
        onError(new Error('ws_frame_too_large'));
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (buf.length < totalLen) return;

      let payload;
      if (masked) {
        const maskKey = buf.subarray(offset, offset + 4);
        const raw = buf.subarray(offset + 4, totalLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = raw[i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(buf.subarray(offset, totalLen));
      }

      buf = buf.subarray(totalLen);
      onFrame({ fin, opcode, payload });
    }
  };
}

const wsCodec = {
  WS_MAGIC,
  DEFAULT_MAX_WS_FRAME_BYTES,
  computeAcceptKey,
  encodeWsFrame,
  encodeClosePayload,
  createWsFrameParser,
};

/**
 * Connect a raw RFC 6455 WebSocket client over net/tls with full handshake & Sec-WebSocket-Accept verification.
 * Returns { socket, status, headers, protocol, head, sendFrame, sendText, close }.
 */
function connectRawWebSocket({
  url = null,
  host = '127.0.0.1',
  port = 80,
  path: reqPath = '/',
  secure = false,
  headers = {},
  protocols = '',
  timeoutMs = 8000,
} = {}) {
  let targetHost = host;
  let targetPort = Number(port);
  let targetPath = normalizeForwardPath(reqPath);
  let isTls = Boolean(secure);

  if (url) {
    const parsed = new URL(url);
    isTls = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    targetHost = parsed.hostname;
    targetPort = parsed.port ? Number(parsed.port) : (isTls ? 443 : 80);
    targetPath = (parsed.pathname || '/') + (parsed.search || '');
  }

  const secKey = crypto.randomBytes(16).toString('base64');
  const expectedAccept = computeAcceptKey(secKey);

  return new Promise((resolve, reject) => {
    let settled = false;
    let headerBuf = Buffer.alloc(0);

    const sock = isTls
      ? tls.connect({ host: targetHost, port: targetPort, servername: targetHost })
      : net.connect({ host: targetHost, port: targetPort });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      const err = new Error('ws_connect_timeout');
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
    timer.unref?.();

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };

    sock.once('error', fail);
    sock.once('close', () => {
      if (!settled) fail(new Error('ws_handshake_closed'));
    });

    const onConnect = () => {
      const hostHeader = (isTls && targetPort === 443) || (!isTls && targetPort === 80)
        ? targetHost
        : `${targetHost}:${targetPort}`;
      const lines = [
        `GET ${targetPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${secKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (protocols && String(protocols).trim()) {
        lines.push(`Sec-WebSocket-Protocol: ${String(protocols).replace(/[\r\n]/g, '').trim()}`);
      }
      for (const [k, v] of Object.entries(headers || {})) {
        const lower = String(k).toLowerCase();
        if (['host', 'upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol'].includes(lower)) continue;
        if (v === undefined || v === null) continue;
        lines.push(`${k}: ${String(v).replace(/[\r\n]/g, '')}`);
      }
      lines.push('', '');
      sock.write(lines.join('\r\n'));
    };

    sock.once(isTls ? 'secureConnect' : 'connect', onConnect);

    const onData = (chunk) => {
      headerBuf = headerBuf.length ? Buffer.concat([headerBuf, chunk]) : Buffer.from(chunk);
      if (headerBuf.length > 32768) {
        return fail(new Error('ws_handshake_header_too_large'));
      }
      const sep = headerBuf.indexOf('\r\n\r\n');
      if (sep < 0) return;

      sock.off('data', onData);
      const rawHead = headerBuf.subarray(0, sep).toString('latin1');
      const leftover = headerBuf.subarray(sep + 4);
      const lines = rawHead.split('\r\n');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\s*(.*)$/i.exec(lines[0] || '');
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const respHeaders = {};
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx > 0) {
          respHeaders[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
        }
      }

      if (status !== 101) {
        const err = new Error(`ws_upgrade_rejected_${status}`);
        err.status = status;
        return fail(err);
      }
      if (respHeaders['sec-websocket-accept'] !== expectedAccept) {
        return fail(new Error('ws_bad_accept'));
      }

      settled = true;
      clearTimeout(timer);
      resolve({
        socket: sock,
        status,
        headers: respHeaders,
        protocol: respHeaders['sec-websocket-protocol'] || '',
        head: leftover,
        sendFrame(opcode, payload = Buffer.alloc(0), fin = true) {
          if (sock.destroyed) return false;
          sock.write(encodeWsFrame(opcode, payload, { mask: true, fin }));
          return true;
        },
        sendText(str) {
          if (sock.destroyed) return false;
          sock.write(encodeWsFrame(0x1, Buffer.from(String(str), 'utf8'), { mask: true, fin: true }));
          return true;
        },
        close(code = 1000, reason = '') {
          if (sock.destroyed) return;
          try { sock.write(encodeWsFrame(0x8, encodeClosePayload(code, reason), { mask: true })); } catch { /* ignore */ }
          try { sock.end(); } catch { /* ignore */ }
        },
      });
    };

    sock.on('data', onData);
  });
}

/**
 * Start a multiplexed reverse WebSocket relay between Crew server (/tunnels/:id/ws)
 * and local dev server strictly on 127.0.0.1:<localPort> (supports Vite/Next.js HMR!).
 */
function startTunnelWsRelay({
  baseUrl,
  tunnelId,
  tunnelToken,
  localPort,
  maxFrameBytes = DEFAULT_MAX_WS_FRAME_BYTES,
  reconnectDelayMs = 400,
  onOpen = () => {},
  onClose = () => {},
  onError = () => {},
} = {}) {
  const base = normalizeUrl(baseUrl);
  const port = validateLocalPort(localPort);
  if (!tunnelId || !tunnelToken) throw new Error('tunnelId and tunnelToken required');

  const wsUrl = `${base.replace(/^http/, 'ws')}/tunnels/${encodeURIComponent(tunnelId)}/ws`;
  let stopped = false;
  let connected = false;
  let activeRelay = null;
  let retryTimer = null;
  const localStreams = new Map(); // connId -> { conn }
  const stats = { streamsOpened: 0, framesRelayed: 0, stopReason: null };

  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });

  const closeLocal = (connId, code = 1000, reason = '') => {
    const entry = localStreams.get(connId);
    if (!entry) return;
    localStreams.delete(connId);
    try { entry.close(code, reason); } catch { /* ignore */ }
  };

  const closeAllLocal = (code = 1001, reason = 'relay_closed') => {
    for (const id of [...localStreams.keys()]) closeLocal(id, code, reason);
  };

  const stop = (reason = 'stopped') => {
    if (stopped) return;
    stopped = true;
    connected = false;
    stats.stopReason = reason;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    closeAllLocal(1000, reason);
    if (activeRelay) {
      try { activeRelay.close(1000, reason); } catch { /* ignore */ }
      try { activeRelay.socket.destroy(); } catch { /* ignore */ }
      activeRelay = null;
    }
    resolveReady(false);
    onClose(reason);
  };

  const sendControl = (obj) => {
    if (!activeRelay || activeRelay.socket.destroyed) return false;
    try {
      return activeRelay.sendText(JSON.stringify(obj));
    } catch {
      return false;
    }
  };

  const handleControl = async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const connId = String(msg.conn_id || '');

    if (msg.type === 'ws_open' && connId) {
      const safePath = normalizeForwardPath(msg.path);
      const safeHeaders = sanitizeForwardHeaders(msg.headers || {});
      try {
        const localConn = await connectRawWebSocket({
          host: '127.0.0.1',
          port,
          path: safePath,
          secure: false,
          headers: safeHeaders,
          protocols: msg.protocols || '',
          timeoutMs: 6000,
        });
        if (stopped || !activeRelay) {
          localConn.close(1001, 'stopped');
          return;
        }
        localStreams.set(connId, localConn);
        stats.streamsOpened++;
        sendControl({ type: 'ws_opened', conn_id: connId, protocol: localConn.protocol || '' });

        const localParser = createWsFrameParser((frame) => {
          if (frame.opcode === 0x8) {
            localStreams.delete(connId);
            sendControl({ type: 'ws_close', conn_id: connId, code: 1000, reason: 'local_closed' });
            try { localConn.socket.end(); } catch { /* ignore */ }
            return;
          }
          stats.framesRelayed++;
          sendControl({
            type: 'ws_frame',
            conn_id: connId,
            opcode: frame.opcode,
            fin: frame.fin,
            data_b64: frame.payload.toString('base64'),
          });
        }, {
          maxFrameBytes,
          onError: () => {
            closeLocal(connId, 1009, 'frame_too_large');
            sendControl({ type: 'ws_close', conn_id: connId, code: 1009, reason: 'frame_too_large' });
          },
        });

        localConn.socket.on('data', (chunk) => localParser(chunk));
        localConn.socket.on('close', () => {
          if (localStreams.has(connId)) {
            localStreams.delete(connId);
            sendControl({ type: 'ws_close', conn_id: connId, code: 1001, reason: 'local_disconnected' });
          }
        });
        localConn.socket.on('error', () => {
          if (localStreams.has(connId)) {
            localStreams.delete(connId);
            sendControl({ type: 'ws_close', conn_id: connId, code: 1011, reason: 'local_error' });
          }
        });
        if (localConn.head && localConn.head.length) localParser(localConn.head);
      } catch (err) {
        sendControl({ type: 'ws_error', conn_id: connId, status: 502, error: (err && err.message) || 'local_ws_failed' });
      }
      return;
    }

    if (msg.type === 'ws_frame' && connId) {
      const localConn = localStreams.get(connId);
      if (!localConn || localConn.socket.destroyed) return;
      const data = msg.data_b64 ? Buffer.from(String(msg.data_b64), 'base64') : Buffer.alloc(0);
      stats.framesRelayed++;
      localConn.sendFrame(Number(msg.opcode), data, msg.fin !== false);
      return;
    }

    if (msg.type === 'ws_close' && connId) {
      closeLocal(connId, Number(msg.code) || 1000, String(msg.reason || ''));
    }
  };

  const connectOnce = async () => {
    if (stopped) return;
    try {
      const relay = await connectRawWebSocket({
        url: wsUrl,
        headers: { 'x-tunnel-token': tunnelToken },
        timeoutMs: 6000,
      });
      if (stopped) {
        relay.close(1000, 'stopped');
        return;
      }
      activeRelay = relay;
      connected = true;
      resolveReady(true);
      onOpen();

      const parser = createWsFrameParser((frame) => {
        if (frame.opcode === 0x9) {
          relay.sendFrame(0xA, frame.payload, true);
          return;
        }
        if (frame.opcode === 0x8) {
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
          if (code === 1008 || code === 4010) {
            stop('tunnel_revoked');
          } else {
            relay.socket.destroy();
          }
          return;
        }
        if (frame.opcode !== 0x1) return;
        let msg;
        try { msg = JSON.parse(frame.payload.toString('utf8')); } catch { return; }
        handleControl(msg).catch((e) => onError(e));
      }, {
        maxFrameBytes: maxFrameBytes * 2,
        onError: () => relay.socket.destroy(),
      });

      relay.socket.on('data', (chunk) => parser(chunk));
      relay.socket.on('close', () => {
        connected = false;
        if (activeRelay === relay) activeRelay = null;
        closeAllLocal(1001, 'relay_closed');
        if (!stopped) {
          retryTimer = setTimeout(connectOnce, reconnectDelayMs);
          retryTimer.unref?.();
        }
      });
      relay.socket.on('error', () => { /* handled in close */ });
      if (relay.head && relay.head.length) parser(relay.head);
    } catch (err) {
      if (stopped) return;
      const st = err && err.status;
      if (st === 401 || st === 403 || st === 404 || st === 410) {
        stop(`server_${st}`);
        return;
      }
      // Server may not have WS upgrade enabled (plain HTTP long-poll server): resolve ready=false quietly
      resolveReady(false);
      if (err && err.message !== 'ws_handshake_closed') onError(err);
    }
  };

  connectOnce();
  return {
    stop,
    ready,
    stats,
    isConnected: () => connected,
  };
}

/** Forward one proxied request strictly to http://127.0.0.1:<port><path> (buffered, with safe size cap). */
function forwardLocalRequest({
  port,
  method = 'GET',
  path = '/',
  headers = {},
  bodyBase64 = '',
  timeoutMs = 10000,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
}) {
  const localPort = validateLocalPort(port);
  const safePath = normalizeForwardPath(path);
  const safeHeaders = sanitizeForwardHeaders(headers);
  const reqBody = bodyBase64 ? Buffer.from(String(bodyBase64), 'base64') : null;
  if (reqBody && reqBody.length) safeHeaders['content-length'] = String(reqBody.length);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: localPort,
        method: String(method || 'GET').toUpperCase(),
        path: safePath,
        headers: safeHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total > maxResponseBytes) {
            req.destroy();
            finish({
              status: 502,
              headers: { 'content-type': 'application/json' },
              body_base64: Buffer.from(JSON.stringify({ error: 'response_too_large' })).toString('base64'),
            });
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const outHeaders = {};
          for (const [k, v] of Object.entries(res.headers || {})) {
            if (!HOP_HEADERS.has(k.toLowerCase()) && v !== undefined) outHeaders[k] = v;
          }
          finish({
            status: res.statusCode || 200,
            headers: outHeaders,
            body_base64: Buffer.concat(chunks).toString('base64'),
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      finish({ status: 504, headers: { 'content-type': 'application/json' }, body_base64: Buffer.from(JSON.stringify({ error: 'local_timeout' })).toString('base64') });
    });
    req.on('error', () => {
      finish({ status: 502, headers: { 'content-type': 'application/json' }, body_base64: Buffer.from(JSON.stringify({ error: 'local_unreachable' })).toString('base64') });
    });
    if (reqBody && reqBody.length) req.write(reqBody);
    req.end();
  });
}

/**
 * Forward one request to 127.0.0.1:<port>, automatically switching to chunked streaming callbacks
 * (`onStart`, `onChunk`, `onEnd`) when the response exceeds `streamThresholdBytes`, while capping at `maxResponseBytes`.
 */
function forwardLocalStreaming({
  port,
  method = 'GET',
  path = '/',
  headers = {},
  bodyBase64 = '',
  timeoutMs = 15000,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  streamThresholdBytes = DEFAULT_STREAM_THRESHOLD_BYTES,
  chunkSizeBytes = DEFAULT_STREAM_CHUNK_BYTES,
  onStart = null,
  onChunk = null,
  onEnd = null,
}) {
  const localPort = validateLocalPort(port);
  const safePath = normalizeForwardPath(path);
  const safeHeaders = sanitizeForwardHeaders(headers);
  const reqBody = bodyBase64 ? Buffer.from(String(bodyBase64), 'base64') : null;
  if (reqBody && reqBody.length) safeHeaders['content-length'] = String(reqBody.length);
  const canStream = typeof onStart === 'function' && typeof onChunk === 'function' && typeof onEnd === 'function';

  return new Promise((resolve) => {
    let settled = false;
    let streaming = false;
    let endedSent = false;
    let aborted = false;
    let chain = Promise.resolve();
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: localPort,
        method: String(method || 'GET').toUpperCase(),
        path: safePath,
        headers: safeHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const outHeaders = {};
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (!HOP_HEADERS.has(k.toLowerCase()) && v !== undefined) outHeaders[k] = v;
        }
        const status = res.statusCode || 200;
        let total = 0;
        let buffered = [];

        const flushBufInChunks = async (buf) => {
          for (let off = 0; off < buf.length; off += chunkSizeBytes) {
            if (aborted) return;
            await onChunk(buf.subarray(off, Math.min(buf.length, off + chunkSizeBytes)));
          }
        };

        res.on('data', (c) => {
          if (aborted) return;
          total += c.length;
          if (total > maxResponseBytes) {
            aborted = true;
            req.destroy();
            if (streaming) {
              if (!endedSent) {
                endedSent = true;
                enqueueStream(() => onEnd({ status: 502, error: 'response_too_large' }), { force: true });
              }
              chain.finally(() => finish({ streamed: true, status: 502, error: 'response_too_large' }));
            } else {
              finish({
                streamed: false,
                status: 502,
                headers: { 'content-type': 'application/json' },
                body_base64: Buffer.from(JSON.stringify({ error: 'response_too_large' })).toString('base64'),
              });
            }
            return;
          }

          if (!streaming && canStream && total > streamThresholdBytes) {
            streaming = true;
            const initial = Buffer.concat([...buffered, c]);
            buffered = [];
            res.pause();
            enqueueStream(async () => {
              await onStart({ status, headers: outHeaders });
              await flushBufInChunks(initial);
              if (!aborted) res.resume();
            });
          } else if (streaming) {
            res.pause();
            enqueueStream(async () => {
              await flushBufInChunks(c);
              if (!aborted) res.resume();
            });
          } else {
            buffered.push(c);
          }
        });

        res.on('end', () => {
          if (aborted) return;
          if (streaming) {
            if (!endedSent) {
              endedSent = true;
              enqueueStream(() => onEnd({ status, headers: outHeaders }), { force: true });
            }
            chain.finally(() => finish({ streamed: true, status, totalBytes: total }));
          } else {
            finish({
              streamed: false,
              status,
              headers: outHeaders,
              body_base64: Buffer.concat(buffered).toString('base64'),
            });
          }
        });
      }
    );

    const enqueueStream = (fn, { force = false } = {}) => {
      chain = chain.then(async () => {
        if (aborted && !force) return;
        await fn();
      }).catch(() => {
        aborted = true;
        req.destroy();
      });
    };
    req.on('timeout', () => {
      aborted = true;
      req.destroy();
      if (streaming) {
        if (!endedSent) {
          endedSent = true;
          enqueueStream(() => onEnd({ status: 504, error: 'local_timeout' }), { force: true });
        }
        chain.finally(() => finish({ streamed: true, status: 504, error: 'local_timeout' }));
      } else {
        finish({ streamed: false, status: 504, headers: { 'content-type': 'application/json' }, body_base64: Buffer.from(JSON.stringify({ error: 'local_timeout' })).toString('base64') });
      }
    });
    req.on('error', () => {
      if (aborted) return;
      aborted = true;
      if (streaming) {
        if (!endedSent) {
          endedSent = true;
          enqueueStream(() => onEnd({ status: 502, error: 'local_unreachable' }), { force: true });
        }
        chain.finally(() => finish({ streamed: true, status: 502, error: 'local_unreachable' }));
      } else {
        finish({ streamed: false, status: 502, headers: { 'content-type': 'application/json' }, body_base64: Buffer.from(JSON.stringify({ error: 'local_unreachable' })).toString('base64') });
      }
    });
    if (reqBody && reqBody.length) req.write(reqBody);
    req.end();
  });
}

/** Start the reverse-tunnel poll loop (+ optional WS/HMR relay) for an already-created tunnel id + token. */
function startTunnelClient({
  baseUrl,
  tunnelId,
  tunnelToken,
  localPort,
  pollTimeoutMs = 10000,
  enableWs = true,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  streamThresholdBytes = DEFAULT_STREAM_THRESHOLD_BYTES,
  onError = () => {},
  onStop = () => {},
}) {
  const base = normalizeUrl(baseUrl);
  const port = validateLocalPort(localPort);
  if (!tunnelId || !tunnelToken) throw new Error('tunnelId and tunnelToken required');

  let stopped = false;
  let activeAbort = null;
  const stats = { forwarded: 0, streamed: 0, errors: 0, stopReason: null };

  const wsRelay = enableWs
    ? startTunnelWsRelay({
      baseUrl: base,
      tunnelId,
      tunnelToken,
      localPort: port,
      onError: () => {}, // keep HTTP-only servers silent
    })
    : null;

  const stop = (reason = 'stopped') => {
    if (stopped) return;
    stopped = true;
    stats.stopReason = reason;
    if (activeAbort) { try { activeAbort.abort(); } catch { /* ignore */ } }
    if (wsRelay) wsRelay.stop(reason);
  };

  const postStream = async (payload) => {
    const r = await fetch(`${base}/tunnels/${encodeURIComponent(tunnelId)}/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tunnel-token': tunnelToken },
      body: JSON.stringify(payload),
    });
    if (r.status === 401 || r.status === 403 || r.status === 410) {
      stop(`server_${r.status}`);
      throw new Error(`stream_${r.status}`);
    }
    if (!r.ok) throw new Error(`stream_${r.status}`);
    return r;
  };

  const loop = async () => {
    while (!stopped) {
      try {
        activeAbort = new AbortController();
        const timer = setTimeout(() => activeAbort.abort(), pollTimeoutMs + 5000);
        timer.unref?.();
        let res;
        try {
          res = await fetch(`${base}/tunnels/${encodeURIComponent(tunnelId)}/poll?wait_ms=${pollTimeoutMs}`, {
            method: 'GET',
            headers: { accept: 'application/json', 'x-tunnel-token': tunnelToken },
            signal: activeAbort.signal,
          });
        } finally {
          clearTimeout(timer);
          activeAbort = null;
        }

        if (res.status === 204) continue;
        if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
          stop(`server_${res.status}`);
          break;
        }
        if (!res.ok) {
          stats.errors++;
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }

        const data = await res.json();
        const reqItem = data && data.request;
        if (!reqItem || !reqItem.id) continue;

        const streamKey = reqItem.stream_key ? String(reqItem.stream_key) : null;
        let startedStream = false;
        const out = await forwardLocalStreaming({
          port,
          method: reqItem.method,
          path: reqItem.path,
          headers: reqItem.headers,
          bodyBase64: reqItem.body_base64 || '',
          maxResponseBytes,
          streamThresholdBytes,
          ...(streamKey ? {
            onStart: ({ status, headers }) => {
              if (!startedStream) { startedStream = true; stats.streamed++; }
              return postStream({ stream_key: streamKey, request_id: reqItem.id, phase: 'start', status, headers });
            },
            onChunk: (buf) => postStream({ stream_key: streamKey, request_id: reqItem.id, phase: 'chunk', chunk_base64: buf.toString('base64') }),
            onEnd: ({ status, error }) => postStream({ stream_key: streamKey, request_id: reqItem.id, phase: error ? 'error' : 'end', status }),
          } : {}),
        });
        stats.forwarded++;
        if (out.streamed) {
          continue;
        }

        const postRes = await fetch(`${base}/tunnels/${encodeURIComponent(tunnelId)}/respond`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-tunnel-token': tunnelToken },
          body: JSON.stringify({
            request_id: reqItem.id,
            status: out.status,
            headers: out.headers,
            body_base64: out.body_base64,
          }),
        });
        if (postRes.status === 401 || postRes.status === 403 || postRes.status === 410) {
          stop(`server_${postRes.status}`);
          break;
        }
      } catch (err) {
        if (stopped) break;
        stats.errors++;
        onError(err);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (wsRelay) wsRelay.stop(stats.stopReason || 'stopped');
    onStop(stats.stopReason);
    return stats;
  };

  const promise = loop();
  return { stop, promise, stats, ws: wsRelay };
}

/** Register a scoped tunnel via POST /tunnels and start forwarding to localPort. */
async function openTunnel({ baseUrl, authToken, project, storyId = null, localPort, ttlMinutes = 60, pollTimeoutMs = 10000, enableWs = true }) {
  const base = normalizeUrl(baseUrl);
  const port = validateLocalPort(localPort);
  const res = await request(base, 'POST', '/tunnels', {
    token: authToken,
    json: { project, story_id: storyId, local_port: port, ttl_minutes: ttlMinutes },
  });
  if (res.status < 200 || res.status >= 300 || !res.body || !res.body.tunnel || !res.body.token) {
    const code = (res.body && res.body.error) || `http_${res.status}`;
    throw new Error(`tunnel creation failed: ${code}`);
  }
  const client = startTunnelClient({
    baseUrl: base,
    tunnelId: res.body.tunnel.id,
    tunnelToken: res.body.token,
    localPort: port,
    pollTimeoutMs,
    enableWs,
  });
  return { tunnel: res.body.tunnel, client };
}

module.exports = {
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_STREAM_THRESHOLD_BYTES,
  validateLocalPort,
  normalizeForwardPath,
  sanitizeForwardHeaders,
  wsCodec,
  connectRawWebSocket,
  startTunnelWsRelay,
  forwardLocalRequest,
  forwardLocalStreaming,
  startTunnelClient,
  openTunnel,
};
