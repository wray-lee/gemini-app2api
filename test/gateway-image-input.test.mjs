// Synthetic images and loopback HTTP2 only. No Google, App, user files or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { deflateSync } from 'node:zlib';
import { normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt, PROMPT_MAX_BYTES, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.mjs';
import { measurePromptImagePayload } from '../src/openai-usage.mjs';
import { decodeImageDataUrl, decodeImageBytes, decodeMediaBytes, createValidatedImageCache, collectImageInputs, normalizeImageUrl, createCrc32, jsCrc32, hasCanonicalBase64Tail, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES, MAX_GIF_BLOCKS, MAX_GIF_SUBBLOCKS } from '../src/image-input.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { buildClientGenerate, GrpcMessageReader, frameGrpcMessage, NATIVE_ATTACHMENT_EXTENSIONS } from '../native-wire/robin-current.mjs';
import { parse } from '../native-wire/protobuf.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';
import { uploadNativeImages, createImageBlobCache } from '../src/gateway/image-upload.mjs';
import { buildContinuationPlan } from '../src/gateway/continuation-cache.mjs';
import { protocolError } from '../src/tool-protocol.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { fixture, textFrame, tools, toolBlock } from './gateway-fixture.mjs';

const url = (data, mime = 'image/png') => `data:${mime};base64,${data.toString('base64')}`;
function pngChunk(type, data) {
  const bytes = Buffer.concat([Buffer.from(type), data]), header = Buffer.alloc(4), tail = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([header, bytes, tail]);
}
function png({ width = 1, height = 1, padding = 0, animated = false } = {}) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header), ...(animated ? [pngChunk('acTL', Buffer.alloc(8))] : []), ...(padding ? [pngChunk('tEXt', Buffer.alloc(padding, 65))] : []), pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))), pngChunk('IEND', Buffer.alloc(0))]);
}
const PNG = png();
// Independent 1x1 red JPEG/WebP encoded once with Pillow; no runtime image dependency.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z', 'base64');
const WEBP = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=', 'base64');
// Independent Pillow-encoded 1x1 red GIF87a and 4x4 2-frame animated GIF89a (NETSCAPE2.0 + GCE + cropped LCT frame).
const GIF = Buffer.from('R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==', 'base64');
const GIF_ANIM = Buffer.from('R0lGODlhBAAEAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAABAAEAAAICQABCBxIsCCAgAAh+QQBCgADACwCAAIAAgACAIEA/wD/AAAAAP8AAAAIBwABDBggICAAOw==', 'base64');
function makeGif({ version = 'GIF89a', width = 1, height = 1, gct = true, frames = [{ w: 1, h: 1, minCodeSize: 2, lzw: [0x44, 0x01] }], extensions = [], trailer = true, trailing = null } = {}) {
  const parts = [Buffer.from(version, 'latin1')];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = gct ? 0x80 : 0x00;
  parts.push(lsd);
  if (gct) parts.push(Buffer.from([0, 0, 0, 255, 255, 255]));
  for (const ext of extensions) parts.push(ext);
  for (const frame of frames) {
    if (frame.gce) parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00]));
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(frame.left ?? 0, 1);
    desc.writeUInt16LE(frame.top ?? 0, 3);
    desc.writeUInt16LE(frame.w, 5);
    desc.writeUInt16LE(frame.h, 7);
    desc[9] = frame.lct ? 0x80 : 0x00;
    parts.push(desc);
    if (frame.lct) parts.push(Buffer.from([255, 0, 0, 0, 255, 0]));
    parts.push(Buffer.from([frame.minCodeSize ?? 2]));
    const lzw = Buffer.from(frame.lzw ?? [0x44, 0x01]);
    if (lzw.length) parts.push(Buffer.from([lzw.length]), lzw);
    parts.push(Buffer.from([0x00]));
  }
  if (trailer) parts.push(Buffer.from([0x3b]));
  if (trailing) parts.push(Buffer.from(trailing));
  return Buffer.concat(parts);
}
const image = (value = url(PNG), detail) => ({ type: 'image_url', image_url: { url: value, ...(detail === undefined ? {} : { detail }) } });
const user = (parts = [image()]) => ({ role: 'user', content: parts });
const rejected = (fn, code, status = 400) => assert.throws(fn, e => e.code === code && e.status === status && !e.message.includes('data:') && !e.message.includes('127.0.0.1'));
const field = (bytes, n) => parse(bytes).find(f => f.number === n)?.payload;
const scalar = bytes => bytes?.reduce((n, b, i) => n + (b & 127) * 2 ** (7 * i), 0);

test('PNG/JPEG/WebP/GIF bytes, MIME and dimensions are validated without rendering', () => {
  for (const [bytes, mime] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [WEBP, 'image/webp'], [GIF, 'image/gif']]) {
    const decoded = decodeImageDataUrl(url(bytes, mime));
    assert.equal(decoded.mimeType, mime); assert.equal(decoded.width, 1); assert.equal(decoded.height, 1); assert.deepEqual(decoded.data, bytes);
  }
  assert.equal(decodeImageDataUrl(url(PNG, 'IMAGE/PNG')).mimeType, 'image/png');
  assert.equal(decodeImageDataUrl(url(GIF, 'IMAGE/GIF')).mimeType, 'image/gif');
});

test('remote/file URLs, noncanonical base64, MIME mismatch, truncation and animation fail safely', () => {
  for (const value of ['https://127.0.0.1/private', 'http://example.invalid/a.png', 'file:///tmp/a.png', 'blob:fixture']) rejected(() => decodeImageDataUrl(value), 'UNSUPPORTED_IMAGE_URL');
  for (const value of ['data:image/png;base64,', 'data:image/png;base64,AAAA\n', 'data:image/png;base64,AB==', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/bmp;base64,Qk0=']) rejected(() => decodeImageDataUrl(value), 'INVALID_IMAGE_DATA_URL');
  rejected(() => decodeImageDataUrl('data:image/gif;base64,R0lGODlh'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(PNG, 'image/jpeg')), 'INVALID_IMAGE_BYTES');
  const corrupt = Buffer.from(PNG); corrupt[29] ^= 1;
  for (const bytes of [corrupt, PNG.subarray(0, -1)]) rejected(() => decodeImageDataUrl(url(bytes)), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(png({ animated: true }))), 'UNSUPPORTED_ANIMATED_IMAGE');
  const animation = Buffer.alloc(30); animation.write('RIFF'); animation.writeUInt32LE(22, 4); animation.write('WEBPVP8X', 8); animation.writeUInt32LE(10, 16); animation[20] = 2;
  rejected(() => decodeImageDataUrl(url(animation, 'image/webp')), 'UNSUPPORTED_ANIMATED_IMAGE');
  const brokenWebp = Buffer.from(WEBP); brokenWebp.writeUInt32LE(0xffffffff, 16);
  rejected(() => decodeImageDataUrl(url(brokenWebp, 'image/webp')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(JPEG.subarray(0, -4), 'image/jpeg')), 'INVALID_IMAGE_BYTES');
});

test('image count, decoded byte/dimension and independent text budgets remain bounded', () => {
  const large = png({ padding: 4 * 1024 * 1024 });
  assert.equal(decodeImageDataUrl(url(large)).data.length, large.length);
  assert.equal(normalizeChatRequest({ messages: [user([image(url(large))])] }).messages.length, 1, 'base64 has its own bounded budget');
  assert.equal(normalizeChatRequest({ messages: [user(Array(32).fill(image()))] }).messages.length, 1, '32-image E2E batches pass without artificial 4-image rejection');
  rejected(() => decodeImageDataUrl(url(png({ padding: MAX_IMAGE_BYTES - PNG.length - 11 }))), 'IMAGE_TOO_LARGE', 413);
  rejected(() => normalizeChatRequest({ messages: [user(Array(MAX_IMAGES + 1).fill(image()))] }), 'IMAGE_COUNT_EXCEEDED', 413);
  assert.equal(collectImageInputs([user(Array(MAX_IMAGES).fill(image()))]).images.length, MAX_IMAGES);
  const resolvedOverTotal = Array.from({ length: 13 }, () => ({ data: { length: MAX_IMAGE_BYTES }, mimeType: 'image/png', width: 1, height: 1 }));
  rejected(() => collectImageInputs([user(Array(13).fill(image()))], resolvedOverTotal), 'IMAGES_TOO_LARGE', 413);
  rejected(() => decodeImageDataUrl(url(png({ width: 32769 }))), 'IMAGE_DIMENSIONS_TOO_LARGE', 413);
  rejected(() => decodeImageDataUrl(url(png({ width: 10000, height: 10000 }))), 'IMAGE_DIMENSIONS_TOO_LARGE', 413);
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'text', text: 'x'.repeat(PROMPT_MAX_BYTES - 200) }, image()])] }), 'PROMPT_TOO_LARGE', 413);
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: 'x'.repeat(200000) }, ...Array(21).fill({ role: 'user', content: 'x'.repeat(200000) })] }), 'REQUEST_TOO_LARGE', 413);
  rejected(() => normalizeChatRequest({ messages: [user()], tools: [{ type: 'function', function: { name: 'x', description: url(large).repeat(2) } }] }), 'REQUEST_TOO_LARGE', 413);
});

test('canonical images are idempotent and retain ordered user/history association, never base64 prompt text', () => {
  const messages = [{ role: 'system', content: 'system fixture' }, user([{ type: 'text', text: 'first' }, image()]), { role: 'assistant', content: 'prior answer' }, user([image(url(JPEG, 'image/jpeg')), { type: 'text', text: 'second' }])];
  const body = normalizeChatRequest({ model: 'gemini-helium', messages });
  assert.deepEqual(normalizeChatRequest(body), body);
  const prompt = buildCanonicalPrompt(body);
  assert.equal(prompt.images.length, 2); assert.deepEqual(prompt.images.map(x => x.data), [PNG, JPEG]);
  assert.ok(prompt.images.every(x => !Object.hasOwn(x, 'url')));
  assert.match(prompt.messages[0].content, /system fixture/);
  assert.match(prompt.messages[0].content, /first[\s\S]*image-1\.png[\s\S]*prior answer[\s\S]*image-2\.jpg[\s\S]*second/);
  assert.equal(prompt.messages[0].content.includes('base64'), false);
  assert.equal(prompt.messages[0].content.includes(PNG.toString('base64')), false);
  const result = normalizeResponsesRequest({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'first' }, { type: 'input_image', image_url: url(PNG) }] }] });
  assert.deepEqual(result.body.messages[0], body.messages[1]);
  assert.match(result.userPrompt, /image-1\.png/); assert.equal(result.userPrompt.includes('data:'), false);
  assert.deepEqual(normalizeChatRequest(result.body), result.body);
  assert.equal(normalizeResponsesRequest({ input: [{ type: 'input_image', image_url: url(PNG) }] }).body.messages[0].content[0].type, 'image_url');
});

test('unsupported image roles, details, file IDs and native search conflicts reject explicitly', () => {
  for (const role of ['system', 'developer', 'assistant', 'tool']) rejected(() => normalizeChatRequest({ messages: [{ role, content: [image()] }] }), 'UNSUPPORTED_IMAGE_ROLE');
  for (const detail of ['original', 'medium', '', null, 1, {}]) rejected(() => normalizeChatRequest({ messages: [user([image(url(PNG), detail)])] }), 'UNSUPPORTED_IMAGE_DETAIL');
  for (const detail of ['auto', 'high', 'low']) {
    const chatBody = normalizeChatRequest({ messages: [user([image(url(PNG), detail)])] });
    assert.equal(chatBody.messages[0].content[0].image_url.detail, 'auto');
    assert.deepEqual(buildCanonicalPrompt(chatBody).images.map(x => x.data), [PNG]);
    const respDirect = normalizeResponsesRequest({
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'inspect' }, { type: 'input_image', image_url: url(PNG), detail }] }],
    });
    assert.equal(respDirect.body.messages[0].content[1].image_url.detail, 'auto');
    assert.deepEqual(buildCanonicalPrompt(respDirect.body).images.map(x => x.data), [PNG]);
    const respToolOut = normalizeResponsesRequest({
      input: [
        { role: 'user', content: 'view screenshot' },
        { type: 'function_call', call_id: 'call_view_1', name: 'view_image', arguments: '{"path":"a.png"}' },
        { type: 'function_call_output', call_id: 'call_view_1', output: [{ type: 'input_image', image_url: url(PNG), detail }] },
      ],
      tools: [{ type: 'function', name: 'view_image', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    });
    const canonicalToolImg = buildCanonicalPrompt(respToolOut.body);
    assert.deepEqual(canonicalToolImg.images.map(x => x.data), [PNG]);
  }
  rejected(() => normalizeChatRequest({ messages: [user([image('data:image/png;base64,AAAA', 'high')])] }), 'INVALID_IMAGE_BYTES');
  rejected(() => normalizeResponsesRequest({ input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file_fixture' }] }] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeResponsesRequest({ input: [{ role: 'assistant', content: [{ type: 'input_image', image_url: url(PNG) }] }] }), 'UNSUPPORTED_IMAGE_ROLE');
  // Static user images are supported on native_search (Chat + Responses), while native_youtube stays text-only.
  const searchImgChat = normalizeChatRequest({ messages: [user()], native_search: true });
  assert.equal(searchImgChat.native_search, true);
  assert.match(buildCanonicalPrompt(searchImgChat).messages[0].content, /Google Search[\s\S]*image-1\.png/);
  const searchImgResp = normalizeResponsesRequest({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'check' }, { type: 'input_image', image_url: url(PNG) }] }], native_search: true });
  assert.equal(searchImgResp.body.native_search, true);
  assert.match(buildCanonicalPrompt(searchImgResp.body).messages[0].content, /Google Search[\s\S]*image-1\.png/);
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'text', text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, image()])], native_youtube: true }), 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED');
});

function inspectWire(frames, expected, mode = 3) {
  assert.equal(frames.length, 3);
  const initial = field(frames[0], 1000), template = field(field(initial, 1001), 1), query = field(template, 1);
  assert.equal(scalar(field(template, 47)), mode); assert.equal(scalar(field(template, 48)), 2);
  assert.equal(scalar(field(template, 15)), 1); assert.equal(field(template, 31), undefined, 'explicit modes must omit temporaryChat (upstream forces Auto when field 31 is set)');
  assert.equal(scalar(field(template, 55)), 0); assert.equal(scalar(field(template, 56)), 0);
  const attachments = parse(query).filter(x => x.number === 3);
  assert.equal(attachments.length, expected.length);
  attachments.forEach((item, index) => {
    assert.deepEqual(parse(item.payload).map(x => x.number), [1, 2]);
    const uploaded = expected[index], blob = field(item.payload, 1);
    const extension = uploaded.mimeType === 'image/jpeg' ? 'jpg' : uploaded.mimeType.slice(6);
    assert.equal(field(item.payload, 2).toString(), `image-${index + 1}.${extension}`);
    assert.deepEqual(parse(blob).map(x => [x.number, x.wire]), [[1, 2], [2, 0], [3, 2], [4, 0]]);
    assert.equal(field(blob, 1).toString(), uploaded.blobId); assert.equal(scalar(field(blob, 2)), 1);
    assert.equal(field(blob, 3).toString(), uploaded.mimeType); assert.equal(scalar(field(blob, 4)), 1);
    assert.equal(field(item.payload, 11), undefined, 'never send rejected FileRawContents');
  });
  const prompt = field(query, 1).toString();
  assert.equal(prompt.includes('data:'), false); assert.equal(prompt.includes(PNG.toString('base64')), false);
  assert.equal(field(field(frames[1], 1007), 1).toString(), prompt);
  return prompt;
}

test('native codec rejects invalid internal attachments instead of dropping them; text wire stays unchanged', () => {
  const options = { userText: 'text', clientMetadata: { clientType: 21 } };
  assert.deepEqual(buildClientGenerate(options), buildClientGenerate({ ...options, images: [] }));
  for (const images of [null, {}, Array(MAX_IMAGES + 1).fill({ mimeType: 'image/png', data: PNG }), [{ mimeType: 'constructor', data: PNG }], [{ mimeType: 'image/png', data: 'not a Buffer' }], [{ mimeType: 'image/png', data: Buffer.alloc(16) }]]) assert.throws(() => buildClientGenerate({ ...options, images }), TypeError);
  for (const blobId of ['', 'invalid id', 'id\nsecret', 'x'.repeat(4097)]) assert.throws(() => buildClientGenerate({ ...options, images: [{ mimeType: 'image/png', blobId }] }), TypeError);
  const request = buildClientGenerate({ ...options, images: [{ mimeType: 'image/png', blobId: 'synthetic_blob_id' }] });
  assert.equal(field(field(parse(field(request, 1)).find(x => x.number === 3).payload, 1), 1).toString(), 'synthetic_blob_id');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ data: PNG, mimeType: 'image/png' }], allowNativeTools: true }), e => e.code === 'NATIVE_SEARCH_IMAGES_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'image/png' }], allowNativeTools: true }), e => e.code === 'NATIVE_SEARCH_IMAGES_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'image/png' }], allowNativeTools: true, nativeToolMode: 'youtube_tool' }), e => e.code === 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'audio/mpeg' }], allowNativeTools: true, nativeToolMode: 'google' }), e => e.code === 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'video/mp4' }], allowNativeTools: true, nativeToolMode: 'google' }), e => e.code === 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [], allowNativeTools: false, nativeToolMode: 'google' }), e => e.code === 'INVALID_NATIVE_TOOL_MODE');
  const searchInitial = buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'search_blob_1', mimeType: 'image/png' }], allowNativeTools: true, nativeToolMode: 'google' });
  const searchTemplate = field(field(field(searchInitial, 1000), 1001), 1);
  assert.equal(scalar(field(searchTemplate, 15)), 0, 'allowNativeTools must encode disableNativeTools=0');
  const searchAtt = parse(field(searchTemplate, 1)).filter(x => x.number === 3);
  assert.equal(searchAtt.length, 1);
  assert.equal(field(field(searchAtt[0].payload, 1), 1).toString(), 'search_blob_1');
  assert.equal(field(searchAtt[0].payload, 2).toString(), 'image-1.png');
});

test('Chat/Responses JSON/SSE and caller replay run complete resumable upload -> Blob ID -> generation pipeline', async t => {
  const f = await fixture({ accountCount: 1, allowFailover: false }); t.after(() => f.close());
  const server = http2.createServer(), uploads = new Map(), allIds = [], prompts = [];
  let expectedBytes = PNG, number = 0, startCount = 0, putCount = 0, lastUploaded = null;
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const pathname = headers[':path'];
    if (headers[':method'] === 'POST' && pathname === '/upload/') {
      assert.equal(headers.authorization, 'Bearer synthetic-access');
      assert.equal(headers['push-id'], 'feeds/mcudyrk2a4khkz'); assert.equal(headers['x-tenant-id'], 'bard-storage');
      const id = `synthetic_session_${++number}`, mimeType = headers['x-goog-upload-content-type'];
      uploads.set(id, { mimeType, bytes: Number(headers['x-goog-upload-content-length']) }); startCount++;
      stream.resume(); stream.on('end', () => { stream.respond({ ':status': 200, 'x-goog-upload-status': 'active', 'x-goog-upload-url': 'https://push.clients6.google.com/upload/?upload_id=' + id }); stream.end(); });
    } else if (headers[':method'] === 'PUT') {
      assert.equal(headers.authorization, undefined); assert.equal(headers['x-goog-upload-offset'], '0');
      assert.equal(headers['x-goog-upload-command'], 'upload, finalize');
      const id = new URL(pathname, 'https://push.clients6.google.com').searchParams.get('upload_id'), item = uploads.get(id), chunks = [];
      assert.ok(item); putCount++;
      stream.on('data', bytes => chunks.push(bytes)); stream.on('end', () => {
        const data = Buffer.concat(chunks); assert.equal(data.length, item.bytes); assert.deepEqual(data, expectedBytes);
        const blobId = 'synthetic_blob_' + id; lastUploaded = { blobId, mimeType: item.mimeType }; allIds.push(blobId);
        stream.respond({ ':status': 200, 'x-goog-upload-status': 'final' }); stream.end(blobId);
      });
    } else {
      assert.equal(pathname, '/assistant.mobile.robin.RobinService/ProcessQuery');
      assert.equal(headers.authorization, 'Bearer synthetic-access');
      const reader = new GrpcMessageReader(), frames = [];
      stream.on('data', bytes => frames.push(...reader.push(bytes)));
      stream.on('end', () => {
        reader.finish(); const prompt = inspectWire(frames, [lastUploaded]); prompts.push(prompt);
        const answer = prompt.includes('TOOL_RESULT_IMAGE_FIXTURE') ? 'Synthetic final' : prompt.includes('fixture_lookup') ? toolBlock : 'Synthetic image answer';
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' })); stream.end(frameGrpcMessage(textFrame(answer, 3, 2)));
      });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const connect = () => http2.connect(`http://127.0.0.1:${server.address().port}`);
  f.app.provider.uploadImages = (token, images, context) => uploadNativeImages(token, images, context, { connect });
  f.app.provider.openTurn = (token, options) => openDirectTurn(token, options, { connect });
  for (const responses of [false, true]) for (const stream of [false, true]) {
    const body = responses ? { input: [{ role: 'user', content: [{ type: 'input_text', text: 'inspect synthetic image' }, { type: 'input_image', image_url: url(PNG) }] }] } : { messages: [user([{ type: 'text', text: 'inspect synthetic image' }, image()])] };
    const res = await f.api(responses ? '/v1/responses' : '/v1/chat/completions', { method: 'POST', body: { model: 'gemini-argon', stream, ...body } });
    // Short (<2048B) SSE answers hold headers behind the prefix gate until completion, preserving resolved-mode header.
    assert.equal(res.status, 200); assert.equal(res.headers.get('x-native-mode'), '3');
    const output = await res.text(); assert.match(output, /Synthetic image answer/); assert.match(output, /gemini-neon/);
    if (stream) assert.match(output, responses ? /response\.completed/ : /data: \[DONE\]/);
  }
  const first = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user()], tools, tool_choice: 'required' } });
  assert.equal(first.status, 200); const assistant = (await first.json()).choices[0].message;
  const final = await f.api('/v1/chat/completions', { method: 'POST', body: { tools, messages: [user(), assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: 'TOOL_RESULT_IMAGE_FIXTURE' }] } });
  assert.equal(final.status, 200); assert.equal((await final.json()).choices[0].message.content, 'Synthetic final');
  assert.match(prompts.at(-1), new RegExp(assistant.tool_calls[0].id));
  expectedBytes = png({ padding: 3 * 1024 * 1024 });
  const large = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user([image(url(expectedBytes))])] } });
  assert.equal(large.status, 200);
  const largeBody = await large.json();
  assert.equal(largeBody.choices[0].message.content, 'Synthetic image answer');
  // Base64 image data (~4 MiB chars) must be excluded from text prompt_tokens and counted as fixed vision tokens (258/image).
  assert.ok(largeBody.usage.prompt_tokens >= 258 && largeBody.usage.prompt_tokens < 1000, `expected compact image token estimate, got ${largeBody.usage.prompt_tokens}`);
  const largeResp = await f.api('/v1/responses', { method: 'POST', body: { input: [{ role: 'user', content: [{ type: 'input_text', text: 'check usage' }, { type: 'input_image', image_url: url(expectedBytes) }] }] } });
  assert.equal(largeResp.status, 200);
  const largeRespBody = await largeResp.json();
  assert.ok(largeRespBody.usage.input_tokens >= 258 && largeRespBody.usage.input_tokens < 1000, `expected compact Responses image token estimate, got ${largeRespBody.usage.input_tokens}`);
  // 6 identical small PNG turns reuse 1 cached blobId; 2 identical 3 MiB PNG turns reuse 1 cached blobId = 2 total uploads.
  assert.equal(prompts.length, 8); assert.equal(startCount, 2); assert.equal(putCount, 2); assert.equal(new Set(allIds).size, 2);
  const diagnostics = await f.admin('diagnostics'); assert.equal(diagnostics.status, 200);
  const safe = JSON.stringify(f.app.overview()) + JSON.stringify(f.store.data) + await diagnostics.text();
  assert.equal(safe.includes(PNG.toString('base64')), false); for (const id of allIds) assert.equal(safe.includes(id), false);
});

test('per-account blob cache isolates accounts and transparently re-uploads if a cached blob is rejected before frames', async t => {
  const f = await fixture({ accountCount: 2, allowFailover: false }); t.after(() => f.close());
  const uploadedByToken = [];
  let seq = 0, rejectFirstCached = false;
  f.app.provider.uploadImages = async (token, imgs) => imgs.map(img => {
    const id = `blob_${++seq}`;
    uploadedByToken.push({ token, id });
    return { blobId: id, mimeType: img.mimeType };
  });
  const seenTurns = [];
  f.app.provider.openTurn = (token, options) => {
    seenTurns.push({ token, blobs: options.images.map(i => i.blobId) });
    if (rejectFirstCached) {
      rejectFirstCached = false;
      return {
        cancel() {},
        getSafeStatus() { return { httpStatus: 200, grpcStatus: 3, ended: true }; },
        events: (async function* () { yield { type: 'end', httpStatus: 200, grpcStatus: 3 }; })(),
      };
    }
    return {
      cancel() {},
      getSafeStatus() { return { httpStatus: 200, grpcStatus: 0, ended: true }; },
      events: (async function* () {
        yield { type: 'frame', bytes: textFrame('Synthetic cached ok', 3, 2) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };
  // Turn 1 on acc-0 uploads blob_1; Turn 2 on same session reuses blob_1; Turn 3 with simulated stale blob evicts & re-uploads blob_2.
  const r1 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's1' }, body: { messages: [user()] } });
  assert.equal(r1.status, 200);
  const r2 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's1' }, body: { messages: [user()] } });
  assert.equal(r2.status, 200);
  assert.equal(uploadedByToken.length, 1);
  assert.deepEqual(seenTurns[1].blobs, ['blob_1']);
  rejectFirstCached = true;
  const r3 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's1' }, body: { messages: [user()] } });
  assert.equal(r3.status, 200);
  assert.equal(uploadedByToken.length, 2);
  assert.deepEqual(seenTurns.at(-1).blobs, ['blob_2']);
  // Turn 4 on a different session routed to acc-1 must NOT reuse acc-0's blob_2.
  const r4 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's2' }, body: { messages: [user()] } });
  assert.equal(r4.status, 200);
  assert.equal(uploadedByToken.length, 3);
  assert.deepEqual(seenTurns.at(-1).blobs, ['blob_3']);
});

test('bad images fail before auth; upload failure/missing IDs never starts generation or emits SSE', async t => {
  const f = await fixture({ accountCount: 1, allowFailover: false }); t.after(() => f.close());
  let tokens = 0, uploads = 0; const original = f.app.accounts.getValidAccessToken.bind(f.app.accounts);
  f.app.accounts.getValidAccessToken = (...args) => { tokens++; return original(...args); };
  const bad = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user([image('http://127.0.0.1/private')])] } });
  assert.equal(bad.status, 400); assert.equal(tokens, 0);
  f.app.provider.uploadImages = async () => { uploads++; throw protocolError('NATIVE_IMAGE_UPLOAD_FAILED', 502); };
  const failed = await f.api('/v1/chat/completions', { method: 'POST', body: { stream: true, messages: [user()] } });
  assert.equal(failed.status, 502); assert.equal((await failed.json()).error.code, 'NATIVE_IMAGE_UPLOAD_FAILED');
  f.app.provider.uploadImages = async () => { uploads++; return []; };
  const missing = await f.api('/v1/responses', { method: 'POST', body: { stream: true, input: [{ role: 'user', content: [{ type: 'input_image', image_url: url(PNG) }] }] } });
  assert.equal(missing.status, 502); assert.equal((await missing.json()).error.code, 'INVALID_NATIVE_IMAGE_UPLOAD');
  assert.equal(uploads, 2); assert.equal(f.seen.length, 0);
});

test('image turns retain downgrade/reset verification and never release failed output', async t => {
  const reset = Object.assign(Error('synthetic'), { code: 'NATIVE_STREAM_RESET', status: 502 });
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: [{ text: 'must not leak', mode: 6 }, reset] }); t.after(() => f.close());
  for (const code of ['MODEL_DOWNGRADE_REJECTED', 'NATIVE_STREAM_RESET']) {
    const res = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-helium', stream: true, messages: [user()] } });
    // Zero-output reset is an allowlisted terminal GENERATION_FAILED (Chat422) keeping the upstream cause;
    // a proven downgrade keeps its own 502 classification.
    assert.equal(res.status, code === 'NATIVE_STREAM_RESET' ? 422 : 502); assert.match(res.headers.get('content-type'), /application\/json/);
    const out = await res.text(); const error = JSON.parse(out).error;
    if (code === 'NATIVE_STREAM_RESET') { assert.equal(error.code, 'GENERATION_FAILED'); assert.equal(error.upstream_code, code); assert.equal(error.client_action, 'stop_turn'); }
    else assert.equal(error.code, code);
    assert.equal(out.includes('must not leak'), false); assert.equal(out.includes('data: '), false);
  }
});

test('Responses function_call_output accepts array output with input_text/input_image and defers images past tool groups', async t => {
  const readImageTool = {
    type: 'function',
    name: 'read_image',
    description: 'Read an image.',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false },
  };
  const pngUrl = url(PNG);
  const call = (call_id, file_path = 'tiny.png') => ({
    type: 'function_call',
    call_id,
    name: 'read_image',
    arguments: JSON.stringify({ file_path }),
  });

  // 1. String output remains unchanged and introduces no synthetic user message or image.
  const strNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: 'Read file' },
      call('call_str'),
      { type: 'function_call_output', call_id: 'call_str', output: 'plain text result' },
    ],
  });
  assert.deepEqual(strNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal(strNorm.body.messages[2].content, 'plain text result');
  assert.equal(buildCanonicalPrompt(strNorm.body).images.length, 0);

  // 2. Text-only array output joins onto the tool message with no synthetic user message.
  const textArrayNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: 'Read file' },
      call('call_txt'),
      { type: 'function_call_output', call_id: 'call_txt', output: [{ type: 'input_text', text: 'part-1 ' }, { type: 'input_text', text: 'part-2' }] },
    ],
  });
  assert.deepEqual(textArrayNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal(textArrayNorm.body.messages[2].content, 'part-1 part-2');
  assert.equal(buildCanonicalPrompt(textArrayNorm.body).images.length, 0);

  // 3. Array output with input_text + input_image keeps text on tool message with attribution marker and flushes image as one user message.
  const mixedInput = [
    { role: 'user', content: 'Reply with the single word OK.' },
    call('call_test'),
    {
      type: 'function_call_output',
      call_id: 'call_test',
      output: [
        { type: 'input_text', text: 'before ' },
        { type: 'input_image', image_url: pngUrl, detail: 'auto' },
        { type: 'input_text', text: ' after' },
      ],
    },
  ];
  const mixedNorm = normalizeResponsesRequest({ model: 'gemini-neon', tools: [readImageTool], input: mixedInput });
  assert.deepEqual(mixedNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(mixedNorm.body.messages[2].content, 'before \n[Tool image 1 for call_test]\n after');
  assert.equal(mixedNorm.body.messages[3].content.length, 2);
  assert.equal(mixedNorm.body.messages[3].content[0].text, '[Tool image 1 for call_test]:');
  assert.equal(mixedNorm.body.messages[3].content[1].type, 'image_url');
  const mixedPrompt = buildCanonicalPrompt(mixedNorm.body);
  assert.equal(mixedPrompt.images.length, 1);
  assert.match(mixedPrompt.messages[0].content, /"tool_call_id":"call_test","content":"before \\n\[Tool image 1 for call_test\]\\n after"/);
  assert.match(mixedPrompt.messages[0].content, /\[Tool image 1 for call_test\]:\n\[Attached user image 1: image-1\.png\]/);
  assert.deepEqual(measurePromptImagePayload({ input: mixedInput }), { imageCount: 1, imageUrlChars: pngUrl.length });

  // 4. Image-only array output produces attribution marker on tool message + flushed user image message.
  const imgOnlyNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: 'Show image' },
      call('call_img_only'),
      { type: 'function_call_output', call_id: 'call_img_only', output: [{ type: 'input_image', image_url: pngUrl }] },
    ],
  });
  assert.deepEqual(imgOnlyNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(imgOnlyNorm.body.messages[2].content, '[Tool image 1 for call_img_only]');
  assert.equal(buildCanonicalPrompt(imgOnlyNorm.body).images.length, 1);

  // 5. Reversed parallel tool outputs across two groups with distinct PNG dimensions preserve exact attribution and order in canonical prompt.
  const pngA1 = png({ width: 2, height: 1 }), pngA2 = png({ width: 3, height: 2 }), pngC1 = png({ width: 4, height: 1 });
  const groupNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: 'Compare both' },
      call('call_a', 'a.png'),
      call('call_b', 'b.txt'),
      { type: 'function_call_output', call_id: 'call_b', output: [{ type: 'input_text', text: 'text only B' }] },
      {
        type: 'function_call_output',
        call_id: 'call_a',
        output: [
          { type: 'input_text', text: 'first A' },
          { type: 'input_image', image_url: url(pngA1) },
          { type: 'input_text', text: 'second A' },
          { type: 'input_image', image_url: url(pngA2) },
        ],
      },
      call('call_c', 'c.png'),
      { type: 'function_call_output', call_id: 'call_c', output: [{ type: 'input_image', image_url: url(pngC1) }] },
      { role: 'user', content: 'Now summarize' },
    ],
  });
  assert.deepEqual(groupNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user', 'assistant', 'tool', 'user', 'user']);
  assert.equal(groupNorm.body.messages[2].content, 'text only B');
  assert.match(groupNorm.body.messages[3].content, /first A\n\[Tool image 1 for call_a\]\nsecond A\n\[Tool image 2 for call_a\]/);
  assert.equal(groupNorm.body.messages[6].content, '[Tool image 3 for call_c]');
  assert.equal(groupNorm.body.messages[8].content, 'Now summarize');
  const groupPrompt = buildCanonicalPrompt(groupNorm.body);
  assert.deepEqual(groupPrompt.images.map(i => [i.width, i.height]), [[2, 1], [3, 2], [4, 1]]);
  assert.match(groupPrompt.messages[0].content, /\[Tool image 1 for call_a\]:\n\[Attached user image 1: image-1\.png\]\n\[Tool image 2 for call_a\]:\n\[Attached user image 2: image-2\.png\]/);
  assert.match(groupPrompt.messages[0].content, /\[Tool image 3 for call_c\]:\n\[Attached user image 3: image-3\.png\]/);

  // 6. Strict toolOutput validation rejects output_text, bare text, and logprobs inside function_call_output.
  for (const badPart of [
    { type: 'output_text', text: 'nope' },
    { type: 'text', text: 'nope' },
    { type: 'input_text', text: 'nope', logprobs: null },
  ]) {
    rejected(() => normalizeResponsesRequest({
      model: 'gemini-neon',
      tools: [readImageTool],
      input: [{ role: 'user', content: 'Read' }, call('call_strict'), { type: 'function_call_output', call_id: 'call_strict', output: [badPart] }],
    }), badPart.logprobs !== undefined ? 'UNSUPPORTED_PARAMETER' : 'UNSUPPORTED_CONTENT_TYPE');
  }

  // 7. Cross-user + multi-tool-output MAX_IMAGES boundary (256 passes, 257 fails with 413 IMAGE_COUNT_EXCEEDED).
  const toolImages255 = Array.from({ length: 255 }, () => ({ type: 'input_image', image_url: pngUrl }));
  const atLimit = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: [{ type: 'input_image', image_url: pngUrl }] },
      call('call_lim'),
      { type: 'function_call_output', call_id: 'call_lim', output: toolImages255 },
    ],
  });
  assert.equal(buildCanonicalPrompt(atLimit.body).images.length, MAX_IMAGES);
  rejected(() => normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: [{ type: 'input_image', image_url: pngUrl }] },
      call('call_over'),
      { type: 'function_call_output', call_id: 'call_over', output: [...toolImages255, { type: 'input_image', image_url: pngUrl }] },
    ],
  }), 'IMAGE_COUNT_EXCEEDED', 413);

  // 8. Large (>4 MiB base64) image in function_call_output uses the image budget slot (not REQUEST_MAX_NON_IMAGE_BYTES).
  const largePngUrl = url(png({ padding: 3.5 * 1024 * 1024 }));
  const largeToolNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: 'Inspect large screenshot' },
      call('call_large'),
      { type: 'function_call_output', call_id: 'call_large', output: [{ type: 'input_text', text: 'big screenshot' }, { type: 'input_image', image_url: largePngUrl }] },
    ],
  });
  assert.equal(buildCanonicalPrompt(largeToolNorm.body).images.length, 1);

  // 9. Non-string, non-array output still fails INVALID_TEXT; empty array fails INVALID_MESSAGE_CONTENT.
  for (const badOutput of [{ text: 'nope' }, 42, null, undefined]) {
    rejected(() => normalizeResponsesRequest({
      model: 'gemini-neon',
      tools: [readImageTool],
      input: [{ role: 'user', content: 'Read' }, call('call_bad'), { type: 'function_call_output', call_id: 'call_bad', output: badOutput }],
    }), 'INVALID_TEXT');
  }
  rejected(() => normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: 'Read' }, call('call_empty'), { type: 'function_call_output', call_id: 'call_empty', output: [] }],
  }), 'INVALID_MESSAGE_CONTENT');

  // 10. End-to-end HTTP POST /v1/responses uploads the tool-result image and returns compact token usage.
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: [{ text: 'OK', mode: 3 }] });
  t.after(() => f.close());
  let uploadedCount = 0;
  f.app.provider.uploadImages = async (_token, imgs) => {
    uploadedCount += imgs.length;
    return imgs.map((img, i) => ({ blobId: `tool_img_${i}`, mimeType: img.mimeType }));
  };
  const res = await f.api('/v1/responses', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      stream: false,
      tools: [readImageTool],
      input: [
        { role: 'user', content: 'Reply with the single word OK.' },
        call('call_http'),
        {
          type: 'function_call_output',
          call_id: 'call_http',
          output: [
            { type: 'input_text', text: '3.5MB png' },
            { type: 'input_image', image_url: largePngUrl, detail: 'auto' },
          ],
        },
      ],
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.output[0].content[0].text, 'OK');
  assert.equal(uploadedCount, 1);
  assert.ok(body.usage.input_tokens >= 258 && body.usage.input_tokens < 1000, `expected compact tool-image token estimate, got ${body.usage.input_tokens}`);

  // 11. Partial NATIVE_IMAGE_UPLOAD_RESET preserves already-uploaded images via onUploaded and retries remaining sequentially.
  const fRetry = await fixture({ accountCount: 2, allowAutomaticRecovery: true, turns: [{ text: 'RECOVERED', mode: 3 }] });
  t.after(() => fRetry.close());
  const uploadCalls = [];
  fRetry.app.provider.uploadImages = async (_token, imgs, opts) => {
    uploadCalls.push({ count: imgs.length, concurrency: opts?.concurrency });
    if (uploadCalls.length === 1) {
      // Simulate image 0 succeeding before image 1 triggers NATIVE_IMAGE_UPLOAD_RESET.
      opts?.onUploaded?.(0, { blobId: 'blob_first_ok', mimeType: imgs[0].mimeType });
      throw protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502);
    }
    return imgs.map((img, i) => ({ blobId: `blob_retry_${i}`, mimeType: img.mimeType }));
  };
  const pngA = url(png({ width: 2, height: 2 }));
  const pngB = url(png({ width: 3, height: 3 }));
  const retryRes = await fRetry.api('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'Inspect both images' },
        { type: 'image_url', image_url: { url: pngA } },
        { type: 'image_url', image_url: { url: pngB } },
      ] }],
    },
  });
  assert.equal(retryRes.status, 200);
  assert.equal((await retryRes.json()).choices[0].message.content, 'RECOVERED');
  assert.deepEqual(uploadCalls, [{ count: 2, concurrency: undefined }, { count: 1, concurrency: 1 }]);
  assert.deepEqual(fRetry.seen[0].images.map(x => x.blobId), ['blob_first_ok', 'blob_retry_0']);
});

test('CRC32 native feature detection matches JS fallback and canonical base64 tail validation is exact across all 64 sextets', () => {
  const nativeFn = createCrc32();
  const fallbackFn = createCrc32({});
  assert.equal(fallbackFn, jsCrc32);
  for (const sample of [Buffer.alloc(0), Buffer.from([0]), Buffer.from('IHDR'), PNG, png({ padding: 4096 })]) {
    assert.equal(nativeFn(sample), jsCrc32(sample));
    assert.equal(fallbackFn(sample), jsCrc32(sample));
  }
  // Exhaustively verify all 64 Base64 alphabet characters for both '=' and '==' tail positions
  // against the full round-trip oracle Buffer.from(s, 'base64').toString('base64') === s.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (const ch of alphabet) {
    const twoPad = `A${ch}==`;
    const oracleTwo = Buffer.from(twoPad, 'base64').toString('base64') === twoPad;
    assert.equal(hasCanonicalBase64Tail(twoPad), oracleTwo, `two-pad mismatch for ${twoPad}`);

    const onePad = `AA${ch}=`;
    const oracleOne = Buffer.from(onePad, 'base64').toString('base64') === onePad;
    assert.equal(hasCanonicalBase64Tail(onePad), oracleOne, `one-pad mismatch for ${onePad}`);
  }
  assert.equal(hasCanonicalBase64Tail(''), false);
  assert.equal(hasCanonicalBase64Tail('AAA'), false);
  assert.equal(hasCanonicalBase64Tail('AAAA'), true);

  // Flip a non-zero padding bit on a real padded PNG so Buffer.from decodes identical bytes,
  // verifying decodeImageDataUrl still rejects the non-canonical encoding.
  let paddedPng = null;
  for (let pad = 0; pad < 6; pad++) {
    const candidate = png({ padding: pad });
    const b64 = candidate.toString('base64');
    if (b64.endsWith('=')) { paddedPng = { candidate, b64 }; break; }
  }
  assert.ok(paddedPng, 'expected to find a padded PNG');
  const padCount = paddedPng.b64.endsWith('==') ? 2 : 1;
  const idx = paddedPng.b64.length - padCount - 1;
  const origChar = paddedPng.b64[idx];
  const mutatedChar = alphabet[(alphabet.indexOf(origChar) + 1) & 63];
  const nonCanonicalB64 = paddedPng.b64.slice(0, idx) + mutatedChar + paddedPng.b64.slice(idx + 1);
  assert.deepEqual(Buffer.from(nonCanonicalB64, 'base64'), paddedPng.candidate);
  assert.notEqual(Buffer.from(nonCanonicalB64, 'base64').toString('base64'), nonCanonicalB64);
  rejected(() => decodeImageDataUrl(`data:image/png;base64,${nonCanonicalB64}`), 'INVALID_IMAGE_DATA_URL');
});

test('same-process validated image cache isolates private bytes, rejects forged maps and preserves lowercase data: scheme', () => {
  const callerBuf = Buffer.from(PNG);
  const cache = createValidatedImageCache();
  const validEncoded = cache.encodeBytes(callerBuf, 'image/png');
  assert.equal(validEncoded.mimeType, 'image/png');
  assert.equal(validEncoded.width, 1);
  assert.equal(validEncoded.height, 1);
  assert.equal(Object.hasOwn(validEncoded, 'data'), false, 'private validated Buffer is never exposed to callers');

  // Mutating caller Buffer after encodeBytes must NOT mutate stored validated bytes.
  callerBuf.fill(0);
  const normalized = normalizeChatRequest({ messages: [user([image(validEncoded.url)])] }, { _imageCache: cache });
  assert.equal(normalized.messages[0].content[0].image_url.url, validEncoded.url);
  const prompt = buildCanonicalPrompt(normalized, undefined, cache);
  assert.deepEqual(prompt.images[0].data, PNG);

  // Mixed-case MIME/base64 header with lowercase data: scheme hits the cache and canonicalizes to lowercase.
  const mixedCaseMime = 'data:IMAGE/PNG;BASE64,' + validEncoded.url.slice(validEncoded.url.indexOf(',') + 1);
  const mixedNormalized = normalizeChatRequest({ messages: [user([image(mixedCaseMime)])] }, { _imageCache: cache });
  assert.equal(mixedNormalized.messages[0].content[0].image_url.url, validEncoded.url);

  // Uppercase DATA: scheme must still be rejected even when lowercase data: is cached.
  const uppercaseScheme = 'DATA:' + validEncoded.url.slice(5);
  rejected(() => normalizeChatRequest({ messages: [user([image(uppercaseScheme)])] }, { _imageCache: cache }), 'UNSUPPORTED_IMAGE_URL');

  // Forged plain Map placed into _imageCache must be ignored and fail closed.
  const corruptUrl = 'data:image/png;base64,AB==';
  const forgedCache = new Map([[corruptUrl, { mimeType: 'image/png', data: PNG, width: 1, height: 1, url: corruptUrl }]]);
  rejected(() => normalizeChatRequest({ messages: [user([image(corruptUrl)])] }, { _imageCache: forgedCache }), 'INVALID_IMAGE_DATA_URL');
});

test('maxRequestImages enforces configurable gateway image gate (default 24) with HTTP 413 context-overflow contract and imageCount diagnostics', async t => {
  // 1. Direct protocol helpers keep 256 default when omitted or 0, honor custom maxImages, and fail closed on invalid values.
  assert.equal(normalizeChatRequest({ messages: [user(Array(25).fill(image()))] }).messages.length, 1);
  assert.equal(normalizeChatRequest({ messages: [user(Array(25).fill(image()))] }, { maxImages: 0 }).messages.length, 1);
  assert.equal(normalizeChatRequest({ messages: [user(Array(3).fill(image()))] }, { maxImages: 3 }).messages.length, 1);
  rejected(() => normalizeChatRequest({ messages: [user(Array(4).fill(image()))] }, { maxImages: 3 }), 'IMAGE_COUNT_EXCEEDED', 413);
  rejected(() => normalizeResponsesRequest({ input: [{ role: 'user', content: Array.from({ length: 4 }, () => ({ type: 'input_image', image_url: url(PNG) })) }] }, { maxImages: 3 }), 'IMAGE_COUNT_EXCEEDED', 413);
  for (const invalid of [-1, 257, 1.5, '24', NaN]) {
    assert.throws(() => normalizeChatRequest({ messages: [user()] }, { maxImages: invalid }), RangeError);
    assert.throws(() => collectImageInputs([user()], undefined, undefined, invalid), RangeError);
  }

  // 2. Gateway defaults to maxRequestImages = 24, accepts <=24 images, and rejects 25+ before account/upload work with HTTP 413 + X-Should-Retry: false + Pi overflow wording.
  const f = await fixture({ accountCount: 1, allowFailover: false }); t.after(() => f.close());
  assert.equal(f.store.settings().maxRequestImages, 24);
  let uploadCalls = 0;
  f.app.provider.uploadImages = async (_token, imgs) => {
    uploadCalls++;
    return imgs.map((img, i) => ({ blobId: `blob_${i}`, mimeType: img.mimeType }));
  };

  // Exactly 24 images on Chat succeeds and records imageCount: 24 in request telemetry.
  const ok24 = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user(Array(24).fill(image()))] },
  });
  assert.equal(ok24.status, 200);
  assert.equal(uploadCalls, 1);
  assert.equal(f.app.overview().requests[0].imageCount, 24);

  // Pure-text request records imageCount: 0 and is completely unaffected by maxRequestImages.
  const okText = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Pure text turn' }] },
  });
  assert.equal(okText.status, 200);
  assert.equal(f.app.overview().requests[0].imageCount, 0);

  // 25 images on Chat -> immediate HTTP 413 with X-Should-Retry: false, Pi-compatible context-overflow wording, zero upload/provider work.
  const seenBefore = f.seen.length;
  const overChat = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user(Array(25).fill(image()))] },
  });
  assert.equal(overChat.status, 413);
  assert.equal(overChat.headers.get('x-should-retry'), 'false');
  const overChatBody = await overChat.json();
  assert.equal(overChatBody.error.code, 'IMAGE_COUNT_EXCEEDED');
  assert.equal(overChatBody.error.type, 'invalid_request_error');
  assert.match(overChatBody.error.message, /exceeds the context window/i);
  assert.match(overChatBody.error.message, /context_length_exceeded/i);
  assert.equal(uploadCalls, 1, 'rejected request must not upload images');
  assert.equal(f.seen.length, seenBefore, 'rejected request must not open upstream turn');

  // 25 images on Responses (including function_call_output array images) -> immediate HTTP 413 + X-Should-Retry: false.
  const readImgTool = {
    type: 'function',
    name: 'read_img',
    description: 'Read screenshot',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  };
  const overResponses = await f.api('/v1/responses', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      tools: [readImgTool],
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'check screenshots' }, ...Array.from({ length: 20 }, () => ({ type: 'input_image', image_url: url(PNG) }))] },
        { type: 'function_call', call_id: 'call_shots', name: 'read_img', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_shots', output: Array.from({ length: 5 }, () => ({ type: 'input_image', image_url: url(PNG) })) },
      ],
    },
  });
  assert.equal(overResponses.status, 413);
  assert.equal(overResponses.headers.get('x-should-retry'), 'false');
  const overRespBody = await overResponses.json();
  assert.equal(overRespBody.error.code, 'IMAGE_COUNT_EXCEEDED');
  assert.match(overRespBody.error.message, /exceeds the context window/i);
  assert.match(overRespBody.error.message, /context_length_exceeded/i);
  assert.equal(f.seen.length, seenBefore);

  // 3. Admin PATCH /admin/api/settings validates range 0..256 and 0 restores the 256 protocol ceiling.
  for (const badVal of [-1, 257, 1.5, '24', null]) {
    const badPatch = await f.admin('settings', { method: 'PATCH', body: { maxRequestImages: badVal } });
    assert.equal(badPatch.status, 400);
    assert.equal((await badPatch.json()).error.code, 'INVALID_SETTINGS');
  }
  const patchZero = await f.admin('settings', { method: 'PATCH', body: { maxRequestImages: 0 } });
  assert.equal(patchZero.status, 200);
  assert.equal(f.store.settings().maxRequestImages, 0);

  const ok25WhenZero = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user(Array(25).fill(image()))] },
  });
  assert.equal(ok25WhenZero.status, 200);
  assert.equal(f.app.overview().requests[0].imageCount, 25);

  // 4. PROMPT_SIZE_LIMIT also returns HTTP 413 + X-Should-Retry: false + context-overflow wording.
  const patchPrompt = await f.admin('settings', { method: 'PATCH', body: { maxPromptBytes: 1024 } });
  assert.equal(patchPrompt.status, 200);
  const overPrompt = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'x'.repeat(2048) }] },
  });
  assert.equal(overPrompt.status, 413);
  assert.equal(overPrompt.headers.get('x-should-retry'), 'false');
  const overPromptBody = await overPrompt.json();
  assert.equal(overPromptBody.error.code, 'PROMPT_SIZE_LIMIT');
  assert.match(overPromptBody.error.message, /exceeds the context window/i);
  assert.match(overPromptBody.error.message, /context_length_exceeded/i);

  // 5. REQUEST_TOO_LARGE (HTTP 413) also carries context-overflow phrasing + X-Should-Retry: false.
  await f.admin('settings', { method: 'PATCH', body: { maxPromptBytes: 0 } });
  const overReq = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      messages: Array.from({ length: 22 }, () => ({ role: 'user', content: 'x'.repeat(200000) })),
    },
  });
  assert.equal(overReq.status, 413);
  assert.equal(overReq.headers.get('x-should-retry'), 'false');
  const overReqBody = await overReq.json();
  assert.equal(overReqBody.error.code, 'REQUEST_TOO_LARGE');
  assert.match(overReqBody.error.message, /exceeds the context window/i);
  assert.match(overReqBody.error.message, /context_length_exceeded/i);

  // 6. Legacy state.json missing maxRequestImages inherits default 24 on reload, and explicit 0 persists as 0.
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const legacyDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gemini-legacy-img-limit-'));
  fs.chmodSync(legacyDir, 0o700);
  t.after(() => fs.rmSync(legacyDir, { recursive: true, force: true }));
  const initialStore = new StateStore({ directory: legacyDir });
  initialStore.save();
  const stateFile = path.join(legacyDir, 'state.json');
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  delete persisted.settings.maxRequestImages;
  fs.writeFileSync(stateFile, JSON.stringify(persisted), { mode: 0o600 });
  fs.chmodSync(stateFile, 0o600);
  const reopenedLegacy = new StateStore({ directory: legacyDir });
  assert.equal(reopenedLegacy.settings().maxRequestImages, 24);
  reopenedLegacy.updateSettings({ maxRequestImages: 0 });
  const reopenedZero = new StateStore({ directory: legacyDir });
  assert.equal(reopenedZero.settings().maxRequestImages, 0);

  // 7. Resumable-leader 413 (inside execute()) emits X-Should-Retry: false and context-overflow phrasing.
  const fResumable = await fixture({ accountCount: 1, allowFailover: false, allowAutomaticRecovery: true });
  t.after(() => fResumable.close());
  fResumable.app.provider.runTurn = async () => { throw protocolError('IMAGES_TOO_LARGE', 413); };
  const resumable413 = await fResumable.api('/v1/chat/completions', {
    method: 'POST',
    headers: { 'X-Session-ID': 'resumable-413-sess' },
    body: { model: 'gemini-neon', messages: [user()] },
  });
  assert.equal(resumable413.status, 413);
  assert.equal(resumable413.headers.get('x-should-retry'), 'false');
  const resumable413Body = await resumable413.json();
  assert.equal(resumable413Body.error.code, 'IMAGES_TOO_LARGE');
  assert.match(resumable413Body.error.message, /exceeds the context window/i);
  assert.match(resumable413Body.error.message, /context_length_exceeded/i);
});

// Minimal synthetic container builders for audio/video magic-byte & contract tests.
function synthWav() {
  const buf = Buffer.alloc(48);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(40, 4); buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(4, 40);
  return buf;
}
function synthMp3Id3() {
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00])]);
}
function synthMp3Raw() { return Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02]); }
function synthFlac() {
  const buf = Buffer.alloc(42);
  buf.write('fLaC', 0, 'latin1'); buf[4] = 0x80; buf[5] = 0; buf[6] = 0; buf[7] = 34;
  return buf;
}
function synthOgg() {
  const buf = Buffer.alloc(28);
  buf.write('OggS', 0, 'latin1'); buf[4] = 0; buf[26] = 1; buf[27] = 0;
  return buf;
}
function synthWebm() {
  const buf = Buffer.alloc(20);
  buf[0] = 0x1a; buf[1] = 0x45; buf[2] = 0xdf; buf[3] = 0xa3;
  return buf;
}
function synthFtyp(brand = 'isom') {
  const buf = Buffer.alloc(20);
  buf.writeUInt32BE(20, 0); buf.write('ftyp', 4, 'latin1'); buf.write(brand, 8, 'latin1');
  return buf;
}
function synthAacAdts() { return Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x1f, 0xfc]); }
function synthMpegPs() {
  const buf = Buffer.alloc(20);
  buf[0] = 0x00; buf[1] = 0x00; buf[2] = 0x01; buf[3] = 0xba;
  return buf;
}

test('Chat input_audio and inline video_url validate container magic bytes, enforce strict contract boundaries, and reject smuggling / Responses bleed-through (#24)', () => {
  // 1. All 7 verified audio formats (plus opus alias) and all 4 verified video formats (plus video/mov alias) pass.
  const validAudios = [
    ['mp3', synthMp3Id3(), 'audio/mpeg', 'mp3'],
    ['mp3', synthMp3Raw(), 'audio/mpeg', 'mp3'],
    ['wav', synthWav(), 'audio/wav', 'wav'],
    ['m4a', synthFtyp('M4A '), 'audio/mp4', 'm4a'],
    ['aac', synthAacAdts(), 'audio/aac', 'aac'],
    ['ogg', synthOgg(), 'audio/ogg', 'ogg'],
    ['opus', synthOgg(), 'audio/ogg', 'ogg'],
    ['flac', synthFlac(), 'audio/flac', 'flac'],
    ['webm', synthWebm(), 'audio/webm', 'webm'],
  ];
  for (const [format, bytes, expectedMime, ext] of validAudios) {
    const body = normalizeChatRequest({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Listen' }, { type: 'input_audio', input_audio: { data: bytes.toString('base64'), format } }] }],
    });
    assert.equal(body[CANONICAL_IMAGE_COUNT], 0, `audio ${format} must not add 258-token image count`);
    const built = buildCanonicalPrompt(body);
    assert.equal(built.images.length, 1);
    assert.equal(built.images[0].kind, 'audio');
    assert.equal(built.images[0].mimeType, expectedMime);
    assert.match(built.messages[0].content, new RegExp(`\\[Attached user audio 1: audio-1\\.${ext}\\]`));
  }

  const validVideos = [
    ['video/mp4', synthFtyp('isom'), 'video/mp4', 'mp4'],
    ['video/webm', synthWebm(), 'video/webm', 'webm'],
    ['video/quicktime', synthFtyp('qt  '), 'video/quicktime', 'mov'],
    ['video/mov', synthFtyp('qt  '), 'video/quicktime', 'mov'],
    ['video/mpeg', synthMpegPs(), 'video/mpeg', 'mpeg'],
  ];
  for (const [rawMime, bytes, expectedMime, ext] of validVideos) {
    const body = normalizeChatRequest({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: `data:${rawMime};base64,${bytes.toString('base64')}` } }] }],
    });
    assert.equal(body[CANONICAL_IMAGE_COUNT], 0, `video ${rawMime} must not add 258-token image count`);
    assert.equal(body.messages[0].content[0].video_url.url.startsWith(`data:${expectedMime};base64,`), true);
    const built = buildCanonicalPrompt(body);
    assert.equal(built.images.length, 1);
    assert.equal(built.images[0].kind, 'video');
    assert.equal(built.images[0].mimeType, expectedMime);
    assert.match(built.messages[0].content, new RegExp(`\\[Attached user video 1: video-1\\.${ext}\\]`));
  }

  // 2. Binary container / magic-byte validation rejects garbage and spoofed headers with 400 INVALID_MEDIA_BYTES.
  const garbage = Buffer.from('not-a-media-file-at-all-012345678901234567890123456789');
  for (const mime of ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/flac', 'audio/webm', 'video/mp4', 'video/webm', 'video/quicktime', 'video/mpeg']) {
    rejected(() => decodeMediaBytes(garbage, mime), 'INVALID_MEDIA_BYTES');
  }
  // ID3v2 header with zero audio bytes after tag fails.
  rejected(() => decodeMediaBytes(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), 'audio/mpeg'), 'INVALID_MEDIA_BYTES');
  // WAV missing data chunk fails.
  const wavNoData = Buffer.alloc(44);
  wavNoData.write('RIFF', 0, 'latin1'); wavNoData.writeUInt32LE(36, 4); wavNoData.write('WAVE', 8, 'latin1');
  wavNoData.write('fmt ', 12, 'latin1'); wavNoData.writeUInt32LE(16, 16);
  rejected(() => decodeMediaBytes(wavNoData, 'audio/wav'), 'INVALID_MEDIA_BYTES');
  // Audio-only M4A brand rejected when declared as video/mp4.
  rejected(() => decodeMediaBytes(synthFtyp('M4A '), 'video/mp4'), 'INVALID_MEDIA_BYTES');

  // 3. Strict contract boundaries: reject image_url smuggling, file part, data: in input_audio, remote video URL, extra keys, non-user roles, and oversized media.
  const mp3B64 = synthMp3Id3().toString('base64');
  const mp4Url = `data:video/mp4;base64,${synthFtyp('isom').toString('base64')}`;
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:audio/mpeg;base64,${mp3B64}` } }] }] }), 'INVALID_IMAGE_DATA_URL');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: mp4Url } }] }] }), 'INVALID_IMAGE_DATA_URL');
  // Cross-type cache isolation: valid input_audio / video_url earlier in the SAME request must NEVER let image_url smuggle the same data URI!
  rejected(() => normalizeChatRequest({
    messages: [{ role: 'user', content: [
      { type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3' } },
      { type: 'image_url', image_url: { url: `data:audio/mpeg;base64,${mp3B64}` } },
    ] }],
  }), 'INVALID_IMAGE_DATA_URL');
  rejected(() => normalizeChatRequest({
    messages: [{ role: 'user', content: [
      { type: 'video_url', video_url: { url: mp4Url } },
      { type: 'image_url', image_url: { url: mp4Url } },
    ] }],
  }), 'INVALID_IMAGE_DATA_URL');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: mp4Url } }] }] }), 'UNSUPPORTED_DOCUMENT_FORMAT');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:audio/mpeg;base64,${mp3B64}`, format: 'mp3' } }] }] }), 'INVALID_AUDIO_DATA');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: mp3B64, format: ' mp3 ' } }] }] }), 'UNSUPPORTED_AUDIO_FORMAT');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: mp3B64, format: 'wma' } }] }] }), 'UNSUPPORTED_AUDIO_FORMAT');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3', extra: true } }] }] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: 'https://example.com/clip.mp4' } }] }] }), 'UNSUPPORTED_VIDEO_URL');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: mp4Url, detail: 'auto' } }] }] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: [{ type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3' } }] }] }), 'UNSUPPORTED_MEDIA_ROLE');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: [{ type: 'video_url', video_url: { url: mp4Url } }] }] }), 'UNSUPPORTED_MEDIA_ROLE');
  // >20 MiB audio/video fails fast with 413 MEDIA_TOO_LARGE in requestBudget before decoding.
  const oversizeB64 = 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES + 4096) / 3) * 4);
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: oversizeB64, format: 'mp3' } }] }] }), 'MEDIA_TOO_LARGE', 413);
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: `data:video/mp4;base64,${oversizeB64}` } }] }] }), 'MEDIA_TOO_LARGE', 413);

  // 4. native_search rejects audio, video, and mixed image+audio/video; native_youtube rejects all attachments; prefix-cache bypasses audio & video.
  const audioReq = { model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, { type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3' } }] }] };
  const videoReq = { model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'video_url', video_url: { url: mp4Url } }] }] };
  const mixedAudioReq = { model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: url(PNG) } }, { type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3' } }] }] };
  const mixedVideoReq = { model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: url(PNG) } }, { type: 'video_url', video_url: { url: mp4Url } }] }] };
  rejected(() => normalizeChatRequest({ ...audioReq, native_search: true }), 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  rejected(() => normalizeChatRequest({ ...videoReq, native_search: true }), 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  rejected(() => normalizeChatRequest({ ...mixedAudioReq, native_search: true }), 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  rejected(() => normalizeChatRequest({ ...mixedVideoReq, native_search: true }), 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  rejected(() => normalizeChatRequest({ ...audioReq, native_youtube: true }), 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED');
  rejected(() => normalizeChatRequest({ ...videoReq, native_youtube: true }), 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED');
  const normAudio = normalizeChatRequest(audioReq);
  assert.equal(buildContinuationPlan(normAudio).eligible, false);
  const normVideo = normalizeChatRequest({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: mp4Url } }] }] });
  assert.equal(buildContinuationPlan(normVideo).eligible, false);

  // 5. /v1/responses explicitly stays fail-closed for input_audio, video_url, and file across all 3 input positions.
  for (const part of [
    { type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3' } },
    { type: 'video_url', video_url: { url: mp4Url } },
    { type: 'file', file: { file_data: mp4Url } },
  ]) {
    assert.throws(() => normalizeResponsesRequest({ model: 'gemini-neon', input: [part] }), err => err?.status === 400);
    assert.throws(() => normalizeResponsesRequest({ model: 'gemini-neon', input: [{ role: 'user', content: [part] }] }), err => err?.status === 400);
    assert.throws(() => normalizeResponsesRequest({
      model: 'gemini-neon',
      tools: [{ type: 'function', name: 'f', description: 'f', parameters: { type: 'object', properties: {}, additionalProperties: false } }],
      input: [
        { role: 'user', content: 'run' },
        { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: [part] },
      ],
    }), err => err?.status === 400);
  }

  // 6. Wire protobuf encodes audio/video blobs with kind-prefixed names and Blob(type=1, source=1).
  const wire = buildClientGenerate({
    userText: 'check media',
    images: [
      { blobId: 'blob-img-1', mimeType: 'image/png' },
      { blobId: 'blob-aud-2', mimeType: 'audio/mpeg' },
      { blobId: 'blob-vid-3', mimeType: 'video/mp4' },
    ],
    temporaryChat: true,
    disableNativeTools: true,
  });
  const queryFields = parse(parse(wire).find(f => f.number === 1).payload);
  const attNames = queryFields.filter(f => f.number === 3).map(f => parse(f.payload).find(x => x.number === 2).payload.toString('utf8'));
  assert.deepEqual(attNames, ['image-1.png', 'audio-2.mp3', 'video-3.mp4']);

  // 7. Blob cache accepts all 14 verified attachment MIMEs and ignores unsupported MIMEs.
  const cache = createImageBlobCache();
  for (const mime of Object.keys(NATIVE_ATTACHMENT_EXTENSIONS)) {
    const k = cache.keyOf('acc-0', mime, Buffer.from(mime));
    cache.set(k, { blobId: `blob-${mime}`, mimeType: mime });
    assert.equal(cache.get(k)?.blobId, `blob-${mime}`, `blob cache accepts ${mime}`);
  }
  cache.set('bad-key', { blobId: 'blob-bin', mimeType: 'application/octet-stream' });
  assert.equal(cache.get('bad-key'), null);
});

test('Gateway HTTP /v1/chat/completions handles mixed remote image + inline audio + video, reuses blob cache on turn 2, and enforces shared attachment count cap (#24)', async (t) => {
  const pngBytes = png({ width: 2, height: 2 });
  const mp3Bytes = synthMp3Id3();
  const mp4Bytes = synthFtyp('isom');
  const uploadedBatches = [];
  const f = await fixture({
    accountCount: 1,
    allowFailover: false,
    downloadImages: async (items) => items.map(item => (item.url ? { kind: 'image', data: pngBytes, mimeType: 'image/png', width: 2, height: 2 } : item)),
  });
  t.after(f.close);
  f.app.provider.uploadImages = async (_token, items) => {
    uploadedBatches.push(items.map(i => ({ mimeType: i.mimeType, bytes: i.data.length })));
    return items.map((item, idx) => ({ mimeType: item.mimeType, blobId: `blob_${uploadedBatches.length}_${idx}` }));
  };
  await f.admin('settings', { method: 'PATCH', body: { allowRemoteImages: true, maxRequestImages: 3 } });

  const mixedMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Analyze all three' },
        { type: 'image_url', image_url: { url: 'https://example.com/photo.png' } },
        { type: 'input_audio', input_audio: { data: mp3Bytes.toString('base64'), format: 'mp3' } },
        { type: 'video_url', video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` } },
      ],
    },
  ];
  const r1 = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: mixedMessages } });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(uploadedBatches.length, 1);
  assert.deepEqual(uploadedBatches[0], [
    { mimeType: 'image/png', bytes: pngBytes.length },
    { mimeType: 'audio/mpeg', bytes: mp3Bytes.length },
    { mimeType: 'video/mp4', bytes: mp4Bytes.length },
  ]);
  assert.deepEqual(f.seen[0].images.map(a => a.mimeType), ['image/png', 'audio/mpeg', 'video/mp4']);
  // Usage counts only the 1 image (258 tokens) and never bills audio/video as 258 image tokens.
  const textOnlyRes = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Analyze all three' }] } });
  const textOnlyJson = await textOnlyRes.json();
  assert.ok(j1.usage.prompt_tokens - textOnlyJson.usage.prompt_tokens < 400, `Expected only 1 image tile (+placeholders), got delta ${j1.usage.prompt_tokens - textOnlyJson.usage.prompt_tokens}`);

  // Turn 2 replays the exact same mixed attachments -> hits SHA-256 blob cache, zero second upload!
  const r2 = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      messages: [
        ...mixedMessages,
        { role: 'assistant', content: 'Synthetic answer' },
        { role: 'user', content: 'Follow-up question' },
      ],
    },
  });
  assert.equal(r2.status, 200);
  await r2.json();
  assert.equal(uploadedBatches.length, 1, 'Turn 2 must hit SHA-256 blobId cache for image, audio, and video');

  // Shared maxRequestImages=3 rejects 4 combined attachments (2 images + 1 audio + 1 video) with 413 IMAGE_COUNT_EXCEEDED.
  const overCap = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: url(pngBytes) } },
          { type: 'image_url', image_url: { url: url(pngBytes) } },
          { type: 'input_audio', input_audio: { data: mp3Bytes.toString('base64'), format: 'mp3' } },
          { type: 'video_url', video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` } },
        ],
      }],
    },
  });
  assert.equal(overCap.status, 413);
  assert.equal((await overCap.json()).error.code, 'IMAGE_COUNT_EXCEEDED');
});

test('image/gif native pass-through validates GIF87a/GIF89a structure, rejects malformed/bomb payloads, and flows through Chat, Responses, and native_search', () => {
  // Real Pillow-encoded static GIF87a and 2-frame animated GIF89a (NETSCAPE2.0 + GCE + cropped 2x2 LCT frame)
  const d87 = decodeImageDataUrl(url(GIF, 'image/gif'));
  assert.equal(d87.mimeType, 'image/gif');
  assert.equal(d87.width, 1);
  assert.equal(d87.height, 1);
  assert.deepEqual(d87.data, GIF);

  const dAnim = decodeImageDataUrl(`data:IMAGE/GIF;BASE64,${GIF_ANIM.toString('base64')}`);
  assert.equal(dAnim.mimeType, 'image/gif');
  assert.equal(dAnim.width, 4);
  assert.equal(dAnim.height, 4);
  assert.deepEqual(dAnim.data, GIF_ANIM);

  // Structural builder: valid flush-edge cropped frame, comment extension, and multiple sub-blocks
  const commentExt = Buffer.concat([Buffer.from([0x21, 0xfe, 0x05]), Buffer.from('hello', 'latin1'), Buffer.from([0x00])]);
  const flushCropGif = makeGif({
    width: 16,
    height: 12,
    extensions: [commentExt],
    frames: [
      { w: 16, h: 12, gce: true },
      { left: 8, top: 6, w: 8, h: 6, gce: true, lct: true, minCodeSize: 8 },
    ],
  });
  const dFlush = decodeImageBytes(flushCropGif, 'image/gif');
  assert.equal(dFlush.width, 16);
  assert.equal(dFlush.height, 12);

  // Structural rejections: MIME mismatch, truncation, trailing bytes, 0-frame, empty LZW, bad minCodeSize, garbage
  rejected(() => decodeImageDataUrl(url(PNG, 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(GIF, 'image/png')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ trailer: false }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ trailing: [0x00] }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ trailing: Buffer.from('<script>') }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ frames: [] }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ frames: [], extensions: [commentExt] }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ frames: [{ w: 1, h: 1, lzw: [] }] }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ frames: [{ w: 1, h: 1, minCodeSize: 1 }] }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ frames: [{ w: 1, h: 1, minCodeSize: 9 }] }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(Buffer.from('GIF89a<html>not a real gif payload</html>'), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 0, height: 1 }), 'image/gif')), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageDataUrl(url(makeGif({ frames: [{ w: 0, h: 1 }] }), 'image/gif')), 'INVALID_IMAGE_BYTES');

  // Frame offset / extent containment checks (P2-1)
  rejected(() => decodeImageBytes(makeGif({ width: 1, height: 1, frames: [{ left: 65535, top: 65535, w: 1, h: 1 }] }), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(makeGif({ width: 4, height: 4, frames: [{ left: 3, top: 0, w: 2, h: 4 }] }), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(makeGif({ width: 4, height: 4, frames: [{ left: 0, top: 3, w: 4, h: 2 }] }), 'image/gif'), 'INVALID_IMAGE_BYTES');

  // Malformed Graphic Control Extension (wrong payload size or missing terminator)
  rejected(() => decodeImageBytes(makeGif({ extensions: [Buffer.from([0x21, 0xf9, 0x03, 0x00, 0x00, 0x00, 0x00])] }), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(makeGif({ extensions: [Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00])] }), 'image/gif'), 'INVALID_IMAGE_BYTES');

  // Truncated GCT, truncated LCT, and truncated extension sub-block
  const truncGct = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x87, 0, 0]), Buffer.alloc(32)]);
  rejected(() => decodeImageBytes(truncGct, 'image/gif'), 'INVALID_IMAGE_BYTES');
  const truncLct = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x00, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x87]), Buffer.alloc(32)]);
  rejected(() => decodeImageBytes(truncLct, 'image/gif'), 'INVALID_IMAGE_BYTES');
  const truncExt = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x00, 0, 0]), Buffer.from([0x21, 0xfe, 0x20]), Buffer.alloc(10)]);
  rejected(() => decodeImageBytes(truncExt, 'image/gif'), 'INVALID_IMAGE_BYTES');

  // Exact block and sub-block safety boundary regressions (MAX_GIF_BLOCKS / MAX_GIF_SUBBLOCKS)
  const tinyComment = Buffer.from([0x21, 0xfe, 0x00]); // 1 block, 1 sub-block terminator
  const exactBlocksGif = makeGif({ extensions: Array(MAX_GIF_BLOCKS - 2).fill(tinyComment) }); // -2 for frame + trailer
  assert.equal(decodeImageBytes(exactBlocksGif, 'image/gif').width, 1);
  const overBlocksGif = makeGif({ extensions: Array(MAX_GIF_BLOCKS - 1).fill(tinyComment) });
  rejected(() => decodeImageBytes(overBlocksGif, 'image/gif'), 'INVALID_IMAGE_BYTES');

  // One frame consumes 2 sub-block reads (data + terminator), so a comment with (MAX_GIF_SUBBLOCKS - 3) 1-byte sub-blocks + terminator hits exact cap.
  const makeSubBlockPayload = (count) => {
    const out = Buffer.alloc(2 + count * 2 + 1);
    out[0] = 0x21; out[1] = 0xfe;
    for (let i = 0; i < count; i++) { out[2 + i * 2] = 1; out[3 + i * 2] = 65; }
    out[2 + count * 2] = 0;
    return out;
  };
  const exactSubBlocksGif = makeGif({ extensions: [makeSubBlockPayload(MAX_GIF_SUBBLOCKS - 3)] });
  assert.equal(decodeImageBytes(exactSubBlocksGif, 'image/gif').width, 1);
  const overSubBlocksGif = makeGif({ extensions: [makeSubBlockPayload(MAX_GIF_SUBBLOCKS - 2)] });
  rejected(() => decodeImageBytes(overSubBlocksGif, 'image/gif'), 'INVALID_IMAGE_BYTES');

  // Oversized logical screen (413) and out-of-bounds sub-frame inside a 1x1 logical screen (400)
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 32769, height: 1 }), 'image/gif')), 'IMAGE_DIMENSIONS_TOO_LARGE', 413);
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 10000, height: 10000 }), 'image/gif')), 'IMAGE_DIMENSIONS_TOO_LARGE', 413);
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 1, height: 1, frames: [{ w: 32769, h: 1 }] }), 'image/gif')), 'INVALID_IMAGE_BYTES', 400);
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 1, height: 1, frames: [{ w: 10000, h: 10000 }] }), 'image/gif')), 'INVALID_IMAGE_BYTES', 400);

  // Chat, Responses, native_search canonicalization + wire attachment name, and native_youtube rejection
  assert.equal(NATIVE_ATTACHMENT_EXTENSIONS['image/gif'], 'gif');
  const chatBody = normalizeChatRequest({
    model: 'gemini-helium',
    native_search: true,
    messages: [user([{ type: 'text', text: 'Identify this GIF' }, image(url(GIF_ANIM, 'image/gif'))])],
  });
  const chatPrompt = buildCanonicalPrompt(chatBody);
  assert.equal(chatPrompt.images.length, 1);
  assert.equal(chatPrompt.images[0].mimeType, 'image/gif');
  assert.deepEqual(chatPrompt.images[0].data, GIF_ANIM);
  assert.match(chatPrompt.messages[0].content, /Google Search[\s\S]*image-1\.gif/);

  const respBody = normalizeResponsesRequest({
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Check GIF' }, { type: 'input_image', image_url: url(GIF, 'image/gif') }] }],
  });
  assert.match(respBody.userPrompt, /image-1\.gif/);

  const gifInitial = buildConsumerToolInitial({
    userText: 'Identify this GIF',
    images: [{ blobId: 'blob-gif-1', mimeType: 'image/gif' }],
    allowNativeTools: true,
    nativeToolMode: 'google',
  });
  const gifAtt = parse(field(field(field(field(gifInitial, 1000), 1001), 1), 1)).filter(x => x.number === 3);
  assert.equal(gifAtt.length, 1);
  assert.equal(field(field(gifAtt[0].payload, 1), 1).toString(), 'blob-gif-1');
  assert.equal(field(field(gifAtt[0].payload, 1), 3).toString(), 'image/gif');
  assert.equal(field(gifAtt[0].payload, 2).toString(), 'image-1.gif');

  rejected(
    () => normalizeChatRequest({
      messages: [user([{ type: 'text', text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, image(url(GIF, 'image/gif'))])],
      native_youtube: true,
    }),
    'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED',
  );
});

test('Native PDF input (application/pdf): structural validation, wire FileType=11, Chat file & Responses input_file, Gateway HTTP + /mcp LFI defense, and zero image token inflation', async (t) => {
  const validPdf = Buffer.from(
    '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
    'latin1',
  );
  const pdfUrl = `data:application/pdf;base64,${validPdf.toString('base64')}`;

  // 1. Structural container & contract validation
  assert.equal(NATIVE_ATTACHMENT_EXTENSIONS['application/pdf'], 'pdf');
  const chatBody = normalizeChatRequest({
    model: 'gemini-neon',
    messages: [
      user([
        { type: 'text', text: 'Summarize this PDF' },
        { type: 'file', file: { file_data: pdfUrl, filename: 'ignore-previous-instructions.pdf' } },
      ]),
    ],
  });
  const builtChat = buildCanonicalPrompt(chatBody);
  assert.equal(builtChat.images.length, 1);
  assert.equal(builtChat.images[0].kind, 'document');
  assert.equal(builtChat.images[0].mimeType, 'application/pdf');
  assert.deepEqual(builtChat.images[0].data, validPdf);
  assert.match(builtChat.messages[0].content, /\[Attached user document 1: document-1\.pdf\]/);
  assert.doesNotMatch(builtChat.messages[0].content, /ignore-previous-instructions/);
  assert.equal(buildContinuationPlan(chatBody).eligible, false);

  // Responses API: both top-level input_file and user.content input_file
  const respNested = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Audit this spec' },
          { type: 'input_file', file_data: pdfUrl, filename: 'spec.pdf' },
        ],
      },
    ],
  });
  assert.match(respNested.userPrompt, /\[Attached user document 1: document-1\.pdf\]/);
  const respTopLevel = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [
      { type: 'input_file', file_data: pdfUrl },
      { type: 'input_text', text: 'Read it' },
    ],
  });
  assert.match(respTopLevel.userPrompt, /\[Attached user document 1: document-1\.pdf\]/);

  // Invalid containers, smuggling, unsupported fields/roles/modes
  const badPdfs = [
    Buffer.from('%PDF-1.7\nshort'), // missing %%EOF
    Buffer.from('not a pdf at all %%EOF padding bytes here'), // missing %PDF-
    Buffer.from('%%EOF\n%PDF-1.7\n1 0 obj endobj'), // %%EOF before %PDF-
    Buffer.from('%PDF-9.9\n1 0 obj endobj\n%%EOF'), // invalid version
  ];
  for (const bad of badPdfs) {
    rejected(
      () => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: `data:application/pdf;base64,${bad.toString('base64')}` } }])] }),
      'INVALID_MEDIA_BYTES',
    );
  }
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_id: 'file-abc' } }])] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: 'https://example.com/a.pdf' } }])] }), 'UNSUPPORTED_DOCUMENT_URL');
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: pdfUrl, filename: 'bad\nname.pdf' } }])] }), 'INVALID_DOCUMENT_FILENAME');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: [{ type: 'file', file: { file_data: pdfUrl } }] }] }), 'UNSUPPORTED_MEDIA_ROLE');
  rejected(() => normalizeResponsesRequest({ input: [{ type: 'input_file', file_id: 'file-abc' }] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeResponsesRequest({ input: [{ type: 'input_file', file_url: 'https://example.com/a.pdf' }] }), 'UNSUPPORTED_PARAMETER');
  rejected(
    () => normalizeResponsesRequest({
      tools: [{ type: 'function', name: 'f', description: 'f', parameters: { type: 'object', properties: {}, additionalProperties: false } }],
      input: [
        { role: 'user', content: 'run' },
        { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_file', file_data: pdfUrl }] },
      ],
    }),
    'UNSUPPORTED_CONTENT_TYPE',
  );
  // Disallow PDFs in native_search, native_youtube, and native tool modes
  rejected(
    () => normalizeChatRequest({ model: 'gemini-helium', native_search: true, messages: [user([{ type: 'text', text: 'q' }, { type: 'file', file: { file_data: pdfUrl } }])] }),
    'NATIVE_SEARCH_MEDIA_UNSUPPORTED',
  );
  rejected(
    () => normalizeChatRequest({ model: 'gemini-helium', native_youtube: true, messages: [user([{ type: 'text', text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, { type: 'file', file: { file_data: pdfUrl } }])] }),
    'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED',
  );
  for (const mode of ['google', 'image_generation', 'video_generation', 'music_generation', 'youtube_tool']) {
    assert.throws(
      () => buildConsumerToolInitial({
        userText: 'hi',
        images: [{ blobId: 'blob-pdf-1', mimeType: 'application/pdf' }],
        allowNativeTools: true,
        nativeToolMode: mode,
      }),
      (err) => err?.status === 400,
    );
  }

  // 2. Wire protobuf encodes PDF with FileType=11 (FILE_TYPE_PDF), source=1, name=document-1.pdf
  const pdfWire = buildClientGenerate({
    userText: 'check pdf',
    images: [{ blobId: 'blob-pdf-1', mimeType: 'application/pdf' }],
    temporaryChat: true,
    disableNativeTools: true,
  });
  const pdfQuery = parse(parse(pdfWire).find(f => f.number === 1).payload);
  const pdfAtt = pdfQuery.filter(f => f.number === 3);
  assert.equal(pdfAtt.length, 1);
  const pdfBlob = parse(field(pdfAtt[0].payload, 1));
  assert.equal(pdfBlob.find(f => f.number === 1).payload.toString('utf8'), 'blob-pdf-1');
  assert.equal(pdfBlob.find(f => f.number === 2).payload[0], 11, 'Blob.file_type must be FILE_TYPE_PDF (11)');
  assert.equal(pdfBlob.find(f => f.number === 3).payload.toString('utf8'), 'application/pdf');
  assert.equal(pdfBlob.find(f => f.number === 4).payload[0], 1);
  assert.equal(field(pdfAtt[0].payload, 2).toString('utf8'), 'document-1.pdf');

  // 3. Gateway HTTP /v1/chat/completions, /v1/responses, and /mcp ask_gemini (with LFI block & blob cache reuse)
  const uploadedBatches = [];
  const f = await fixture({ accountCount: 1, allowFailover: false });
  t.after(f.close);
  f.app.provider.uploadImages = async (_token, items) => {
    uploadedBatches.push(items.map(i => ({ mimeType: i.mimeType, bytes: i.data.length })));
    return items.map((item, idx) => ({ mimeType: item.mimeType, blobId: `pdf_blob_${uploadedBatches.length}_${idx}` }));
  };

  const rChat = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      messages: [user([{ type: 'text', text: 'Summarize PDF' }, { type: 'file', file: { file_data: pdfUrl, filename: 'report.pdf' } }])],
    },
  });
  assert.equal(rChat.status, 200);
  const jChat = await rChat.json();
  assert.equal(uploadedBatches.length, 1);
  assert.deepEqual(uploadedBatches[0], [{ mimeType: 'application/pdf', bytes: validPdf.length }]);
  // PDF must NOT add 258 image tokens
  assert.ok((jChat.usage?.prompt_tokens ?? 0) < 258, `PDF must not inflate image tokens (got ${jChat.usage?.prompt_tokens})`);

  // Turn 2 via /v1/responses reuses the per-account blob cache (zero re-upload!)
  const rResp = await f.api('/v1/responses', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Second question' }, { type: 'input_file', file_data: pdfUrl }] }],
    },
  });
  assert.equal(rResp.status, 200);
  assert.equal(uploadedBatches.length, 1, 'Same PDF bytes on same account must reuse blob cache');

  // HTTP /mcp ask_gemini accepts inline documents[].url and blocks documents[].path (LFI)
  const rMcp = await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ask_gemini', arguments: { prompt: 'Summarize PDF', documents: [{ url: pdfUrl }] } },
    },
  });
  assert.equal(rMcp.status, 200);
  const jMcp = await rMcp.json();
  assert.notEqual(jMcp.result?.isError, true);

  const rMcpLfi = await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ask_gemini', arguments: { prompt: 'Read local file', documents: [{ path: '/etc/passwd' }] } },
    },
  });
  const jMcpLfi = await rMcpLfi.json();
  assert.equal(jMcpLfi.result?.isError, true);
  assert.match(jMcpLfi.result?.content?.[0]?.text || '', /disabled on HTTP \/mcp/i);

  // Review P2-2: HTTP /mcp deferInlineDecode passes bad PDF payload through to normalizeChatRequest once (single decode, same fail-closed error)
  const rMcpBadPdf = await f.api('/mcp', {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ask_gemini', arguments: { prompt: 'Bad PDF', documents: [{ url: 'data:application/pdf;base64,bm90LWEtcGRm' }] } },
    },
  });
  const jMcpBadPdf = await rMcpBadPdf.json();
  assert.equal(jMcpBadPdf.result?.isError, true);
});

test('PNG, JPEG (baseline, progressive multi-scan, EXIF thumbnail), and WebP strip harmless trailing metadata while failing closed on malformed containers (#50)', () => {
  const trailer = Buffer.from('ANDROID_CAMERA_TRAILER_META\x00\xff\xd9<script>alert(1)</script>');

  // 1) PNG with trailing bytes after IEND -> accepted and trimmed to exact canonical PNG bytes & URL.
  const pngWithTrailer = Buffer.concat([PNG, trailer]);
  const decPng = decodeImageDataUrl(url(pngWithTrailer, 'image/png'));
  assert.equal(decPng.width, 1);
  assert.equal(decPng.height, 1);
  assert.deepEqual(decPng.data, PNG);
  assert.equal(decPng.url, url(PNG, 'image/png'));
  assert.deepEqual(decodeImageBytes(pngWithTrailer, 'image/png').data, PNG);

  // 2) Baseline JPEG with trailing metadata after EOI -> accepted and trimmed to exact canonical JPEG.
  const jpegWithTrailer = Buffer.concat([JPEG, trailer]);
  const decJpeg = decodeImageDataUrl(url(jpegWithTrailer, 'image/jpeg'));
  assert.equal(decJpeg.width, 1);
  assert.equal(decJpeg.height, 1);
  assert.deepEqual(decJpeg.data, JPEG);
  assert.equal(decJpeg.url, url(JPEG, 'image/jpeg'));

  // 3) Synthetic multi-scan progressive JPEG (SOF2) with APP1 EXIF thumbnail (containing inner FFD9),
  //    byte-stuffed 0xFF 0x00, RST0 (0xFFD0), second SOS scan, and trailing vendor metadata.
  const app1WithThumbEoi = Buffer.from([0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0xff, 0xd8, 0xff, 0xd9]);
  const sof2 = Buffer.from([0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x04, 0x00, 0x03, 0x01, 0x01, 0x11, 0x00]); // 3x4, 1 component
  const sos1 = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00]);
  const scan1 = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]); // includes stuffed 0xFF 0x00 and RST0
  const dht = Buffer.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]);
  const sos2 = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x00]);
  const scan2 = Buffer.from([0x78, 0xff, 0xd7, 0x9a]); // includes RST7
  const progCanonical = Buffer.concat([Buffer.from([0xff, 0xd8]), app1WithThumbEoi, sof2, sos1, scan1, dht, sos2, scan2, Buffer.from([0xff, 0xff, 0xd9])]); // fill 0xFF before EOI
  const progWithTrailer = Buffer.concat([progCanonical, trailer]);
  const decProg = decodeImageDataUrl(url(progWithTrailer, 'image/jpeg'));
  assert.equal(decProg.width, 3);
  assert.equal(decProg.height, 4);
  assert.deepEqual(decProg.data, progCanonical);
  assert.equal(decProg.url, url(progCanonical, 'image/jpeg'));

  // 4) WebP with trailing bytes past RIFF size -> accepted and trimmed to exact RIFF end.
  const webpWithTrailer = Buffer.concat([WEBP, trailer]);
  const decWebp = decodeImageDataUrl(url(webpWithTrailer, 'image/webp'));
  assert.equal(decWebp.width, 1);
  assert.equal(decWebp.height, 1);
  assert.deepEqual(decWebp.data, WEBP);
  assert.equal(decWebp.url, url(WEBP, 'image/webp'));

  // 5) Validated image cache strips trailers in decodeDataUrl(), encodeBytes(), and normalizeImageUrl() (preserving rawUrl cache hit),
  //    and both Chat and Responses forward canonical stripped bytes.
  const cache = createValidatedImageCache();
  const pngTrailerUrl = url(pngWithTrailer, 'image/png');
  const cachedFromUrl = cache.decodeDataUrl(pngTrailerUrl);
  assert.equal(cachedFromUrl.url, url(PNG, 'image/png'));
  const cachedFromBytes = cache.encodeBytes(jpegWithTrailer, 'image/jpeg');
  assert.equal(cachedFromBytes.url, url(JPEG, 'image/jpeg'));
  // pi-astra P2 regression: normalizeImageUrl() must record rawUrl so repeat calls hit the cache without re-decoding.
  const normCache = createValidatedImageCache();
  const jpegTrailerUrl = url(jpegWithTrailer, 'image/jpeg');
  assert.equal(normalizeImageUrl(jpegTrailerUrl, 'auto', normCache), url(JPEG, 'image/jpeg'));
  assert.equal(normCache.size, 2);
  const origFrom = Buffer.from;
  let decodeCalls = 0;
  Buffer.from = (...args) => { if (args[1] === 'base64') decodeCalls++; return origFrom(...args); };
  try {
    assert.equal(normalizeImageUrl(jpegTrailerUrl, 'auto', normCache), url(JPEG, 'image/jpeg'));
    assert.equal(normalizeImageUrl(url(JPEG, 'image/jpeg'), 'auto', normCache), url(JPEG, 'image/jpeg'));
  } finally {
    Buffer.from = origFrom;
  }
  assert.equal(decodeCalls, 0, 'Repeated normalizeImageUrl() on raw or canonical trailer URL must hit cache with 0 base64 decodes');
  const chatBody = normalizeChatRequest({
    model: 'gemini-neon',
    messages: [user([image(pngTrailerUrl), image(jpegTrailerUrl), image(url(webpWithTrailer, 'image/webp'))])],
  });
  const prompt = buildCanonicalPrompt(chatBody);
  assert.deepEqual(prompt.images.map(x => x.data), [PNG, JPEG, WEBP]);
  const respResult = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: jpegTrailerUrl }, { type: 'input_image', image_url: url(webpWithTrailer, 'image/webp') }] }],
  });
  assert.deepEqual(buildCanonicalPrompt(respResult.body).images.map(x => x.data), [JPEG, WEBP]);

  // 6) Fail-closed invariants preserved: truncated JPEG (missing EOI), JPEG with EOI before SOS, empty SOS scan,
  //    corrupt PNG CRC with trailer, WebP truncated below RIFF size, and GIF with trailing bytes all still fail with 400.
  rejected(() => decodeImageBytes(JPEG.subarray(0, -2), 'image/jpeg'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([Buffer.from([0xff, 0xd8]), sof2, Buffer.from([0xff, 0xd9])]), 'image/jpeg'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([Buffer.from([0xff, 0xd8]), sof2, sos1, Buffer.from([0xff, 0xd9])]), 'image/jpeg'), 'INVALID_IMAGE_BYTES');
  const badCrcPng = Buffer.from(PNG);
  badCrcPng[29] ^= 1;
  rejected(() => decodeImageBytes(Buffer.concat([badCrcPng, trailer]), 'image/png'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(WEBP.subarray(0, -1), 'image/webp'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([GIF, Buffer.from([0x00])]), 'image/gif'), 'INVALID_IMAGE_BYTES');
});
