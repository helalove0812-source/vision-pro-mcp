#!/usr/bin/env node
// proxy.js -- Anthropic-compatible reverse proxy with image-rescue on 400
//
// All requests pass through unchanged unless the upstream returns a 400
// error indicating the model doesn't support image input. In that case
// we scan the request body, replace image blocks with text descriptions
// from Doubao, and re-send. Stream responses (SSE) are forwarded chunk
// by chunk; non-stream JSON responses are forwarded as a single body.

import express from 'express';
import { config, log } from './src/config.js';
import { findImageBlocks, isImageUnsupported400, replaceImagesWithDescriptions } from './src/transform.js';

const app = express();

// Generous limit: a 10MB image embedded in a 200KB prompt is already
// realistic; 50MB lets several large images through at once.
app.use(express.json({ limit: '50mb' }));

app.get('/', (_req, res) => {
  res.json({
    name: 'visionpro-proxy',
    version: '0.1.0',
    upstream: config.upstreamUrl,
    doubaoModel: config.doubao.model,
    pid: process.pid,
    uptime: process.uptime(),
  });
});

app.get('/health', (_req, res) => res.json({ ok: true }));

/**
 * Forward a request to upstream with an optional body override. Returns
 * the upstream fetch Response (caller decides how to stream it back).
 */
async function fetchUpstream(req, body) {
  const url = config.upstreamUrl + req.originalUrl.replace(/^\/v1/, '/v1');
  const headers = filterHeaders(req.headers);
  return fetch(url, {
    method: req.method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function isStreamResponse(resp) {
  const ct = resp.headers.get('content-type') || '';
  return ct.includes('text/event-stream');
}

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

/**
 * Read upstream's response body so we can inspect it for 400-image error.
 * If the response is SSE, we can't easily detect mid-stream errors here
 * (they come in as `event: error` chunks), so for SSE we just pass through
 * without rescue. The rescue path is only for non-stream 400 responses,
 * which is the common case for image input errors (Anthropic rejects them
 * upfront before streaming starts).
 */
async function readUpstreamBody(resp) {
  const buf = await resp.arrayBuffer();
  return {
    bytes: Buffer.from(buf),
    json: (() => {
      const ct = resp.headers.get('content-type') || '';
      if (!ct.includes('json')) return null;
      try { return JSON.parse(Buffer.from(buf).toString('utf8')); }
      catch { return null; }
    })(),
  };
}

app.post(/^\/v1\/.*/, async (req, res) => {
  const body = req.body;
  const imageCount = findImageBlocks(body).length;
  log('info', `${req.method} ${req.originalUrl} | model=${body?.model} | images=${imageCount}`);

  // First pass-through attempt
  let upstreamResp;
  try {
    upstreamResp = await fetchUpstream(req, body);
  } catch (e) {
    log('error', `upstream fetch failed: ${e.message}`);
    return res.status(502).json({
      type: 'error',
      error: { type: 'upstream_unreachable', message: e.message },
    });
  }

  // For non-stream: inspect body and rescue if needed
  if (!isStreamResponse(upstreamResp)) {
    const { bytes, json } = await readUpstreamBody(upstreamResp);

    if (
      upstreamResp.status === 400 &&
      isImageUnsupported400(upstreamResp.status, json) &&
      imageCount > 0
    ) {
      log('warn', `upstream 400 image-unsupported with ${imageCount} image(s) -> triggering rescue`);
      try {
        const { replaced, errors } = await replaceImagesWithDescriptions(
          body,
          extractTaskHint(body)
        );
        log('info', `rescue: replaced ${replaced}/${imageCount} (errors: ${errors.length})`);

        const retryResp = await fetchUpstream(req, body);
        res.status(retryResp.status);
        copyUpstreamHeaders(retryResp, res);
        const retryBuf = Buffer.from(await retryResp.arrayBuffer());
        return res.end(retryBuf);
      } catch (e) {
        log('error', `rescue failed: ${e.message}`);
        // Fall through: return the original 400 to the client
      }
    }

    // Pass-through (success or non-image error)
    res.status(upstreamResp.status);
    copyUpstreamHeaders(upstreamResp, res);
    return res.end(bytes);
  }

  // Stream response: just pipe through. (SSE image-rescue is out of scope.)
  res.status(upstreamResp.status);
  copyUpstreamHeaders(upstreamResp, res);
  const reader = upstreamResp.body.getReader();
  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
    }
  } finally {
    res.end();
  }
});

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

const server = app.listen(config.port, config.host, () => {
  log('info', `visionpro-proxy listening on http://${config.host}:${config.port}`);
  log('info', `  upstream:  ${config.upstreamUrl}`);
  log('info', `  doubao:    ${config.doubao.model} @ ${config.doubao.baseUrl}`);
  log('info', `  api key:   ${config.doubao.apiKey ? 'set' : 'MISSING'}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
