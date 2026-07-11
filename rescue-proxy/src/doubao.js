// src/doubao.js -- Volcano Ark (Doubao) image description client
//
// Calls the OpenAI-compatible /chat/completions endpoint with an image_url
// data URI. Reuses the same VISIONPRO_* env vars the visionpro MCP server
// uses, so configuration is shared.

import { config, log } from './config.js';

/**
 * Send a base64 image to Doubao and return a text description.
 * @param {string} base64Data - base64-encoded image bytes (no data: prefix)
 * @param {string} mime - image MIME type, e.g. "image/png"
 * @param {string} prompt - task-relevant prompt
 * @returns {Promise<string>}
 */
export async function describeImage(base64Data, mime, prompt) {
  if (!config.doubao.apiKey) {
    throw new Error(
      'VISIONPRO_API_KEY not set. Configure it in .env or ~/.visionpro/config.json'
    );
  }

  const url = `${config.doubao.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const dataUri = `data:${mime};base64,${base64Data}`;

  const body = {
    model: config.doubao.model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUri } },
          {
            type: 'text',
            text:
              prompt ||
              '请用中文详细描述这张图的内容,包括文字、图表、布局、关键数据点。如果是错误/异常截图,重点指出错误信息和原因。',
          },
        ],
      },
    ],
    max_tokens: 1024,
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.timeouts.doubaoMs);

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.doubao.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Doubao API ${resp.status}: ${text.slice(0, 500)}`);
  }

  const j = await resp.json();
  const content = j?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error(`Doubao returned empty content: ${JSON.stringify(j).slice(0, 300)}`);
  }
  log('debug', `doubao described ${base64Data.length} bytes -> ${content.length} chars`);
  return content.trim();
}
