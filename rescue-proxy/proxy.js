#!/usr/bin/env node
// proxy.js -- Anthropic-compatible reverse proxy with image-rescue on 400
//
// All requests pass through unchanged unless the upstream returns a 400
// error indicating the model doesn't support image input. In that case
// we scan the request body, replace image blocks with text descriptions
// from Doubao, and re-send. Both non-stream (JSON) and stream (SSE)
// responses are handled; SSE responses are peeked for an upfront
// `event: error` image-unsupported chunk before switching to pass-through.
//
// Robustness: every request is wrapped in a try/catch that always ends the
// response, upstream reads are guarded by an idle timeout (a stalled
// connection aborts instead of hanging forever), and an unhandledRejection
// logs without crashing the process (a supervisor restarts on hard crashes).

import express from 'express';
import { config, log } from './src/config.js';
import {
  findImageBlocks,
  isImageUnsupported400,
  isImageUnsupportedMessage,
  replaceImagesWithDescriptions,
} from './src/transform.js';

const app = express();

// Multi-page PDFs can carry tens of MB of base64; 200MB removes the proxy as
// the cliff. Tune via BODY_LIMIT_MB.
app.use(express.json({ limit: `${config.bodyLimitMb}mb` }));

app.get('/', (_req, res) => {
  res.json({
    name: 'visionpro-proxy',
    version: '0.1.0',
    upstream: config.upstreamUrl,
    upstreamSource: config.upstreamSource,
    doubaoModel: config.doubao.model,
    pid: process.pid,
    uptime: process.uptime(),
  });
});

app.get('/health', (_req, res) => res.json({ ok: true }));

const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
  'cookie', // do not forward session cookies to upstream
]);

function filterHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function copyUpstreamHeaders(upstreamResp, res) {
  for (const [k, v] of upstreamResp.headers.entries()) {
    if (k.toLowerCase() === 'content-encoding') continue; // body is already decoded
    if (k.toLowerCase() === 'content-length') continue;   // we set it ourselves
    if (k.toLowerCase() === 'transfer-encoding') continue;
    res.setHeader(k, v);
  }
}

function isStreamResponse(resp) {
  const ct = resp.headers.get('content-type') || '';
  return ct.includes('text/event-stream');
}

/**
 * Forward a request to upstream with an optional body override and abort
 * signal. Returns the upstream fetch Response.
 */
async function fetchUpstream(req, body, signal) {
  const url = config.upstreamUrl + req.originalUrl.replace(/^\/v1/, '/v1');
  const headers = filterHeaders(req.headers);
  return fetch(url, {
    method: req.method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
}

/**
 * Read a non-stream upstream body, with an idle timeout so a stalled body
 * download can't hang the request. Returns { bytes, json }.
 */
async function readUpstreamBody(resp) {
  const buf = await readBodyWithIdleTimeout(resp, config.timeouts.upstreamMs);
  return {
    bytes: buf,
    json: (() => {
      const ct = resp.headers.get('content-type') || '';
      if (!ct.includes('json')) return null;
      try { return JSON.parse(buf.toString('utf8')); }
      catch { return null; }
    })(),
  };
}

/**
 * Consume the whole body of a (non-stream) response with an idle timeout.
 */
async function readBodyWithIdleTimeout(resp, idleMs) {
  if (!idleMs || idleMs <= 0) {
    return Buffer.from(await resp.arrayBuffer());
  }
  const reader = resp.body?.getReader?.();
  if (!reader) return Buffer.from(await resp.arrayBuffer());
  const chunks = [];
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { try { reader.cancel('idle-timeout'); } catch {} }, idleMs); };
  try {
    arm();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      arm();
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
    try { reader.cancel(); } catch {}
  }
}

/**
 * Peek the first complete SSE event from a reader without consuming the
 * rest. Returns { raw: Buffer (all bytes seen so far), event, dataJson }.
 * Stops at the first `\n\n` boundary, or when PEEK_MAX bytes seen, or on
 * stream end / idle timeout. The caller must flush `raw` if it decides to
 * pass through.
 */
const PEEK_MAX = 64 * 1024;

async function peekFirstSseEvent(reader, idleMs) {
  const chunks = [];
  let total = 0;
  let timer;
  const arm = () => { clearTimeout(timer); if (idleMs > 0) timer = setTimeout(() => { try { reader.cancel('idle-timeout'); } catch {} }, idleMs); };
  let timedOut = false;
  try {
    arm();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      arm();
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      total += chunk.length;
      const joined = Buffer.concat(chunks).toString('utf8');
      const boundary = joined.indexOf('\n\n');
      if (boundary !== -1) {
        // We have at least one full event. Parse it.
        return parseSseEvent(joined.slice(0, boundary), chunks);
      }
      if (total >= PEEK_MAX) {
        return { raw: Buffer.concat(chunks), event: null, dataJson: null, timedOut };
      }
    }
    return { raw: Buffer.concat(chunks), event: null, dataJson: null, timedOut };
  } catch (e) {
    if (/abort|cancel|idle/i.test(String(e?.message || e))) timedOut = true;
    return { raw: Buffer.concat(chunks), event: null, dataJson: null, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

function parseSseEvent(eventText, chunks) {
  let event = null;
  let dataStr = '';
  for (const line of eventText.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
  }
  let dataJson = null;
  if (dataStr) { try { dataJson = JSON.parse(dataStr); } catch { dataJson = null; } }
  return { raw: Buffer.concat(chunks), event, dataJson, timedOut: false };
}

/**
 * Pass-through a reader to res with an idle timeout. Each chunk resets the
 * timer, so a long but steadily-streaming response is never cut.
 */
async function pipeStream(reader, res, idleMs) {
  let timer;
  const arm = () => { clearTimeout(timer); if (idleMs > 0) timer = setTimeout(() => { try { reader.cancel('idle-timeout'); } catch {} }, idleMs); };
  try {
    arm();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      arm();
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
    }
  } catch (e) {
    if (/abort|cancel|idle/i.test(String(e?.message || e))) {
      log('warn', `upstream stream idle for ${idleMs}ms -> aborting (client sees truncated response)`);
    } else {
      log('warn', `stream read ended: ${e?.message || e}`);
    }
  } finally {
    clearTimeout(timer);
    try { reader.cancel(); } catch {}
    res.end();
  }
}

async function writeFlush(res, buf) {
  if (buf && buf.length) {
    if (!res.write(buf)) await new Promise((r) => res.once('drain', r));
  }
}

/**
 * Core request handler. `depth` guards against rescue loops: a rescued
 * retry is dispatched at depth+1 and never rescues again.
 */
async function handleRequest(req, res, body, depth = 0) {
  const imageCount = findImageBlocks(body).length;
  log('info', `${req.method} ${req.originalUrl} | model=${body?.model} | images=${imageCount}${depth ? ` | retry=${depth}` : ''}`);

  // Header-phase timeout: abort if upstream never sends headers.
  const ctrl = new AbortController();
  const headerTimer = config.timeouts.upstreamMs > 0
    ? setTimeout(() => ctrl.abort(), config.timeouts.upstreamMs)
    : null;

  let upstreamResp;
  try {
    upstreamResp = await fetchUpstream(req, body, ctrl.signal);
  } catch (e) {
    if (headerTimer) clearTimeout(headerTimer);
    const aborted = e?.name === 'AbortError' || /abort|timeout/i.test(String(e?.message || e));
    log('error', `upstream fetch failed${aborted ? ' (idle timeout)' : ''}: ${e?.message || e}`);
    if (!res.headersSent) {
      res.status(502).json({ type: 'error', error: { type: aborted ? 'upstream_timeout' : 'upstream_unreachable', message: String(e?.message || e) } });
    } else {
      try { res.end(); } catch {}
    }
    return;
  }
  if (headerTimer) clearTimeout(headerTimer);

  if (!isStreamResponse(upstreamResp)) {
    return handleNonStream(req, res, body, upstreamResp, imageCount, depth);
  }
  return handleStream(req, res, body, upstreamResp, imageCount, depth);
}

async function handleNonStream(req, res, body, upstreamResp, imageCount, depth) {
  let bytes;
  let json;
  try {
    ({ bytes, json } = await readUpstreamBody(upstreamResp));
  } catch (e) {
    log('error', `upstream body read failed: ${e?.message || e}`);
    if (!res.headersSent) {
      res.status(502).json({ type: 'error', error: { type: 'upstream_read_failed', message: String(e?.message || e) } });
    } else {
      try { res.end(); } catch {}
    }
    return;
  }

  if (
    upstreamResp.status === 400 &&
    isImageUnsupported400(upstreamResp.status, json) &&
    imageCount > 0 &&
    depth === 0
  ) {
    const rescued = await tryRescue(req, res, body, imageCount, depth);
    if (rescued) return;
    // rescue could not run / failed -> return the original 400 below
  }

  res.status(upstreamResp.status);
  copyUpstreamHeaders(upstreamResp, res);
  return res.end(bytes);
}

async function handleStream(req, res, body, upstreamResp, imageCount, depth) {
  res.status(upstreamResp.status);
  copyUpstreamHeaders(upstreamResp, res);

  const reader = upstreamResp.body?.getReader?.();
  if (!reader) {
    // No body to stream (empty 204/304 or unusual). Just end.
    return res.end();
  }

  // Only peek for a rescuable error when there are images and we haven't
  // already retried. imageCount===0 streams pass straight through (fast path).
  if (imageCount > 0 && depth === 0) {
    const peek = await peekFirstSseEvent(reader, config.timeouts.upstreamMs);
    if (peek.event === 'error' && isImageUnsupportedMessage(peek.dataJson)) {
      log('warn', `upstream SSE error image-unsupported with ${imageCount} image(s) -> triggering rescue`);
      try { await reader.cancel(); } catch {}
      const rescued = await tryRescue(req, res, body, imageCount, depth);
      if (rescued) return;
      // rescue failed: best-effort flush the peeked error bytes and end
      await writeFlush(res, peek.raw);
      return res.end();
    }
    // Not a rescuable error: flush peeked bytes, continue pass-through.
    await writeFlush(res, peek.raw);
  }

  return pipeStream(reader, res, config.timeouts.upstreamMs);
}

/**
 * Replace images in `body` with descriptions and re-dispatch at depth+1.
 * Returns true if a retry response was dispatched (caller must not write
 * anything else), false if rescue could not start (caller should return the
 * original error response).
 */
async function tryRescue(req, res, body, imageCount, depth) {
  log('warn', `rescue triggered (depth ${depth}) for ${imageCount} image(s)`);
  try {
    const { replaced, errors } = await replaceImagesWithDescriptions(body, extractTaskHint(body));
    log('info', `rescue: replaced ${replaced}/${imageCount} (errors: ${errors.length})`);
  } catch (e) {
    log('error', `rescue transform failed: ${e?.message || e}`);
    return false;
  }
  try {
    await handleRequest(req, res, body, depth + 1);
    return true;
  } catch (e) {
    log('error', `rescue retry failed: ${e?.message || e}`);
    // Response may already be partially written; end it.
    try { if (!res.writableEnded) res.end(); } catch {}
    return true;
  }
}

/**
 * Extract a short task hint from the last user message to forward to the
 * vision model. Helps Doubao produce a context-aware description.
 */
function extractTaskHint(body) {
  if (!body?.messages?.length) return undefined;
  const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) return undefined;
  const content = Array.isArray(lastUser.content) ? lastUser.content : [lastUser.content];
  const text = content
    .filter((b) => b?.type === 'text' && b.text)
    .map((b) => b.text)
    .join('\n')
    .slice(-500);
  return text || undefined;
}

app.post(/^\/v1\/.*/, async (req, res) => {
  try {
    await handleRequest(req, res, req.body);
  } catch (e) {
    log('error', `unhandled route error: ${e?.stack || e?.message || e}`);
    if (!res.headersSent) {
      try {
        res.status(500).json({ type: 'error', error: { type: 'proxy_internal_error', message: String(e?.message || e) } });
      } catch {
        try { res.end(); } catch {}
      }
    } else {
      try { res.end(); } catch {}
    }
  }
});

/**
 * Best-effort upstream reachability probe at startup. Any HTTP response
 * (even 404) counts as reachable; only a connection failure fails.
 */
async function probeUpstream() {
  const idleMs = Math.min(config.timeouts.upstreamMs || 8000, 8000);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), idleMs);
  try {
    const r = await fetch(config.upstreamUrl, { method: 'GET', signal: ctrl.signal });
    clearTimeout(t);
    log('info', `  upstream probe: reachable (HTTP ${r.status})`);
    return true;
  } catch (e) {
    clearTimeout(t);
    log('error', `  upstream probe: UNREACHABLE -> ${e?.message || e}`);
    return false;
  }
}

let server;
async function boot() {
  log('info', `visionpro-proxy starting`);
  log('info', `  upstream:  ${config.upstreamUrl}  [${config.upstreamSource}]`);
  log('info', `  doubao:    ${config.doubao.model} @ ${config.doubao.baseUrl}`);
  log('info', `  api key:   ${config.doubao.apiKey ? 'set' : 'MISSING'}`);
  log('info', `  timeouts:  upstream idle=${config.timeouts.upstreamMs}ms, doubao=${config.timeouts.doubaoMs}ms`);
  log('info', `  body limit: ${config.bodyLimitMb}MB`);

  const ok = await probeUpstream();
  if (!ok && config.requireUpstreamUp) {
    log('error', `REQUIRE_UPSTREAM_UP=true and upstream unreachable -> refusing to listen (supervisor will retry).`);
    process.exit(1);
  }
  if (!ok) {
    log('warn', `upstream unreachable but REQUIRE_UPSTREAM_UP=false -> starting anyway (requests will 502 until upstream is back).`);
  }

  server = app.listen(config.port, config.host, () => {
    log('info', `visionpro-proxy listening on http://${config.host}:${config.port}`);
  });
}

boot().catch((e) => {
  log('error', `boot failed: ${e?.stack || e?.message || e}`);
  process.exit(1);
});

process.on('SIGTERM', () => { try { server?.close(() => process.exit(0)); } catch { process.exit(0); } });
process.on('SIGINT', () => { try { server?.close(() => process.exit(0)); } catch { process.exit(0); } });

// Log stray rejected promises without crashing the proxy out from under
// live Claude Code sessions. A supervisor handles real crash-restart.
process.on('unhandledRejection', (reason) => {
  log('error', `unhandledRejection (suppressed, process kept alive): ${reason?.stack || reason}`);
});
process.on('uncaughtException', (err) => {
  log('error', `uncaughtException (exiting so supervisor can restart): ${err?.stack || err}`);
  process.exit(1);
});