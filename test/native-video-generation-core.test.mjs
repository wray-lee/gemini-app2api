import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { lengthDelimited as m, varintField as v, parse } from '../native-wire/protobuf.mjs';
import { buildRequestMetadata, buildClientGenerate, frameGrpcMessage, VIDEO_GENERATION_CAPABILITIES } from '../native-wire/robin-current.mjs';
import { buildGetConversationTurnRequest, decodeGeneratedVideosDetailed, decodeConversationTurnVideosDetailed } from '../native-wire/robin-video.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import {
  normalizeVideoGenerationRequest,
  normalizeVideoFormat,
  validateGeneratedVideoUrl,
  validateGeneratedGifUrl,
  downloadGeneratedVideo,
  downloadGeneratedGif,
  pollNativeVideoTurn,
  runNativeVideoGeneration,
} from '../src/gateway/native-video-generation.mjs';
import { validateGeneratedImageUrl } from '../src/gateway/native-image-generation.mjs';
import {
  TINY_PNG,
  TINY_PNG_DATA_URL,
  TINY_GIF,
  VALID_VIDEO_URL,
  VALID_THUMB_GG_URL,
  VALID_THUMB_GGDL_URL,
  makeValidMp4Bytes,
  s,
  findField,
  readVarintPayload,
  readPackedVarints,
  makeFakeTurn,
  makeStreamResponse,
  makeVideoProcessQueryFrame,
  makeGetConversationTurnPayload,
} from './helpers/native-media-helpers.mjs';

test('Veo wire codec emits verified mobile MediaGenContext, Auto model ID, companion 16/17, omits field 26, and decodes ProcessQuery + GetConversationTurn blocks', () => {
  const meta = parse(buildRequestMetadata({ clientType: 21, videoGenerationCapabilities: true }));
  const caps = readPackedVarints(findField(parse(findField(meta, 6).payload), 2).payload);
  for (const reqCap of [1, 346, 363, 374, 418, 429, 430, 435, 455, 529, 550, 579, 591, 639, 641, 667, 705, 732, 738, 822]) {
    assert.ok(caps.includes(reqCap), `missing video capability ${reqCap}`);
  }

  for (const [ratio, expectedCompanion] of [['16:9', 16], ['9:16', 17]]) {
    const cg = parse(buildClientGenerate({
      userText: 'Generate a video: Sunset waves',
      videoGeneration: true,
      videoAspectRatio: ratio,
      generateMessageTree: true,
      temporaryChat: true,
      includePolicyFlags: true,
      smartModelSelection: true,
    }));
    assert.equal(findField(cg, 26), undefined);
    assert.equal(findField(parse(findField(cg, 3).payload), 2).payload.toString('utf8'), '8c46e95b1a07cecc');
    assert.equal(readVarintPayload(findField(cg, 17).payload), 2);
    assert.equal(readVarintPayload(findField(cg, 18).payload), 1);
    assert.equal(readVarintPayload(findField(cg, 56).payload), 1);
    assert.equal(readVarintPayload(findField(cg, 31).payload), 1);
    assert.deepEqual(readPackedVarints(findField(parse(findField(cg, 35).payload), 1).payload), [expectedCompanion]);
    const mediaGenCtx = parse(findField(parse(findField(parse(findField(cg, 1).payload), 5).payload), 5).payload);
    assert.equal(findField(mediaGenCtx, 1).payload.length, 0);
    assert.equal(readVarintPayload(findField(mediaGenCtx, 11).payload), 3);
  }

  assert.throws(
    () => buildConsumerToolInitial({ userText: 'Generate a video: waves', allowNativeTools: true, nativeToolMode: 'video_generation', images: [{ url: 'https://example.com/a.png' }] }),
    (err) => err.code === 'NATIVE_VIDEO_GENERATION_MEDIA_UNSUPPORTED',
  );
  const initialBuf = buildConsumerToolInitial({
    userText: 'Generate a video: waves',
    allowNativeTools: true,
    nativeToolMode: 'video_generation',
    videoAspectRatio: '9:16',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
    temporaryChat: true,
  });
  const initialMsg = parse(findField(parse(initialBuf), 1000).payload);
  const initialCg = parse(findField(parse(findField(initialMsg, 1001).payload), 1).payload);
  assert.equal(findField(initialCg, 26), undefined);
  assert.equal(readVarintPayload(findField(initialCg, 31).payload), 1);
  assert.equal(readVarintPayload(findField(initialCg, 47).payload), 6);
  assert.equal(readVarintPayload(findField(initialCg, 48).payload), 1);
  assert.equal(readVarintPayload(findField(initialCg, 56).payload), 1);
  assert.deepEqual(readPackedVarints(findField(parse(findField(initialCg, 35).payload), 1).payload), [17]);

  const pollReq = parse(buildGetConversationTurnRequest({
    conversationId: 'c_123',
    requestId: 'r_456',
    responseId: 'rc_789',
    clientMetadata: { clientType: 21, videoGenerationCapabilities: true },
    temporaryChat: true,
  }));
  assert.equal(findField(pollReq, 1).payload.toString('utf8'), 'c_123');
  assert.equal(findField(pollReq, 2).payload.toString('utf8'), 'r_456');
  assert.equal(findField(pollReq, 3).payload.toString('utf8'), 'rc_789');
  assert.equal(readVarintPayload(findField(parse(findField(pollReq, 4).payload), 1).payload), 1);
  assert.ok(findField(pollReq, 6));
  assert.equal(readVarintPayload(findField(pollReq, 8).payload), 1);

  const extractFields = (frame) => parse(findField(parse(findField(parse(frame), 1003).payload), 1).payload);
  const pendingDec = decodeGeneratedVideosDetailed(extractFields(makeVideoProcessQueryFrame({ mode: 'pending' })));
  assert.equal(pendingDec.pending.length, 1);
  assert.equal(pendingDec.videos.length, 0);
  assert.equal(pendingDec.hasGeneratedVideoEvidence, true);

  const availDec = decodeGeneratedVideosDetailed(extractFields(makeVideoProcessQueryFrame({ mode: 'available' })));
  assert.equal(availDec.pending.length, 0);
  assert.equal(availDec.videos.length, 1);
  assert.equal(availDec.videos[0].url, VALID_VIDEO_URL);
  assert.equal(availDec.videos[0].thumbnailUrl, VALID_THUMB_GG_URL);
  assert.equal(availDec.videos[0].width, 1280);
  assert.equal(availDec.videos[0].height, 720);
  assert.equal(availDec.videos[0].durationMs, 10033);
  assert.equal(availDec.videos[0].veoMode, 3);

  const errDec = decodeGeneratedVideosDetailed(extractFields(makeVideoProcessQueryFrame({ mode: 'error', errorType: 5, errorMessage: 'Quota hit' })));
  assert.equal(errDec.errors[0].errorType, 5);
  assert.equal(errDec.errors[0].errorName, 'OUT_OF_QUOTA');
  assert.equal(errDec.errors[0].userMessage, 'Quota hit');

  const malDec = decodeGeneratedVideosDetailed(extractFields(makeVideoProcessQueryFrame({ mode: 'malformed' })));
  assert.equal(malDec.malformed, true);
  assert.equal(malDec.hasGeneratedVideoEvidence, true);

  const pollDec = decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' }));
  assert.equal(pollDec.videos.length, 1);
  assert.equal(pollDec.videos[0].url, VALID_VIDEO_URL);
  assert.equal(pollDec.videos[0].thumbnailUrl, VALID_THUMB_GG_URL);
  assert.equal(pollDec.attribution, 'Generated with Veo');
});

test('Veo polling uses saved-response status fields 5 and 6 and withholds links on foreign tools', () => {
  const status = (n, id) => m(n, m(2, s(1, id)));
  for (const n of [5, 6]) {
    const parsed = decodeConversationTurnVideosDetailed(m(1, m(4, Buffer.concat([status(n, 'gmail'), s(17, 'private')]))));
    assert.equal(parsed.unexpectedTool, true);
    assert.doesNotMatch(JSON.stringify(parsed), /private|gmail/);
  }
  const valid = m(1, m(4, Buffer.concat([status(5, 'veo'), status(5, 'veo'), status(6, 'veo')])));
  assert.equal(decodeConversationTurnVideosDetailed(valid).unexpectedTool, undefined);
});

test('Veo request normalization, strict URL allowlists, thumbnail /gg/ opt-in, container validation, and download error wrapping', async () => {
  const norm = normalizeVideoGenerationRequest({ prompt: 'Drone shot over fjord', aspect_ratio: 'portrait', include_thumbnail: true });
  assert.equal(norm.model, 'veo');
  assert.equal(norm.aspectRatio, '9:16');
  assert.equal(norm.includeThumbnail, true);
  assert.equal(norm.prompt, 'Drone shot over fjord');
  assert.equal(norm.effectivePrompt, 'Generate a video: Drone shot over fjord');
  assert.equal(normalizeVideoGenerationRequest({ prompt: 'Generate a video of rain' }).effectivePrompt, 'Generate a video of rain');

  assert.throws(() => normalizeVideoGenerationRequest({ prompt: '   ' }), { code: 'INVALID_PROMPT' });
  assert.throws(() => normalizeVideoGenerationRequest({ prompt: 'ok', aspect_ratio: '4:3' }), { code: 'UNSUPPORTED_ASPECT_RATIO' });
  assert.throws(() => normalizeVideoGenerationRequest({ prompt: 'ok', model: 'sora' }), { code: 'UNSUPPORTED_MODEL' });

  assert.equal(validateGeneratedVideoUrl(VALID_VIDEO_URL), VALID_VIDEO_URL);
  for (const bad of [
    'http://contribution.usercontent.google.com/download?c=abc',
    'https://evil.example/download?c=abc',
    'https://contribution.usercontent.google.com/download?filename=video.mp4',
    'https://contribution.usercontent.google.com/other?c=abc',
  ]) {
    assert.throws(() => validateGeneratedVideoUrl(bad), { code: 'UNSAFE_GENERATED_VIDEO_URL' });
  }

  assert.throws(() => validateGeneratedImageUrl(VALID_THUMB_GG_URL), { code: 'UNSAFE_GENERATED_IMAGE_URL' });
  assert.equal(validateGeneratedImageUrl(VALID_THUMB_GG_URL, { allowGgPath: true }), `${VALID_THUMB_GG_URL}=s0`);
  assert.equal(validateGeneratedImageUrl(VALID_THUMB_GGDL_URL, { allowGgPath: true }), `${VALID_THUMB_GGDL_URL}=s0`);

  const mp4 = makeValidMp4Bytes();
  let seenInit = null;
  const dl = await downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
    fetchImpl: async (_url, init) => { seenInit = init; return makeStreamResponse(mp4, { contentType: 'video/mp4' }); },
  });
  assert.equal(seenInit.redirect, 'error');
  assert.equal(seenInit.headers.authorization, 'Bearer tok');
  assert.equal(dl.data.equals(mp4), true);
  assert.equal(dl.mimeType, 'video/mp4');

  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', { fetchImpl: async () => makeStreamResponse(Buffer.from('not an mp4 at all'), { contentType: 'video/mp4' }) }),
    (e) => e.code === 'GENERATED_VIDEO_INVALID_BYTES' && e.generationCommitted === true,
  );
  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', { fetchImpl: async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); } }),
    (e) => e.code === 'GENERATED_VIDEO_DOWNLOAD_FAILED' && e.generationCommitted === true,
  );
});

test('runNativeVideoGeneration polls GetConversationTurn with temporaryChat: false, cleans up via DeleteConversation, handles transient retry + auth refresh, and downloads MP4 + optional thumbnail', async () => {
  const mp4 = makeValidMp4Bytes();
  let processQueryCalls = 0;
  let pollCalls = 0;
  let downloadCalls = 0;
  let refreshCalls = 0;
  const deleteCalls = [];
  const normalized = normalizeVideoGenerationRequest({ prompt: 'Ocean waves at golden hour', aspect_ratio: '9:16', include_thumbnail: true });

  const result = await runNativeVideoGeneration('tok-1', normalized, {
    refreshAccessToken: async () => { refreshCalls++; return `tok-${refreshCalls + 1}`; },
    pollIntervalMs: 1,
    openTurn: (tok, opts) => {
      processQueryCalls++;
      assert.equal(tok, 'tok-1');
      assert.equal(opts.nativeToolMode, 'video_generation');
      assert.equal(opts.videoAspectRatio, '9:16');
      assert.equal(opts.temporaryChat, false);
      return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]);
    },
    pollTurn: async (tok, ids) => {
      pollCalls++;
      assert.equal(ids.conversationId, 'c_veo_123');
      assert.equal(ids.requestId, 'r_veo_456');
      assert.equal(ids.responseId, 'rc_veo_789');
      if (pollCalls === 1) return { videos: [], pending: [{ statusMessage: 'Generating' }], errors: [], malformed: false, hasGeneratedVideoEvidence: true };
      if (pollCalls === 2) throw Object.assign(new Error('upstream 503'), { status: 503, code: 'NATIVE_UPSTREAM_UNAVAILABLE', generationCommitted: true });
      if (pollCalls === 3) throw Object.assign(new Error('expired token'), { status: 401, code: 'NATIVE_PERMISSION_OR_AUTH', generationCommitted: true });
      assert.equal(tok, 'tok-2');
      return decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' }));
    },
    downloadVideo: async (url, tok) => { downloadCalls++; assert.equal(url, VALID_VIDEO_URL); assert.equal(tok, 'tok-2'); return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }; },
    downloadThumbnail: async (url, tok, opts) => { assert.equal(url, VALID_THUMB_GG_URL); assert.equal(tok, 'tok-2'); assert.equal(opts.allowGgPath, true); return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }; },
    deleteConversation: async (tok, convId) => { deleteCalls.push({ tok, convId }); return { ok: true }; },
  });

  assert.equal(processQueryCalls, 1);
  assert.equal(pollCalls, 4);
  assert.equal(downloadCalls, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(result.videos[0].data.equals(mp4), true);
  assert.equal(result.videos[0].width, 1280);
  assert.equal(result.videos[0].height, 720);
  assert.equal(result.videos[0].durationMs, 10033);
  assert.equal(result.videos[0].thumbnail.data.equals(TINY_PNG), true);
  assert.equal(result.conversationCleanedUp, true);
  assert.deepEqual(deleteCalls, [{ tok: 'tok-2', convId: 'c_veo_123' }]);

  let dlAttempts = 0;
  const resNoThumb = await runNativeVideoGeneration('tok-a', normalized, {
    refreshAccessToken: async () => 'tok-b',
    pollIntervalMs: 1,
    openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]),
    downloadVideo: async (_url, tok) => {
      dlAttempts++;
      if (dlAttempts === 1) throw Object.assign(new Error('401 on download'), { status: 401, code: 'GENERATED_VIDEO_DOWNLOAD_AUTH', generationCommitted: true });
      assert.equal(tok, 'tok-b');
      return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
    },
    downloadThumbnail: async () => { throw new Error('thumbnail 502'); },
    deleteConversation: async (tok, convId) => { deleteCalls.push({ tok, convId }); return { ok: true }; },
  });
  assert.equal(dlAttempts, 2);
  assert.equal(resNoThumb.videos[0].data.equals(mp4), true);
  assert.equal(resNoThumb.videos[0].thumbnail, undefined);
  assert.equal(resNoThumb.conversationCleanedUp, true);
  assert.equal(deleteCalls.length, 2);

  for (const [errorType, expectedStatus, expectedCode, expectedCommitted] of [[5, 429, 'NATIVE_QUOTA_EXHAUSTED', false], [2, 422, 'VIDEO_GENERATION_REJECTED', true]]) {
    const beforeLen = deleteCalls.length;
    await assert.rejects(
      () => runNativeVideoGeneration('tok-1', normalizeVideoGenerationRequest({ prompt: 'Error test' }), {
        pollIntervalMs: 1,
        openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]),
        pollTurn: async () => decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'error', errorType, errorMessage: 'Upstream video error' })),
        deleteConversation: async (tok, convId) => { deleteCalls.push({ tok, convId }); return { ok: true }; },
      }),
      (e) => e.status === expectedStatus && e.code === expectedCode && e.generationCommitted === expectedCommitted,
    );
    assert.equal(deleteCalls.length, beforeLen + 1);
  }
});

test('Review P1 core regressions: foreign tool isolation, malformed display polling, pinned conversation identity, and stale available vs terminal error', async () => {
  const mp4 = makeValidMp4Bytes();
  const normalized = normalizeVideoGenerationRequest({ prompt: 'Regression test clip' });

  const foreignFrame = Buffer.concat([
    v(1, 1),
    m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([s(1, 'rc_1'), m(2, s(1, 'Private inbox secret text'))])),
      m(2, Buffer.concat([s(1, 'c_foreign'), s(2, 'r_foreign')])),
      m(8, m(2, Buffer.concat([s(1, 'gmail'), v(3, 2)]))),
      v(9, 1),
    ]))),
  ]);
  const deletedForeign = [];
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalized, {
      openTurn: () => makeFakeTurn([foreignFrame]),
      deleteConversation: async (_tok, cid) => { deletedForeign.push(cid); return { ok: true }; },
    }),
    (e) => e.code === 'NATIVE_VIDEO_UNEXPECTED_TOOL' && !String(e.publicMessage || '').includes('Private inbox'),
  );
  assert.deepEqual(deletedForeign, ['c_foreign']);

  const malformedDisplayFrame = Buffer.concat([
    v(1, 1),
    m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([s(1, 'rc_mal'), m(2, Buffer.from([0x0a, 0xff, 0xff])), m(5, m(1, m(38, m(1, m(2, s(1, 'Generating'))))))])),
      m(2, Buffer.concat([s(1, 'c_keep_cleanup'), s(2, 'r_keep')])),
      v(9, 1),
    ]))),
  ]);
  const deletedMalformed = [];
  const resMalDisplay = await runNativeVideoGeneration('tok-1', normalized, {
    pollIntervalMs: 1,
    openTurn: () => makeFakeTurn([malformedDisplayFrame]),
    pollTurn: async (_tok, ids) => {
      assert.equal(ids.conversationId, 'c_keep_cleanup');
      return decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' }));
    },
    downloadVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }),
    deleteConversation: async (_tok, cid) => { deletedMalformed.push(cid); return { ok: true }; },
  });
  assert.equal(resMalDisplay.videos[0].data.equals(mp4), true);
  assert.deepEqual(deletedMalformed, ['c_keep_cleanup']);

  const deletedConflict = [];
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalized, {
      openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_first', reqId: 'r_1' }), makeVideoProcessQueryFrame({ mode: 'available', convId: 'c_second', reqId: 'r_1' })]),
      deleteConversation: async (_tok, cid) => { deletedConflict.push(cid); return { ok: true }; },
    }),
    (e) => e.code === 'NATIVE_VIDEO_RESPONSE_INVALID' && e.generationCommitted === true,
  );
  assert.deepEqual(deletedConflict, []);

  let staleDownloadCalls = 0;
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalized, {
      openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' }), makeVideoProcessQueryFrame({ mode: 'error', errorType: 3, errorMessage: 'Unsafe video generated' })]),
      downloadVideo: async () => { staleDownloadCalls++; return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }; },
      deleteConversation: async () => ({ ok: true }),
    }),
    (e) => e.status === 422 && e.code === 'VIDEO_GENERATION_REJECTED' && e.generationCommitted === true,
  );
  assert.equal(staleDownloadCalls, 0);
});

test('Review P2 core regressions: bounded HTTP/2 pollNativeVideoTurn, post-deadline refresh guard, HTTP 206, and streaming over-limit cancel', async (t) => {
  let serverMode = 'ok';
  let lastPollRequestBytes = null;
  const h2Server = http2.createServer();
  h2Server.on('stream', (stream) => {
    const reqChunks = [];
    stream.on('data', (c) => reqChunks.push(c));
    stream.on('end', () => {
      const fullReq = Buffer.concat(reqChunks);
      if (fullReq.length >= 5) lastPollRequestBytes = fullReq.subarray(5);
      const validFrame = frameGrpcMessage(makeGetConversationTurnPayload({ mode: 'available' }));
      if (serverMode === 'ok' || serverMode === 'two_frames') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end(serverMode === 'two_frames' ? Buffer.concat([validFrame, validFrame]) : validFrame);
      } else if (serverMode === 'rst_after_frame') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '0' }, { waitForTrailers: true });
        stream.write(validFrame);
        setTimeout(() => { try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {} }, 10);
      } else if (serverMode === 'oversized') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
        stream.write(Buffer.alloc(4096, 0x41));
      }
    });
  });
  await new Promise((resolve) => h2Server.listen(0, '127.0.0.1', resolve));
  t.after(() => h2Server.close());
  const h2Origin = `http://127.0.0.1:${h2Server.address().port}`;
  const connectPlain = (origin) => http2.connect(origin);
  const pollIds = { conversationId: 'c_1', requestId: 'r_1', responseId: 'rc_1' };

  const okPoll = await pollNativeVideoTurn('tok', pollIds, { origin: h2Origin, connect: connectPlain });
  assert.equal(okPoll.videos.length, 1);
  assert.equal(findField(parse(lastPollRequestBytes), 8), undefined);
  for (const [mName, code, extra] of [['two_frames', 'NATIVE_VIDEO_RESPONSE_INVALID', {}], ['rst_after_frame', 'NATIVE_UPSTREAM_UNAVAILABLE', {}], ['oversized', 'NATIVE_VIDEO_POLL_TOO_LARGE', { maxBytes: 1024 }]]) {
    serverMode = mName;
    await assert.rejects(() => pollNativeVideoTurn('tok', pollIds, { origin: h2Origin, connect: connectPlain, ...extra }), (e) => e.code === code && e.generationCommitted === true);
  }

  let fakeNow = 1000;
  let pollAttempts = 0;
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalizeVideoGenerationRequest({ prompt: 'Deadline test' }), {
      now: () => fakeNow,
      deadlineAt: 2000,
      pollIntervalMs: 0,
      openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]),
      pollTurn: async () => { pollAttempts++; throw Object.assign(new Error('401'), { status: 401, code: 'NATIVE_PERMISSION_OR_AUTH', generationCommitted: true }); },
      refreshAccessToken: async () => { fakeNow = 2500; return 'tok-2'; },
      deleteConversation: async () => ({ ok: true }),
      deleteConversation: async () => ({ ok: true }),
    }),
    (e) => e.code === 'NATIVE_TURN_TIMEOUT' && e.generationCommitted === true,
  );
  assert.equal(pollAttempts, 1);

  const mp4 = makeValidMp4Bytes();
  for (const status of [206, 200]) {
    await assert.rejects(
      () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', { fetchImpl: async () => makeStreamResponse(mp4, { status, contentType: 'video/mp4', contentRange: 'bytes 0-83/5000000' }) }),
      (e) => e.code === 'GENERATED_VIDEO_DOWNLOAD_FAILED' && e.generationCommitted === true,
    );
  }

  let chunksPulled = 0;
  let streamCancelled = false;
  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
      maxBytes: 100,
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'video/mp4' }),
        body: new ReadableStream({
          pull(controller) { chunksPulled++; controller.enqueue(Buffer.alloc(60, 0x33)); },
          cancel() { streamCancelled = true; },
        }),
      }),
    }),
    (e) => e.code === 'GENERATED_VIDEO_TOO_LARGE' && e.generationCommitted === true,
  );
  assert.equal(streamCancelled, true);
  assert.ok(chunksPulled <= 3);
});

test('Veo / Omni 1.2 Image-to-Video & Video-to-Video core: wire codec, normalization, and upload pre-commit boundary', async () => {
  const mp4 = makeValidMp4Bytes();
  const mp4DataUrl = `data:video/mp4;base64,${mp4.toString('base64')}`;
  const initialWithMedia = buildConsumerToolInitial({
    userText: 'Generate a video based on the attached reference image(s) and reference video: zoom in',
    images: [
      { blobId: 'blob-ref-1', mimeType: 'image/png' },
      { blobId: 'blob-vid-1', mimeType: 'video/mp4' },
    ],
    temporaryChat: false,
    allowNativeTools: true,
    nativeToolMode: 'video_generation',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
    videoAspectRatio: '16:9',
  });
  const outerFields = parse(parse(initialWithMedia).find((f) => f.number === 1000).payload);
  const clientGen = parse(parse(outerFields.find((f) => f.number === 1001).payload).find((f) => f.number === 1).payload);
  const attachments = parse(clientGen.find((f) => f.number === 1).payload).filter((f) => f.number === 3);
  assert.equal(attachments.length, 2);
  assert.equal(parse(attachments[0].payload).find((f) => f.number === 2).payload.toString('utf8'), 'image-1.png');
  assert.equal(parse(attachments[1].payload).find((f) => f.number === 2).payload.toString('utf8'), 'video-2.mp4');

  for (const badMime of ['audio/mpeg', 'application/pdf']) {
    assert.throws(
      () => buildConsumerToolInitial({ userText: 'bad media', images: [{ blobId: 'blob-bad-1', mimeType: badMime }], temporaryChat: false, allowNativeTools: true, nativeToolMode: 'video_generation', modeCategory: 6, thinkingLevel: 1, smartModelSelection: true }),
      (e) => e?.code === 'NATIVE_VIDEO_GENERATION_MEDIA_UNSUPPORTED',
    );
  }
  assert.throws(
    () => buildConsumerToolInitial({ userText: 'bad media', images: [{ blobId: 'blob-vid-1', mimeType: 'video/mp4' }], temporaryChat: true, allowNativeTools: true, nativeToolMode: 'image_generation', modeCategory: 6, thinkingLevel: 1, smartModelSelection: true }),
    (e) => e?.code === 'NATIVE_IMAGE_GENERATION_MEDIA_UNSUPPORTED',
  );

  // Supports up to 5 reference images + 1 reference video and omni / omni-1.2 aliases
  const norm = normalizeVideoGenerationRequest({
    model: 'omni-1.2',
    prompt: 'Gentle camera push-in with drifting fog',
    images: Array(5).fill(TINY_PNG_DATA_URL),
    videos: [mp4DataUrl],
  });
  assert.equal(norm.model, 'omni-1.2');
  assert.equal(norm.images.length, 5);
  assert.equal(norm.videos.length, 1);
  assert.equal(norm.videos[0].mimeType, 'video/mp4');
  assert.match(norm.effectivePrompt, /^Generate a video based on the attached reference image\(s\) and reference video:/);

  const normOmniOnlyVideo = normalizeVideoGenerationRequest({ model: 'omni', prompt: 'Continue shot', videos: [mp4DataUrl] });
  assert.equal(normOmniOnlyVideo.model, 'omni');
  assert.match(normOmniOnlyVideo.effectivePrompt, /^Generate a video based on the attached reference video:/);

  assert.throws(() => normalizeVideoGenerationRequest({ prompt: 'too many', images: Array(6).fill(TINY_PNG_DATA_URL) }), (e) => e?.code === 'IMAGE_COUNT_EXCEEDED' && e?.status === 413);
  assert.throws(() => normalizeVideoGenerationRequest({ prompt: 'too many vids', videos: [mp4DataUrl, mp4DataUrl] }), (e) => e?.code === 'VIDEO_COUNT_EXCEEDED' && e?.status === 413);
  assert.throws(
    () => normalizeVideoGenerationRequest({ prompt: 'combined cap', images: Array(3).fill(TINY_PNG_DATA_URL), videos: [mp4DataUrl] }, { maxReferenceImages: 3, maxTotalAttachments: 3 }),
    (e) => e?.code === 'IMAGE_COUNT_EXCEEDED' && e?.status === 413,
  );

  const uploadedLog = [];
  let openTurnReceivedImages = null;
  const runOk = await runNativeVideoGeneration('tok-i2v', norm, {
    uploadImages: async (tok, imgs) => { uploadedLog.push({ tok, count: imgs.length, mimes: imgs.map((i) => i.mimeType) }); return imgs.map((img, i) => ({ blobId: `ref-blob-${i + 1}`, mimeType: img.mimeType })); },
    openTurn: (_tok, opts) => { openTurnReceivedImages = opts.images; return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]); },
    downloadVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'i2v.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });
  assert.equal(runOk.videos.length, 1);
  assert.equal(uploadedLog[0].count, 6);
  assert.equal(uploadedLog[0].mimes[5], 'video/mp4');
  assert.equal(openTurnReceivedImages.length, 6);
  assert.equal(openTurnReceivedImages[5].mimeType, 'video/mp4');

  await assert.rejects(
    () => runNativeVideoGeneration('tok-i2v', norm, {
      uploadImages: async () => { throw Object.assign(new Error('upload 503'), { code: 'NATIVE_IMAGE_UPLOAD_FAILED', status: 503 }); },
      openTurn: () => { throw new Error('openTurn must not run when upload fails'); },
    }),
    (e) => e?.code === 'NATIVE_IMAGE_UPLOAD_FAILED' && e?.generationCommitted !== true,
  );
});

test('Veo animated GIF generation core: wire codec, normalization, field-21/field-38 decoding, download validation, and orchestrator', async () => {
  assert.ok(VIDEO_GENERATION_CAPABILITIES.includes(824));
  for (const [ratio, expected] of [['16:9', [16, 66]], ['9:16', [17, 66]]]) {
    const req = buildClientGenerate({ userText: 'Generate an animated GIF', videoGeneration: true, videoAspectRatio: ratio, videoFormat: 'gif' });
    const f35 = parse(req).find((f) => f.number === 35);
    assert.deepEqual([...parse(f35.payload).find((f) => f.number === 1).payload], expected);
  }
  assert.throws(() => buildClientGenerate({ userText: 'bad', videoGeneration: true, videoFormat: 'avi' }), /Unsupported video format/);

  assert.equal(normalizeVideoFormat('GIF'), 'gif');
  assert.equal(normalizeVideoFormat(''), 'mp4');
  assert.throws(() => normalizeVideoFormat('webm'), (e) => e.code === 'UNSUPPORTED_VIDEO_FORMAT');
  const normGif = normalizeVideoGenerationRequest({ prompt: 'Waving dragon', aspect_ratio: '9:16', format: 'gif' });
  assert.equal(normGif.format, 'gif');
  assert.equal(normGif.mimeType, 'image/gif');
  assert.match(normGif.effectivePrompt, /^Generate an animated GIF:/);

  const gifFullUrl = `${VALID_THUMB_GG_URL}=s0`;
  const nonGifImageBlock = m(21, m(1, Buffer.concat([m(1, Buffer.from(VALID_THUMB_GGDL_URL)), m(8, m(12, Buffer.from('image/png')))])));
  const gifImageBlock = m(21, m(1, Buffer.concat([
    m(1, Buffer.from(`${VALID_THUMB_GG_URL}=w512`)),
    m(2, Buffer.from(gifFullUrl)),
    m(8, Buffer.concat([m(3, Buffer.from('animated_image.gif')), m(12, Buffer.from('image/gif'))])),
    m(11, m(1, Buffer.from('http://googleusercontent.com/generated_animated_image/5913990973101067724'))),
    m(14, Buffer.concat([v(1, 640), v(2, 360)])),
  ])));
  const decoded21 = decodeConversationTurnVideosDetailed(m(1, m(4, m(1, m(5, Buffer.concat([m(1, nonGifImageBlock), m(1, gifImageBlock)]))))));
  assert.equal(decoded21.videos.length, 0);
  assert.equal(decoded21.gifs.length, 1);
  assert.equal(decoded21.gifs[0].url, gifFullUrl);
  assert.equal(decoded21.gifs[0].filename, 'animated_image.gif');
  assert.equal(decoded21.gifs[0].width, 640);

  const animFallbackBlock = m(38, m(1, m(1, m(9, m(1, Buffer.concat([m(3, Buffer.from('loop.gif')), m(4, Buffer.from(VALID_THUMB_GGDL_URL)), m(12, Buffer.from('image/gif'))]))))));
  const decoded38Anim = decodeGeneratedVideosDetailed(parse(m(1, m(5, m(1, animFallbackBlock)))));
  assert.equal(decoded38Anim.gifs[0].url, VALID_THUMB_GGDL_URL);
  assert.equal(decoded38Anim.gifs[0].filename, 'loop.gif');

  assert.throws(() => validateGeneratedGifUrl('https://evil.example/gg/abcdef1234567890'), (e) => e.code === 'UNSAFE_GENERATED_VIDEO_URL' && e.generationCommitted === true);
  const dlGif = await downloadGeneratedGif(gifFullUrl, 'tok', {
    fetchImpl: async () => new Response(TINY_GIF, { status: 200, headers: { 'content-type': 'image/gif' } }),
    filename: 'animated_image.gif',
  });
  assert.equal(dlGif.mimeType, 'image/gif');
  assert.deepEqual(dlGif.data, TINY_GIF);
  await assert.rejects(
    () => downloadGeneratedGif(gifFullUrl, 'tok', { fetchImpl: async () => new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } }) }),
    (e) => e.code === 'UNSUPPORTED_VIDEO_FORMAT' && e.generationCommitted === true,
  );

  let dlCalls = 0;
  let capturedVideoFormat = null;
  let capturedTempChat = null;
  let capturedStartInstanceId = null;
  let capturedPollInstanceId = null;
  const gifRun = await runNativeVideoGeneration('tok-1', normGif, {
    pollIntervalMs: 0,
    openTurn: (_tok, opts) => {
      capturedVideoFormat = opts.videoFormat;
      capturedTempChat = opts.temporaryChat;
      capturedStartInstanceId = opts.clientInstanceId;
      return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]);
    },
    pollTurn: async (_tok, params) => { capturedPollInstanceId = params.clientInstanceId; return decoded21; },
    refreshAccessToken: async () => 'tok-2',
    downloadThumbnail: async (_url, token) => {
      dlCalls++;
      if (dlCalls === 1) throw Object.assign(new Error('401'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
      assert.equal(token, 'tok-2');
      return { data: TINY_GIF, mimeType: 'image/gif', width: 640, height: 360 };
    },
    deleteConversation: async () => ({ ok: true }),
  });
  assert.equal(capturedVideoFormat, 'gif');
  assert.equal(capturedTempChat, false);
  assert.ok(typeof capturedStartInstanceId === 'string' && capturedStartInstanceId.length >= 16);
  assert.equal(capturedPollInstanceId, capturedStartInstanceId, 'video start and poll must share one clientInstanceId');
  assert.equal(dlCalls, 2);
  assert.equal(gifRun.videos[0].format, 'gif');
  assert.equal(gifRun.videos[0].mimeType, 'image/gif');
  assert.equal(gifRun.videos[0].filename, 'animated_image.gif');

  // Structured ToolReport video_generation failure (status=4, f4.f2.f9.f1=1) classifies as 429 OUT_OF_QUOTA on both ProcessQuery (f8) and GetConversationTurn (f6)
  const quotaToolInner = m(2, Buffer.concat([s(1, 'video_generation'), v(3, 4), m(4, m(2, m(9, v(1, 1))))]));
  const p1Quota = decodeGeneratedVideosDetailed([ { number: 8, wire: 2, payload: quotaToolInner } ]);
  assert.equal(p1Quota.errors.length, 1);
  assert.equal(p1Quota.errors[0].errorName, 'OUT_OF_QUOTA');
  const pollQuota = decodeConversationTurnVideosDetailed(m(1, m(4, m(6, quotaToolInner))));
  assert.equal(pollQuota.errors.length, 1);
  assert.equal(pollQuota.errors[0].errorName, 'OUT_OF_QUOTA');
});
