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

/**
 * Replace all image blocks in a request body with their text descriptions.
 * Mutates the body in place and returns a summary.
 *
 * @param {object} body - parsed /v1/messages request body
 * @param {string} [prompt] - task-relevant prompt forwarded to the vision model
 * @param {(b64, mime, prompt) => Promise<string>} [describeFn] - override
 *   the doubao client (used by tests). Defaults to the real doubao client.
 * @returns {Promise<{replaced: number, errors: Array<{index:number, err:string}>}>}
 */
export async function replaceImagesWithDescriptions(body, prompt, describeFn) {
  const describe = describeFn || describeImage;
  const blocks = findImageBlocks(body);
  if (blocks.length === 0) return { replaced: 0, errors: [] };

  const errors = [];
  let replaced = 0;
  log('info', `rescue: replacing ${blocks.length} image block(s) with descriptions`);

  // Process sequentially to keep order stable and avoid hammering Doubao.
  // For high concurrency, swap to Promise.all with a small concurrency limit.
  for (let i = 0; i < blocks.length; i++) {
    const { parent, index, block } = blocks[i];
    const { data, media_type: mime } = block.source;
    try {
      const description = await describe(data, mime, buildPrompt(block, prompt));
      const text = `[图片描述 — 来自 visionpro 救生层,因主模型不支持图像输入自动转文字]\n${description}`;
      // Build replacement, preserving cache_control if it was on the image block
      const replacement = { type: 'text', text };
      if (block.cache_control) replacement.cache_control = block.cache_control;
      parent[index] = replacement;
      replaced++;
    } catch (e) {
      log('error', `doubao failed for image ${i + 1}: ${e.message}`);
      errors.push({ index: i, err: e.message });
      // Replace with a placeholder so the upstream call at least succeeds;
      // the main model will know the image is missing.
      const placeholder = { type: 'text', text: '[图片描述失败: visionpro 救生层调用异常,主模型将看不到此图]' };
      if (block.cache_control) placeholder.cache_control = block.cache_control;
      parent[index] = placeholder;
    }
  }

  return { replaced, errors };
}

/**
 * Decide whether a 400 response from upstream indicates "this model doesn't
 * support image input" -- the specific case we rescue. Looks at the
 * response body for the relevant error string.
 */
export function isImageUnsupported400(status, body) {
  if (status !== 400) return false;
  if (!body) return false;
  // The error shape from Anthropic is:
  //   { type: "error", error: { type: "...", message: "..." } }
  // glm-5.2 returns the same shape with message: "this model does not support image input"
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
