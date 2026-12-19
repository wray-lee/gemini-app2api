import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { lengthDelimited as m, varintField as v, parse } from '../native-wire/protobuf.mjs';
import {
  buildRequestMetadata,
  buildClientGenerate,
} from '../native-wire/robin-current.mjs';
import { decodeGeneratedMusicDetailed } from '../native-wire/robin-assets.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { normalizeGeminiGenerateMusicArgs } from '../src/gateway/mcp-core.mjs';
import {
  normalizeMusicGenerationRequest,
  validateGeneratedMusicUrl,
  downloadGeneratedMusic,
  runNativeMusicGeneration,
  MAX_HTTP_MCP_INLINE_MUSIC_BYTES,
  MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES,
} from '../src/gateway/native-music-generation.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { createGateway } from '../src/gateway/app.mjs';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import { runGeminiCli } from '../extensions/cli/cli.js';

const VALID_MP3_URL = 'https://contribution.usercontent.google.com/download?c=CgtrackMp3Token&filename=cruising.mp3&opi=123';
const VALID_MP4_URL = 'https://contribution.usercontent.google.com/download?c=CgtrackMp4Token&filename=cruising.mp4&opi=123';
const VALID_COVER_URL = 'https://lh3.googleusercontent.com/gg-dl/AHlF8ZfTUPe-nYz3C04WCbkwQ9jHAg3GHUFttNigGjD975NzzS7OPsEnC';

function makeValidMp3Bytes(extraBytes = 64) {
  // Valid ID3v2.3 header (size 0) + MPEG1 Layer3 128kbps 44.1kHz frame sync (FF FB 90 00)
  const header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat([header, Buffer.alloc(extraBytes, 0x55)]);
}

function makeValidMp4Bytes(extraBytes = 64) {
  // Valid ISO BMFF ftyp box (size 20, major brand 'isom')
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x14,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
  ]);
  return Buffer.concat([ftyp, Buffer.alloc(extraBytes, 0x11)]);
}

function makeTinyPng() {
  // Minimal valid 1x1 PNG
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
}

function s(fieldNumber, text) {
  return m(fieldNumber, Buffer.from(text, 'utf8'));
}

function makeMusicResponseFrame({
  mp3Url = VALID_MP3_URL,
  mp4Url = VALID_MP4_URL,
  coverUrl = VALID_COVER_URL,
  durationSec = 88,
  durationNanos = 533_000_000,
  attribution = 'Used Lyria 3.5 model',
  displayName = 'Lyria 3.5',
  mp3Filename = 'cruising_into_july.mp3',
  mp4Filename = 'cruising_into_july.mp4',
  text = 'Track ready!\n\nhttp://googleusercontent.com/generated_music_content/0',
  includeBlock = true, toolReport = Buffer.alloc(0),
} = {}) {
  const options = [];
  if (mp4Url) {
    options.push(
      m(1, Buffer.concat([
        s(1, mp4Url),
        s(6, 'video/mp4'),
        v(7, 1),
        s(8, mp4Filename),
      ])),
    );
  }
  if (mp3Url) {
    options.push(
      m(1, Buffer.concat([
        s(1, mp3Url),
        s(6, 'audio/mpeg'),
        v(7, 2),
        s(8, mp3Filename),
      ])),
    );
  }
  const trackParts = [];
  if (mp4Url) trackParts.push(s(1, mp4Url));
  if (coverUrl) trackParts.push(s(2, coverUrl));
  trackParts.push(m(3, Buffer.concat([m(1, Buffer.concat([v(1, durationSec), v(2, durationNanos)])), v(2, 1024), v(3, 1024)])));
  if (options.length) trackParts.push(m(8, Buffer.concat(options)));

  const treeNodes = [m(1, m(1, m(1, s(1, text))))];
  if (includeBlock) {
    treeNodes.push(m(1, m(38, m(1, m(1, Buffer.concat(trackParts))))));
  }
  const modelResp = Buffer.concat([
    s(1, 'rc_music_1'),
    m(2, s(1, text)),
    m(5, Buffer.concat(treeNodes)),
  ]);
  const clientResp = Buffer.concat([
    m(1, modelResp), toolReport,
    v(9, 1),
    s(30, attribution),
    v(41, 1),
    v(42, 1),
    s(52, displayName),
  ]);
  return Buffer.concat([v(1, 1), m(1003, m(1, clientResp))]);
}

function makeStreamResponse(bytes, { status = 200, contentType = 'audio/mpeg', contentLength } = {}) {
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

function readPackedVarints(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let val = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      val |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    out.push(val);
  }
  return out;
}

test('native wire codec encodes Lyria music generation capabilities, feature mode 21, music_gen marker, and decodes field 38 tracks', () => {
  const meta = buildRequestMetadata({
    clientType: 21,
    musicGenerationCapabilities: true,
    imageGenerationCapabilities: true,
  });
  const capsField = parse(parse(meta).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(readPackedVarints(capsField.payload), [1, 374, 579, 615, 647]);

  const gen = buildClientGenerate({
    userText: 'Synthwave track',
    disableNativeTools: false,
    temporaryChat: true,
    generateMessageTree: true,
    musicGeneration: true,
  });
  const genFields = parse(gen);
  assert.equal(genFields.find((f) => f.number === 26)?.payload[0], 21);
  const queryFields = parse(genFields.find((f) => f.number === 1).payload);
  const attachedCtx = parse(queryFields.find((f) => f.number === 5).payload);
  const mediaGenCtx = parse(attachedCtx.find((f) => f.number === 5).payload);
  const musicGenMarker = mediaGenCtx.find((f) => f.number === 3);
  assert.ok(musicGenMarker, 'media_gen_context.music_gen (field 3) must be set');
  assert.equal(musicGenMarker.wire, 2);
  assert.equal(musicGenMarker.payload.length, 0);

  const initial = buildConsumerToolInitial({
    userText: 'Lo-fi track',
    allowNativeTools: true,
    nativeToolMode: 'music_generation',
    modeCategory: 1,
    thinkingLevel: 0,
    temporaryChat: true,
  });
  const initFields = parse(parse(initial).find((f) => f.number === 1000).payload);
  // Assert BOTH outer RequestMetadata (field 1) and inner template RequestMetadata (field 13)
  const outerMetaCaps = parse(parse(initFields.find((f) => f.number === 1).payload).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(readPackedVarints(outerMetaCaps.payload), [1, 374, 579, 615, 647]);
  const tmpl = parse(parse(initFields.find((f) => f.number === 1001).payload).find((f) => f.number === 1).payload);
  const innerMetaCaps = parse(parse(tmpl.find((f) => f.number === 13).payload).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(readPackedVarints(innerMetaCaps.payload), [1, 374, 579, 615, 647]);
  const desktopField = tmpl.find((f) => f.number === 51);
  assert.ok(desktopField, 'music_generation advertises DesktopInfo music capabilities on field 51');
  const desktopCaps = parse(parse(desktopField.payload).find((f) => f.number === 3).payload).find((f) => f.number === 7);
  assert.deepEqual(readPackedVarints(desktopCaps.payload), [362, 373]);

  assert.throws(
    () =>
      buildConsumerToolInitial({
        userText: 'With image',
        images: [{ blobId: 'b1', mimeType: 'image/png' }],
        allowNativeTools: true,
        nativeToolMode: 'music_generation',
      }),
    { code: 'NATIVE_MUSIC_GENERATION_MEDIA_UNSUPPORTED' },
  );

  const frame = makeMusicResponseFrame();
  const respBytes = parse(parse(frame).find((f) => f.number === 1003).payload).find((f) => f.number === 1).payload;
  const decoded = decodeGeneratedMusicDetailed(parse(respBytes));
  assert.equal(decoded.malformed, false);
  assert.equal(decoded.hasGeneratedTrackEvidence, true);
  assert.equal(decoded.tracks.length, 1);
  assert.equal(decoded.tracks[0].audioUrl, VALID_MP3_URL);
  assert.equal(decoded.tracks[0].audioMimeType, 'audio/mpeg');
  assert.equal(decoded.tracks[0].audioFilename, 'cruising_into_july.mp3');
  assert.equal(decoded.tracks[0].videoUrl, VALID_MP4_URL);
  assert.equal(decoded.tracks[0].videoMimeType, 'video/mp4');
  assert.equal(decoded.tracks[0].coverUrl, VALID_COVER_URL);
  assert.equal(decoded.tracks[0].coverWidth, 1024);
  assert.equal(decoded.tracks[0].coverHeight, 1024);
  assert.equal(decoded.tracks[0].durationMs, 88533);

  // Exact MIME match wins over earlier incompatible MIME (e.g. audio/wav before audio/mpeg)
  const wavThenMp3Opts = Buffer.concat([
    m(1, Buffer.concat([s(1, 'https://contribution.usercontent.google.com/download?c=wav'), s(6, 'audio/wav'), v(7, 2)])),
    m(1, Buffer.concat([s(1, VALID_MP3_URL), s(6, 'audio/mpeg'), v(7, 2), s(8, 'exact.mp3')])),
  ]);
  const wavFirstResp = m(1, m(5, m(1, m(38, m(1, m(1, m(8, wavThenMp3Opts)))))));
  const wavDecoded = decodeGeneratedMusicDetailed(parse(wavFirstResp));
  assert.equal(wavDecoded.tracks.length, 1);
  assert.equal(wavDecoded.tracks[0].audioUrl, VALID_MP3_URL);
  assert.equal(wavDecoded.tracks[0].audioMimeType, 'audio/mpeg');
  assert.equal(wavDecoded.tracks[0].audioFilename, 'exact.mp3');

  // Track with cover + metadata + corrupted field 8 sets hasGeneratedTrackEvidence = true & malformed = true
  const corruptOptsTrack = m(1, m(5, m(1, m(38, m(1, m(1, Buffer.concat([
    s(2, VALID_COVER_URL),
    m(3, Buffer.concat([m(1, Buffer.concat([v(1, 45), v(2, 0)])), v(2, 1024), v(3, 1024)])),
    m(8, Buffer.from([0xff, 0xff, 0xff])),
  ])))))));
  const corruptOptsDecoded = decodeGeneratedMusicDetailed(parse(corruptOptsTrack));
  assert.equal(corruptOptsDecoded.malformed, true);
  assert.equal(corruptOptsDecoded.hasGeneratedTrackEvidence, true);
  assert.equal(corruptOptsDecoded.tracks.length, 0);

  // Malformed nested field 38 payload & wrong wire type set malformed = true without false track evidence
  const badResp = m(1, m(5, m(1, m(38, Buffer.from([0xff, 0xff, 0xff])))));
  const badDecoded = decodeGeneratedMusicDetailed(parse(badResp));
  assert.equal(badDecoded.malformed, true);
  assert.equal(badDecoded.hasGeneratedTrackEvidence, false);
  assert.equal(badDecoded.tracks.length, 0);

  const wrongWireResp = m(1, m(5, m(1, v(38, 1))));
  const wrongWireDecoded = decodeGeneratedMusicDetailed(parse(wrongWireResp));
  assert.equal(wrongWireDecoded.malformed, true);
  assert.equal(wrongWireDecoded.hasGeneratedTrackEvidence, false);
});

test('Lyria uses temporary Auto, and foreign reports prevent asset delivery and retries', async () => {
  const req = normalizeMusicGenerationRequest({ prompt:'test' });
  let downloads = 0;
  const run = id => runNativeMusicGeneration('test',req,{
    openTurn: (_,opts) => {
      assert.equal(opts.temporaryChat,true);assert.equal(opts.smartModelSelection,true);
      assert.equal(opts.modeCategory,null);assert.equal(opts.thinkingLevel,null);
      return {cancel(){},events:(async function*(){
        yield {type:'frame',bytes:makeMusicResponseFrame({toolReport:m(8,m(2,s(1,id)))})};
        yield {type:'end',httpStatus:200,grpcStatus:0};
      })()};
    },
    downloadMusic:async()=>{downloads++;return {data:makeValidMp3Bytes(),format:'mp3',mimeType:'audio/mpeg'};},
  });
  await run('music_gen');await assert.rejects(run('gmail'),{code:'UNSUPPORTED_NATIVE_TOOL_REPORT',generationCommitted:true});
  assert.equal(downloads,1);
});

test('music request normalization, origin allowlist, and container validation fail closed', async () => {
  const norm = normalizeMusicGenerationRequest({ prompt: '  Chill jazz piano  ', format: 'MP4', include_cover: true });
  assert.equal(norm.prompt, 'Chill jazz piano');
  assert.equal(norm.model, 'lyria');
  assert.equal(norm.format, 'mp4');
  assert.equal(norm.mimeType, 'video/mp4');
  assert.equal(norm.includeCover, true);

  assert.throws(() => normalizeMusicGenerationRequest({ prompt: '' }), { code: 'INVALID_PROMPT' });
  assert.throws(() => normalizeMusicGenerationRequest({ prompt: 'ok', format: 'wav' }), { code: 'UNSUPPORTED_MUSIC_FORMAT' });
  assert.throws(() => normalizeMusicGenerationRequest({ prompt: 'ok', model: 'gemini-auto' }), { code: 'UNSUPPORTED_MODEL' });
  assert.throws(() => normalizeMusicGenerationRequest({ prompt: 'ok', bogus: 1 }), { code: 'UNSUPPORTED_PARAMETER' });
  assert.throws(() => normalizeMusicGenerationRequest({ prompt: 'a'.repeat(100) }, { maxPromptBytes: 50 }), { code: 'PROMPT_TOO_LARGE' });

  assert.equal(validateGeneratedMusicUrl(VALID_MP3_URL), VALID_MP3_URL);
  for (const badUrl of [
    'http://contribution.usercontent.google.com/download?c=abc',
    'https://evil.example.com/download?c=abc',
    'https://contribution.usercontent.google.com:8443/download?c=abc',
    'https://user:pass@contribution.usercontent.google.com/download?c=abc',
    'https://contribution.usercontent.google.com/other?c=abc',
    'https://contribution.usercontent.google.com/download?filename=a.mp3',
    'https://contribution.usercontent.google.com/download?c=abc#frag',
  ]) {
    assert.throws(() => validateGeneratedMusicUrl(badUrl), { code: 'UNSAFE_GENERATED_MUSIC_URL', generationCommitted: true });
  }

  // Valid MP3 download succeeds with redirect: 'error'
  let seenInit = null;
  const mp3 = makeValidMp3Bytes();
  const dl = await downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', {
    format: 'mp3',
    fetchImpl: async (_url, init) => {
      seenInit = init;
      return makeStreamResponse(mp3, { contentType: 'audio/mpeg', contentLength: mp3.length });
    },
  });
  assert.equal(seenInit.redirect, 'error');
  assert.equal(dl.mimeType, 'audio/mpeg');
  assert.equal(dl.data.equals(mp3), true);

  // Corrupted non-MP3 bytes are rejected with generationCommitted: true
  await assert.rejects(
    () =>
      downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', {
        format: 'mp3',
        fetchImpl: async () => makeStreamResponse(Buffer.from('not-an-mp3-file'), { contentType: 'audio/mpeg' }),
      }),
    { code: 'GENERATED_MUSIC_INVALID_BYTES', generationCommitted: true },
  );

  // Size cap enforced
  await assert.rejects(
    () =>
      downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', {
        format: 'mp3',
        maxBytes: 16,
        fetchImpl: async () => makeStreamResponse(mp3, { contentType: 'audio/mpeg' }),
      }),
    { code: 'GENERATED_MUSIC_TOO_LARGE', generationCommitted: true },
  );

  // Raw Node network error with `.code` (e.g. ECONNRESET) is wrapped with status 502 & generationCommitted: true
  await assert.rejects(
    () =>
      downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', {
        format: 'mp3',
        fetchImpl: async () => {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        },
      }),
    (err) => err.code === 'GENERATED_MUSIC_DOWNLOAD_FAILED' && err.status === 502 && err.generationCommitted === true,
  );

  // MCP argument normalization delegates cleanly without duplicated allowlists or silent coercions
  assert.throws(() => normalizeGeminiGenerateMusicArgs({ prompt: 'abc', model: 'lyria' }), { code: 'INVALID_ARGUMENTS' });
  assert.throws(() => normalizeGeminiGenerateMusicArgs({ prompt: 'abc', model: 1 }, { allowModel: true }), { code: 'UNSUPPORTED_MODEL' });
  assert.throws(() => normalizeGeminiGenerateMusicArgs({ prompt: 'abc', include_cover: 'yes', cover_output_path: '/tmp/c.jpg' }, { allowOutputPath: true }), { code: 'INVALID_REQUEST' });
  assert.throws(() => normalizeGeminiGenerateMusicArgs({ prompt: 'abc', include_cover: false, cover_output_path: '/tmp/c.jpg' }, { allowOutputPath: true }), { code: 'INVALID_ARGUMENTS' });
  const mcpNormCover = normalizeGeminiGenerateMusicArgs({ prompt: 'abc', cover_output_path: '/tmp/c.jpg' }, { allowOutputPath: true });
  assert.equal(mcpNormCover.includeCover, true);
  assert.equal(mcpNormCover.coverOutputPath, '/tmp/c.jpg');
});

test('runNativeMusicGeneration marks generationCommitted and refreshes OAuth once for download without replaying generation', async () => {
  let openCalls = 0;
  let dlCalls = 0;
  let refreshCalls = 0;
  const mp3 = makeValidMp3Bytes();
  const norm = normalizeMusicGenerationRequest({ prompt: 'Ambient synth', include_cover: true });

  const result = await runNativeMusicGeneration('tok-initial', norm, {
    openTurn: () => {
      openCalls++;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeMusicResponseFrame() };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadMusic: async (_url, token) => {
      dlCalls++;
      if (token === 'tok-initial') {
        throw Object.assign(new Error('expired'), { code: 'GENERATED_MUSIC_DOWNLOAD_AUTH', generationCommitted: true });
      }
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadCover: async () => {
      throw new Error('cover transient error');
    },
    refreshAccessToken: async () => {
      refreshCalls++;
      return 'tok-refreshed';
    },
  });

  assert.equal(openCalls, 1, 'generation must never replay on download auth failure');
  assert.equal(refreshCalls, 1);
  assert.equal(dlCalls, 2);
  assert.equal(result.tracks[0].data.equals(mp3), true);
  assert.equal(result.tracks[0].cover, undefined, 'supplemental cover failure must not drop committed music track');
  assert.equal(result.attribution, 'Used Lyria 3.5 model');

  // Stream error AFTER track frame arrived sets generationCommitted = true
  await assert.rejects(
    () =>
      runNativeMusicGeneration('tok-1', norm, {
        openTurn: () => ({
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: makeMusicResponseFrame() };
            yield { type: 'end', httpStatus: 503, grpcStatus: 14 };
          })(),
        }),
      }),
    (err) => err.code === 'NATIVE_UPSTREAM_UNAVAILABLE' && err.generationCommitted === true,
  );
});

test('Gateway POST /v1/music/generations, POST /mcp gemini_generate_music, and committed X-Should-Retry: false', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-music-test-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-musicgen-password',
  });
  store.updateSettings({ maxPromptBytes: 256 });
  const createdKey = store.createKey('music-key');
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

  const mp3 = makeValidMp3Bytes();
  const mp4 = makeValidMp4Bytes();
  const png = makeTinyPng();
  let openCount = 0;
  let forceDownloadFail = false;
  let forceHugeMp3 = false;

  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: (_token, opts) => {
      openCount++;
      assert.equal(opts.nativeToolMode, 'music_generation');
      assert.equal(opts.temporaryChat, true);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeMusicResponseFrame() };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadGeneratedMusic: async (_url, _tok, { format }) => {
      if (forceDownloadFail) {
        throw Object.assign(new Error('download boom'), { code: 'GENERATED_MUSIC_DOWNLOAD_FAILED', status: 502, generationCommitted: true });
      }
      if (forceHugeMp3) {
        return { data: Buffer.alloc(MAX_HTTP_MCP_INLINE_MUSIC_BYTES + 16), format: 'mp3', mimeType: 'audio/mpeg' };
      }
      return format === 'mp4'
        ? { data: mp4, format: 'mp4', mimeType: 'video/mp4' }
        : { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadGeneratedImage: async () => ({ data: png, mimeType: 'image/png', width: 1, height: 1 }),
  });

  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  // 0. Prompt size limit enforced on raw HTTP endpoint
  const rTooBig = await fetch(`${base}/v1/music/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'a'.repeat(300) }),
  });
  assert.equal(rTooBig.status, 413);
  assert.equal(rTooBig.headers.get('x-should-retry'), 'false');

  // 1. POST /v1/music/generations (MP3 + cover)
  const r1 = await fetch(`${base}/v1/music/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Synthwave sunset', format: 'mp3', include_cover: true }),
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.model, 'lyria');
  assert.equal(j1.attribution, 'Used Lyria 3.5 model');
  assert.equal(j1.data[0].format, 'mp3');
  assert.equal(j1.data[0].mime_type, 'audio/mpeg');
  assert.equal(j1.data[0].filename, 'cruising_into_july.mp3');
  assert.equal(j1.data[0].duration_ms, 88533);
  assert.equal(Buffer.from(j1.data[0].b64_json, 'base64').equals(mp3), true);
  assert.equal(Buffer.from(j1.data[0].cover_b64_json, 'base64').equals(png), true);

  // 2. Post-generation download failure stops failover (only 1 account tried) and emits X-Should-Retry: false
  openCount = 0;
  forceDownloadFail = true;
  const rFail = await fetch(`${base}/v1/music/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'No double burn' }),
  });
  forceDownloadFail = false;
  assert.equal(rFail.status, 502);
  assert.equal(rFail.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1, 'committed download failure must not fail over to acc-2');

  // 3. Gateway POST /mcp rejects output_path and returns inline audio + cover for MP3, resource blob for MP4
  const mcpCall = async (id, args) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'gemini_generate_music', arguments: args } }),
    });
    return await res.json();
  };

  const mcpBadPath = await mcpCall(1, { prompt: 'x', output_path: '/tmp/nope.mp3' });
  assert.equal(mcpBadPath.result.isError, true);
  assert.match(mcpBadPath.result.content[0].text, /OUTPUT_PATH_DISABLED|stdio MCP/i);

  const mcpMp3 = await mcpCall(2, { prompt: 'Lo-fi', include_cover: true });
  assert.notEqual(mcpMp3.result.isError, true);
  assert.equal(mcpMp3.result.content[1].type, 'audio');
  assert.equal(mcpMp3.result.content[1].mimeType, 'audio/mpeg');
  assert.equal(mcpMp3.result.content[2].type, 'image');
  assert.equal(mcpMp3.result._meta.durationMs, 88533);

  const mcpMp4 = await mcpCall(3, { prompt: 'Lo-fi video', format: 'mp4' });
  assert.notEqual(mcpMp4.result.isError, true);
  assert.equal(mcpMp4.result.content[1].type, 'resource');
  assert.equal(mcpMp4.result.content[1].resource.mimeType, 'video/mp4');

  forceHugeMp3 = true;
  const mcpHugeRaw = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gemini_generate_music', arguments: { prompt: 'Too big' } } }),
  });
  forceHugeMp3 = false;
  assert.equal(mcpHugeRaw.status, 200);
  assert.equal(mcpHugeRaw.headers.get('x-should-retry'), 'false', 'HTTP /mcp committed error preserves X-Should-Retry: false');
  const mcpHuge = await mcpHugeRaw.json();
  assert.equal(mcpHuge.result.isError, true);
  assert.equal(mcpHuge.result._meta?.retryable, false);
  assert.equal(mcpHuge.result._meta?.generationCommitted, true);
  assert.match(mcpHuge.result.content[0].text, /inline delivery limit|exceeds/i);
  assert.ok(MAX_HTTP_MCP_INLINE_MUSIC_BYTES < MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES);
});

test('Review P1/P2 regressions: malformed field 38 evidence blocks failover, timeout preserves X-Should-Retry: false, cover timeout keeps music, and cover save failure warns without dropping track', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-music-reg-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-musicgen-reg-password',
  });
  store.updateSettings({ timeoutMs: 1_000 });
  const createdKey = store.createKey('reg-key');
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

  const mp3 = makeValidMp3Bytes();
  let mode = 'corrupt_opts_grpc14';
  let openCount = 0;

  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: (_token, opts) => {
      openCount++;
      if (mode === 'corrupt_opts_grpc14') {
        const corruptTrack = Buffer.concat([
          s(2, VALID_COVER_URL),
          m(3, Buffer.concat([m(1, Buffer.concat([v(1, 60), v(2, 0)])), v(2, 1024), v(3, 1024)])),
          m(8, Buffer.from([0xff, 0xff, 0xff])),
        ]);
        const corruptFrame = Buffer.concat([
          v(1, 1),
          m(1003, m(1, m(1, m(5, m(1, m(38, m(1, m(1, corruptTrack)))))))),
        ]);
        return {
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: corruptFrame };
            yield { type: 'end', httpStatus: 503, grpcStatus: 14 };
          })(),
        };
      }
      if (mode === 'phase1_timeout_after_track') {
        return {
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: makeMusicResponseFrame() };
            await new Promise((resolve) => {
              opts.signal?.addEventListener('abort', resolve, { once: true });
            });
            throw Object.assign(new Error('aborted'), { code: 'REQUEST_CANCELLED' });
          })(),
        };
      }
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeMusicResponseFrame() };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadGeneratedMusic: async () => {
      if (mode === 'phase2_econnreset') {
        throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      }
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadGeneratedImage: async (_url, _tok, { signal }) => {
      if (mode === 'cover_hangs') {
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('cover aborted')), { once: true });
        });
      }
      return { data: makeTinyPng(), mimeType: 'image/png', width: 1, height: 1 };
    },
  });

  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  // 1. P1-1: Field 38 with cover+metadata+corrupt field 8 + gRPC 14 must NOT failover to acc-2 and must emit X-Should-Retry: false
  openCount = 0;
  mode = 'corrupt_opts_grpc14';
  const r1 = await fetch(`${base}/v1/music/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'No replay on partial field 38' }),
  });
  assert.equal(r1.status, 503);
  assert.equal(r1.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  // 2. P1-2a: Gateway timeout after track received must preserve X-Should-Retry: false
  openCount = 0;
  mode = 'phase1_timeout_after_track';
  const r2 = await fetch(`${base}/v1/music/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Timeout after commit' }),
  });
  assert.equal(r2.status, 504);
  assert.equal(r2.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  // 3. P1-2b: Optional cover hanging must NOT discard downloaded music track (returns 200 without cover)
  store.updateSettings({ timeoutMs: 2_000 });
  openCount = 0;
  mode = 'cover_hangs';
  const r3 = await fetch(`${base}/v1/music/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Keep track if cover hangs', include_cover: true }),
  });
  assert.equal(r3.status, 200);
  const j3 = await r3.json();
  assert.equal(Buffer.from(j3.data[0].b64_json, 'base64').equals(mp3), true);
  assert.equal(j3.data[0].cover_b64_json, undefined);

  // 4. P1-3: Raw ECONNRESET from downloader still marks committed and emits X-Should-Retry: false
  openCount = 0;
  mode = 'phase2_econnreset';
  const r4 = await fetch(`${base}/v1/music/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'Raw ECONNRESET in phase 2' }),
  });
  assert.equal(r4.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  // 5. P2-3: Standalone MCP & CLI keep primary music track and emit warning if optional cover save fails after preflight
  const coverConflictDir = path.join(dir, 'cover-dir');
  fs.mkdirSync(coverConflictDir);
  const coverRacePath = path.join(coverConflictDir, 'cover.png');
  const authManager = {
    getValidCredential: async () => ({
      access: 'tok-local',
      subscriptionTier: 'plus',
      subscriptionRpc: 'GetUserStatus',
      accountEpoch: 1,
    }),
    status: () => ({ signedIn: true, subscriptionTier: 'plus', accountEpoch: 1 }),
  };
  const raceHandlers = createMcpToolHandlers({
    authManager,
    defaultMusicOutputDir: path.join(dir, 'default-race'),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeMusicResponseFrame() };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
    downloadGeneratedMusic: async () => {
      // Simulate another process creating the cover path AFTER preflight succeeded
      fs.writeFileSync(coverRacePath, 'preexisting');
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadGeneratedImage: async () => ({ data: makeTinyPng(), mimeType: 'image/png', width: 1, height: 1 }),
  });
  const mcpTrackOut = path.join(dir, 'mcp-kept.mp3');
  const mcpRaceRes = await raceHandlers.callTool('gemini_generate_music', {
    prompt: 'Keep my song',
    output_path: mcpTrackOut,
    cover_output_path: coverRacePath,
  });
  assert.notEqual(mcpRaceRes.isError, true);
  assert.equal(fs.readFileSync(mcpTrackOut).equals(mp3), true);
  assert.equal(mcpRaceRes._meta.path, mcpTrackOut);
  assert.match(mcpRaceRes._meta.coverWarning, /Failed to save optional cover art/i);
  fs.rmSync(coverRacePath, { force: true });

  const cliTrackOut = path.join(dir, 'cli-kept.mp3');
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outChunks = [];
  const errChunks = [];
  stdout.on('data', (c) => outChunks.push(Buffer.from(c)));
  stderr.on('data', (c) => errChunks.push(Buffer.from(c)));
  const ttyIn = new PassThrough();
  ttyIn.isTTY = true;
  const cliCode = await runGeminiCli(
    ['music', 'Keep CLI song', '-o', cliTrackOut, '--cover', coverRacePath, '--json'],
    { cwd: dir, authManager, toolHandlers: raceHandlers, stdout, stderr, stdin: ttyIn },
  );
  assert.equal(cliCode, 0);
  const cliJson = JSON.parse(Buffer.concat(outChunks).toString('utf8'));
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.path, cliTrackOut);
  assert.match(cliJson.coverWarning, /Failed to save optional cover art/i);
  assert.equal(fs.readFileSync(cliTrackOut).equals(mp3), true);
  assert.match(Buffer.concat(errChunks).toString('utf8'), /Warning: Failed to save optional cover art/i);
});

test('standalone MCP gemini_generate_music and gemini-app music CLI save create-only files, cover art, raw stdout, and honor music feature toggle', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cli-music-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mp3 = makeValidMp3Bytes();
  const mp4 = makeValidMp4Bytes();
  const png = makeTinyPng();

  const authManager = {
    getValidCredential: async () => ({
      access: 'tok-local',
      subscriptionTier: 'plus',
      subscriptionRpc: 'GetUserStatus',
      accountEpoch: 1,
    }),
    status: () => ({ signedIn: true, subscriptionTier: 'plus', accountEpoch: 1 }),
  };
  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath: path.join(dir, 'settings.json'),
    profile: 'antigravity',
  });
  const handlers = createMcpToolHandlers({
    authManager,
    featureSettings: settingsStore,
    defaultMusicOutputDir: path.join(dir, 'default-music'),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeMusicResponseFrame() };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
    downloadGeneratedMusic: async (_url, _tok, { format }) =>
      format === 'mp4'
        ? { data: mp4, format: 'mp4', mimeType: 'video/mp4' }
        : { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' },
    downloadGeneratedImage: async () => ({ data: png, mimeType: 'image/png', width: 1, height: 1 }),
  });

  // 1. Standalone MCP saves track + cover art via create-only output_path & cover_output_path
  const trackOut = path.join(dir, 'song.mp3');
  const coverOut = path.join(dir, 'cover.png');
  const mcpRes = await handlers.callTool('gemini_generate_music', {
    prompt: 'Acoustic guitar melody',
    output_path: trackOut,
    cover_output_path: coverOut,
  });
  assert.notEqual(mcpRes.isError, true);
  assert.equal(fs.readFileSync(trackOut).equals(mp3), true);
  assert.equal(fs.readFileSync(coverOut).equals(png), true);
  assert.equal(mcpRes._meta.path, trackOut);
  assert.equal(mcpRes._meta.coverPath, coverOut);

  // Refuses overwriting existing output_path before upstream call
  const existRes = await handlers.callTool('gemini_generate_music', {
    prompt: 'Overwrite attempt',
    output_path: trackOut,
  });
  assert.equal(existRes.isError, true);
  assert.match(existRes.content[0].text, /Refusing to overwrite/i);

  // Identical output_path and cover_output_path rejected
  const samePath = path.join(dir, 'same.mp3');
  const sameRes = await handlers.callTool('gemini_generate_music', {
    prompt: 'Same path',
    output_path: samePath,
    cover_output_path: samePath,
  });
  assert.equal(sameRes.isError, true);
  assert.match(sameRes.content[0].text, /distinct paths/i);

  // Feature toggle disables gemini_generate_music and hides it from tools/list
  settingsStore.setFeature('music', false);
  assert.equal(handlers.getTools().some((x) => x.name === 'gemini_generate_music'), false);
  const disRes = await handlers.callTool('gemini_generate_music', { prompt: 'Blocked' });
  assert.equal(disRes.isError, true);
  assert.match(disRes.content[0].text, /\[FEATURE_DISABLED\]/);
  settingsStore.setFeature('music', true);

  // 2. CLI `gemini-app music` (--format mp4, --cover, --json, -o - raw stdout, and usage guards)
  const makeTtyStdin = () => {
    const s = new PassThrough();
    s.isTTY = true;
    return s;
  };
  const makeCap = () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outChunks = [];
    const errChunks = [];
    stdout.on('data', (c) => outChunks.push(Buffer.from(c)));
    stderr.on('data', (c) => errChunks.push(Buffer.from(c)));
    return {
      stdout,
      stderr,
      get outBuf() { return Buffer.concat(outChunks); },
      get out() { return Buffer.concat(outChunks).toString('utf8'); },
      get err() { return Buffer.concat(errChunks).toString('utf8'); },
    };
  };

  // Default cwd filename uses `.mp3` extension
  const cDefault = makeCap();
  const codeDefault = await runGeminiCli(
    ['music', 'Default filename check'],
    { cwd: dir, authManager, toolHandlers: handlers, stdout: cDefault.stdout, stderr: cDefault.stderr, stdin: makeTtyStdin() },
  );
  assert.equal(codeDefault, 0, cDefault.err);
  const defaultOutPath = cDefault.out.trim();
  assert.match(defaultOutPath, /\.mp3$/);
  assert.equal(fs.readFileSync(defaultOutPath).equals(mp3), true);

  const cliMp4 = path.join(dir, 'cli-track.mp4');
  const cliCover = path.join(dir, 'cli-cover.png');
  const c1 = makeCap();
  const code1 = await runGeminiCli(
    ['music', 'Retro synth', '--format', 'mp4', '-o', cliMp4, '--cover', cliCover, '--json'],
    { cwd: dir, authManager, toolHandlers: handlers, stdout: c1.stdout, stderr: c1.stderr, stdin: makeTtyStdin() },
  );
  assert.equal(code1, 0, c1.err);
  const parsedJson = JSON.parse(c1.out);
  assert.equal(parsedJson.ok, true);
  assert.equal(parsedJson.path, cliMp4);
  assert.equal(parsedJson.coverPath, cliCover);
  assert.equal(parsedJson.format, 'mp4');
  assert.equal(fs.readFileSync(cliMp4).equals(mp4), true);
  assert.equal(fs.readFileSync(cliCover).equals(png), true);

  // Raw stdout via `-o -`
  const cRaw = makeCap();
  const codeRaw = await runGeminiCli(
    ['music', 'Pipe me', '-o', '-'],
    { cwd: dir, authManager, toolHandlers: handlers, stdout: cRaw.stdout, stderr: cRaw.stderr, stdin: makeTtyStdin() },
  );
  assert.equal(codeRaw, 0, cRaw.err);
  assert.equal(cRaw.outBuf.equals(mp3), true);

  // Piped stdin prompt
  const cPipe = makeCap();
  const stdinPipe = new PassThrough();
  stdinPipe.end('Ambient rain lo-fi beat');
  const cliPipeOut = path.join(dir, 'pipe-track.mp3');
  assert.equal(
    await runGeminiCli(['music', '-o', cliPipeOut], { cwd: dir, authManager, toolHandlers: handlers, stdout: cPipe.stdout, stderr: cPipe.stderr, stdin: stdinPipe }),
    0,
    cPipe.err,
  );
  assert.equal(fs.readFileSync(cliPipeOut).equals(mp3), true);

  // Usage guards: `-o - --json`, TTY `-o -`, identical `-o` and `--cover`, unsupported `--format`
  const cBad1 = makeCap();
  assert.equal(
    await runGeminiCli(['music', 'x', '-o', '-', '--json'], { cwd: dir, authManager, toolHandlers: handlers, stdout: cBad1.stdout, stderr: cBad1.stderr, stdin: makeTtyStdin() }),
    2,
  );
  const cBadTty = makeCap();
  cBadTty.stdout.isTTY = true;
  assert.equal(
    await runGeminiCli(['music', 'x', '-o', '-'], { cwd: dir, authManager, toolHandlers: handlers, stdout: cBadTty.stdout, stderr: cBadTty.stderr, stdin: makeTtyStdin() }),
    2,
  );
  const cBadSame = makeCap();
  const sameCliOut = path.join(dir, 'dup-cli.mp3');
  assert.equal(
    await runGeminiCli(['music', 'x', '-o', sameCliOut, '--cover', sameCliOut], { cwd: dir, authManager, toolHandlers: handlers, stdout: cBadSame.stdout, stderr: cBadSame.stderr, stdin: makeTtyStdin() }),
    2,
  );
  const cBad2 = makeCap();
  assert.equal(
    await runGeminiCli(['music', 'x', '--format', 'flac'], { cwd: dir, authManager, toolHandlers: handlers, stdout: cBad2.stdout, stderr: cBad2.stderr, stdin: makeTtyStdin() }),
    2,
  );
});

test('Music media turn completion: post_complete grace recovers track when Robin stream never sends END', async () => {
  const mp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64]);
  const req = normalizeMusicGenerationRequest({ prompt: 'Chill synthwave', format: 'mp3' });
  let cancelled = false;
  let downloads = 0;

  const out = await runNativeMusicGeneration('tok-music-grace', req, {
    postCompleteGraceMs: 30,
    postAssetIdleMs: 500,
    timeoutMs: 5000,
    openTurn: () => {
      let sent = false;
      let waiting = null;
      return {
        events: {
          [Symbol.asyncIterator]() { return this; },
          next() {
            if (!sent) {
              sent = true;
              return Promise.resolve({ value: { type: 'frame', bytes: makeMusicResponseFrame() }, done: false });
            }
            return new Promise((resolve) => { waiting = resolve; });
          },
        },
        cancel() {
          cancelled = true;
          waiting?.({ done: true });
        },
      };
    },
    downloadMusic: async () => {
      downloads++;
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
  });

  assert.equal(out.tracks.length, 1);
  assert.equal(downloads, 1);
  assert.equal(cancelled, true);

  // P2-01: MP4-only frame does NOT trigger early asset_idle when caller requested mp3; waits for delayed mp3 frame
  let mp3Downloads = 0;
  const outMp3 = await runNativeMusicGeneration('tok-music-mp3', req, {
    postCompleteGraceMs: 25,
    postAssetIdleMs: 30,
    timeoutMs: 5000,
    openTurn: () => {
      let step = 0;
      let waiting = null;
      return {
        events: {
          [Symbol.asyncIterator]() { return this; },
          next() {
            if (step === 0) {
              step = 1;
              return Promise.resolve({
                value: { type: 'frame', bytes: makeMusicResponseFrame({ mp3Url: null, text: '' }) },
                done: false,
              });
            }
            if (step === 1) {
              step = 2;
              return new Promise((resolve) => {
                setTimeout(() => {
                  resolve({ value: { type: 'frame', bytes: makeMusicResponseFrame({ mp3Url: VALID_MP3_URL }) }, done: false });
                }, 60);
              });
            }
            return new Promise((resolve) => { waiting = resolve; });
          },
        },
        cancel() {
          waiting?.({ done: true });
        },
      };
    },
    downloadMusic: async () => {
      mp3Downloads++;
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
  });
  assert.equal(outMp3.tracks.length, 1);
  assert.equal(mp3Downloads, 1);
});

test('Gateway POST /v1/music/generations routes lowest-sufficient-tier first (Free -> Plus -> Pro)', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-music-tier-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-music-tier-password' });
  const createdKey = store.createKey('music-tier-key');
  const apiKey = createdKey.key ?? createdKey;
  const accountList = [
    {
      id: 'acc-pro',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, tier: 'pro' },
    },
    {
      id: 'acc-plus',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' },
    },
    {
      id: 'acc-free',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 1, tier: 'free' },
    },
  ];
  const accounts = {
    list: () => accountList,
    get: (id) => accountList.find((a) => a.id === id) || accountList[0],
    getValidAccessToken: async (id) => `tok-${id}`,
    recordProviderSuccess: () => {},
    close: () => {},
  };
  const mp3 = makeValidMp3Bytes();
  const openedTokens = [];
  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: (tok) => {
      openedTokens.push(tok);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeMusicResponseFrame() };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
    downloadGeneratedMusic: async () => ({ data: mp3, mimeType: 'audio/mpeg', filename: 'track.mp3' }),
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const postMusic = async (prompt) => {
    const res = await fetch(`${base}/v1/music/generations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, model: 'lyria', format: 'mp3' }),
    });
    assert.equal(res.status, 200);
    return await res.json();
  };

  await postMusic('Track 1 on Free');
  assert.equal(openedTokens.at(-1), 'tok-acc-free', 'Lyria must prefer Free before Plus/Pro');

  accountList[2].enabled = false; // disable Free
  await postMusic('Track 2 spills to Plus');
  assert.equal(openedTokens.at(-1), 'tok-acc-plus', 'Lyria must spill to Plus before Pro');

  accountList[1].enabled = false; // disable Plus
  await postMusic('Track 3 spills to Pro');
  assert.equal(openedTokens.at(-1), 'tok-acc-pro', 'Lyria must spill to Pro when Free & Plus are unavailable');
});
