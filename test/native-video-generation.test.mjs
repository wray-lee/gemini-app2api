import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { lengthDelimited as m, varintField as v, parse } from '../native-wire/protobuf.mjs';
import {
  buildRequestMetadata,
  buildClientGenerate,
  frameGrpcMessage,
  VIDEO_GENERATION_CAPABILITIES,
} from '../native-wire/robin-current.mjs';
import {
  buildGetConversationTurnRequest,
  decodeGeneratedVideosDetailed,
  decodeConversationTurnVideosDetailed,
} from '../native-wire/robin-video.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { normalizeGeminiGenerateVideoArgs } from '../src/gateway/mcp-core.mjs';
import {
  normalizeVideoGenerationRequest,
  normalizeVideoFormat,
  validateGeneratedVideoUrl,
  validateGeneratedGifUrl,
  downloadGeneratedVideo,
  downloadGeneratedGif,
  pollNativeVideoTurn,
  runNativeVideoGeneration,
  MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
  MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES,
} from '../src/gateway/native-video-generation.mjs';
import { validateGeneratedImageUrl } from '../src/gateway/native-image-generation.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { createGateway } from '../src/gateway/app.mjs';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import { runGeminiCli } from '../extensions/cli/cli.js';

const VALID_VIDEO_URL = 'https://contribution.usercontent.google.com/download?c=CgveoVideoToken&filename=video.mp4&opi=123';
const VALID_THUMB_GG_URL = 'https://lh3.googleusercontent.com/gg/AHlF8ZfTUPe-nYz3C04WCbkwQ9jHAg3GHUFttNigGjD975NzzS7OPsEnC';
const VALID_THUMB_GGDL_URL = 'https://lh3.googleusercontent.com/gg-dl/AHlF8ZfTUPe-nYz3C04WCbkwQ9jHAg3GHUFttNigGjD975NzzS7OPsEnC';

function makeValidMp4Bytes(extraBytes = 64) {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x14,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
  ]);
  return Buffer.concat([ftyp, Buffer.alloc(extraBytes, 0x22)]);
}

function makeTinyPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
}

function s(fieldNumber, text) {
  return m(fieldNumber, Buffer.from(text, 'utf8'));
}

function findField(fields, number) {
  return fields.find((f) => f.number === number);
}

function readVarintPayload(payload) {
  let val = 0;
  let shift = 0;
  for (const b of payload) {
    val += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return val;
}

function readPackedVarints(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    let val = 0;
    let shift = 0;
    while (off < buf.length) {
      const b = buf[off++];
      val += (b & 0x7f) * (2 ** shift);
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    out.push(val);
  }
  return out;
}

function makeVideoEntryAvailable({
  videoUrl = VALID_VIDEO_URL,
  thumbnailUrl = VALID_THUMB_GG_URL,
  durationSec = 10,
  durationNanos = 33_000_000,
  width = 1280,
  height = 720,
  veoMode = 3,
} = {}) {
  const parts = [];
  if (videoUrl) parts.push(s(1, videoUrl));
  if (thumbnailUrl) parts.push(s(2, thumbnailUrl));
  parts.push(m(3, Buffer.concat([
    m(1, Buffer.concat([v(1, durationSec), v(2, durationNanos)])),
    v(2, width),
    v(3, height),
  ])));
  parts.push(m(4, v(2, veoMode)));
  return m(1, Buffer.concat(parts));
}

function makeVideoProcessQueryFrame({
  mode = 'pending', // 'pending' | 'available' | 'error' | 'malformed' | 'text_only'
  convId = 'c_veo_123',
  reqId = 'r_veo_456',
  respId = 'rc_veo_789',
  videoUrl = VALID_VIDEO_URL,
  thumbnailUrl = VALID_THUMB_GG_URL,
  errorType = 5,
  errorMessage = 'Out of video quota.',
  attribution = 'Generated with Veo',
  displayName = 'Veo 3',
  text = "I'm generating your video...",
} = {}) {
  const treeNodes = [m(1, m(1, m(1, s(1, text))))];
  if (mode === 'pending') {
    treeNodes.push(m(1, m(38, m(1, m(2, s(1, 'Generating...'))))));
  } else if (mode === 'available') {
    treeNodes.push(m(1, m(38, m(1, makeVideoEntryAvailable({ videoUrl, thumbnailUrl })))));
  } else if (mode === 'error') {
    treeNodes.push(m(1, m(38, m(1, m(3, Buffer.concat([v(1, errorType), s(2, errorMessage)]))))));
  } else if (mode === 'malformed') {
    // Field 38 -> GeneratedVideo -> malformed field 1 wire type (varint instead of length-delimited)
    treeNodes.push(m(1, m(38, m(1, Buffer.concat([v(1, 99), m(2, Buffer.alloc(0))])))));
  }
  const modelResp = Buffer.concat([
    s(1, respId),
    m(2, s(1, text)),
    m(5, Buffer.concat(treeNodes)),
  ]);
  const clientResp = Buffer.concat([
    m(1, modelResp),
    m(2, Buffer.concat([s(1, convId), s(2, reqId)])),
    v(9, 1),
    s(30, attribution),
    v(41, 1),
    v(42, 1),
    s(52, displayName),
  ]);
  return Buffer.concat([v(1, 1), m(1003, m(1, clientResp))]);
}

function makeGetConversationTurnPayload({
  mode = 'available', // 'pending' | 'available' | 'error'
  videoUrl = VALID_VIDEO_URL,
  thumbnailUrl = VALID_THUMB_GG_URL,
  errorType = 1,
  errorMessage = 'Unsafe video prompt.',
  attribution = 'Generated with Veo',
  displayName = 'Veo 3',
} = {}) {
  const blockEntry = mode === 'pending'
    ? m(2, s(1, 'Still generating...'))
    : mode === 'error'
      ? m(3, Buffer.concat([v(1, errorType), s(2, errorMessage)]))
      : makeVideoEntryAvailable({ videoUrl, thumbnailUrl });
  const msgTree = m(1, m(38, m(1, blockEntry)));
  const modelResp = Buffer.concat([s(1, 'rc_veo_789'), m(5, msgTree)]);
  const response = Buffer.concat([m(1, modelResp), s(17, attribution), s(30, displayName)]);
  const turn = m(4, response);
  return m(1, turn);
}

function makeStreamResponse(bytes, { status = 200, contentType = 'video/mp4', contentLength } = {}) {
  const headers = new Headers();
  if (contentType) headers.set('content-type', contentType);
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  return {
    status,
    headers,
    body: new ReadableStream({
      start(controller) {
        if (bytes && bytes.length) controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

test('Veo wire codec emits verified mobile MediaGenContext, Auto model ID, companion 16/17, omits field 26, and decodes ProcessQuery + GetConversationTurn blocks', () => {
  const meta = parse(buildRequestMetadata({ clientType: 21, videoGenerationCapabilities: true }));
  const capWrap = parse(findField(meta, 6).payload);
  const caps = readPackedVarints(findField(capWrap, 2).payload);
  for (const required of [1, 346, 363, 374, 418, 429, 430, 435, 455, 529, 550, 579, 591, 639, 641, 667, 705, 732, 738, 822]) {
    assert.ok(caps.includes(required), `missing video capability ${required}`);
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
    // CRITICAL: field 26 (feature_mode=11) MUST NOT be set for Veo
    assert.equal(findField(cg, 26), undefined, 'ClientGenerateRequest field 26 must be omitted for Veo');
    // Verified mobile Veo envelope fields
    const modelHeader = parse(findField(cg, 3).payload);
    assert.equal(findField(modelHeader, 2).payload.toString('utf8'), '8c46e95b1a07cecc');
    assert.equal(readVarintPayload(findField(cg, 17).payload), 2);
    assert.equal(readVarintPayload(findField(cg, 18).payload), 1);
    assert.equal(readVarintPayload(findField(cg, 56).payload), 1);
    assert.equal(readVarintPayload(findField(cg, 31).payload), 1, 'temporaryChat must be true for Veo');
    const companion = parse(findField(cg, 35).payload);
    assert.deepEqual(readPackedVarints(findField(companion, 1).payload), [expectedCompanion]);

    // Query.5.5 = MediaGenContext { 1: video_gen={}, 11: 3 }
    const query = parse(findField(cg, 1).payload);
    const q5 = parse(findField(query, 5).payload);
    const mediaGenCtx = parse(findField(q5, 5).payload);
    assert.equal(findField(mediaGenCtx, 1).payload.length, 0);
    assert.equal(readVarintPayload(findField(mediaGenCtx, 11).payload), 3);
  }

  // Consumer tool codec enforces media rejection and threads videoAspectRatio + modeCategory/thinkingLevel
  assert.throws(
    () => buildConsumerToolInitial({
      userText: 'Generate a video: waves',
      allowNativeTools: true,
      nativeToolMode: 'video_generation',
      images: [{ url: 'https://example.com/a.png' }],
    }),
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
  const req = parse(initialBuf);
  const initialMsg = parse(findField(req, 1000).payload);
  const initialCg = parse(findField(parse(findField(initialMsg, 1001).payload), 1).payload);
  assert.equal(findField(initialCg, 26), undefined);
  assert.equal(readVarintPayload(findField(initialCg, 31).payload), 1);
  assert.equal(readVarintPayload(findField(initialCg, 47).payload), 6);
  assert.equal(readVarintPayload(findField(initialCg, 48).payload), 1);
  assert.equal(readVarintPayload(findField(initialCg, 56).payload), 1);
  assert.deepEqual(readPackedVarints(findField(parse(findField(initialCg, 35).payload), 1).payload), [17]);

  // GetConversationTurn request serialization (temporaryChat field 8 = 1)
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

  // Decoder: pending, available, error, malformed (with evidence), and GetConversationTurn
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
  assert.equal(errDec.errors.length, 1);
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
  const status = (n,id) => m(n,m(2,s(1,id)));
  for(const n of [5,6]) {
    const response = m(1,m(4,Buffer.concat([status(n,'gmail'),s(17,'private')])));
    const parsed = decodeConversationTurnVideosDetailed(response);
    assert.equal(parsed.unexpectedTool,true);assert.doesNotMatch(JSON.stringify(parsed),/private|gmail/);
  }
  const valid = m(1,m(4,Buffer.concat([status(5,'veo'),status(5,'veo'),status(6,'veo')])));
  assert.equal(decodeConversationTurnVideosDetailed(valid).unexpectedTool,undefined);
});

test('Veo request normalization, strict URL allowlists, thumbnail /gg/ opt-in, container validation, and download error wrapping', async () => {
  const norm = normalizeVideoGenerationRequest({ prompt: 'Drone shot over fjord', aspect_ratio: 'portrait', include_thumbnail: true });
  assert.equal(norm.model, 'veo');
  assert.equal(norm.aspectRatio, '9:16');
  assert.equal(norm.includeThumbnail, true);
  assert.equal(norm.prompt, 'Drone shot over fjord');
  assert.equal(norm.effectivePrompt, 'Generate a video: Drone shot over fjord');

  // Avoid double prefixing if prompt already starts with "Generate a video"
  const normPrefixed = normalizeVideoGenerationRequest({ prompt: 'Generate a video of rain' });
  assert.equal(normPrefixed.effectivePrompt, 'Generate a video of rain');

  assert.throws(() => normalizeVideoGenerationRequest({ prompt: '   ' }), { code: 'INVALID_PROMPT' });
  assert.throws(() => normalizeVideoGenerationRequest({ prompt: 'ok', aspect_ratio: '4:3' }), { code: 'UNSUPPORTED_ASPECT_RATIO' });
  assert.throws(() => normalizeVideoGenerationRequest({ prompt: 'ok', model: 'sora' }), { code: 'UNSUPPORTED_MODEL' });

  // MCP arg normalization checks
  assert.throws(() => normalizeGeminiGenerateVideoArgs({ prompt: 'ok', model: 'veo' }), { code: 'INVALID_ARGUMENTS' });
  const mcpNorm = normalizeGeminiGenerateVideoArgs({ prompt: 'ok', model: 'veo-3', aspect_ratio: 'landscape' }, { allowModel: true });
  assert.equal(mcpNorm.model, 'veo-3');
  assert.equal(mcpNorm.aspectRatio, '16:9');
  assert.throws(() => normalizeGeminiGenerateVideoArgs({ prompt: 'ok', output_path: '/tmp/a.mp4' }, { allowOutputPath: false }), { code: 'OUTPUT_PATH_DISABLED' });
  assert.throws(() => normalizeGeminiGenerateVideoArgs({ prompt: 'ok', include_thumbnail: false, thumbnail_output_path: '/tmp/t.jpg' }, { allowOutputPath: true }), { code: 'INVALID_ARGUMENTS' });

  // Strict video URL allowlist
  assert.equal(validateGeneratedVideoUrl(VALID_VIDEO_URL), VALID_VIDEO_URL);
  assert.throws(() => validateGeneratedVideoUrl('http://contribution.usercontent.google.com/download?c=abc'), { code: 'UNSAFE_GENERATED_VIDEO_URL' });
  assert.throws(() => validateGeneratedVideoUrl('https://evil.example/download?c=abc'), { code: 'UNSAFE_GENERATED_VIDEO_URL' });
  assert.throws(() => validateGeneratedVideoUrl('https://contribution.usercontent.google.com/download?filename=video.mp4'), { code: 'UNSAFE_GENERATED_VIDEO_URL' });
  assert.throws(() => validateGeneratedVideoUrl('https://contribution.usercontent.google.com/other?c=abc'), { code: 'UNSAFE_GENERATED_VIDEO_URL' });

  // Image thumbnail allowlist: default rejects /gg/, allowGgPath accepts /gg/ and /gg-dl/ (normalizes =s0)
  assert.throws(() => validateGeneratedImageUrl(VALID_THUMB_GG_URL), { code: 'UNSAFE_GENERATED_IMAGE_URL' });
  assert.equal(validateGeneratedImageUrl(VALID_THUMB_GG_URL, { allowGgPath: true }), `${VALID_THUMB_GG_URL}=s0`);
  assert.equal(validateGeneratedImageUrl(VALID_THUMB_GGDL_URL, { allowGgPath: true }), `${VALID_THUMB_GGDL_URL}=s0`);

  // Download enforces redirect: 'error', container validation, and wraps raw network errors with generationCommitted: true
  const mp4 = makeValidMp4Bytes();
  let seenInit = null;
  const dl = await downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
    fetchImpl: async (_url, init) => {
      seenInit = init;
      return makeStreamResponse(mp4);
    },
  });
  assert.equal(seenInit.redirect, 'error');
  assert.equal(seenInit.headers.authorization, 'Bearer tok');
  assert.equal(dl.data.equals(mp4), true);
  assert.equal(dl.mimeType, 'video/mp4');

  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
      fetchImpl: async () => makeStreamResponse(Buffer.from('not an mp4 at all'), { contentType: 'video/mp4' }),
    }),
    (err) => err.code === 'GENERATED_VIDEO_INVALID_BYTES' && err.generationCommitted === true,
  );

  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
      fetchImpl: async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); },
    }),
    (err) => err.code === 'GENERATED_VIDEO_DOWNLOAD_FAILED' && err.generationCommitted === true,
  );
});

test('runNativeVideoGeneration polls GetConversationTurn with temporaryChat: true, transient retry + auth refresh, and downloads MP4 + optional thumbnail', async () => {
  const mp4 = makeValidMp4Bytes();
  const png = makeTinyPng();
  let processQueryCalls = 0;
  let pollCalls = 0;
  let downloadCalls = 0;
  let refreshCalls = 0;
  let deleteCalls = [];

  const normalized = normalizeVideoGenerationRequest({
    prompt: 'Ocean waves at golden hour',
    aspect_ratio: '9:16',
    include_thumbnail: true,
  });

  const result = await runNativeVideoGeneration('tok-1', normalized, {
    refreshAccessToken: async () => {
      refreshCalls++;
      return `tok-${refreshCalls + 1}`;
    },
    pollIntervalMs: 1,
    openTurn: (tok, opts) => {
      processQueryCalls++;
      assert.equal(tok, 'tok-1');
      assert.equal(opts.nativeToolMode, 'video_generation');
      assert.equal(opts.videoAspectRatio, '9:16');
      assert.equal(opts.temporaryChat, true);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    pollTurn: async (tok, ids) => {
      pollCalls++;
      assert.equal(ids.conversationId, 'c_veo_123');
      assert.equal(ids.requestId, 'r_veo_456');
      assert.equal(ids.responseId, 'rc_veo_789');
      if (pollCalls === 1) {
        return { videos: [], pending: [{ statusMessage: 'Generating' }], errors: [], malformed: false, hasGeneratedVideoEvidence: true };
      }
      if (pollCalls === 2) {
        throw Object.assign(new Error('upstream 503'), { status: 503, code: 'NATIVE_UPSTREAM_UNAVAILABLE', generationCommitted: true });
      }
      if (pollCalls === 3) {
        throw Object.assign(new Error('expired token'), { status: 401, code: 'NATIVE_PERMISSION_OR_AUTH', generationCommitted: true });
      }
      assert.equal(tok, 'tok-2', 'poll must use refreshed token without replaying ProcessQuery');
      return decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' }));
    },
    downloadVideo: async (url, tok) => {
      downloadCalls++;
      assert.equal(url, VALID_VIDEO_URL);
      assert.equal(tok, 'tok-2');
      return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
    },
    downloadThumbnail: async (url, tok, opts) => {
      assert.equal(url, VALID_THUMB_GG_URL);
      assert.equal(tok, 'tok-2');
      assert.equal(opts.allowGgPath, true);
      return { data: png, mimeType: 'image/png', width: 1, height: 1 };
    },
    deleteConversation: async (tok, convId) => {
      deleteCalls.push({ tok, convId });
      return { ok: true };
    },
  });

  assert.equal(processQueryCalls, 1, 'ProcessQuery must never be replayed');
  assert.equal(pollCalls, 4);
  assert.equal(downloadCalls, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(result.videos[0].data.equals(mp4), true);
  assert.equal(result.videos[0].width, 1280);
  assert.equal(result.videos[0].height, 720);
  assert.equal(result.videos[0].durationMs, 10033);
  assert.equal(result.videos[0].thumbnail.data.equals(png), true);
  assert.deepEqual(deleteCalls, [], 'temporaryChat Veo turns must not invoke DeleteConversation');

  // Download 401 refreshes token once without replaying ProcessQuery; optional thumbnail failure keeps primary MP4
  deleteCalls = [];
  let dlAttempts = 0;
  const resNoThumb = await runNativeVideoGeneration('tok-a', normalized, {
    refreshAccessToken: async () => 'tok-b',
    pollIntervalMs: 1,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
    downloadVideo: async (_url, tok) => {
      dlAttempts++;
      if (dlAttempts === 1) {
        throw Object.assign(new Error('401 on download'), { status: 401, code: 'GENERATED_VIDEO_DOWNLOAD_AUTH', generationCommitted: true });
      }
      assert.equal(tok, 'tok-b');
      return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
    },
    downloadThumbnail: async () => { throw new Error('thumbnail 502'); },
    deleteConversation: async (tok, convId) => {
      deleteCalls.push({ tok, convId });
      return { ok: true };
    },
  });
  assert.equal(dlAttempts, 2);
  assert.equal(resNoThumb.videos[0].data.equals(mp4), true);
  assert.equal(resNoThumb.videos[0].thumbnail, undefined);
  assert.deepEqual(deleteCalls, []);

  // Error mapping: OUT_OF_QUOTA (5) -> 429, UNSAFE_QUERY_FOR_VIDEO_GEN (2) -> 422
  for (const [errorType, expectedStatus, expectedCode] of [
    [5, 429, 'NATIVE_QUOTA_EXHAUSTED'],
    [2, 422, 'VIDEO_GENERATION_REJECTED'],
  ]) {
    deleteCalls = [];
    await assert.rejects(
      () => runNativeVideoGeneration('tok-1', normalizeVideoGenerationRequest({ prompt: 'Error test' }), {
        pollIntervalMs: 1,
        openTurn: () => ({
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        }),
        pollTurn: async () => decodeConversationTurnVideosDetailed(
          makeGetConversationTurnPayload({ mode: 'error', errorType, errorMessage: 'Upstream video error' }),
        ),
        deleteConversation: async (tok, convId) => {
          deleteCalls.push({ tok, convId });
          return { ok: true };
        },
      }),
      (err) => err.status === expectedStatus && err.code === expectedCode && err.generationCommitted === true,
    );
    assert.equal(deleteCalls.length, 0);
  }
});

test('Gateway POST /v1/videos/generations, POST /mcp gemini_generate_video, and committed X-Should-Retry: false', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-video-test-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-videogen-password',
  });
  store.updateSettings({ maxPromptBytes: 256 });
  const createdKey = store.createKey('video-key');
  const apiKey = createdKey.key ?? createdKey;

  const accountList = [
    { id: 'acc-1', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
    { id: 'acc-2', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
  ];
  const accounts = {
    list: () => accountList,
    get: (id) => accountList.find((a) => a.id === id) || accountList[0],
    getValidAccessToken: async (id) => (id === 'acc-2' ? 'tok-2' : 'tok-1'),
    recordProviderSuccess: () => {},
    close: () => {},
  };

  const mp4 = makeValidMp4Bytes();
  const png = makeTinyPng();
  let openCount = 0;
  let forceDownloadFail = false;
  let forceHugeMp4 = false;
  let deletedConversations = [];

  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    videoPollIntervalMs: 1,
    openTurn: (_token, opts) => {
      openCount++;
      assert.equal(opts.nativeToolMode, 'video_generation');
      assert.equal(opts.temporaryChat, true);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    pollVideoTurn: async () => decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' })),
    deleteConversation: async (_token, convId) => {
      deletedConversations.push(convId);
      return { ok: true };
    },
    downloadGeneratedVideo: async () => {
      if (forceDownloadFail) {
        throw Object.assign(new Error('download boom'), { code: 'GENERATED_VIDEO_DOWNLOAD_FAILED', status: 502, generationCommitted: true });
      }
      if (forceHugeMp4) {
        return { data: Buffer.alloc(MAX_HTTP_MCP_INLINE_VIDEO_BYTES + 16), mimeType: 'video/mp4', filename: 'huge.mp4' };
      }
      return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
    },
    downloadGeneratedImage: async () => ({ data: png, mimeType: 'image/png', width: 1, height: 1 }),
  });

  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  // 0. Prompt size limit enforced on raw HTTP endpoint
  const rTooBig = await fetch(`${base}/v1/videos/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'a'.repeat(300) }),
  });
  assert.equal(rTooBig.status, 413);
  assert.equal(rTooBig.headers.get('x-should-retry'), 'false');

  // 1. POST /v1/videos/generations (9:16 MP4 + thumbnail)
  const r1 = await fetch(`${base}/v1/videos/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Neon rain alley', aspect_ratio: '9:16', include_thumbnail: true }),
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.model, 'veo');
  assert.equal(j1.attribution, 'Generated with Veo');
  assert.equal(j1.data[0].aspect_ratio, '9:16');
  assert.equal(j1.data[0].mime_type, 'video/mp4');
  assert.equal(j1.data[0].width, 1280);
  assert.equal(j1.data[0].height, 720);
  assert.equal(j1.data[0].duration_ms, 10033);
  assert.equal(Buffer.from(j1.data[0].b64_json, 'base64').equals(mp4), true);
  assert.equal(Buffer.from(j1.data[0].thumbnail_b64_json, 'base64').equals(png), true);
  assert.equal(deletedConversations.length, 0);

  // 2. Post-generation download failure stops failover (only 1 account tried) and emits X-Should-Retry: false
  openCount = 0;
  forceDownloadFail = true;
  const rFail = await fetch(`${base}/v1/videos/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'No double burn' }),
  });
  forceDownloadFail = false;
  assert.equal(rFail.status, 502);
  assert.equal(rFail.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1, 'committed download failure must not fail over to acc-2');

  // 3. Gateway POST /mcp rejects output_path/thumbnail_output_path, returns inline video resource + thumbnail, and enforces inline cap
  const mcpCall = async (id, args) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'gemini_generate_video', arguments: args } }),
    });
    return { res, body: await res.json() };
  };

  const mcpBadPath = await mcpCall(1, { prompt: 'x', output_path: '/tmp/nope.mp4' });
  assert.equal(mcpBadPath.body.result.isError, true);
  assert.match(mcpBadPath.body.result.content[0].text, /OUTPUT_PATH_DISABLED|stdio MCP/i);

  const mcpOk = await mcpCall(2, { prompt: 'Mountain sunrise', include_thumbnail: true });
  assert.notEqual(mcpOk.body.result.isError, true);
  assert.equal(mcpOk.body.result.content[1].type, 'resource');
  assert.equal(mcpOk.body.result.content[1].resource.mimeType, 'video/mp4');
  assert.equal(mcpOk.body.result.content[2].type, 'image');
  assert.equal(mcpOk.body.result._meta.width, 1280);

  forceHugeMp4 = true;
  const mcpHuge = await mcpCall(3, { prompt: 'Too big' });
  forceHugeMp4 = false;
  assert.equal(mcpHuge.res.status, 200);
  assert.equal(mcpHuge.res.headers.get('x-should-retry'), 'false');
  assert.equal(mcpHuge.body.result.isError, true);
  assert.equal(mcpHuge.body.result._meta?.retryable, false);
  assert.equal(mcpHuge.body.result._meta?.generationCommitted, true);
  assert.ok(MAX_HTTP_MCP_INLINE_VIDEO_BYTES < MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES);
});

test('standalone MCP gemini_generate_video and gemini-app video CLI save create-only files, thumbnails, raw stdout, and honor video feature toggle', async (t) => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-video-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const mp4 = makeValidMp4Bytes();
  const png = makeTinyPng();

  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath: path.join(tmpDir, 'settings.json'),
    profile: 'antigravity',
  });
  const authManager = {
    getValidCredential: async () => ({ access: 'tok-standalone', subscriptionTier: 'plus' }),
    getAccessToken: async () => 'tok-standalone',
    refreshAccessToken: async () => 'tok-standalone-2',
    status: () => ({ signedIn: true, subscriptionTier: 'plus' }),
  };

  let seenAspect = null;
  const handlers = createMcpToolHandlers({
    authManager,
    featureSettings: settingsStore,
    defaultVideoOutputDir: tmpDir,
    videoPollIntervalMs: 1,
    openTurn: (_tok, opts) => {
      seenAspect = opts.videoAspectRatio;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    pollVideoTurn: async () => decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' })),
    deleteConversation: async () => ({ ok: true }),
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }),
    downloadGeneratedImage: async () => ({ data: png, mimeType: 'image/png', width: 1, height: 1 }),
  });

  // 1. Standalone MCP saves MP4 + thumbnail create-only
  const outMp4 = path.join(tmpDir, 'clip.mp4');
  const outThumb = path.join(tmpDir, 'thumb.png');
  const mcpRes = await handlers.callTool('gemini_generate_video', {
    prompt: 'Sunset beach',
    aspect_ratio: '9:16',
    output_path: outMp4,
    thumbnail_output_path: outThumb,
  });
  assert.notEqual(mcpRes.isError, true, mcpRes.content?.[0]?.text);
  assert.equal(seenAspect, '9:16');
  assert.equal(fs.readFileSync(outMp4).equals(mp4), true);
  assert.equal(fs.readFileSync(outThumb).equals(png), true);
  assert.equal(mcpRes._meta.path, outMp4);
  assert.equal(mcpRes._meta.thumbnailPath, outThumb);

  // Refuses overwriting existing output_path and refuses colliding output_path/thumbnail_output_path
  const existRes = await handlers.callTool('gemini_generate_video', { prompt: 'Dup', output_path: outMp4 });
  assert.equal(existRes.isError, true);
  const sameRes = await handlers.callTool('gemini_generate_video', {
    prompt: 'Same',
    output_path: path.join(tmpDir, 'same.mp4'),
    thumbnail_output_path: path.join(tmpDir, 'same.mp4'),
  });
  assert.equal(sameRes.isError, true);

  // Thumbnail save race failure warns without dropping primary MP4
  const raceMp4 = path.join(tmpDir, 'race.mp4');
  const raceThumb = path.join(tmpDir, 'race-thumb.png');
  const raceHandlers = createMcpToolHandlers({
    authManager,
    defaultVideoOutputDir: tmpDir,
    videoPollIntervalMs: 1,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
    deleteConversation: async () => ({ ok: true }),
    downloadGeneratedVideo: async () => {
      fs.writeFileSync(raceThumb, 'existing');
      return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
    },
    downloadGeneratedImage: async () => ({ data: png, mimeType: 'image/png', width: 1, height: 1 }),
  });
  const raceRes = await raceHandlers.callTool('gemini_generate_video', {
    prompt: 'Keep primary on thumb race',
    output_path: raceMp4,
    thumbnail_output_path: raceThumb,
  });
  assert.notEqual(raceRes.isError, true, raceRes.content?.[0]?.text);
  assert.equal(fs.readFileSync(raceMp4).equals(mp4), true);
  assert.match(raceRes._meta.thumbnailWarning || '', /already exists|thumbnail/i);

  // 2. Feature toggle disables gemini_generate_video and hides it from tools/list
  settingsStore.setFeature('video', false);
  assert.equal(handlers.getTools().some((x) => x.name === 'gemini_generate_video'), false);
  const disRes = await handlers.callTool('gemini_generate_video', { prompt: 'Blocked' });
  assert.equal(disRes.isError, true);
  assert.match(disRes.content[0].text, /FEATURE_DISABLED/);
  settingsStore.setFeature('video', true);
  assert.equal(handlers.getTools().some((x) => x.name === 'gemini_generate_video'), true);

  // 3. CLI `gemini-app video` with -a portrait, --thumbnail, --json, -o -, and usage guards
  const runCli = async (argv, { stdinText = '', isTTY = false } = {}) => {
    const stdin = new PassThrough();
    stdin.isTTY = !stdinText;
    if (stdinText) stdin.end(stdinText);
    else stdin.end();
    const outChunks = [];
    const errChunks = [];
    const stdout = new PassThrough();
    stdout.isTTY = isTTY;
    stdout.on('data', (c) => outChunks.push(c));
    const stderr = new PassThrough();
    stderr.on('data', (c) => errChunks.push(c));
    const code = await runGeminiCli(argv, { cwd: tmpDir, stdin, stdout, stderr, authManager, toolHandlers: handlers });
    return { code, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks).toString('utf8') };
  };

  const cliOut = path.join(tmpDir, 'cli.mp4');
  const cliThumb = path.join(tmpDir, 'cli-thumb.png');
  const c1 = await runCli(['video', '-a', 'portrait', '-o', cliOut, '--thumbnail', cliThumb, '--json', 'City lights timelapse']);
  assert.equal(c1.code, 0, c1.stderr);
  const meta1 = JSON.parse(c1.stdout.toString('utf8'));
  assert.equal(meta1.ok, true);
  assert.equal(meta1.path, cliOut);
  assert.equal(meta1.thumbnailPath, cliThumb);
  assert.equal(meta1.aspectRatio, '9:16');
  assert.equal(meta1.width, 1280);
  assert.equal(meta1.height, 720);
  assert.equal(meta1.durationMs, 10033);
  assert.equal(fs.readFileSync(cliOut).equals(mp4), true);
  assert.equal(fs.readFileSync(cliThumb).equals(png), true);

  const cRaw = await runCli(['video', '-o', '-'], { stdinText: 'Piped video prompt' });
  assert.equal(cRaw.code, 0, cRaw.stderr);
  assert.equal(cRaw.stdout.equals(mp4), true);

  // Guard rails: -o - with --json, -o - to TTY, unsupported aspect ratio, missing prompt
  const cBad1 = await runCli(['video', '-o', '-', '--json', 'x']);
  assert.equal(cBad1.code, 2);
  const cBad2 = await runCli(['video', '-o', '-', 'x'], { isTTY: true });
  assert.equal(cBad2.code, 2);
  const cBad3 = await runCli(['video', '-a', '4:3', 'x']);
  assert.equal(cBad3.code, 2);
  const cBad4 = await runCli(['video']);
  assert.equal(cBad4.code, 2);
});

test('Review P1 regressions: foreign tool isolation, early commit replay safety, pinned conversation identity, stale available vs terminal error, and mixed Free/Paid pool routing', async (t) => {
  const mp4 = makeValidMp4Bytes();
  const normalized = normalizeVideoGenerationRequest({ prompt: 'Regression test clip' });

  // P1-01: Foreign typed native tool (field 8 -> processing -> toolId = "gmail") fails closed without leaking text
  const foreignToolModel = Buffer.concat([s(1, 'rc_1'), m(2, s(1, 'Private inbox secret text'))]);
  const foreignToolStatus = m(8, m(2, Buffer.concat([s(1, 'gmail'), v(3, 2)])));
  const foreignFrame = Buffer.concat([
    v(1, 1),
    m(1003, m(1, Buffer.concat([m(1, foreignToolModel), m(2, Buffer.concat([s(1, 'c_foreign'), s(2, 'r_foreign')])), foreignToolStatus, v(9, 1)]))),
  ]);
  const deletedForeign = [];
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalized, {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: foreignFrame };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
      deleteConversation: async (_tok, cid) => {
        deletedForeign.push(cid);
        return { ok: true };
      },
    }),
    (err) => err.code === 'NATIVE_VIDEO_UNEXPECTED_TOOL' && !String(err.publicMessage || '').includes('Private inbox'),
  );
  assert.deepEqual(deletedForeign, []);

  // P1-03a: Valid conversationId + requestId + video_pending alongside malformed model display STILL polls & returns MP4
  const malformedDisplayModel = Buffer.concat([
    s(1, 'rc_mal'),
    // Field 2 (display) has corrupt truncated length-delimited payload
    m(2, Buffer.from([0x0a, 0xff, 0xff])),
    m(5, m(1, m(38, m(1, m(2, s(1, 'Generating')))))),
  ]);
  const malformedDisplayFrame = Buffer.concat([
    v(1, 1),
    m(1003, m(1, Buffer.concat([m(1, malformedDisplayModel), m(2, Buffer.concat([s(1, 'c_keep_cleanup'), s(2, 'r_keep')])), v(9, 1)]))),
  ]);
  const resMalDisplay = await runNativeVideoGeneration('tok-1', normalized, {
    pollIntervalMs: 1,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: malformedDisplayFrame };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
    pollTurn: async (_tok, ids) => {
      assert.equal(ids.conversationId, 'c_keep_cleanup');
      return decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' }));
    },
    downloadVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }),
  });
  assert.equal(resMalDisplay.videos[0].data.equals(mp4), true);
  assert.equal(resMalDisplay.conversationCleanedUp, undefined);

  // P1-03b: Conflicting conversation IDs across frames fail closed and refuse speculative deletion
  const deletedConflict = [];
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalized, {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_first', reqId: 'r_1' }) };
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available', convId: 'c_second', reqId: 'r_1' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
      deleteConversation: async (_tok, cid) => {
        deletedConflict.push(cid);
        return { ok: true };
      },
    }),
    (err) => err.code === 'NATIVE_VIDEO_RESPONSE_INVALID' && err.generationCommitted === true,
  );
  assert.deepEqual(deletedConflict, [], 'must not speculatively delete ambiguous conversation ID');

  // P1-04: Frame 1 video_available followed by Frame 2 video_error (UNSAFE_VIDEO_GENERATED) rejects without downloading
  let staleDownloadCalls = 0;
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalized, {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'error', errorType: 3, errorMessage: 'Unsafe video generated' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
      downloadVideo: async () => {
        staleDownloadCalls++;
        return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
      },
      deleteConversation: async () => ({ ok: true }),
    }),
    (err) => err.status === 422 && err.code === 'VIDEO_GENERATION_REJECTED' && err.generationCommitted === true,
  );
  assert.equal(staleDownloadCalls, 0, 'later terminal video_error must supersede earlier video_available');

  // P1-02 & P1-05: Gateway mixed Free + Paid pool skips confirmed Free, AND early valid IDs / malformed field 38 block failover replay
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-video-p1-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-video-p1-password' });
  const createdKey = store.createKey('p1-key');
  const apiKey = createdKey.key ?? createdKey;
  const accountList = [
    {
      id: 'acc-pro-1',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, tier: 'pro' },
    },
    {
      id: 'acc-free',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 1, tier: 'free' },
    },
    {
      id: 'acc-plus-1',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' },
    },
    {
      id: 'acc-plus-2',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' },
    },
  ];
  const accounts = {
    list: () => accountList,
    get: (id) => accountList.find((a) => a.id === id) || accountList[0],
    getValidAccessToken: async (id) => `tok-${id}`,
    recordProviderSuccess: () => {},
    close: () => {},
  };

  let mode = 'happy';
  const openedTokens = [];
  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    videoPollIntervalMs: 1,
    openTurn: (tok) => {
      openedTokens.push(tok);
      if (mode === 'ids_then_unavailable') {
        return {
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'text_only' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 14, grpcMessage: 'unavailable' };
          })(),
        };
      }
      if (mode === 'malformed_block_then_unavailable') {
        return {
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'malformed' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 14, grpcMessage: 'unavailable' };
          })(),
        };
      }
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  // P1-05: Confirmed Free account must NEVER be chosen for Veo, and Plus must be preferred before Pro
  const rPaid = await fetch(`${base}/v1/videos/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Must skip free tier' }),
  });
  assert.equal(rPaid.status, 200);
  const jPaid = await rPaid.json();
  assert.equal(jPaid.conversation_cleaned_up, undefined);
  assert.equal(openedTokens.includes('tok-acc-free'), false, 'Veo must exclude confirmed Free account');
  assert.equal(openedTokens[0], 'tok-acc-plus-1', 'Veo must prefer Plus before Pro to conserve Pro quota');

  // P1-02a: Valid turn IDs -> gRPC 14 UNAVAILABLE must NOT fail over to acc-plus-2
  openedTokens.length = 0;
  mode = 'ids_then_unavailable';
  const rIdFail = await fetch(`${base}/v1/videos/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Do not replay after turn IDs' }),
  });
  assert.equal(rIdFail.status, 503);
  assert.equal(rIdFail.headers.get('x-should-retry'), 'false');
  assert.equal(openedTokens.length, 1, 'valid turn IDs before UNAVAILABLE must block failover replay');

  // P1-02b: Malformed field 38 -> gRPC 14 UNAVAILABLE must NOT fail over to acc-plus-2
  openedTokens.length = 0;
  mode = 'malformed_block_then_unavailable';
  const rMalFail = await fetch(`${base}/v1/videos/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Do not replay after field 38' }),
  });
  assert.equal(rMalFail.status, 503);
  assert.equal(rMalFail.headers.get('x-should-retry'), 'false');
  assert.equal(openedTokens.length, 1, 'malformed field 38 before UNAVAILABLE must block failover replay');
});

test('Review P2 regressions: bounded HTTP/2 pollNativeVideoTurn, post-deadline refresh guard, HTTP 206 + streaming over-limit cancel, and MCP/CLI commit error parity', async (t) => {
  // P2-01: Real localhost HTTP/2 server exercising pollNativeVideoTurn
  let serverMode = 'ok';
  const h2Server = http2.createServer();
  let lastPollRequestBytes = null;
  h2Server.on('stream', (stream) => {
    const reqChunks = [];
    stream.on('data', (c) => reqChunks.push(c));
    stream.on('end', () => {
      const fullReq = Buffer.concat(reqChunks);
      if (fullReq.length >= 5) lastPollRequestBytes = fullReq.subarray(5);
      const validFrame = frameGrpcMessage(makeGetConversationTurnPayload({ mode: 'available' }));
      if (serverMode === 'ok') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end(validFrame);
      } else if (serverMode === 'two_frames') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end(Buffer.concat([validFrame, validFrame]));
      } else if (serverMode === 'rst_after_frame') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '0' }, { waitForTrailers: true });
        stream.write(validFrame);
        setTimeout(() => {
          try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
        }, 10);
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
  assert.equal(readVarintPayload(findField(parse(lastPollRequestBytes), 8).payload), 1, 'pollNativeVideoTurn must send temporaryChat field 8 = 1');

  serverMode = 'two_frames';
  await assert.rejects(
    () => pollNativeVideoTurn('tok', pollIds, { origin: h2Origin, connect: connectPlain }),
    (err) => err.code === 'NATIVE_VIDEO_RESPONSE_INVALID' && err.generationCommitted === true,
  );

  serverMode = 'rst_after_frame';
  await assert.rejects(
    () => pollNativeVideoTurn('tok', pollIds, { origin: h2Origin, connect: connectPlain }),
    (err) => err.code === 'NATIVE_UPSTREAM_UNAVAILABLE' && err.generationCommitted === true,
  );

  serverMode = 'oversized';
  await assert.rejects(
    () => pollNativeVideoTurn('tok', pollIds, { origin: h2Origin, connect: connectPlain, maxBytes: 1024 }),
    (err) => err.code === 'NATIVE_VIDEO_POLL_TOO_LARGE' && err.generationCommitted === true,
  );

  // P2-02: Refresh completing after deadline must NOT start another poll
  let fakeNow = 1000;
  let pollAttempts = 0;
  await assert.rejects(
    () => runNativeVideoGeneration('tok-1', normalizeVideoGenerationRequest({ prompt: 'Deadline test' }), {
      now: () => fakeNow,
      deadlineAt: 2000,
      pollIntervalMs: 0,
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
      pollTurn: async () => {
        pollAttempts++;
        throw Object.assign(new Error('401'), { status: 401, code: 'NATIVE_PERMISSION_OR_AUTH', generationCommitted: true });
      },
      refreshAccessToken: async () => {
        fakeNow = 2500; // exceeds deadlineAt (2000)
        return 'tok-2';
      },
      deleteConversation: async () => ({ ok: true }),
    }),
    (err) => err.code === 'NATIVE_TURN_TIMEOUT' && err.generationCommitted === true,
  );
  assert.equal(pollAttempts, 1, 'expired deadline after OAuth refresh must not launch another poll');

  // P2-03: HTTP 206 Partial Content & unsolicited Content-Range rejected
  const mp4 = makeValidMp4Bytes();
  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
      fetchImpl: async () => {
        const res = makeStreamResponse(mp4, { status: 206 });
        res.headers.set('content-range', 'bytes 0-83/5000000');
        return res;
      },
    }),
    (err) => err.code === 'GENERATED_VIDEO_DOWNLOAD_FAILED' && err.generationCommitted === true,
  );
  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
      fetchImpl: async () => {
        const res = makeStreamResponse(mp4, { status: 200 });
        res.headers.set('content-range', 'bytes 0-83/5000000');
        return res;
      },
    }),
    (err) => err.code === 'GENERATED_VIDEO_DOWNLOAD_FAILED' && err.generationCommitted === true,
  );

  // P2-06: Streaming chunked over-limit cancels reader immediately without consuming further chunks
  let chunksPulled = 0;
  let streamCancelled = false;
  await assert.rejects(
    () => downloadGeneratedVideo(VALID_VIDEO_URL, 'tok', {
      maxBytes: 100,
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'video/mp4' }),
        body: new ReadableStream({
          pull(controller) {
            chunksPulled++;
            controller.enqueue(Buffer.alloc(60, 0x33));
          },
          cancel() {
            streamCancelled = true;
          },
        }),
      }),
    }),
    (err) => err.code === 'GENERATED_VIDEO_TOO_LARGE' && err.generationCommitted === true,
  );
  assert.equal(streamCancelled, true, 'over-limit streaming response must cancel reader');
  assert.ok(chunksPulled <= 3, `expected early abort, got ${chunksPulled} chunks`);

  // P2-05: Standalone MCP & CLI JSON preserve retryable: false + generationCommitted: true on committed errors
  const authManager = {
    getValidCredential: async () => ({ access: 'tok-1', subscriptionTier: 'plus' }),
    status: () => ({ signedIn: true, subscriptionTier: 'plus' }),
  };
  const failHandlers = createMcpToolHandlers({
    authManager,
    videoPollIntervalMs: 1,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
    downloadGeneratedVideo: async () => {
      throw Object.assign(new Error('download boom'), {
        code: 'GENERATED_VIDEO_DOWNLOAD_FAILED',
        status: 502,
        generationCommitted: true,
      });
    },
    deleteConversation: async () => ({ ok: true }),
  });
  const mcpCommittedErr = await failHandlers.callTool('gemini_generate_video', { prompt: 'Committed err' });
  assert.equal(mcpCommittedErr.isError, true);
  assert.equal(mcpCommittedErr._meta?.retryable, false);
  assert.equal(mcpCommittedErr._meta?.generationCommitted, true);

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.end();
  const stdout = new PassThrough();
  const stderrChunks = [];
  const stderr = new PassThrough();
  stderr.on('data', (c) => stderrChunks.push(c));
  const cliCode = await runGeminiCli(['video', '--json', 'Committed CLI err'], {
    stdin,
    stdout,
    stderr,
    authManager,
    toolHandlers: failHandlers,
  });
  assert.equal(cliCode, 1);
  const cliErrJson = JSON.parse(Buffer.concat(stderrChunks).toString('utf8'));
  assert.equal(cliErrJson.ok, false);
  assert.equal(cliErrJson.retryable, false);
  assert.equal(cliErrJson.generationCommitted, true);
});

test('Veo Image-to-Video (I2V / R2V): wire codec, normalization, upload pre-commit boundary, Gateway HTTP + /mcp LFI block, standalone MCP, and CLI -r', async (t) => {
  const pngBytes = makeTinyPng();
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const mp4 = makeValidMp4Bytes();

  // 1. Wire codec allows image attachments on video_generation and rejects non-image media
  const initialWithImage = buildConsumerToolInitial({
    userText: 'Generate a video based on the attached reference image(s): zoom in',
    images: [{ blobId: 'blob-ref-1', mimeType: 'image/png' }],
    temporaryChat: false,
    allowNativeTools: true,
    nativeToolMode: 'video_generation',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
    videoAspectRatio: '16:9',
  });
  const outerFields = parse(parse(initialWithImage).find((f) => f.number === 1000).payload);
  const clientGen = parse(parse(outerFields.find((f) => f.number === 1001).payload).find((f) => f.number === 1).payload);
  const queryFields = parse(clientGen.find((f) => f.number === 1).payload);
  const attachments = queryFields.filter((f) => f.number === 3);
  assert.equal(attachments.length, 1);
  assert.equal(parse(attachments[0].payload).find((f) => f.number === 2).payload.toString('utf8'), 'image-1.png');

  assert.throws(
    () =>
      buildConsumerToolInitial({
        userText: 'bad media',
        images: [{ blobId: 'blob-aud-1', mimeType: 'audio/mpeg' }],
        temporaryChat: false,
        allowNativeTools: true,
        nativeToolMode: 'video_generation',
        modeCategory: 6,
        thinkingLevel: 1,
        smartModelSelection: true,
      }),
    (err) => err?.code === 'NATIVE_VIDEO_GENERATION_MEDIA_UNSUPPORTED',
  );

  // 2. Normalization: accepts up to 3 images, rejects >3
  const norm = normalizeVideoGenerationRequest({
    prompt: 'Gentle camera push-in with drifting fog',
    images: [pngDataUrl, pngDataUrl],
  });
  assert.equal(norm.images.length, 2);
  assert.match(norm.effectivePrompt, /^Generate a video based on the attached reference image\(s\):/);

  assert.throws(
    () => normalizeVideoGenerationRequest({ prompt: 'too many', images: [pngDataUrl, pngDataUrl, pngDataUrl, pngDataUrl] }),
    (err) => err?.code === 'IMAGE_COUNT_EXCEEDED' && err?.status === 413,
  );

  // 3. runNativeVideoGeneration uploads images before openTurn; pre-turn upload error is NOT committed
  const uploadedLog = [];
  let openTurnReceivedImages = null;
  const runOk = await runNativeVideoGeneration('tok-i2v', norm, {
    uploadImages: async (tok, imgs) => {
      uploadedLog.push({ tok, count: imgs.length, mime: imgs[0].mimeType });
      return imgs.map((img, i) => ({ blobId: `ref-blob-${i + 1}`, mimeType: img.mimeType }));
    },
    openTurn: (_tok, opts) => {
      openTurnReceivedImages = opts.images;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'i2v.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });
  assert.equal(runOk.videos.length, 1);
  assert.equal(uploadedLog.length, 1);
  assert.equal(uploadedLog[0].tok, 'tok-i2v');
  assert.equal(uploadedLog[0].count, 2);
  assert.equal(openTurnReceivedImages?.length, 2);
  assert.equal(openTurnReceivedImages[0].blobId, 'ref-blob-1');

  await assert.rejects(
    () =>
      runNativeVideoGeneration('tok-i2v', norm, {
        uploadImages: async () => {
          throw Object.assign(new Error('upload 503'), { code: 'NATIVE_IMAGE_UPLOAD_FAILED', status: 503 });
        },
        openTurn: () => {
          throw new Error('openTurn must not run when upload fails');
        },
      }),
    (err) => err?.code === 'NATIVE_IMAGE_UPLOAD_FAILED' && err?.generationCommitted !== true,
  );

  // 4. Gateway POST /v1/videos/generations + HTTP /mcp LFI protection
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-video-i2v-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-video-i2v-password' });
  const createdKey = store.createKey('i2v-key');
  const apiKey = createdKey.key ?? createdKey;
  const accPro = {
    id: 'acc-pro',
    enabled: true,
    status: 'ready',
    subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, tier: 'pro' },
  };
  const gwUploads = [];
  const gw = createGateway({
    store,
    accounts: {
      list: () => [accPro],
      get: () => accPro,
      getValidAccessToken: async () => 'tok-gw-i2v',
      markSuccess() {},
      markFailure() {},
      close() {},
    },
    uploadImages: async (_tok, imgs) => {
      gwUploads.push(imgs.length);
      return imgs.map((img, i) => ({ blobId: `gw-ref-${i}`, mimeType: img.mimeType }));
    },
    openTurn: (_tok, opts) => {
      assert.equal(opts.images?.length, 1);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'gw-i2v.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const rHttp = await fetch(`${base}/v1/videos/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Animate clouds moving slowly', images: [pngDataUrl] }),
  });
  assert.equal(rHttp.status, 200);
  assert.deepEqual(gwUploads, [1]);

  // HTTP /mcp accepts inline data URL and blocks local path (LFI defense)
  const rMcpOk = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'gemini_generate_video',
        arguments: { prompt: 'Animate frame', images: [{ url: pngDataUrl }] },
      },
    }),
  });
  assert.equal(rMcpOk.status, 200);
  const jMcpOk = await rMcpOk.json();
  assert.notEqual(jMcpOk.result?.isError, true);
  assert.deepEqual(gwUploads, [1, 1]);

  const rMcpLfi = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'gemini_generate_video',
        arguments: { prompt: 'Block LFI', images: [{ path: '/etc/passwd' }] },
      },
    }),
  });
  const jMcpLfi = await rMcpLfi.json();
  assert.equal(jMcpLfi.result?.isError, true);
  assert.match(jMcpLfi.result?.content?.[0]?.text || '', /disabled on HTTP \/mcp/i);

  // 5. Standalone MCP + CLI -r local image file
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-video-i2v-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const refPath = path.join(tmpDir, 'first-frame.png');
  fs.writeFileSync(refPath, pngBytes);
  const outPath = path.join(tmpDir, 'out.mp4');
  let cliUploadedCount = 0;
  const authManager = {
    getValidCredential: async () => ({ access: 'tok-cli-i2v', accountEpoch: 1, subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }),
    status: () => ({ signedIn: true, subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }),
  };
  const handlers = createMcpToolHandlers({
    authManager,
    defaultVideoOutputDir: tmpDir,
    uploadImages: async (_tok, imgs) => {
      cliUploadedCount += imgs.length;
      return imgs.map((img, i) => ({ blobId: `cli-ref-${i}`, mimeType: img.mimeType }));
    },
    openTurn: (_tok, opts) => {
      assert.equal(opts.images?.length, 1);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'available' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'cli-i2v.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.end();
  const stdoutChunks = [];
  const stdout = new PassThrough();
  stdout.on('data', (c) => stdoutChunks.push(c));
  const stderr = new PassThrough();
  const code = await runGeminiCli(['video', '-r', refPath, '-o', outPath, '--json', 'Pan right smoothly'], {
    stdin,
    stdout,
    stderr,
    cwd: tmpDir,
    authManager,
    toolHandlers: handlers,
  });
  assert.equal(code, 0);
  assert.equal(cliUploadedCount, 1);
  assert.equal(fs.existsSync(outPath), true);
});

test('Veo animated GIF generation: wire codec, field-21/field-38 decoding, download validation, Gateway HTTP + /mcp, standalone MCP, and CLI --format gif', async (t) => {
  // 1. Wire codec: capability 824 + packed [16, 66] / [17, 66] in field 35.1
  assert.ok(VIDEO_GENERATION_CAPABILITIES.includes(824), 'VIDEO_GENERATION_CAPABILITIES must include 824 (GENERATED_GIF_RENDERING_SUPPORT)');
  const gifReq16 = buildClientGenerate({
    userText: 'Generate an animated GIF: dragon waving',
    videoGeneration: true,
    videoAspectRatio: '16:9',
    videoFormat: 'gif',
  });
  const f35_16 = parse(gifReq16).find((f) => f.number === 35);
  assert.ok(f35_16, 'field 35 companion selection must be present');
  const packed16 = parse(f35_16.payload).find((f) => f.number === 1).payload;
  assert.deepEqual([...packed16], [16, 66]);

  const gifReq9 = buildClientGenerate({
    userText: 'Generate an animated GIF: vertical sparkle',
    videoGeneration: true,
    videoAspectRatio: '9:16',
    videoFormat: 'gif',
  });
  const packed9 = parse(parse(gifReq9).find((f) => f.number === 35).payload).find((f) => f.number === 1).payload;
  assert.deepEqual([...packed9], [17, 66]);

  assert.throws(
    () => buildClientGenerate({ userText: 'bad', videoGeneration: true, videoFormat: 'avi' }),
    /Unsupported video format/,
  );

  // Normalization & strict format validation
  assert.equal(normalizeVideoFormat('GIF'), 'gif');
  assert.equal(normalizeVideoFormat(''), 'mp4');
  assert.throws(() => normalizeVideoFormat('webm'), (err) => err.code === 'UNSUPPORTED_VIDEO_FORMAT');
  const normGif = normalizeVideoGenerationRequest({ prompt: 'Waving dragon', aspect_ratio: '9:16', format: 'gif' });
  assert.equal(normGif.format, 'gif');
  assert.equal(normGif.mimeType, 'image/gif');
  assert.match(normGif.effectivePrompt, /^Generate an animated GIF:/);

  // 2. Decoder: field-21 ImageGenerationBlock (real upstream path) prefers download_url (field 2) over preview (field 1),
  // ignores non-GIF images, and also decodes VideoAvailable.animated_image (field 38 -> 1 -> 1 -> 9 -> 1)
  const gifPreviewUrl = `${VALID_THUMB_GG_URL}=w512`;
  const gifFullUrl = `${VALID_THUMB_GG_URL}=s0`;
  const nonGifImageBlock = m(21, m(1, Buffer.concat([
    m(1, Buffer.from(VALID_THUMB_GGDL_URL)),
    m(8, m(12, Buffer.from('image/png'))),
  ])));
  const gifImageBlock = m(21, m(1, Buffer.concat([
    m(1, Buffer.from(gifPreviewUrl)),
    m(2, Buffer.from(gifFullUrl)),
    m(8, Buffer.concat([m(3, Buffer.from('animated_image.gif')), m(12, Buffer.from('image/gif'))])),
    m(11, m(1, Buffer.from('http://googleusercontent.com/generated_animated_image/5913990973101067724'))),
    m(14, Buffer.concat([v(1, 640), v(2, 360)])),
  ])));
  const turnRespField21 = m(1, m(4, m(1, m(5, Buffer.concat([m(1, nonGifImageBlock), m(1, gifImageBlock)])))));
  const decoded21 = decodeConversationTurnVideosDetailed(turnRespField21);
  assert.equal(decoded21.videos.length, 0);
  assert.equal(decoded21.gifs.length, 1);
  assert.equal(decoded21.gifs[0].url, gifFullUrl);
  assert.equal(decoded21.gifs[0].mimeType, 'image/gif');
  assert.equal(decoded21.gifs[0].filename, 'animated_image.gif');
  assert.equal(decoded21.gifs[0].width, 640);
  assert.equal(decoded21.gifs[0].height, 360);

  const animFallbackBlock = m(38, m(1, m(1, m(9, m(1, Buffer.concat([
    m(3, Buffer.from('loop.gif')),
    m(4, Buffer.from(VALID_THUMB_GGDL_URL)),
    m(12, Buffer.from('image/gif')),
  ]))))));
  const decoded38Anim = decodeGeneratedVideosDetailed(parse(m(1, m(5, m(1, animFallbackBlock)))));
  assert.equal(decoded38Anim.gifs.length, 1);
  assert.equal(decoded38Anim.gifs[0].url, VALID_THUMB_GGDL_URL);
  assert.equal(decoded38Anim.gifs[0].filename, 'loop.gif');

  // 3. Minimal valid 1x1 GIF89a bytes & download validation (rejects bad origin and non-GIF MIME)
  const validGifBytes = Buffer.from(
    'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
    'base64',
  );
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  assert.throws(
    () => validateGeneratedGifUrl('https://evil.example/gg/abcdef1234567890'),
    (err) => err.code === 'UNSAFE_GENERATED_VIDEO_URL' && err.generationCommitted === true,
  );
  const dlGif = await downloadGeneratedGif(gifFullUrl, 'tok', {
    fetchImpl: async () => new Response(validGifBytes, { status: 200, headers: { 'content-type': 'image/gif' } }),
    filename: 'animated_image.gif',
  });
  assert.equal(dlGif.mimeType, 'image/gif');
  assert.equal(dlGif.filename, 'animated_image.gif');
  assert.equal(dlGif.width, 1);
  assert.equal(dlGif.height, 1);
  assert.deepEqual(dlGif.data, validGifBytes);

  // Reject non-GIF image (PNG) when GIF was requested
  await assert.rejects(
    () => downloadGeneratedGif(gifFullUrl, 'tok', {
      fetchImpl: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
    }),
    (err) => err.code === 'UNSUPPORTED_VIDEO_FORMAT' && err.generationCommitted === true,
  );

  // 4. End-to-end orchestrator: pending field-38 -> completed field-21 GIF -> 401 refresh retry (temporaryChat: true)
  let dlCalls = 0;
  let capturedVideoFormat = null;
  let capturedTempChat = null;
  const gifRun = await runNativeVideoGeneration('tok-1', normGif, {
    pollIntervalMs: 0,
    openTurn: (_tok, opts) => {
      capturedVideoFormat = opts.videoFormat;
      capturedTempChat = opts.temporaryChat;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    pollTurn: async () => decoded21,
    refreshAccessToken: async () => 'tok-2',
    downloadThumbnail: async (url, token) => {
      dlCalls++;
      if (dlCalls === 1) {
        throw Object.assign(new Error('401'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
      }
      assert.equal(token, 'tok-2');
      return { data: validGifBytes, mimeType: 'image/gif', width: 640, height: 360 };
    },
  });
  assert.equal(capturedVideoFormat, 'gif');
  assert.equal(capturedTempChat, true);
  assert.equal(dlCalls, 2);
  assert.equal(gifRun.videos[0].format, 'gif');
  assert.equal(gifRun.videos[0].mimeType, 'image/gif');
  assert.equal(gifRun.videos[0].filename, 'animated_image.gif');
  assert.equal(gifRun.videos[0].width, 640);
  assert.equal(gifRun.videos[0].height, 360);

  // 5. Gateway POST /v1/videos/generations + POST /mcp + standalone MCP + CLI --format gif
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-video-gif-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-video-gif-password' });
  const createdKey = store.createKey('gif-key');
  const apiKey = createdKey.key ?? createdKey;
  const accPlus = {
    id: 'acc-plus-gif',
    enabled: true,
    status: 'ready',
    subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' },
  };
  const gw = createGateway({
    store,
    accounts: {
      list: () => [accPlus],
      get: () => accPlus,
      getValidAccessToken: async () => 'tok-gw-gif',
      markSuccess() {},
      markFailure() {},
      close() {},
    },
    openTurn: (_tok, opts) => {
      assert.equal(opts.videoFormat, 'gif');
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    pollVideoTurn: async () => decoded21,
    videoPollIntervalMs: 0,
    downloadGeneratedImage: async () => ({ data: validGifBytes, mimeType: 'image/gif', width: 640, height: 360 }),
    deleteConversation: async () => ({ ok: true }),
  });
  const baseUrl = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const rHttp = await fetch(`${baseUrl}/v1/videos/generations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ prompt: 'Sparkling dragon', aspect_ratio: '16:9', format: 'gif' }),
  });
  assert.equal(rHttp.status, 200);
  const jHttp = await rHttp.json();
  assert.equal(jHttp.data[0].format, 'gif');
  assert.equal(jHttp.data[0].mime_type, 'image/gif');
  assert.equal(jHttp.data[0].filename, 'animated_image.gif');
  assert.deepEqual(Buffer.from(jHttp.data[0].b64_json, 'base64'), validGifBytes);

  const rMcp = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'gemini_generate_video', arguments: { prompt: 'Sparkling dragon', format: 'gif' } },
    }),
  });
  assert.equal(rMcp.status, 200);
  const jMcp = await rMcp.json();
  assert.equal(jMcp.result?.isError, undefined);
  assert.equal(jMcp.result?._meta?.format, 'gif');
  assert.equal(jMcp.result?._meta?.mimeType, 'image/gif');
  assert.equal(jMcp.result?.content?.[1]?.resource?.mimeType, 'image/gif');

  // Standalone MCP & CLI --format gif
  const cliDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-video-gif-')));
  t.after(() => fs.rmSync(cliDir, { recursive: true, force: true }));
  const authManager = {
    getValidCredential: async () => ({ access: 'tok-cli-gif', accountEpoch: 1, subscriptionTier: 'plus', subscriptionRpc: 'GetUserStatus' }),
    status: () => ({ signedIn: true, subscriptionTier: 'plus', subscriptionRpc: 'GetUserStatus' }),
  };
  const handlers = createMcpToolHandlers({
    authManager,
    defaultVideoOutputDir: cliDir,
    videoPollIntervalMs: 0,
    openTurn: (_tok, opts) => {
      assert.equal(opts.videoFormat, 'gif');
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeVideoProcessQueryFrame({ mode: 'pending' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    pollVideoTurn: async () => decoded21,
    downloadGeneratedImage: async () => ({ data: validGifBytes, mimeType: 'image/gif', width: 640, height: 360 }),
    deleteConversation: async () => ({ ok: true }),
  });

  const mcpRes = await handlers.callTool('gemini_generate_video', { prompt: 'Standalone GIF', format: 'gif' });
  assert.equal(mcpRes.isError, undefined);
  assert.equal(mcpRes._meta?.format, 'gif');
  assert.equal(mcpRes._meta?.mimeType, 'image/gif');
  assert.ok(mcpRes._meta?.path?.endsWith('.gif'));
  assert.equal(mcpRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/gif'), true);

  const cliOutPath = path.join(cliDir, 'dragon.gif');
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.end();
  const stdoutChunks = [];
  const stdout = new PassThrough();
  stdout.on('data', (c) => stdoutChunks.push(c));
  const stderr = new PassThrough();
  const code = await runGeminiCli(['video', '--format', 'gif', '-a', '9:16', '-o', cliOutPath, '--json', 'Dragon loop'], {
    stdin,
    stdout,
    stderr,
    cwd: cliDir,
    authManager,
    toolHandlers: handlers,
  });
  assert.equal(code, 0);
  const cliJson = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8'));
  assert.equal(cliJson.format, 'gif');
  assert.equal(cliJson.mimeType, 'image/gif');
  assert.equal(cliJson.path, cliOutPath);
  assert.deepEqual(fs.readFileSync(cliOutPath), validGifBytes);
});
