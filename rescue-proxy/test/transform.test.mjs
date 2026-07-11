// test/transform.test.mjs -- unit tests for transform.js
//
// Run with: node test/transform.test.mjs
// No external deps. Mocks the doubao client so tests are offline.

import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { findImageBlocks, countImages, replaceImagesWithDescriptions, isImageUnsupported400 } from '../src/transform.js';
import { describeImage as realDescribeImage } from '../src/doubao.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function makeUserMessageWithImage() {
  return {
    model: 'glm-5.2:cloud',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看看这张图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
        ],
      },
    ],
  };
}

function makeToolResultWithImage() {
  return {
    model: 'glm-5.2:cloud',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '看看 notebook' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'Read',
            input: { file_path: '/tmp/x.ipynb' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'text', text: 'cell 0' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
            ],
          },
        ],
      },
    ],
  };
}

function makeMultiImageWithCacheControl() {
  return {
    model: 'glm-5.2:cloud',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 }, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'compare', cache_control: { type: 'ephemeral' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG_B64 } },
        ],
      },
    ],
  };
}

// --- findImageBlocks / countImages ---

assert.equal(countImages(makeUserMessageWithImage()), 1, 'user single image');
assert.equal(countImages(makeToolResultWithImage()), 1, 'tool_result nested image');
assert.equal(countImages(makeMultiImageWithCacheControl()), 2, 'multi image');
assert.equal(countImages({ messages: [] }), 0, 'empty');
assert.equal(countImages({}), 0, 'no messages');
assert.equal(countImages(null), 0, 'null body');

console.log('OK   findImageBlocks basic cases');

// --- isImageUnsupported400 ---

assert.equal(isImageUnsupported400(400, { error: { message: 'this model does not support image input' } }), true, 'glm-style message');
assert.equal(isImageUnsupported400(400, { error: { message: 'Image input not supported' } }), true, 'case insensitive');
assert.equal(isImageUnsupported400(400, { message: 'unsupported media type' }), true, 'unsupported media');
assert.equal(isImageUnsupported400(400, { error: { message: 'rate limited' } }), false, 'non-image 400');
assert.equal(isImageUnsupported400(500, { error: { message: 'image' } }), false, '500 not matched');
assert.equal(isImageUnsupported400(400, null), false, 'null body');

console.log('OK   isImageUnsupported400 pattern matching');

// --- replaceImagesWithDescriptions with mocked doubao ---
//
// ESM module exports are read-only, so we don't monkey-patch. Instead
// replaceImagesWithDescriptions accepts a describeFn override parameter.

const SUCCESS = () => Promise.resolve('mocked image description');
const FAIL = () => Promise.reject(new Error('doubao down'));

{
  const body = makeUserMessageWithImage();
  const { replaced, errors } = await replaceImagesWithDescriptions(body, undefined, SUCCESS);
  assert.equal(replaced, 1, 'replaced count');
  assert.equal(errors.length, 0);
  assert.equal(body.messages[0].content[1].type, 'text', 'replaced with text');
  assert.match(body.messages[0].content[1].text, /mocked image description/);
  assert.equal(body.messages[0].content[1].cache_control, undefined, 'no cache_control was set on original');
  console.log('OK   replaceImages: user single image');
}

{
  const body = makeToolResultWithImage();
  const { replaced } = await replaceImagesWithDescriptions(body, undefined, SUCCESS);
  assert.equal(replaced, 1, 'replaced tool_result image');
  // The image was nested in messages[2].content[0].content[1]
  const toolResult = body.messages[2].content[0];
  assert.equal(toolResult.content[1].type, 'text', 'replaced with text');
  console.log('OK   replaceImages: tool_result nested');
}

{
  const body = makeMultiImageWithCacheControl();
  const { replaced } = await replaceImagesWithDescriptions(body, undefined, SUCCESS);
  assert.equal(replaced, 2, 'replaced both');
  // First image had cache_control, must be preserved
  assert.deepEqual(body.messages[0].content[0].cache_control, { type: 'ephemeral' }, 'cache_control preserved on img->text');
  // Second image had no cache_control, no leak
  assert.equal(body.messages[0].content[2].cache_control, undefined, 'no spurious cache_control');
  console.log('OK   replaceImages: cache_control preserved');
}

{
  const body = makeUserMessageWithImage();
  const { replaced, errors } = await replaceImagesWithDescriptions(body, undefined, FAIL);
  assert.equal(replaced, 0, 'failed replacement does not increment');
  assert.equal(errors.length, 1, 'one error recorded');
  // Block was still replaced (with placeholder) so the request can succeed
  assert.equal(body.messages[0].content[1].type, 'text', 'still replaced on error');
  assert.match(body.messages[0].content[1].text, /失败/);
  console.log('OK   replaceImages: graceful failure');
}

{
  const body = { messages: [{ role: 'user', content: [{ type: 'text', text: 'no images' }] }] };
  const { replaced } = await replaceImagesWithDescriptions(body, undefined, SUCCESS);
  assert.equal(replaced, 0, 'no images, no replacements');
  console.log('OK   replaceImages: no images, no-op');
}

console.log('\nAll transform tests passed.');
