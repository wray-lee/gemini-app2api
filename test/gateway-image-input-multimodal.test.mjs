// Synthetic media/GIF/PDF and loopback HTTP only. No Google, App, user files or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.mjs';
import { decodeImageDataUrl, decodeImageBytes, decodeMediaBytes, MAX_IMAGE_BYTES, MAX_GIF_BLOCKS, MAX_GIF_SUBBLOCKS } from '../src/image-input.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { buildClientGenerate, NATIVE_ATTACHMENT_EXTENSIONS } from '../native-wire/robin-current.mjs';
import { parse } from '../native-wire/protobuf.mjs';
import { createImageBlobCache } from '../src/gateway/image-upload.mjs';
import { buildContinuationPlan } from '../src/gateway/continuation-cache.mjs';
import { fixture } from './gateway-fixture.mjs';
import {
  url, png, PNG, GIF, GIF_ANIM, makeGif, user, rejected, field,
  synthWav, synthMp3Id3, synthMp3Raw, synthFlac, synthOgg, synthWebm, synthFtyp, synthAacAdts, synthMpegPs,
} from './helpers/gateway-core-helpers.mjs';

test('Chat input_audio and inline video_url validate container magic bytes, enforce strict contract boundaries, and reject smuggling / Responses bleed-through (#24)', () => {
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

  const garbage = Buffer.from('not-a-media-file-at-all-012345678901234567890123456789');
  for (const mime of ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/flac', 'audio/webm', 'video/mp4', 'video/webm', 'video/quicktime', 'video/mpeg']) {
    rejected(() => decodeMediaBytes(garbage, mime), 'INVALID_MEDIA_BYTES');
  }
  rejected(() => decodeMediaBytes(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), 'audio/mpeg'), 'INVALID_MEDIA_BYTES');
  const wavNoData = Buffer.alloc(44);
  wavNoData.write('RIFF', 0, 'latin1'); wavNoData.writeUInt32LE(36, 4); wavNoData.write('WAVE', 8, 'latin1');
  wavNoData.write('fmt ', 12, 'latin1'); wavNoData.writeUInt32LE(16, 16);
  rejected(() => decodeMediaBytes(wavNoData, 'audio/wav'), 'INVALID_MEDIA_BYTES');
  rejected(() => decodeMediaBytes(synthFtyp('M4A '), 'video/mp4'), 'INVALID_MEDIA_BYTES');

  const mp3B64 = synthMp3Id3().toString('base64');
  const mp4Url = `data:video/mp4;base64,${synthFtyp('isom').toString('base64')}`;
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:audio/mpeg;base64,${mp3B64}` } }] }] }), 'INVALID_IMAGE_DATA_URL');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: mp4Url } }] }] }), 'INVALID_IMAGE_DATA_URL');
  rejected(() => normalizeChatRequest({
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3' } }, { type: 'image_url', image_url: { url: `data:audio/mpeg;base64,${mp3B64}` } }] }],
  }), 'INVALID_IMAGE_DATA_URL');
  rejected(() => normalizeChatRequest({
    messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: mp4Url } }, { type: 'image_url', image_url: { url: mp4Url } }] }],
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
  const oversizeB64 = 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES + 4096) / 3) * 4);
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: oversizeB64, format: 'mp3' } }] }] }), 'MEDIA_TOO_LARGE', 413);
  rejected(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: `data:video/mp4;base64,${oversizeB64}` } }] }] }), 'MEDIA_TOO_LARGE', 413);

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
  const audioPlan = buildContinuationPlan(normalizeChatRequest(audioReq));
  assert.equal(audioPlan.eligible, true); assert.equal(audioPlan.canSeed, true); assert.equal(audioPlan.canHit, false);
  const videoPlan = buildContinuationPlan(normalizeChatRequest({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: mp4Url } }] }] }));
  assert.equal(videoPlan.eligible, true); assert.equal(videoPlan.canSeed, true); assert.equal(videoPlan.canHit, false);

  for (const part of [{ type: 'input_audio', input_audio: { data: mp3B64, format: 'mp3' } }, { type: 'video_url', video_url: { url: mp4Url } }, { type: 'file', file: { file_data: mp4Url } }]) {
    assert.throws(() => normalizeResponsesRequest({ model: 'gemini-neon', input: [part] }), err => err?.status === 400);
    assert.throws(() => normalizeResponsesRequest({ model: 'gemini-neon', input: [{ role: 'user', content: [part] }] }), err => err?.status === 400);
    assert.throws(() => normalizeResponsesRequest({
      model: 'gemini-neon',
      tools: [{ type: 'function', name: 'f', description: 'f', parameters: { type: 'object', properties: {}, additionalProperties: false } }],
      input: [{ role: 'user', content: 'run' }, { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{}' }, { type: 'function_call_output', call_id: 'call_1', output: [part] }],
    }), err => err?.status === 400);
  }

  const wire = buildClientGenerate({
    userText: 'check media',
    images: [{ blobId: 'blob-img-1', mimeType: 'image/png' }, { blobId: 'blob-aud-2', mimeType: 'audio/mpeg' }, { blobId: 'blob-vid-3', mimeType: 'video/mp4' }],
    temporaryChat: true, disableNativeTools: true,
  });
  const queryFields = parse(parse(wire).find(f => f.number === 1).payload);
  const attNames = queryFields.filter(f => f.number === 3).map(f => parse(f.payload).find(x => x.number === 2).payload.toString('utf8'));
  assert.deepEqual(attNames, ['image-1.png', 'audio-2.mp3', 'video-3.mp4']);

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
  const pngBytes = png({ width: 2, height: 2 }), mp3Bytes = synthMp3Id3(), mp4Bytes = synthFtyp('isom');
  const uploadedBatches = [];
  const f = await fixture({
    accountCount: 1, allowFailover: false,
    downloadImages: async (items) => items.map(item => (item.url ? { kind: 'image', data: pngBytes, mimeType: 'image/png', width: 2, height: 2 } : item)),
  });
  t.after(f.close);
  f.app.provider.uploadImages = async (_token, items) => {
    uploadedBatches.push(items.map(i => ({ mimeType: i.mimeType, bytes: i.data.length })));
    return items.map((item, idx) => ({ mimeType: item.mimeType, blobId: `blob_${uploadedBatches.length}_${idx}` }));
  };
  await f.admin('settings', { method: 'PATCH', body: { allowRemoteImages: true, maxRequestImages: 3 } });

  const mixedMessages = [{
    role: 'user',
    content: [
      { type: 'text', text: 'Analyze all three' },
      { type: 'image_url', image_url: { url: 'https://example.com/photo.png' } },
      { type: 'input_audio', input_audio: { data: mp3Bytes.toString('base64'), format: 'mp3' } },
      { type: 'video_url', video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` } },
    ],
  }];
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
  const textOnlyJson = await (await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Analyze all three' }] } })).json();
  assert.ok(j1.usage.prompt_tokens - textOnlyJson.usage.prompt_tokens < 400, `Expected only 1 image tile (+placeholders), got delta ${j1.usage.prompt_tokens - textOnlyJson.usage.prompt_tokens}`);

  const r2 = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [...mixedMessages, { role: 'assistant', content: 'Synthetic answer' }, { role: 'user', content: 'Follow-up question' }] },
  });
  assert.equal(r2.status, 200);
  await r2.json();
  assert.equal(uploadedBatches.length, 1, 'Turn 2 must hit SHA-256 blobId cache for image, audio, and video');

  const overCap = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: url(pngBytes) } },
        { type: 'image_url', image_url: { url: url(pngBytes) } },
        { type: 'input_audio', input_audio: { data: mp3Bytes.toString('base64'), format: 'mp3' } },
        { type: 'video_url', video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` } },
      ] }],
    },
  });
  assert.equal(overCap.status, 413);
  assert.equal((await overCap.json()).error.code, 'IMAGE_COUNT_EXCEEDED');
});

test('image/gif native pass-through validates GIF87a/GIF89a structure, rejects malformed/bomb payloads, and flows through Chat, Responses, and native_search', () => {
  const d87 = decodeImageDataUrl(url(GIF, 'image/gif'));
  assert.equal(d87.mimeType, 'image/gif'); assert.equal(d87.width, 1); assert.equal(d87.height, 1); assert.deepEqual(d87.data, GIF);

  const dAnim = decodeImageDataUrl(`data:IMAGE/GIF;BASE64,${GIF_ANIM.toString('base64')}`);
  assert.equal(dAnim.mimeType, 'image/gif'); assert.equal(dAnim.width, 4); assert.equal(dAnim.height, 4); assert.deepEqual(dAnim.data, GIF_ANIM);

  const commentExt = Buffer.concat([Buffer.from([0x21, 0xfe, 0x05]), Buffer.from('hello', 'latin1'), Buffer.from([0x00])]);
  const flushCropGif = makeGif({
    width: 16, height: 12, extensions: [commentExt],
    frames: [{ w: 16, h: 12, gce: true }, { left: 8, top: 6, w: 8, h: 6, gce: true, lct: true, minCodeSize: 8 }],
  });
  const dFlush = decodeImageBytes(flushCropGif, 'image/gif');
  assert.equal(dFlush.width, 16); assert.equal(dFlush.height, 12);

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

  rejected(() => decodeImageBytes(makeGif({ width: 1, height: 1, frames: [{ left: 65535, top: 65535, w: 1, h: 1 }] }), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(makeGif({ width: 4, height: 4, frames: [{ left: 3, top: 0, w: 2, h: 4 }] }), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(makeGif({ width: 4, height: 4, frames: [{ left: 0, top: 3, w: 4, h: 2 }] }), 'image/gif'), 'INVALID_IMAGE_BYTES');

  rejected(() => decodeImageBytes(makeGif({ extensions: [Buffer.from([0x21, 0xf9, 0x03, 0x00, 0x00, 0x00, 0x00])] }), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(makeGif({ extensions: [Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00])] }), 'image/gif'), 'INVALID_IMAGE_BYTES');

  rejected(() => decodeImageBytes(Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x87, 0, 0]), Buffer.alloc(32)]), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x00, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x87]), Buffer.alloc(32)]), 'image/gif'), 'INVALID_IMAGE_BYTES');
  rejected(() => decodeImageBytes(Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0x00, 0, 0]), Buffer.from([0x21, 0xfe, 0x20]), Buffer.alloc(10)]), 'image/gif'), 'INVALID_IMAGE_BYTES');

  const tinyComment = Buffer.from([0x21, 0xfe, 0x00]);
  assert.equal(decodeImageBytes(makeGif({ extensions: Array(MAX_GIF_BLOCKS - 2).fill(tinyComment) }), 'image/gif').width, 1);
  rejected(() => decodeImageBytes(makeGif({ extensions: Array(MAX_GIF_BLOCKS - 1).fill(tinyComment) }), 'image/gif'), 'INVALID_IMAGE_BYTES');

  const makeSubBlockPayload = (count) => {
    const out = Buffer.alloc(2 + count * 2 + 1);
    out[0] = 0x21; out[1] = 0xfe;
    for (let i = 0; i < count; i++) { out[2 + i * 2] = 1; out[3 + i * 2] = 65; }
    out[2 + count * 2] = 0;
    return out;
  };
  assert.equal(decodeImageBytes(makeGif({ extensions: [makeSubBlockPayload(MAX_GIF_SUBBLOCKS - 3)] }), 'image/gif').width, 1);
  rejected(() => decodeImageBytes(makeGif({ extensions: [makeSubBlockPayload(MAX_GIF_SUBBLOCKS - 2)] }), 'image/gif'), 'INVALID_IMAGE_BYTES');

  rejected(() => decodeImageDataUrl(url(makeGif({ width: 32769, height: 1 }), 'image/gif')), 'IMAGE_DIMENSIONS_TOO_LARGE', 413);
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 10000, height: 10000 }), 'image/gif')), 'IMAGE_DIMENSIONS_TOO_LARGE', 413);
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 1, height: 1, frames: [{ w: 32769, h: 1 }] }), 'image/gif')), 'INVALID_IMAGE_BYTES', 400);
  rejected(() => decodeImageDataUrl(url(makeGif({ width: 1, height: 1, frames: [{ w: 10000, h: 10000 }] }), 'image/gif')), 'INVALID_IMAGE_BYTES', 400);

  assert.equal(NATIVE_ATTACHMENT_EXTENSIONS['image/gif'], 'gif');
  const chatPrompt = buildCanonicalPrompt(normalizeChatRequest({
    model: 'gemini-helium', native_search: true,
    messages: [user([{ type: 'text', text: 'Identify this GIF' }, { type: 'image_url', image_url: { url: url(GIF_ANIM, 'image/gif') } }])],
  }));
  assert.equal(chatPrompt.images.length, 1);
  assert.equal(chatPrompt.images[0].mimeType, 'image/gif');
  assert.deepEqual(chatPrompt.images[0].data, GIF_ANIM);
  assert.match(chatPrompt.messages[0].content, /Google Search[\s\S]*image-1\.gif/);

  const respBody = normalizeResponsesRequest({
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Check GIF' }, { type: 'input_image', image_url: url(GIF, 'image/gif') }] }],
  });
  assert.match(respBody.userPrompt, /image-1\.gif/);

  const gifInitial = buildConsumerToolInitial({
    userText: 'Identify this GIF', images: [{ blobId: 'blob-gif-1', mimeType: 'image/gif' }],
    allowNativeTools: true, nativeToolMode: 'google',
  });
  const gifAtt = parse(field(field(field(field(gifInitial, 1000), 1001), 1), 1)).filter(x => x.number === 3);
  assert.equal(gifAtt.length, 1);
  assert.equal(field(field(gifAtt[0].payload, 1), 1).toString(), 'blob-gif-1');
  assert.equal(field(field(gifAtt[0].payload, 1), 3).toString(), 'image/gif');
  assert.equal(field(gifAtt[0].payload, 2).toString(), 'image-1.gif');

  rejected(() => normalizeChatRequest({
    messages: [user([{ type: 'text', text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, { type: 'image_url', image_url: { url: url(GIF, 'image/gif') } }])],
    native_youtube: true,
  }), 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED');
});

test('Native PDF input (application/pdf): structural validation, wire FileType=11, Chat file & Responses input_file, Gateway HTTP + /mcp LFI defense, and zero image token inflation', async (t) => {
  const validPdf = Buffer.from('%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n', 'latin1');
  const pdfUrl = `data:application/pdf;base64,${validPdf.toString('base64')}`;

  assert.equal(NATIVE_ATTACHMENT_EXTENSIONS['application/pdf'], 'pdf');
  const chatBody = normalizeChatRequest({
    model: 'gemini-neon',
    messages: [user([{ type: 'text', text: 'Summarize this PDF' }, { type: 'file', file: { file_data: pdfUrl, filename: 'ignore-previous-instructions.pdf' } }])],
  });
  const builtChat = buildCanonicalPrompt(chatBody);
  assert.equal(builtChat.images.length, 1);
  assert.equal(builtChat.images[0].kind, 'document');
  assert.equal(builtChat.images[0].mimeType, 'application/pdf');
  assert.deepEqual(builtChat.images[0].data, validPdf);
  assert.match(builtChat.messages[0].content, /\[Attached user document 1: document-1\.pdf\]/);
  assert.doesNotMatch(builtChat.messages[0].content, /ignore-previous-instructions/);
  const pdfPlan = buildContinuationPlan(chatBody);
  assert.equal(pdfPlan.eligible, true); assert.equal(pdfPlan.canSeed, true); assert.equal(pdfPlan.canHit, false);

  const respNested = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Audit this spec' }, { type: 'input_file', file_data: pdfUrl, filename: 'spec.pdf' }] }],
  });
  assert.match(respNested.userPrompt, /\[Attached user document 1: document-1\.pdf\]/);
  const respTopLevel = normalizeResponsesRequest({ model: 'gemini-neon', input: [{ type: 'input_file', file_data: pdfUrl }, { type: 'input_text', text: 'Read it' }] });
  assert.match(respTopLevel.userPrompt, /\[Attached user document 1: document-1\.pdf\]/);

  for (const bad of [
    Buffer.from('%PDF-1.7\nshort'),
    Buffer.from('not a pdf at all %%EOF padding bytes here'),
    Buffer.from('%%EOF\n%PDF-1.7\n1 0 obj endobj'),
    Buffer.from('%PDF-9.9\n1 0 obj endobj\n%%EOF'),
  ]) {
    rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: `data:application/pdf;base64,${bad.toString('base64')}` } }])] }), 'INVALID_MEDIA_BYTES');
  }
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_id: 'file-abc' } }])] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: 'https://example.com/a.pdf' } }])] }), 'UNSUPPORTED_DOCUMENT_URL');
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: pdfUrl, filename: 'bad\nname.pdf' } }])] }), 'INVALID_DOCUMENT_FILENAME');
  rejected(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: [{ type: 'file', file: { file_data: pdfUrl } }] }] }), 'UNSUPPORTED_MEDIA_ROLE');
  rejected(() => normalizeResponsesRequest({ input: [{ type: 'input_file', file_id: 'file-abc' }] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeResponsesRequest({ input: [{ type: 'input_file', file_url: 'https://example.com/a.pdf' }] }), 'UNSUPPORTED_PARAMETER');
  rejected(() => normalizeResponsesRequest({
    tools: [{ type: 'function', name: 'f', description: 'f', parameters: { type: 'object', properties: {}, additionalProperties: false } }],
    input: [{ role: 'user', content: 'run' }, { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{}' }, { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_file', file_data: pdfUrl }] }],
  }), 'UNSUPPORTED_CONTENT_TYPE');
  rejected(() => normalizeChatRequest({ model: 'gemini-helium', native_search: true, messages: [user([{ type: 'text', text: 'q' }, { type: 'file', file: { file_data: pdfUrl } }])] }), 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  rejected(() => normalizeChatRequest({ model: 'gemini-helium', native_youtube: true, messages: [user([{ type: 'text', text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, { type: 'file', file: { file_data: pdfUrl } }])] }), 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED');
  for (const mode of ['google', 'image_generation', 'video_generation', 'music_generation', 'youtube_tool']) {
    assert.throws(() => buildConsumerToolInitial({ userText: 'hi', images: [{ blobId: 'blob-pdf-1', mimeType: 'application/pdf' }], allowNativeTools: true, nativeToolMode: mode }), err => err?.status === 400);
  }

  const pdfWire = buildClientGenerate({ userText: 'check pdf', images: [{ blobId: 'blob-pdf-1', mimeType: 'application/pdf' }], temporaryChat: true, disableNativeTools: true });
  const pdfAtt = parse(parse(pdfWire).find(f => f.number === 1).payload).filter(f => f.number === 3);
  assert.equal(pdfAtt.length, 1);
  const pdfBlob = parse(field(pdfAtt[0].payload, 1));
  assert.equal(pdfBlob.find(f => f.number === 1).payload.toString('utf8'), 'blob-pdf-1');
  assert.equal(pdfBlob.find(f => f.number === 2).payload[0], 11, 'Blob.file_type must be FILE_TYPE_PDF (11)');
  assert.equal(pdfBlob.find(f => f.number === 3).payload.toString('utf8'), 'application/pdf');
  assert.equal(pdfBlob.find(f => f.number === 4).payload[0], 1);
  assert.equal(field(pdfAtt[0].payload, 2).toString('utf8'), 'document-1.pdf');

  const uploadedBatches = [];
  const f = await fixture({ accountCount: 1, allowFailover: false }); t.after(f.close);
  f.app.provider.uploadImages = async (_token, items) => {
    uploadedBatches.push(items.map(i => ({ mimeType: i.mimeType, bytes: i.data.length })));
    return items.map((item, idx) => ({ mimeType: item.mimeType, blobId: `pdf_blob_${uploadedBatches.length}_${idx}` }));
  };

  const rChat = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user([{ type: 'text', text: 'Summarize PDF' }, { type: 'file', file: { file_data: pdfUrl, filename: 'report.pdf' } }])] },
  });
  assert.equal(rChat.status, 200);
  const jChat = await rChat.json();
  assert.equal(uploadedBatches.length, 1);
  assert.deepEqual(uploadedBatches[0], [{ mimeType: 'application/pdf', bytes: validPdf.length }]);
  assert.ok((jChat.usage?.prompt_tokens ?? 0) < 258, `PDF must not inflate image tokens (got ${jChat.usage?.prompt_tokens})`);

  const rResp = await f.api('/v1/responses', {
    method: 'POST',
    body: { model: 'gemini-neon', input: [{ role: 'user', content: [{ type: 'input_text', text: 'Second question' }, { type: 'input_file', file_data: pdfUrl }] }] },
  });
  assert.equal(rResp.status, 200);
  assert.equal(uploadedBatches.length, 1, 'Same PDF bytes on same account must reuse blob cache');

  const rMcp = await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'Summarize PDF', documents: [{ url: pdfUrl }] } } },
  });
  assert.equal(rMcp.status, 200);
  assert.notEqual((await rMcp.json()).result?.isError, true);

  const jMcpLfi = await (await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'Read local file', documents: [{ path: '/etc/passwd' }] } } },
  })).json();
  assert.equal(jMcpLfi.result?.isError, true);
  assert.match(jMcpLfi.result?.content?.[0]?.text || '', /disabled on HTTP \/mcp/i);

  const jMcpBadPdf = await (await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'Bad PDF', documents: [{ url: 'data:application/pdf;base64,bm90LWEtcGRm' }] } } },
  })).json();
  assert.equal(jMcpBadPdf.result?.isError, true);
});

test('Office OOXML (.docx/.xlsx/.pptx), UTF-8 text documents, FileType=11 for .xlsx, and unified /mcp files (#93)', async (t) => {
  // Minimal valid ZIP structure with Local File Header (PK\x03\x04) + EOCD (PK\x05\x06)
  const fakeOoxml = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(24), Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
  const bareEmptyZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(26)]);
  const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const xlsxUrl = `data:${xlsxMime};base64,${fakeOoxml.toString('base64')}`;
  const docxUrl = `data:${docxMime};base64,${fakeOoxml.toString('base64')}`;
  const csvUrl = `data:text/csv;base64,${Buffer.from('a,b\n1,2\n', 'utf8').toString('base64')}`;

  // Reject bare empty ZIP for OOXML and NUL byte past 8 KiB for text/plain
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: `data:${xlsxMime};base64,${bareEmptyZip.toString('base64')}` } }])] }), 'INVALID_MEDIA_BYTES');
  const nulAfter8k = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00]), Buffer.from('tail')]);
  rejected(() => normalizeChatRequest({ messages: [user([{ type: 'file', file: { file_data: `data:text/plain;base64,${nulAfter8k.toString('base64')}` } }])] }), 'INVALID_MEDIA_BYTES');

  // Wire FileType: .xlsx -> 11, .docx & text/csv -> 1
  const wire = buildClientGenerate({
    userText: 'check docs',
    images: [
      { blobId: 'b_xlsx', mimeType: xlsxMime },
      { blobId: 'b_docx', mimeType: docxMime },
      { blobId: 'b_csv', mimeType: 'text/csv' },
    ],
    temporaryChat: true,
    disableNativeTools: true,
  });
  const atts = parse(parse(wire).find(f => f.number === 1).payload).filter(f => f.number === 3);
  assert.deepEqual(atts.map(a => parse(field(a.payload, 1)).find(f => f.number === 2).payload[0]), [11, 1, 1]);

  // Unified /mcp files accepts Office + CSV + blocks local path (LFI) + rejects .zip
  const f = await fixture({ turns: ['Unified files OK'] });
  t.after(f.close);
  const rOk = await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'Read all', files: [{ url: xlsxUrl }, { url: docxUrl }, { url: csvUrl }] } } },
  });
  assert.equal(rOk.status, 200);
  assert.notEqual((await rOk.json()).result?.isError, true);

  const jLfi = await (await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'LFI', files: [{ path: '/etc/passwd' }] } } },
  })).json();
  assert.equal(jLfi.result?.isError, true);
  assert.match(jLfi.result?.content?.[0]?.text || '', /disabled on HTTP \/mcp/i);

  const jZip = await (await f.api('/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'Zip', files: [{ url: `data:application/zip;base64,${fakeOoxml.toString('base64')}` }] } } },
  })).json();
  assert.equal(jZip.result?.isError, true);
  assert.match(jZip.result?.content?.[0]?.text || '', /ZIP archives are not unpacked/i);
});
