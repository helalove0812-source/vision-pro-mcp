// src/transform.js -- find image blocks in a request, replace them with text
//
// Anthropic /v1/messages body shape (simplified):
//   { model, messages: [{ role, content: [...] }, ...], system, ... }
//
// Image content blocks can appear in:
//   - messages[].content[]                                  (user text+image)
//   - messages[].content[].content[]                        (assistant tool_use + tool_result nested)
//   - messages[].content[].input[]                          (function_results / future)
//
// Each image block looks like:
//   { type: "image", source: { type: "base64", media_type: "image/png", data: "..." } }
//
// We replace each with:
//   { type: "text", text: "<doubao description>", cache_control: <preserve original if any> }
//
// Critical: cache_control must be preserved verbatim on the replacement
// block, or prompt caching breaks (cache keys are content-derived).

import { describeImage } from './doubao.js';
import { log } from './config.js';

// Doubao rejects any image whose smallest dimension is < 14px with a 400
// ("Image dimensions are too small. Minimum allowed dimension: 14 pixels").
// Read of a PDF occasionally injects 1x1 spacer/failed-render blocks; calling
// doubao on them just wastes a round-trip and logs an error every turn, so we
// short-circuit them to a placeholder without ever calling the vision model.
const MIN_IMAGE_DIM = 14;

/**
 * Recursively walk a value, returning the list of (parent, index, block)
 * tuples where block is an image content block. The parent is the array
 * containing the block, and index is its position in that array. This lets
 * us replace the block in place without losing context.
 */
function findImageBlocksInArray(arr, results = []) {
  if (!Array.isArray(arr)) return results;
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (item && typeof item === 'object') {
      if (item.type === 'image' && item.source?.type === 'base64' && item.source?.data) {
        results.push({ parent: arr, index: i, block: item });
        continue; // do not recurse into the image block itself
      }
      // Recurse into common nested content shapes
      if (Array.isArray(item.content)) findImageBlocksInArray(item.content, results);
      if (Array.isArray(item.input)) findImageBlocksInArray(item.input, results);
    }
  }
  return results;
}

/**
 * Find all image content blocks in a /v1/messages request body.
 * @returns {Array<{parent: Array, index: number, block: object}>}
 */
export function findImageBlocks(body) {
  if (!body || !Array.isArray(body.messages)) return [];
  return findImageBlocksInArray(body.messages);
}

/**
 * Count image blocks without walking the tree again. Cheap.
 */
export function countImages(body) {
  return findImageBlocks(body).length;
}

/**
 * Probe decoded image dimensions from raw bytes (no image lib). Supports
 * PNG / JPEG / GIF / BMP. Returns { w, h } or null when not recognized.
 */
function probeImageSize(bytes) {
  if (!bytes || bytes.length < 16) return null;
  // PNG: 89 50 4E 47; width@16 BE, height@20 BE
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) };
  }
  // GIF: "GIF8"; width@6 LE, height@8 LE
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { w: bytes.readUInt16LE(6), h: bytes.readUInt16LE(8) };
  }
  // BMP: "BM"; width@18 LE (u32), height@22 LE (u32, may be negative)
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { w: Math.abs(bytes.readInt32LE(18)), h: Math.abs(bytes.readInt32LE(22)) };
  }
  // JPEG: scan for SOF marker (FFC0..FFCF, excluding C4/C8/CC), read height@3 BE, width@5 BE
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      while (i < bytes.length && bytes[i] !== 0xff) i++;
      if (i + 1 >= bytes.length) break;
      const marker = bytes[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: bytes.readUInt16BE(i + 5), w: bytes.readUInt16BE(i + 7) };
      }
      // Other markers carry a length; skip past them.
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const segLen = bytes.readUInt16BE(i + 2);
      i += 2 + segLen;
    }
  }
  return null;
}

/**
 * Build a context-aware prompt for Doubao. We don't know the user's actual
 * prompt (it's elsewhere in the message), so we use a generic but task-
 * oriented instruction. The vision model produces a self-contained
 * description that the main model can act on.
 */
function buildPrompt(block, ctxPrompt) {
  if (ctxPrompt) return ctxPrompt;
  return (
    '请用中文详细描述这张图的内容。如果包含文字、代码、错误信息、图表、布局、关键数据点,'
    + '请逐项列出。如果是错误/异常截图,重点指出错误信息和原因。'
    + '回复限 800 字以内,使用纯文本,不要 markdown 标题。'
  );
}

function placeholderBlock(text, block) {
  const p = { type: 'text', text };
  if (block.cache_control) p.cache_control = block.cache_control;
  return p;
}

/**
 * Run an async worker over items with a small concurrency bound. Preserves
 * per-item results by original index.
 */
async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function drain() {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await worker(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, () => drain()));
  return results;
}

/**
 * Replace all image blocks in a request body with their text descriptions.
 * Mutates the body in place and returns a summary.
 *
 * - Images below MIN_IMAGE_DIM are short-circuited to a placeholder (counted
 *   as `skipped`) without calling the vision model.
 * - Remaining images are described with bounded concurrency (3) to keep
 *   multi-page PDF rescue fast without hammering the vision backend.
 *
 * @param {object} body - parsed /v1/messages request body
 * @param {string} [prompt] - task-relevant prompt forwarded to the vision model
 * @param {(b64, mime, prompt) => Promise<string>} [describeFn] - override
 *   the doubao client (used by tests). Defaults to the real doubao client.
 * @returns {Promise<{replaced: number, skipped: number, errors: Array<{index:number, err:string}>}>}
 */
export async function replaceImagesWithDescriptions(body, prompt, describeFn) {
  const describe = describeFn || describeImage;
  const blocks = findImageBlocks(body);
  if (blocks.length === 0) return { replaced: 0, skipped: 0, errors: [] };

  let replaced = 0;
  let skipped = 0;
  const errors = [];
  log('info', `rescue: processing ${blocks.length} image block(s) (concurrency 3)`);

  await runPool(blocks, 3, async (entry, i) => {
    const { parent, index, block } = entry;
    const { data, media_type: mime } = block.source;

    // Size guard: decode the base64 once and skip sub-minimum images.
    let size = null;
    try {
      const bytes = Buffer.from(data, 'base64');
      size = probeImageSize(bytes);
    } catch {
      // corrupt base64 -- let the describe call surface the real error
    }
    if (size && (size.w < MIN_IMAGE_DIM || size.h < MIN_IMAGE_DIM)) {
      log('warn', `rescue: image ${i + 1} too small (${size.w}x${size.h} < ${MIN_IMAGE_DIM}px) -> placeholder, no doubao call`);
      parent[index] = placeholderBlock(
        `[图片占位 — visionpro 救生层:该图为 ${size.w}x${size.h} 像素,低于视觉模型最小支持尺寸,无法描述,已跳过]`,
        block,
      );
      skipped++;
      return;
    }

    try {
      const description = await describe(data, mime, buildPrompt(block, prompt));
      const text = `[图片描述 — 来自 visionpro 救生层,因主模型不支持图像输入自动转文字]\n${description}`;
      parent[index] = placeholderBlock(text, block);
      replaced++;
    } catch (e) {
      log('error', `doubao failed for image ${i + 1}: ${e.message}`);
      errors.push({ index: i, err: e.message });
      // Replace with a placeholder so the upstream call at least succeeds;
      // the main model will know the image is missing.
      parent[index] = placeholderBlock(
        '[图片描述失败: visionpro 救生层调用异常,主模型将看不到此图]',
        block,
      );
    }
  });

  return { replaced, skipped, errors };
}

/**
 * Decide whether an error body indicates "this model doesn't support image
 * input" -- the specific case we rescue. Independent of HTTP status, so it
 * works for both a JSON 400 and an SSE `event: error` chunk.
 */
export function isImageUnsupportedMessage(body) {
  if (!body) return false;
  // The error shape from Anthropic / glm-5.2 is:
  //   { type: "error", error: { type: "...", message: "..." } }
  const msg = (
    body?.error?.message ||
    body?.message ||
    (typeof body === 'string' ? body : '')
  );
  if (typeof msg !== 'string') return false;
  const m = msg.toLowerCase();
  return (
    m.includes('does not support image') ||
    m.includes('image input') ||
    m.includes('unsupported media') ||
    m.includes('no image support')
  );
}

/**
 * Status-gated variant for non-stream 400 responses.
 */
export function isImageUnsupported400(status, body) {
  if (status !== 400) return false;
  return isImageUnsupportedMessage(body);
}