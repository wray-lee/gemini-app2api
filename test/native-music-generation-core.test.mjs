import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, varintField as v, parse } from '../native-wire/protobuf.mjs';
import { buildRequestMetadata, buildClientGenerate } from '../native-wire/robin-current.mjs';
import { decodeGeneratedMusicDetailed } from '../native-wire/robin-assets.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { normalizeGeminiGenerateMusicArgs } from '../src/gateway/mcp-core.mjs';
import {
  normalizeMusicGenerationRequest,
  validateGeneratedMusicUrl,
  downloadGeneratedMusic,
  runNativeMusicGeneration,
} from '../src/gateway/native-music-generation.mjs';
import {
  VALID_MP3_URL,
  VALID_MP4_URL,
  VALID_COVER_URL,
  makeValidMp3Bytes,
  s,
  readPackedVarints,
  makeFakeTurn,
  makeControllableTurn,
  makeStreamResponse,
  makeMusicResponseFrame,
} from './helpers/native-media-helpers.mjs';

test('native wire codec encodes Lyria music generation capabilities, feature mode 21, music_gen marker, and decodes field 38 tracks', () => {
  const meta = buildRequestMetadata({ clientType: 21, musicGenerationCapabilities: true, imageGenerationCapabilities: true });
  const capsField = parse(parse(meta).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(readPackedVarints(capsField.payload), [1, 374, 579, 615, 647]);

  const genFields = parse(buildClientGenerate({
    userText: 'Synthwave track',
    disableNativeTools: false,
    temporaryChat: true,
    generateMessageTree: true,
    musicGeneration: true,
  }));
  assert.equal(genFields.find((f) => f.number === 26)?.payload[0], 21);
  const mediaGenCtx = parse(parse(parse(genFields.find((f) => f.number === 1).payload).find((f) => f.number === 5).payload).find((f) => f.number === 5).payload);
  const musicGenMarker = mediaGenCtx.find((f) => f.number === 3);
  assert.ok(musicGenMarker);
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
  const outerMetaCaps = parse(parse(initFields.find((f) => f.number === 1).payload).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(readPackedVarints(outerMetaCaps.payload), [1, 374, 579, 615, 647]);
  const tmpl = parse(parse(initFields.find((f) => f.number === 1001).payload).find((f) => f.number === 1).payload);
  const innerMetaCaps = parse(parse(tmpl.find((f) => f.number === 13).payload).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(readPackedVarints(innerMetaCaps.payload), [1, 374, 579, 615, 647]);
  const desktopField = tmpl.find((f) => f.number === 51);
  assert.ok(desktopField);
  assert.deepEqual(readPackedVarints(parse(parse(desktopField.payload).find((f) => f.number === 3).payload).find((f) => f.number === 7).payload), [362, 373]);

  assert.throws(
    () => buildConsumerToolInitial({ userText: 'With image', images: [{ blobId: 'b1', mimeType: 'image/png' }], allowNativeTools: true, nativeToolMode: 'music_generation' }),
    { code: 'NATIVE_MUSIC_GENERATION_MEDIA_UNSUPPORTED' },
  );

  const respBytes = parse(parse(makeMusicResponseFrame()).find((f) => f.number === 1003).payload).find((f) => f.number === 1).payload;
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

  const wavThenMp3Opts = Buffer.concat([
    m(1, Buffer.concat([s(1, 'https://contribution.usercontent.google.com/download?c=wav'), s(6, 'audio/wav'), v(7, 2)])),
    m(1, Buffer.concat([s(1, VALID_MP3_URL), s(6, 'audio/mpeg'), v(7, 2), s(8, 'exact.mp3')])),
  ]);
  const wavDecoded = decodeGeneratedMusicDetailed(parse(m(1, m(5, m(1, m(38, m(1, m(1, m(8, wavThenMp3Opts)))))))));
  assert.equal(wavDecoded.tracks.length, 1);
  assert.equal(wavDecoded.tracks[0].audioUrl, VALID_MP3_URL);
  assert.equal(wavDecoded.tracks[0].audioFilename, 'exact.mp3');

  const corruptOptsDecoded = decodeGeneratedMusicDetailed(parse(m(1, m(5, m(1, m(38, m(1, m(1, Buffer.concat([
    s(2, VALID_COVER_URL),
    m(3, Buffer.concat([m(1, Buffer.concat([v(1, 45), v(2, 0)])), v(2, 1024), v(3, 1024)])),
    m(8, Buffer.from([0xff, 0xff, 0xff])),
  ])))))))));
  assert.equal(corruptOptsDecoded.malformed, true);
  assert.equal(corruptOptsDecoded.hasGeneratedTrackEvidence, true);
  assert.equal(corruptOptsDecoded.tracks.length, 0);

  for (const frameBuf of [m(1, m(5, m(1, m(38, Buffer.from([0xff, 0xff, 0xff]))))), m(1, m(5, m(1, v(38, 1))))]) {
    const dec = decodeGeneratedMusicDetailed(parse(frameBuf));
    assert.equal(dec.malformed, true);
    assert.equal(dec.hasGeneratedTrackEvidence, false);
    assert.equal(dec.tracks.length, 0);
  }
});

test('Lyria uses temporary Auto, and foreign reports prevent asset delivery and retries', async () => {
  const req = normalizeMusicGenerationRequest({ prompt: 'test' });
  let downloads = 0;
  const run = (id) => runNativeMusicGeneration('test', req, {
    openTurn: (_, opts) => {
      assert.equal(opts.temporaryChat, true);
      assert.equal(opts.smartModelSelection, true);
      assert.equal(opts.modeCategory, null);
      assert.equal(opts.thinkingLevel, null);
      return makeFakeTurn([makeMusicResponseFrame({ toolReport: m(8, m(2, s(1, id))) })]);
    },
    downloadMusic: async () => { downloads++; return { data: makeValidMp3Bytes(), format: 'mp3', mimeType: 'audio/mpeg' }; },
  });
  await run('music_gen');
  await assert.rejects(run('gmail'), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT', generationCommitted: true });
  assert.equal(downloads, 1);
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

  let seenInit = null;
  const mp3 = makeValidMp3Bytes();
  const dl = await downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', {
    format: 'mp3',
    fetchImpl: async (_url, init) => { seenInit = init; return makeStreamResponse(mp3, { contentType: 'audio/mpeg', contentLength: mp3.length }); },
  });
  assert.equal(seenInit.redirect, 'error');
  assert.equal(dl.mimeType, 'audio/mpeg');
  assert.equal(dl.data.equals(mp3), true);

  await assert.rejects(
    () => downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', { format: 'mp3', fetchImpl: async () => makeStreamResponse(Buffer.from('not-an-mp3-file'), { contentType: 'audio/mpeg' }) }),
    { code: 'GENERATED_MUSIC_INVALID_BYTES', generationCommitted: true },
  );
  await assert.rejects(
    () => downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', { format: 'mp3', maxBytes: 16, fetchImpl: async () => makeStreamResponse(mp3, { contentType: 'audio/mpeg' }) }),
    { code: 'GENERATED_MUSIC_TOO_LARGE', generationCommitted: true },
  );
  await assert.rejects(
    () => downloadGeneratedMusic(VALID_MP3_URL, 'tok-1', { format: 'mp3', fetchImpl: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); } }),
    (e) => e.code === 'GENERATED_MUSIC_DOWNLOAD_FAILED' && e.status === 502 && e.generationCommitted === true,
  );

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
    openTurn: () => { openCalls++; return makeFakeTurn([makeMusicResponseFrame()]); },
    downloadMusic: async (_url, token) => {
      dlCalls++;
      if (token === 'tok-initial') throw Object.assign(new Error('expired'), { code: 'GENERATED_MUSIC_DOWNLOAD_AUTH', generationCommitted: true });
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadCover: async () => { throw new Error('cover transient error'); },
    refreshAccessToken: async () => { refreshCalls++; return 'tok-refreshed'; },
  });

  assert.equal(openCalls, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(dlCalls, 2);
  assert.equal(result.tracks[0].data.equals(mp3), true);
  assert.equal(result.tracks[0].cover, undefined);
  assert.equal(result.attribution, 'Used Lyria 3.5 model');

  await assert.rejects(
    () => runNativeMusicGeneration('tok-1', norm, { openTurn: () => makeFakeTurn([makeMusicResponseFrame()], { type: 'end', httpStatus: 503, grpcStatus: 14 }) }),
    (e) => e.code === 'NATIVE_UPSTREAM_UNAVAILABLE' && e.generationCommitted === true,
  );
});

test('Music media turn completion: post_complete grace recovers track when Robin stream never sends END', async () => {
  const mp3 = makeValidMp3Bytes(10);
  const req = normalizeMusicGenerationRequest({ prompt: 'Chill synthwave', format: 'mp3' });
  let downloads = 0;

  const ctrl1 = makeControllableTurn();
  const out = await runNativeMusicGeneration('tok-music-grace', req, {
    postCompleteGraceMs: 30,
    postAssetIdleMs: 500,
    timeoutMs: 5000,
    openTurn: () => {
      ctrl1.push({ type: 'frame', bytes: makeMusicResponseFrame() });
      return ctrl1.turn;
    },
    downloadMusic: async () => { downloads++; return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' }; },
  });
  assert.equal(out.tracks.length, 1);
  assert.equal(downloads, 1);
  assert.equal(ctrl1.cancelled, true);

  let mp3Downloads = 0;
  const ctrl2 = makeControllableTurn();
  const outMp3 = await runNativeMusicGeneration('tok-music-mp3', req, {
    postCompleteGraceMs: 25,
    postAssetIdleMs: 30,
    timeoutMs: 5000,
    openTurn: () => {
      ctrl2.push({ type: 'frame', bytes: makeMusicResponseFrame({ mp3Url: null, text: '' }) });
      setTimeout(() => ctrl2.push({ type: 'frame', bytes: makeMusicResponseFrame({ mp3Url: VALID_MP3_URL }) }), 60);
      return ctrl2.turn;
    },
    downloadMusic: async () => { mp3Downloads++; return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' }; },
  });
  assert.equal(outMp3.tracks.length, 1);
  assert.equal(mp3Downloads, 1);
});
