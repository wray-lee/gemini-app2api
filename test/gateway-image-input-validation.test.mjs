// Synthetic images and loopback HTTP2 only. No Google, App, user files or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt, PROMPT_MAX_BYTES } from '../src/openai-contract.mjs';
import { decodeImageDataUrl, decodeImageBytes, createValidatedImageCache, collectImageInputs, normalizeImageUrl, createCrc32, jsCrc32, hasCanonicalBase64Tail, MAX_IMAGES, MAX_IMAGE_BYTES } from '../src/image-input.mjs';
import { protocolError } from '../src/tool-protocol.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { fixture } from './gateway-fixture.mjs';
import { url, png, PNG, JPEG, WEBP, GIF, image, user, rejected } from './helpers/gateway-core-helpers.mjs';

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
    assert.deepEqual(buildCanonicalPrompt(respToolOut.body).images.map(x => x.data), [PNG]);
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

test('CRC32 native feature detection matches JS fallback and canonical base64 tail validation is exact across all 64 sextets', () => {
  const nativeFn = createCrc32();
  const fallbackFn = createCrc32({});
  assert.equal(fallbackFn, jsCrc32);
  for (const sample of [Buffer.alloc(0), Buffer.from([0]), Buffer.from('IHDR'), PNG, png({ padding: 4096 })]) {
    assert.equal(nativeFn(sample), jsCrc32(sample));
    assert.equal(fallbackFn(sample), jsCrc32(sample));
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (const ch of alphabet) {
    const twoPad = `A${ch}==`;
    assert.equal(hasCanonicalBase64Tail(twoPad), Buffer.from(twoPad, 'base64').toString('base64') === twoPad, `two-pad mismatch for ${twoPad}`);
    const onePad = `AA${ch}=`;
    assert.equal(hasCanonicalBase64Tail(onePad), Buffer.from(onePad, 'base64').toString('base64') === onePad, `one-pad mismatch for ${onePad}`);
  }
  assert.equal(hasCanonicalBase64Tail(''), false);
  assert.equal(hasCanonicalBase64Tail('AAA'), false);
  assert.equal(hasCanonicalBase64Tail('AAAA'), true);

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

  callerBuf.fill(0);
  const normalized = normalizeChatRequest({ messages: [user([image(validEncoded.url)])] }, { _imageCache: cache });
  assert.equal(normalized.messages[0].content[0].image_url.url, validEncoded.url);
  assert.deepEqual(buildCanonicalPrompt(normalized, undefined, cache).images[0].data, PNG);

  const mixedCaseMime = 'data:IMAGE/PNG;BASE64,' + validEncoded.url.slice(validEncoded.url.indexOf(',') + 1);
  assert.equal(normalizeChatRequest({ messages: [user([image(mixedCaseMime)])] }, { _imageCache: cache }).messages[0].content[0].image_url.url, validEncoded.url);

  const uppercaseScheme = 'DATA:' + validEncoded.url.slice(5);
  rejected(() => normalizeChatRequest({ messages: [user([image(uppercaseScheme)])] }, { _imageCache: cache }), 'UNSUPPORTED_IMAGE_URL');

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

  const ok24 = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [user(Array(24).fill(image()))] } });
  assert.equal(ok24.status, 200);
  assert.equal(uploadCalls, 1);
  assert.equal(f.app.overview().requests[0].imageCount, 24);

  const okText = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Pure text turn' }] } });
  assert.equal(okText.status, 200);
  assert.equal(f.app.overview().requests[0].imageCount, 0);

  const seenBefore = f.seen.length;
  const overChat = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [user(Array(25).fill(image()))] } });
  assert.equal(overChat.status, 413);
  assert.equal(overChat.headers.get('x-should-retry'), 'false');
  const overChatBody = await overChat.json();
  assert.equal(overChatBody.error.code, 'IMAGE_COUNT_EXCEEDED');
  assert.equal(overChatBody.error.type, 'invalid_request_error');
  assert.match(overChatBody.error.message, /exceeds the context window/i);
  assert.match(overChatBody.error.message, /context_length_exceeded/i);
  assert.equal(uploadCalls, 1, 'rejected request must not upload images');
  assert.equal(f.seen.length, seenBefore, 'rejected request must not open upstream turn');

  const readImgTool = { type: 'function', name: 'read_img', description: 'Read screenshot', parameters: { type: 'object', properties: {}, additionalProperties: false } };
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

  const ok25WhenZero = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [user(Array(25).fill(image()))] } });
  assert.equal(ok25WhenZero.status, 200);
  assert.equal(f.app.overview().requests[0].imageCount, 25);

  // 4. PROMPT_SIZE_LIMIT and REQUEST_TOO_LARGE (HTTP 413) carry context-overflow phrasing + X-Should-Retry: false.
  assert.equal((await f.admin('settings', { method: 'PATCH', body: { maxPromptBytes: 1024 } })).status, 200);
  const overPrompt = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'x'.repeat(2048) }] } });
  assert.equal(overPrompt.status, 413);
  assert.equal(overPrompt.headers.get('x-should-retry'), 'false');
  const overPromptBody = await overPrompt.json();
  assert.equal(overPromptBody.error.code, 'PROMPT_SIZE_LIMIT');
  assert.match(overPromptBody.error.message, /exceeds the context window/i);
  assert.match(overPromptBody.error.message, /context_length_exceeded/i);

  await f.admin('settings', { method: 'PATCH', body: { maxPromptBytes: 0 } });
  const overReq = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: Array.from({ length: 22 }, () => ({ role: 'user', content: 'x'.repeat(200000) })) },
  });
  assert.equal(overReq.status, 413);
  assert.equal(overReq.headers.get('x-should-retry'), 'false');
  const overReqBody = await overReq.json();
  assert.equal(overReqBody.error.code, 'REQUEST_TOO_LARGE');
  assert.match(overReqBody.error.message, /exceeds the context window/i);
  assert.match(overReqBody.error.message, /context_length_exceeded/i);

  // 5. Legacy state.json missing maxRequestImages inherits default 24 on reload, and explicit 0 persists as 0.
  const legacyDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gemini-legacy-img-limit-'));
  fs.chmodSync(legacyDir, 0o700);
  t.after(() => fs.rmSync(legacyDir, { recursive: true, force: true }));
  new StateStore({ directory: legacyDir }).save();
  const stateFile = path.join(legacyDir, 'state.json');
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  delete persisted.settings.maxRequestImages;
  fs.writeFileSync(stateFile, JSON.stringify(persisted), { mode: 0o600 });
  fs.chmodSync(stateFile, 0o600);
  const reopenedLegacy = new StateStore({ directory: legacyDir });
  assert.equal(reopenedLegacy.settings().maxRequestImages, 24);
  reopenedLegacy.updateSettings({ maxRequestImages: 0 });
  assert.equal(new StateStore({ directory: legacyDir }).settings().maxRequestImages, 0);

  // 6. Resumable-leader 413 (inside execute()) emits X-Should-Retry: false and context-overflow phrasing.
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

test('PNG, JPEG (baseline, progressive multi-scan, EXIF thumbnail), and WebP strip harmless trailing metadata while failing closed on malformed containers (#50)', () => {
  const trailer = Buffer.from('ANDROID_CAMERA_TRAILER_META\x00\xff\xd9<script>alert(1)</script>');

  const pngWithTrailer = Buffer.concat([PNG, trailer]);
  const decPng = decodeImageDataUrl(url(pngWithTrailer, 'image/png'));
  assert.equal(decPng.width, 1); assert.equal(decPng.height, 1);
  assert.deepEqual(decPng.data, PNG); assert.equal(decPng.url, url(PNG, 'image/png'));
  assert.deepEqual(decodeImageBytes(pngWithTrailer, 'image/png').data, PNG);

  const jpegWithTrailer = Buffer.concat([JPEG, trailer]);
  const decJpeg = decodeImageDataUrl(url(jpegWithTrailer, 'image/jpeg'));
  assert.equal(decJpeg.width, 1); assert.equal(decJpeg.height, 1);
  assert.deepEqual(decJpeg.data, JPEG); assert.equal(decJpeg.url, url(JPEG, 'image/jpeg'));

  const app1WithThumbEoi = Buffer.from([0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0xff, 0xd8, 0xff, 0xd9]);
  const sof2 = Buffer.from([0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x04, 0x00, 0x03, 0x01, 0x01, 0x11, 0x00]);
  const sos1 = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00]);
  const scan1 = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]);
  const dht = Buffer.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]);
  const sos2 = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x00]);
  const scan2 = Buffer.from([0x78, 0xff, 0xd7, 0x9a]);
  const progCanonical = Buffer.concat([Buffer.from([0xff, 0xd8]), app1WithThumbEoi, sof2, sos1, scan1, dht, sos2, scan2, Buffer.from([0xff, 0xff, 0xd9])]);
  const decProg = decodeImageDataUrl(url(Buffer.concat([progCanonical, trailer]), 'image/jpeg'));
  assert.equal(decProg.width, 3); assert.equal(decProg.height, 4);
  assert.deepEqual(decProg.data, progCanonical); assert.equal(decProg.url, url(progCanonical, 'image/jpeg'));

  const webpWithTrailer = Buffer.concat([WEBP, trailer]);
  const decWebp = decodeImageDataUrl(url(webpWithTrailer, 'image/webp'));
  assert.equal(decWebp.width, 1); assert.equal(decWebp.height, 1);
  assert.deepEqual(decWebp.data, WEBP); assert.equal(decWebp.url, url(WEBP, 'image/webp'));

  const cache = createValidatedImageCache();
  const pngTrailerUrl = url(pngWithTrailer, 'image/png');
  assert.equal(cache.decodeDataUrl(pngTrailerUrl).url, url(PNG, 'image/png'));
  assert.equal(cache.encodeBytes(jpegWithTrailer, 'image/jpeg').url, url(JPEG, 'image/jpeg'));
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
  assert.deepEqual(buildCanonicalPrompt(chatBody).images.map(x => x.data), [PNG, JPEG, WEBP]);
  const respResult = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: jpegTrailerUrl }, { type: 'input_image', image_url: url(webpWithTrailer, 'image/webp') }] }],
  });
  assert.deepEqual(buildCanonicalPrompt(respResult.body).images.map(x => x.data), [JPEG, WEBP]);

  rejected(() => decodeImageBytes(JPEG.subarray(0, -2), 'image/jpeg'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([Buffer.from([0xff, 0xd8]), sof2, Buffer.from([0xff, 0xd9])]), 'image/jpeg'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([Buffer.from([0xff, 0xd8]), sof2, sos1, Buffer.from([0xff, 0xd9])]), 'image/jpeg'), 'INVALID_IMAGE_BYTES');
  const badCrcPng = Buffer.from(PNG);
  badCrcPng[29] ^= 1;
  rejected(() => decodeImageBytes(Buffer.concat([badCrcPng, trailer]), 'image/png'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(WEBP.subarray(0, -1), 'image/webp'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([GIF, Buffer.from([0x00])]), 'image/gif'), 'INVALID_IMAGE_BYTES');
});
