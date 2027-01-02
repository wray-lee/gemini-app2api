import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parse, lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { buildRequestMetadata, buildClientGenerate, frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { decodeGeneratedImagesDetailed, decodeGeneratedImagesFromClientGenerateResponse, imageDownloadTicket } from '../native-wire/robin-assets.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import {
  normalizeImageGenerationRequest,
  validateGeneratedImageUrl,
  downloadGeneratedImage,
  runNativeImageGeneration,
  classifyNativeTurnEnd,
} from '../src/gateway/native-image-generation.mjs';
import { createImageBlobCache } from '../src/gateway/image-upload.mjs';
import { createMediaDiagnostics } from '../src/gateway/native-media-turn.mjs';
import {
  TINY_PNG,
  TINY_PNG_DATA_URL,
  SAMPLE_GG_DL_URL,
  readPackedVarints,
  makeFakeTurn,
  makeControllableTurn,
  makeUnconsumedBodyResponse,
  buildImageGenResponseFrame,
  buildImageGenFrameVariant,
} from './helpers/native-media-helpers.mjs';

test('wire codec encodes pinned [1, 374, 579] capabilities, generate_message_tree in full initial envelope, and decodes MessageTree GeneratedImage', () => {
  const meta = buildRequestMetadata({ clientType: 21, languageCode: 'en', imageGenerationCapabilities: true });
  const capWrap = parse(meta).find((f) => f.number === 6 && f.wire === 2);
  assert.ok(capWrap);
  const capPacked = parse(capWrap.payload).find((f) => f.number === 2 && f.wire === 2);
  assert.ok(capPacked);
  assert.deepEqual(readPackedVarints(capPacked.payload), [1, 374, 579]);

  const cg = buildClientGenerate({
    userText: 'Generate a red apple',
    disableNativeTools: false,
    temporaryChat: true,
    generateMessageTree: true,
  });
  const rendererPrefs = parse(cg).find((f) => f.number === 8 && f.wire === 2);
  assert.ok(rendererPrefs);
  assert.equal(parse(rendererPrefs.payload).find((f) => f.number === 1 && f.wire === 0)?.payload?.[0], 1);

  const initial = buildConsumerToolInitial({
    userText: 'Edit this apple',
    images: [{ blobId: 'blob_1', mimeType: 'image/png' }],
    modeCategory: 1,
    thinkingLevel: 0,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: 'image_generation',
  });
  const ext1000 = parse(initial).find((f) => f.number === 1000 && f.wire === 2);
  assert.ok(ext1000);
  const initFields = parse(ext1000.payload);
  const topMeta = initFields.find((f) => f.number === 1 && f.wire === 2);
  const topCaps = parse(parse(topMeta.payload).find((f) => f.number === 6).payload).find((f) => f.number === 2);
  assert.deepEqual(readPackedVarints(topCaps.payload), [1, 374, 579]);
  const ext1001 = initFields.find((f) => f.number === 1001 && f.wire === 2);
  const innerCg = parse(ext1001.payload).find((f) => f.number === 1 && f.wire === 2);
  const innerRendererPrefs = parse(innerCg.payload).find((f) => f.number === 8 && f.wire === 2);
  assert.equal(parse(innerRendererPrefs.payload).find((f) => f.number === 1)?.payload?.[0], 1);

  assert.throws(
    () => buildConsumerToolInitial({
      userText: 'Bad media',
      images: [{ blobId: 'blob_2', mimeType: 'audio/mpeg' }],
      modeCategory: 1,
      thinkingLevel: 0,
      temporaryChat: true,
      allowNativeTools: true,
      nativeToolMode: 'image_generation',
    }),
    (err) => err?.code === 'NATIVE_IMAGE_GENERATION_MEDIA_UNSUPPORTED',
  );

  const inner = parse(parse(buildImageGenResponseFrame())[0].payload)[0].payload;
  const decoded = decodeGeneratedImagesFromClientGenerateResponse(inner);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].url, SAMPLE_GG_DL_URL);
  assert.equal(decoded[0].mimeType, 'image/png');
  assert.equal(decoded[0].imageId, 'im_synthetic_1234');
  assert.equal(decoded[0].generator, 'imagen_default.ultra');
  assert.equal(decoded[0].width, 2048);
  assert.equal(decoded[0].height, 2048);
});

test('Nano Banana permits observed progress and empty asset markers but withholds foreign or ambiguous tools', async () => {
  const typed = (n, id) => m(n, m(2, m(1, Buffer.from(id))));
  const empty = m(8, m(1, Buffer.alloc(0)));
  let downloads = 0;
  const dl = async () => { downloads++; return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }; };
  const run = (toolReport, includeImage = true) => runNativeImageGeneration('test', normalizeImageGenerationRequest({ prompt: 'test' }), {
    openTurn: () => makeFakeTurn([buildImageGenResponseFrame({ toolReport, includeImage })]),
    downloadImage: dl,
  });
  const progress = typed(6, 'data_analysis_tool');
  await run(Buffer.concat([progress, empty]));
  let commits = 0;
  const split = (withAsset) => runNativeImageGeneration('test', normalizeImageGenerationRequest({ prompt: 'test' }), {
    openTurn: () => makeFakeTurn([m(1003, m(1, progress)), buildImageGenResponseFrame({
      text: 'PRIVATE analysis text', includeImage: withAsset, toolReport: withAsset ? empty : Buffer.alloc(0),
    })]),
    onGenerationCommitted: () => { commits++; },
    downloadImage: dl,
  });
  await split(true);
  await assert.rejects(split(false), (err) => err.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' && err.generationCommitted && !String(err.publicMessage).includes('PRIVATE'));
  assert.equal(commits, 2);
  for (const report of [typed(6, 'gmail'), typed(8, 'data_analysis_tool'), m(7, Buffer.alloc(0)), m(8, m(1, Buffer.from('unknown'))), m(6, v(4, 1)), Buffer.concat([empty, typed(8, 'gmail')])]) {
    await assert.rejects(run(report), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT', generationCommitted: true });
  }
  await assert.rejects(run(empty, false), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT' });
  assert.equal(downloads, 2);
});

test('Nano Banana tolerates its own provisional image_generation_tool progress and still requires a validated asset', async () => {
  const typed = (n, id) => m(n, m(2, m(1, Buffer.from(id))));
  const empty = m(8, m(1, Buffer.alloc(0)));
  const progress = typed(6, 'image_generation_tool');
  let downloads = 0;
  const dl = async () => { downloads++; return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }; };
  const run = (toolReport, includeImage = true) => runNativeImageGeneration('test', normalizeImageGenerationRequest({ prompt: 'test' }), {
    openTurn: () => makeFakeTurn([buildImageGenResponseFrame({ toolReport, includeImage })]),
    downloadImage: dl,
  });
  // Provisional progress plus the empty asset marker is a successful generation.
  await run(Buffer.concat([progress, empty]));
  assert.equal(downloads, 1);
  // A final image_generation_tool report is the asset's completion status (accepted in
  // v1.26.1 upstream). Without a validated image the turn still fails closed as
  // IMAGE_GENERATION_NO_IMAGE (so safety refusals stay 422 rather than committing);
  // a foreign tool or a final analysis call still fails as UNSUPPORTED_NATIVE_TOOL_REPORT.
  await run(Buffer.concat([typed(8, 'image_generation_tool'), empty]));
  await assert.rejects(run(typed(8, 'image_generation_tool'), false), { code: 'IMAGE_GENERATION_NO_IMAGE' });
  for (const report of [typed(6, 'gmail'), typed(8, 'data_analysis_tool')]) {
    await assert.rejects(run(report, false), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT', generationCommitted: true });
  }
  await assert.rejects(run(typed(6, 'gmail')), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT', generationCommitted: true });
  // Provisional progress with no asset still fails closed (no validated image).
  await assert.rejects(run(progress, false), { code: 'IMAGE_GENERATION_NO_IMAGE' });
});

test('image diagnostics distinguish advertised sizes from downloaded pixels without retaining asset URLs', async () => {
  const diagnostics = createMediaDiagnostics();
  const size = (n) => Buffer.concat([v(1, n), v(2, n)]);
  const frame = buildImageGenResponseFrame({
    sizeMetadata: Buffer.concat([m(2, Buffer.from('https://example.invalid/PRIVATE')), m(9, m(16, size(2048))), m(14, size(1024))]),
  });
  const result = await runNativeImageGeneration('synthetic', normalizeImageGenerationRequest({ prompt: 'test', quality: 'high' }), {
    diagnostics,
    openTurn: () => makeFakeTurn([frame]),
    downloadImage: async (url) => {
      assert.equal(url, SAMPLE_GG_DL_URL);
      return { data: TINY_PNG, mimeType: 'image/png', width: 1024, height: 1024 };
    },
  });
  assert.equal(result.images[0].width, 1024);
  assert.deepEqual(diagnostics.snapshot().imageDimensions, {
    reported: [1024, 1024], display: null, download: [2048, 2048], request: [2048, 2048],
    delivered: [1024, 1024], distinctDownloadUrl: true,
  });
  assert.doesNotMatch(JSON.stringify(diagnostics.snapshot()), /PRIVATE|https:|im_synthetic/);
});

test('normalizeImageGenerationRequest, classifyNativeTurnEnd, and validateGeneratedImageUrl enforce strict contracts', () => {
  const req1 = normalizeImageGenerationRequest({ prompt: 'A cute dragon icon', size: '1792x1024' });
  assert.equal(req1.model, 'nano-banana');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'legacy', model: 'gemini-hydrogen' }).model, 'gemini-helium');
  assert.equal(req1.aspectRatio, '16:9');
  assert.equal(req1.responseFormat, 'b64_json');
  assert.match(req1.effectivePrompt, /Aspect ratio: 16:9/);

  assert.throws(() => normalizeImageGenerationRequest({ prompt: 'x'.repeat(200) }, { maxPromptBytes: 100 }), (e) => e?.code === 'PROMPT_TOO_LARGE' && e?.status === 413);
  assert.throws(() => normalizeImageGenerationRequest({ prompt: 'hi', response_format: 'url' }), (e) => e?.code === 'UNSUPPORTED_RESPONSE_FORMAT' && e?.status === 400);
  assert.throws(() => normalizeImageGenerationRequest({ prompt: 'hi', n: 2 }), (e) => e?.code === 'UNSUPPORTED_IMAGE_COUNT' && e?.status === 400);
  assert.throws(() => normalizeImageGenerationRequest({ prompt: 'hi', size: '1024x1024', aspect_ratio: '16:9' }), (e) => e?.code === 'CONFLICTING_ASPECT_RATIO' && e?.status === 400);
  assert.equal(normalizeImageGenerationRequest({ prompt: 'hi', images: Array(10).fill(TINY_PNG_DATA_URL) }).images.length, 10);
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', images: Array(11).fill(TINY_PNG_DATA_URL) }),
    (e) => e?.code === 'IMAGE_COUNT_EXCEEDED' && e?.status === 413,
  );

  // Quality normalization & alias validation
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube' }).quality, 'auto');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: null }).quality, 'auto');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: 'HD' }).quality, 'high');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: 'high' }).quality, 'high');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: 'standard' }).quality, 'standard');
  for (const bad of ['', '   ', '4k', false, '__proto__']) {
    assert.throws(() => normalizeImageGenerationRequest({ prompt: 'cube', quality: bad }), (e) => e?.code === 'INVALID_IMAGE_QUALITY' && e?.status === 400);
  }
  assert.throws(() => normalizeImageGenerationRequest({ prompt: 'cube', quality: null }, { allowNullQuality: false }), (e) => e?.code === 'INVALID_IMAGE_QUALITY' && e?.status === 400);

  // Terminal status classification
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 0 }), null);
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 16 })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 7 })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 401, grpcStatus: null })?.code, 'NATIVE_PERMISSION_OR_AUTH');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 8 })?.code, 'NATIVE_QUOTA_EXHAUSTED');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 429, grpcStatus: null })?.status, 429);
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 4 })?.code, 'NATIVE_TURN_TIMEOUT');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 1 })?.code, 'REQUEST_CANCELLED');
  assert.equal(classifyNativeTurnEnd({ httpStatus: 200, grpcStatus: 14 })?.code, 'NATIVE_UPSTREAM_UNAVAILABLE');

  // URL allowlist
  assert.equal(validateGeneratedImageUrl(SAMPLE_GG_DL_URL), `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(validateGeneratedImageUrl(`${SAMPLE_GG_DL_URL}=s0`), `${SAMPLE_GG_DL_URL}=s0`);
  for (const bad of [
    'http://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://evil.example.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://lh3.googleusercontent.com/other/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
    'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc?foo=1',
    'https://lh3.googleusercontent.com:8443/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqnc',
  ]) {
    assert.throws(() => validateGeneratedImageUrl(bad), (e) => e?.code === 'UNSAFE_GENERATED_IMAGE_URL' && e?.status === 502, `expected rejection for ${bad}`);
  }
});

test('Nano Banana redeems only the selected temporary image ticket, preserves standard previews and rejects unsafe URLs without replay', async () => {
  const frame = buildImageGenResponseFrame({ width: 1024, height: 1024 });
  const inner = parse(parse(frame)[0].payload)[0].payload;
  const [asset] = decodeGeneratedImagesFromClientGenerateResponse(inner);
  assert.ok(imageDownloadTicket(asset).length > 0);
  assert.doesNotMatch(JSON.stringify(asset), /Buffer|ticket|payload/i);
  const full = `${SAMPLE_GG_DL_URL}full`;
  let payload = m(1, Buffer.from(full));
  let calls = 0;
  let generations = 0;
  let grpc = '0';
  const urls = [];
  const connect = (origin) => {
    assert.equal(origin, 'https://robinfrontend-pa.googleapis.com');
    const client = new EventEmitter();
    client.destroy = () => {};
    client.request = (headers) => {
      calls++;
      assert.equal(headers[':path'], '/assistant.mobile.robin.RobinService/DownloadGeneratedImage');
      assert.equal(headers.authorization, 'Bearer synthetic');
      const req = new EventEmitter();
      req.end = (bytes) => {
        const reqFields = parse(bytes.subarray(5));
        assert.deepEqual(reqFields.map((f) => f.number), [1, 2, 3]);
        assert.deepEqual(reqFields[0].payload, imageDownloadTicket(asset));
        assert.equal(reqFields[2].payload[0], 1);
        req.emit('response', { ':status': 200 });
        req.emit('data', frameGrpcMessage(payload));
        req.emit('trailers', { 'grpc-status': grpc });
        req.emit('end');
      };
      return req;
    };
    return client;
  };
  const fetchImpl = async (url) => { urls.push(url); return new Response(TINY_PNG, { headers: { 'content-type': 'image/png' } }); };
  const run = (quality) => runNativeImageGeneration('synthetic', normalizeImageGenerationRequest({ prompt: 'hello', quality }), {
    openTurn: () => { generations++; return makeFakeTurn([frame]); },
    downloadImage: (url, token, opts) => downloadGeneratedImage(url, token, { ...opts, connect, fetchImpl }),
  });

  await run('standard');
  assert.equal(calls, 0);
  await run('auto');
  await run('high');
  assert.deepEqual(urls, [`${SAMPLE_GG_DL_URL}=s0`, `${full}=s0`, `${full}=s0`]);
  payload = m(1, Buffer.from('https://example.invalid/not-a-download'));
  await assert.rejects(run('auto'), { code: 'UNSAFE_GENERATED_IMAGE_URL', generationCommitted: true });
  payload = Buffer.concat([m(1, Buffer.from(full)), v(3, 1)]);
  const preview = await run('high');
  assert.equal(preview.images[0].downloadSource, 'preview-resource-exhausted');
  assert.equal(urls.at(-1), `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(urls.length, 4);
  assert.equal(calls, 4);
  assert.equal(generations, 5);
  grpc = '14';
  const fallback = await run('high');
  assert.equal(fallback.images[0].downloadSource, 'preview-grpc-14');
  assert.equal(urls.at(-1), `${SAMPLE_GG_DL_URL}=s0`);
  grpc = '7';
  await assert.rejects(run('high'), { code: 'GENERATED_IMAGE_DOWNLOAD_FAILED', generationCommitted: true });
  assert.equal(urls.length, 5);
  assert.equal(calls, 6);
  assert.equal(generations, 7);
});

test('downloadGeneratedImage validates Bearer, redirects, HTTP 200 HTML/spoofed MIME, oversized responses, and cancels unconsumed body', async () => {
  let seenInit = null;
  let seenUrl = null;
  const ok = await downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(TINY_PNG.length) } });
    },
  });
  assert.equal(seenUrl, `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(seenInit.redirect, 'error');
  assert.equal(seenInit.headers.authorization, 'Bearer tok-secret-123');
  assert.equal(ok.mimeType, 'image/png');
  assert.equal(ok.width, 1);
  assert.equal(ok.height, 1);

  await assert.rejects(
    () => downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', { fetchImpl: async () => { throw new TypeError('Unexpected redirect'); } }),
    (e) => e?.code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && e?.generationCommitted === true,
  );

  const htmlMock = makeUnconsumedBodyResponse({ status: 200, contentType: 'text/html', readError: 'should not read unsupported MIME' });
  await assert.rejects(
    () => downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', { fetchImpl: async () => htmlMock.response }),
    (e) => e?.code === 'UNSUPPORTED_IMAGE_FORMAT' && e?.status === 502,
  );
  assert.equal(htmlMock.wasCancelled(), true);

  await assert.rejects(
    () => downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
      fetchImpl: async () => new Response(Buffer.from('<html>not a png</html>'), { status: 200, headers: { 'content-type': 'image/png' } }),
    }),
    (e) => e?.code === 'UNSUPPORTED_IMAGE_FORMAT' && e?.status === 502,
  );

  const oversizedMock = makeUnconsumedBodyResponse({ status: 200, contentType: 'image/png', contentLength: '999999', readError: 'should not read oversized body' });
  await assert.rejects(
    () => downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', { maxBytes: 16, fetchImpl: async () => oversizedMock.response }),
    (e) => e?.code === 'GENERATED_IMAGE_TOO_LARGE',
  );
  assert.equal(oversizedMock.wasCancelled(), true);

  const authMock = makeUnconsumedBodyResponse({ status: 403, contentType: 'text/html', readError: 'should not read 403' });
  await assert.rejects(
    () => downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', { fetchImpl: async () => authMock.response }),
    (e) => e?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH' && e?.generationCommitted === true,
  );
  assert.equal(authMock.wasCancelled(), true);
});

test('runNativeImageGeneration separates generation vs download retry, classifies terminal gRPC statuses, and detects malformed image blocks', async () => {
  const seenTurns = [];
  const seenUploads = [];
  const normalized = normalizeImageGenerationRequest({ prompt: 'Make it green', aspect_ratio: '16:9', images: [TINY_PNG_DATA_URL] });

  let downloadCalls = 0;
  let refreshCalls = 0;
  const dlAuthErr = () => Object.assign(new Error('GENERATED_IMAGE_DOWNLOAD_AUTH'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
  const result = await runNativeImageGeneration('tok-img-1', normalized, {
    uploadImages: async (token, imgs) => {
      seenUploads.push({ token, count: imgs.length, mime: imgs[0].mimeType });
      return [{ blobId: 'blob_ref_1', mimeType: imgs[0].mimeType }];
    },
    openTurn: (token, opts) => { seenTurns.push({ token, opts }); return makeFakeTurn([buildImageGenResponseFrame()]); },
    refreshAccessToken: async () => { refreshCalls++; return 'tok-img-refreshed'; },
    downloadImage: async (_url, token) => {
      downloadCalls++;
      if (token === 'tok-img-1') throw dlAuthErr();
      return { data: TINY_PNG, mimeType: 'image/png', width: 2720, height: 1530 };
    },
  });
  assert.equal(seenUploads.length, 1);
  assert.equal(seenTurns.length, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(downloadCalls, 2);
  assert.equal(seenTurns[0].opts.temporaryChat, true);
  assert.equal(seenTurns[0].opts.nativeToolMode, 'image_generation');
  assert.equal(result.images[0].width, 2720);

  let genCountPersistent = 0;
  let dlCountPersistent = 0;
  await assert.rejects(
    () => runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
      openTurn: () => { genCountPersistent++; return makeFakeTurn([buildImageGenResponseFrame()]); },
      refreshAccessToken: async () => 'tok-b',
      downloadImage: async () => { dlCountPersistent++; throw dlAuthErr(); },
    }),
    (e) => e?.code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && e?.generationCommitted === true,
  );
  assert.equal(genCountPersistent, 1);
  assert.equal(dlCountPersistent, 2);

  for (const [grpcStatus, code, status] of [[16, 'NATIVE_PERMISSION_OR_AUTH', 403], [8, 'NATIVE_QUOTA_EXHAUSTED', 429], [4, 'NATIVE_TURN_TIMEOUT', 504]]) {
    await assert.rejects(
      () => runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus }),
      }),
      (e) => e?.code === code && e?.status === status,
    );
  }

  const truncatedBlock = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from('rc_bad')), m(2, m(1, Buffer.from('Some text'))), m(5, m(1, m(21, Buffer.from([0x0a, 0xff, 0xff]))))])),
    v(9, 1),
  ])));
  await assert.rejects(
    () => runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), { openTurn: () => makeFakeTurn([truncatedBlock]) }),
    (e) => e?.code === 'NATIVE_IMAGE_RESPONSE_INVALID' && e?.status === 502,
  );

  await assert.rejects(
    () => runNativeImageGeneration('tok-img-1', normalizeImageGenerationRequest({ prompt: 'blocked prompt' }), {
      openTurn: () => makeFakeTurn([buildImageGenResponseFrame({ includeImage: false, text: 'I cannot generate that image due to safety guidelines.' })]),
    }),
    (e) => e?.code === 'IMAGE_GENERATION_NO_IMAGE' && e?.status === 422,
  );
});

test('Image media turn completion: post_complete grace, post_asset idle with duplicate frames, placeholder wait, refusal grace, and late error preservation', async () => {
  const req = normalizeImageGenerationRequest({ prompt: 'A chibi dragon' });
  const dlOk = async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 });

  {
    const ctrl = makeControllableTurn();
    const diag = createMediaDiagnostics();
    let downloads = 0;
    const out = await runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 30,
      postAssetIdleMs: 500,
      timeoutMs: 5000,
      diagnostics: diag,
      openTurn: (_tok, opts) => {
        opts.onHeaders?.();
        setTimeout(() => ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ completed: true }) }), 5);
        return ctrl.turn;
      },
      downloadImage: async () => { downloads++; return dlOk(); },
    });
    assert.equal(out.images.length, 1);
    assert.equal(downloads, 1);
    assert.equal(ctrl.cancelled, true);
    const snap = diag.snapshot();
    assert.equal(snap.exitReason, 'complete_grace');
    assert.equal(snap.wireEnded, false);
    assert.equal(snap.modelCompleted, true);
    assert.equal(snap.generationCommitted, true);
  }

  {
    const ctrl = makeControllableTurn();
    const diag = createMediaDiagnostics();
    const dupFrame = buildImageGenFrameVariant({ completed: false });
    let timer = null;
    const out = await runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 20,
      postAssetIdleMs: 60,
      timeoutMs: 5000,
      diagnostics: diag,
      openTurn: (_tok, opts) => {
        opts.onHeaders?.();
        ctrl.push({ type: 'frame', bytes: dupFrame });
        timer = setInterval(() => ctrl.push({ type: 'frame', bytes: dupFrame }), 15);
        timer.unref?.();
        return ctrl.turn;
      },
      downloadImage: dlOk,
    });
    if (timer) clearInterval(timer);
    assert.equal(out.images.length, 1);
    assert.equal(diag.snapshot().exitReason, 'asset_idle');
    assert.equal(diag.snapshot().wireEnded, false);
  }

  {
    const ctrl = makeControllableTurn();
    const out = await runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 30,
      postAssetIdleMs: 500,
      timeoutMs: 5000,
      openTurn: () => {
        ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ includeImage: false, completed: false, text: 'Generating your chibi dragon now...' }) });
        setTimeout(() => ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ includeImage: false, completed: true, text: '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n' }) }), 5);
        setTimeout(() => ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ includeImage: true, completed: true }) }), 70);
        return ctrl.turn;
      },
      downloadImage: dlOk,
    });
    assert.equal(out.images.length, 1);
  }

  {
    const ctrl = makeControllableTurn();
    await assert.rejects(
      () => runNativeImageGeneration('tok-ok', req, {
        postCompleteGraceMs: 30,
        postAssetIdleMs: 500,
        timeoutMs: 5000,
        openTurn: () => {
          ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ includeImage: false, completed: true, text: 'I cannot generate that image due to policy.' }) });
          return ctrl.turn;
        },
      }),
      (e) => e?.code === 'IMAGE_GENERATION_NO_IMAGE' && e?.status === 422 && /cannot generate/i.test(e.publicMessage),
    );
  }

  {
    const ctrl = makeControllableTurn();
    await assert.rejects(
      () => runNativeImageGeneration('tok-ok', req, {
        postCompleteGraceMs: 200,
        postAssetIdleMs: 500,
        timeoutMs: 5000,
        openTurn: () => {
          ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ completed: true }) });
          setTimeout(() => { ctrl.push({ type: 'end', httpStatus: 200, grpcStatus: 8 }); ctrl.end(); }, 20);
          return ctrl.turn;
        },
      }),
      (e) => e?.code === 'NATIVE_QUOTA_EXHAUSTED' && e?.generationCommitted === true,
    );
  }

  for (const [opts, label] of [
    [{ includeImage: false, field2OnlyUrl: SAMPLE_GG_DL_URL }, 'field2'],
    [{ includeImage: false, imageIdOnly: 'im_only_1' }, 'imageId'],
  ]) {
    const f = buildImageGenFrameVariant(opts);
    const dec = decodeGeneratedImagesDetailed(parse(parse(parse(f)[0].payload)[0].payload));
    assert.equal(dec.images.length, 0, label);
    assert.equal(dec.hasGeneratedImageEvidence, true, label);
  }
});

test('I2I shared upload recovery: intra-batch dedup, blobCache reuse, and bounded RESET retry with concurrency=1', async () => {
  const TINY_PNG_B = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
  const req = normalizeImageGenerationRequest({
    prompt: 'Turnaround sheet',
    images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, `data:image/png;base64,${TINY_PNG_B.toString('base64')}`],
  });
  const blobCache = createImageBlobCache();
  const uploadCalls = [];
  let attempt = 0;

  const out1 = await runNativeImageGeneration('tok-shared', req, {
    accountId: 'acc_1',
    blobCache,
    uploadImages: async (_tok, batch, opts) => {
      attempt++;
      uploadCalls.push({ count: batch.length, concurrency: opts.concurrency });
      if (attempt === 1) {
        opts.onUploaded?.(0, { blobId: 'blob_a', mimeType: 'image/png' });
        throw Object.assign(new Error('reset'), { code: 'NATIVE_IMAGE_UPLOAD_RESET', status: 502 });
      }
      return batch.map((_, idx) => ({ blobId: `blob_retry_${idx}`, mimeType: 'image/png' }));
    },
    openTurn: (_tok, opts) => {
      assert.equal(opts.images.length, 3);
      assert.equal(opts.images[0].blobId, 'blob_a');
      assert.equal(opts.images[1].blobId, 'blob_a');
      assert.equal(opts.images[2].blobId, 'blob_retry_0');
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  assert.equal(out1.images.length, 1);
  assert.deepEqual(uploadCalls, [{ count: 2, concurrency: undefined }, { count: 1, concurrency: 1 }]);

  const out2 = await runNativeImageGeneration('tok-shared', req, {
    accountId: 'acc_1',
    blobCache,
    uploadImages: async () => { throw new Error('should have hit blobCache'); },
    openTurn: (_tok, opts) => { assert.equal(opts.images.length, 3); return makeFakeTurn([buildImageGenResponseFrame()]); },
    downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  assert.equal(out2.images.length, 1);

  assert.ok(blobCache.size > 0);
  await assert.rejects(
    () => runNativeImageGeneration('tok-shared', req, {
      accountId: 'acc_1',
      blobCache,
      uploadImages: async () => { throw new Error('should not re-upload inside same turn'); },
      openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 9 }),
    }),
    (e) => e?.code === 'NATIVE_PRECONDITION_REQUIRED',
  );
  assert.equal(blobCache.size, 0);
});
