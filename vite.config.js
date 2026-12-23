// Vite config for CATACODE.
//
// Besides the static site, dev and preview servers expose a tiny same-origin
// relay at POST /__relay so the browser can reach OpenAI-compatible endpoints
// that do not send CORS headers. The relay:
//   - only accepts same-origin JSON requests (Origin must match Host),
//   - forwards only `content-type` and `authorization` headers,
//   - allows https targets anywhere, and plain http only to loopback / LAN
//     hosts (local Ollama, LM Studio, vLLM, gateways on your network),
//   - never logs URLs, headers, prompts, replies or API keys,
//   - answers 421 (`x-catacode-relay: 1`) when the target is not allowed, so
//     the page can fall back to a direct browser request.

import { defineConfig } from 'vite';

const MAX_BODY_BYTES = 256 * 1024;
const UPSTREAM_TIMEOUT_MS = 45_000;

function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  if (v4.slice(1).some((o) => Number(o) > 255)) return false;
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

function targetAllowed(u) {
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return isLocalHostname(u.hostname);
  return false;
}

function sendJson(res, status, obj) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('x-catacode-relay', '1');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function relayHandler(req, res) {
  res.setHeader('x-catacode-relay', '1');
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    return sendJson(res, 405, { error: { message: 'Method not allowed' } });
  }
  // Only our own page may drive the relay.
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try {
      ok = new URL(origin).host === req.headers.host;
    } catch {
      ok = false;
    }
    if (!ok) return sendJson(res, 403, { error: { message: 'Cross-origin relay requests are refused' } });
  }

  const ct = String(req.headers['content-type'] || '');
  if (!/^application\/json\b/i.test(ct)) return sendJson(res, 415, { error: { message: 'Expected application/json' } });

  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    return sendJson(res, e.code === 413 ? 413 : 400, { error: { message: e.code === 413 ? 'Request body too large' : 'Could not read request' } });
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return sendJson(res, 400, { error: { message: 'Invalid JSON' } });
  }

  let target;
  try {
    target = new URL(String(payload?.url || ''));
  } catch {
    return sendJson(res, 400, { error: { message: 'Invalid target URL' } });
  }
  if (target.username || target.password) return sendJson(res, 421, { error: { message: 'Credentials in URLs are not relayed' } });
  if (!targetAllowed(target)) {
    return sendJson(res, 421, { error: { message: 'This host is not relayed; the browser will try a direct request instead' } });
  }
  const body = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body ?? {});
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) return sendJson(res, 413, { error: { message: 'Upstream request too large' } });

  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  const srcHeaders = payload.headers && typeof payload.headers === 'object' ? payload.headers : {};
  for (const k of Object.keys(srcHeaders)) {
    const lk = k.toLowerCase();
    if (lk === 'authorization' || lk === 'content-type') headers[lk] = String(srcHeaders[k]).replace(/[\r\n]+/g, ' ').slice(0, 4096);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const up = await fetch(target, { method: 'POST', headers, body, signal: ctrl.signal, redirect: 'error' });
    let text = await up.text();
    if (text.length > 2_000_000) text = text.slice(0, 2_000_000);
    res.statusCode = up.status;
    res.setHeader('content-type', up.headers.get('content-type') || 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(text);
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || e.name === 'TimeoutError');
    sendJson(res, aborted ? 504 : 502, {
      error: { message: aborted ? 'The relay timed out waiting for the endpoint' : 'The relay could not reach the endpoint' },
    });
  } finally {
    clearTimeout(timer);
  }
}

function catacodeRelay() {
  return {
    name: 'catacode-relay',
    configureServer(server) {
      server.middlewares.use('/__relay', relayHandler);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/__relay', relayHandler);
    },
  };
}

export default defineConfig({
  plugins: [catacodeRelay()],
  server: { port: 5173 },
  preview: { port: 4173 },
  build: { target: 'es2022', sourcemap: false },
});
