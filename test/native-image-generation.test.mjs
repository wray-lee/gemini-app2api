import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  buildRequestMetadata,
  buildClientGenerate,
  frameGrpcMessage,
} from '../native-wire/robin-current.mjs';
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
import { createMcpDispatcher } from '../src/gateway/mcp-core.mjs';
import { createGateway } from '../src/gateway/app.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { Accounts } from '../src/gateway/accounts.mjs';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
const SAMPLE_GG_DL_URL =
  'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqncSx0qgU0EyrCoCl_PjMmaWHt';

function decodePackedVarints(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let val = 0;
    let shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      val |= (b & 127) << shift;
      if (!(b & 128)) break;
      shift += 7;
    }
    out.push(val);
  }
  return out;
}

function buildImageGenResponseFrame({
  url = SAMPLE_GG_DL_URL,
  mimeType = 'image/png',
  imageId = 'im_synthetic_1234',
  generator = 'imagen_default.ultra',
  width = 2048,
  height = 2048,
  fileSize = TINY_PNG.length,
  attribution = 'Used Nano Banana 3 model',
  displayName = 'Nano Banana 3',
  sizeMetadata = Buffer.alloc(0), toolReport = Buffer.alloc(0),
  text = '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
  includeImage = true,
} = {}) {
  const dims = Buffer.concat([v(1, width), v(2, height), v(3, fileSize)]);
  const asset = Buffer.concat([
    m(4, Buffer.from(url)),
    m(12, Buffer.from(mimeType)),
    m(16, dims),
  ]);
  const content31 = Buffer.concat([
    m(1, m(4, asset)),
    m(4, m(19, Buffer.from(generator))),
    m(9, Buffer.from(imageId)),
  ]);
  const genImg = Buffer.concat([
    m(1, Buffer.from(url)),
    m(3, m(1, content31)),
    m(8, m(12, Buffer.from(mimeType))),
    m(10, Buffer.from(imageId)),
    sizeMetadata,
  ]);
  const msgTree = m(1, m(21, m(1, genImg)));
  const modelResp = Buffer.concat([
    m(1, Buffer.from('rc_img_1')),
    m(2, m(1, Buffer.from(text))),
    ...(includeImage ? [m(5, msgTree)] : []),
  ]);
  const inner = Buffer.concat([
    m(1, modelResp), toolReport,
    v(9, 1),
    m(30, Buffer.from(attribution)),
    m(52, Buffer.from(displayName)),
  ]);
  return m(1003, m(1, inner));
}

function makeFakeTurn(frames, endEvent = { type: 'end', httpStatus: 200, grpcStatus: 0 }) {
  return {
    events: (async function* () {
      for (const bytes of frames) yield { type: 'frame', bytes };
      yield endEvent;
    })(),
    cancel() {},
  };
}

test('wire codec encodes pinned [1, 374, 579] capabilities, generate_message_tree in full initial envelope, and decodes MessageTree GeneratedImage', () => {
  const meta = buildRequestMetadata({
    clientType: 21,
    languageCode: 'en',
    imageGenerationCapabilities: true,
  });
  const capWrap = parse(meta).find((f) => f.number === 6 && f.wire === 2);
  assert.ok(capWrap);
  const capPacked = parse(capWrap.payload).find((f) => f.number === 2 && f.wire === 2);
  assert.ok(capPacked);
  // Pin independently against verified wire capability enum numbers (never compare against exported constant).
  assert.deepEqual(decodePackedVarints(capPacked.payload), [1, 374, 579]);

  const cg = buildClientGenerate({
    userText: 'Generate a red apple',
    disableNativeTools: false,
    temporaryChat: true,
    generateMessageTree: true,
  });
  const rendererPrefs = parse(cg).find((f) => f.number === 8 && f.wire === 2);
  assert.ok(rendererPrefs);
  const genTree = parse(rendererPrefs.payload).find((f) => f.number === 1 && f.wire === 0);
  assert.equal(genTree?.payload?.[0], 1);

  // Parse the FULL buildConsumerToolInitial wire envelope to verify capabilities and renderer_preferences reach the final request.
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
  assert.deepEqual(decodePackedVarints(topCaps.payload), [1, 374, 579]);
  const ext1001 = initFields.find((f) => f.number === 1001 && f.wire === 2);
  const innerCg = parse(ext1001.payload).find((f) => f.number === 1 && f.wire === 2);
  const innerCgFields = parse(innerCg.payload);
  const innerRendererPrefs = innerCgFields.find((f) => f.number === 8 && f.wire === 2);
  assert.equal(parse(innerRendererPrefs.payload).find((f) => f.number === 1)?.payload?.[0], 1);

  assert.throws(
    () =>
      buildConsumerToolInitial({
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

  // Decode generated image from synthetic response
  const frame = buildImageGenResponseFrame();
  const inner = parse(parse(frame)[0].payload)[0].payload;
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
  const typed = (n,id) => m(n,m(2,m(1,Buffer.from(id))));
  const empty = m(8,m(1,Buffer.alloc(0)));
  let downloads = 0;
  const run = (toolReport,includeImage = true) => runNativeImageGeneration('test', normalizeImageGenerationRequest({prompt:'test'}), {
    openTurn: () => makeFakeTurn([buildImageGenResponseFrame({toolReport,includeImage})]),
    downloadImage: async () => { downloads++; return {data:TINY_PNG,mimeType:'image/png',width:1,height:1}; },
  });
  const progress = typed(6,'data_analysis_tool');
  await run(Buffer.concat([progress, empty]));
  let commits = 0;
  const split = withAsset => runNativeImageGeneration('test', normalizeImageGenerationRequest({prompt:'test'}), {
    openTurn: () => makeFakeTurn([m(1003,m(1,progress)),buildImageGenResponseFrame({
      text:'PRIVATE analysis text',includeImage:withAsset,toolReport:withAsset ? empty : Buffer.alloc(0),
    })]),
    onGenerationCommitted: () => { commits++; },
    downloadImage: async () => { downloads++; return {data:TINY_PNG,mimeType:'image/png',width:1,height:1}; },
  });
  await split(true);
  await assert.rejects(split(false), err => err.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' && err.generationCommitted && !String(err.publicMessage).includes('PRIVATE'));
  assert.equal(commits,2);
  for (const report of [typed(6,'gmail'),typed(8,'data_analysis_tool'),m(7,Buffer.alloc(0)),m(8,m(1,Buffer.from('unknown'))),m(6,v(4,1)),Buffer.concat([empty,typed(8,'gmail')])]) {
    await assert.rejects(run(report),{code:'UNSUPPORTED_NATIVE_TOOL_REPORT',generationCommitted:true});
  }
  await assert.rejects(run(empty,false),{code:'UNSUPPORTED_NATIVE_TOOL_REPORT'});
  assert.equal(downloads,2);
});

test('image diagnostics distinguish advertised sizes from downloaded pixels without retaining asset URLs', async () => {
  const diagnostics = createMediaDiagnostics();
  const size = n => Buffer.concat([v(1, n), v(2, n)]);
  const frame = buildImageGenResponseFrame({ sizeMetadata: Buffer.concat([
    m(2, Buffer.from('https://example.invalid/PRIVATE')), m(9, m(16, size(2048))), m(14, size(1024)),
  ]) });
  const result = await runNativeImageGeneration('synthetic', normalizeImageGenerationRequest({ prompt: 'test', quality: 'high' }), {
    diagnostics, openTurn: () => makeFakeTurn([frame]),
    downloadImage: async url => {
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
  const req1 = normalizeImageGenerationRequest({
    prompt: 'A cute dragon icon',
    size: '1792x1024',
  });
  assert.equal(req1.model, 'nano-banana');
  assert.equal(normalizeImageGenerationRequest({prompt:'legacy',model:'gemini-hydrogen'}).model,'gemini-helium');
  assert.equal(req1.aspectRatio, '16:9');
  assert.equal(req1.responseFormat, 'b64_json');
  assert.match(req1.effectivePrompt, /Aspect ratio: 16:9/);

  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'x'.repeat(200) }, { maxPromptBytes: 100 }),
    (err) => err?.code === 'PROMPT_TOO_LARGE' && err?.status === 413,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', response_format: 'url' }),
    (err) => err?.code === 'UNSUPPORTED_RESPONSE_FORMAT' && err?.status === 400,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', n: 2 }),
    (err) => err?.code === 'UNSUPPORTED_IMAGE_COUNT' && err?.status === 400,
  );
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'hi', size: '1024x1024', aspect_ratio: '16:9' }),
    (err) => err?.code === 'CONFLICTING_ASPECT_RATIO' && err?.status === 400,
  );
  assert.throws(
    () =>
      normalizeImageGenerationRequest({
        prompt: 'hi',
        images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
      }),
    (err) => err?.code === 'IMAGE_COUNT_EXCEEDED' && err?.status === 413,
  );

  // Terminal status classification (P1-2)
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
    assert.throws(
      () => validateGeneratedImageUrl(bad),
      (err) => err?.code === 'UNSAFE_GENERATED_IMAGE_URL' && err?.status === 502,
      `expected rejection for ${bad}`,
    );
  }
});

test('Nano Banana redeems only the selected temporary image ticket, preserves standard previews and rejects unsafe URLs without replay', async () => {
  const frame = buildImageGenResponseFrame({ width:1024, height:1024 });
  const inner = parse(parse(frame)[0].payload)[0].payload;
  const [asset] = decodeGeneratedImagesFromClientGenerateResponse(inner);
  assert.ok(imageDownloadTicket(asset).length > 0);
  assert.doesNotMatch(JSON.stringify(asset), /Buffer|ticket|payload/i);
  const full = SAMPLE_GG_DL_URL + 'full';
  let payload = m(1,Buffer.from(full)), calls = 0, generations = 0, grpc = '0';
  const urls = [];
  const connect = origin => {
    assert.equal(origin,'https://robinfrontend-pa.googleapis.com');
    const client = new EventEmitter(); client.destroy = () => {};
    client.request = headers => {
      calls++;
      assert.equal(headers[':path'],'/assistant.mobile.robin.RobinService/DownloadGeneratedImage');
      assert.equal(headers.authorization,'Bearer synthetic');
      const req = new EventEmitter();
      req.end = bytes => {
        const reqFields = parse(bytes.subarray(5));
        assert.deepEqual(reqFields.map(f=>f.number),[1,2,3]);
        assert.deepEqual(reqFields[0].payload,imageDownloadTicket(asset));
        assert.equal(reqFields[2].payload[0],1);
        req.emit('response',{':status':200});req.emit('data',frameGrpcMessage(payload));req.emit('trailers',{'grpc-status':grpc});req.emit('end');
      };
      return req;
    };
    return client;
  };
  const fetchImpl = async url => { urls.push(url);return new Response(TINY_PNG,{headers:{'content-type':'image/png'}}); };
  const run = quality => runNativeImageGeneration('synthetic',normalizeImageGenerationRequest({prompt:'hello',quality}),{
    openTurn:()=>{generations++;return makeFakeTurn([frame]);},
    downloadImage:(url,token,opts)=>downloadGeneratedImage(url,token,{...opts,connect,fetchImpl}),
  });
  await run('standard');assert.equal(calls,0);
  await run('auto');await run('high');
  assert.deepEqual(urls,[SAMPLE_GG_DL_URL+'=s0',full+'=s0',full+'=s0']);
  payload = m(1,Buffer.from('https://example.invalid/not-a-download'));
  await assert.rejects(run('auto'),{code:'UNSAFE_GENERATED_IMAGE_URL',generationCommitted:true});
  payload = Buffer.concat([m(1,Buffer.from(full)),v(3,1)]);
  const preview = await run('high');
  assert.equal(preview.images[0].downloadSource,'preview-resource-exhausted');
  assert.equal(urls.at(-1),SAMPLE_GG_DL_URL+'=s0');
  assert.equal(urls.length,4);assert.equal(calls,4);assert.equal(generations,5);
  grpc = '14';
  const fallback = await run('high');
  assert.equal(fallback.images[0].downloadSource,'preview-grpc-14');
  assert.equal(urls.at(-1),SAMPLE_GG_DL_URL+'=s0');
  grpc = '7';
  await assert.rejects(run('high'), { code: 'GENERATED_IMAGE_DOWNLOAD_FAILED', generationCommitted:true });
  assert.equal(urls.length,5);assert.equal(calls,6);assert.equal(generations,7);
});

test('downloadGeneratedImage validates Bearer, redirects, HTTP 200 HTML/spoofed MIME, oversized responses, and cancels unconsumed body', async () => {
  let seenInit = null;
  let seenUrl = null;
  const ok = await downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response(TINY_PNG, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(TINY_PNG.length) },
      });
    },
  });
  assert.equal(seenUrl, `${SAMPLE_GG_DL_URL}=s0`);
  assert.equal(seenInit.redirect, 'error');
  assert.equal(seenInit.headers.authorization, 'Bearer tok-secret-123');
  assert.equal(ok.mimeType, 'image/png');
  assert.equal(ok.width, 1);
  assert.equal(ok.height, 1);

  // Simulated redirect failure (Fetch throws TypeError on redirect:'error')
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => {
          throw new TypeError('Unexpected redirect');
        },
      }),
    (err) => err?.code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && err?.generationCommitted === true,
  );

  // HTTP 200 HTML rejected + unconsumed body cancelled
  let htmlCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'text/html' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read unsupported MIME');
            },
            async cancel() {
              htmlCancelled = true;
            },
          },
        }),
      }),
    (err) => err?.code === 'UNSUPPORTED_IMAGE_FORMAT' && err?.status === 502,
  );
  assert.equal(htmlCancelled, true);

  // HTTP 200 image/png with bogus magic bytes (spoofed MIME) rejected
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () =>
          new Response(Buffer.from('<html>not a png</html>'), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
      }),
    (err) => err?.code === 'UNSUPPORTED_IMAGE_FORMAT' && err?.status === 502,
  );

  // Declared oversized response rejected + body cancelled
  let oversizedCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        maxBytes: 16,
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'image/png', 'content-length': '999999' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read oversized body');
            },
            async cancel() {
              oversizedCancelled = true;
            },
          },
        }),
      }),
    (err) => err?.code === 'GENERATED_IMAGE_TOO_LARGE',
  );
  assert.equal(oversizedCancelled, true);

  // Download 403 maps to GENERATED_IMAGE_DOWNLOAD_AUTH (generationCommitted) + cancels body
  let authCancelled = false;
  await assert.rejects(
    () =>
      downloadGeneratedImage(SAMPLE_GG_DL_URL, 'tok-secret-123', {
        fetchImpl: async () => ({
          status: 403,
          headers: new Headers({ 'content-type': 'text/html' }),
          bodyUsed: false,
          body: {
            getReader() {
              throw new Error('should not read 403');
            },
            async cancel() {
              authCancelled = true;
            },
          },
        }),
      }),
    (err) => err?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH' && err?.generationCommitted === true,
  );
  assert.equal(authCancelled, true);
});

test('runNativeImageGeneration separates generation vs download retry, classifies terminal gRPC statuses, and detects malformed image blocks', async () => {
  const seenTurns = [];
  const seenUploads = [];
  const normalized = normalizeImageGenerationRequest({
    prompt: 'Make it green',
    aspect_ratio: '16:9',
    images: [TINY_PNG_DATA_URL],
  });

  // 1. Download 401 -> refreshes SAME account and retries download ONLY (1 generation, 2 downloads)
  let downloadCalls = 0;
  let refreshCalls = 0;
  const result = await runNativeImageGeneration('tok-img-1', normalized, {
    uploadImages: async (token, imgs) => {
      seenUploads.push({ token, count: imgs.length, mime: imgs[0].mimeType });
      return [{ blobId: 'blob_ref_1', mimeType: imgs[0].mimeType }];
    },
    openTurn: (token, opts) => {
      seenTurns.push({ token, opts });
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    refreshAccessToken: async () => {
      refreshCalls++;
      return 'tok-img-refreshed';
    },
    downloadImage: async (_url, token) => {
      downloadCalls++;
      if (token === 'tok-img-1') {
        const err = new Error('GENERATED_IMAGE_DOWNLOAD_AUTH');
        err.code = 'GENERATED_IMAGE_DOWNLOAD_AUTH';
        err.status = 502;
        err.generationCommitted = true;
        throw err;
      }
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

  // 2. Persistent download 403 -> fails with GENERATED_IMAGE_DOWNLOAD_FAILED (502), never replays generation
  let genCountPersistent = 0;
  let dlCountPersistent = 0;
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => {
          genCountPersistent++;
          return makeFakeTurn([buildImageGenResponseFrame()]);
        },
        refreshAccessToken: async () => 'tok-b',
        downloadImage: async () => {
          dlCountPersistent++;
          const err = new Error('GENERATED_IMAGE_DOWNLOAD_AUTH');
          err.code = 'GENERATED_IMAGE_DOWNLOAD_AUTH';
          err.status = 502;
          err.generationCommitted = true;
          throw err;
        },
      }),
    (err) => err?.code === 'GENERATED_IMAGE_DOWNLOAD_FAILED' && err?.generationCommitted === true,
  );
  assert.equal(genCountPersistent, 1);
  assert.equal(dlCountPersistent, 2);

  // 3. Non-zero gRPC terminal endEvent preserves auth/quota/timeout semantics (P1-2)
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 16 }),
      }),
    (err) => err?.code === 'NATIVE_PERMISSION_OR_AUTH' && err?.status === 403,
  );
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 8 }),
      }),
    (err) => err?.code === 'NATIVE_QUOTA_EXHAUSTED' && err?.status === 429,
  );
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 4 }),
      }),
    (err) => err?.code === 'NATIVE_TURN_TIMEOUT' && err?.status === 504,
  );

  // 4. Malformed image block -> 502 NATIVE_IMAGE_RESPONSE_INVALID (P2-5, NOT 422 refusal)
  const truncatedBlock = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from('rc_bad')),
      m(2, m(1, Buffer.from('Some text'))),
      m(5, m(1, m(21, Buffer.from([0x0a, 0xff, 0xff])))), // truncated varint length inside ImageGenerationBlock
    ])),
    v(9, 1),
  ])));
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-a', normalizeImageGenerationRequest({ prompt: 'a cat' }), {
        openTurn: () => makeFakeTurn([truncatedBlock]),
      }),
    (err) => err?.code === 'NATIVE_IMAGE_RESPONSE_INVALID' && err?.status === 502,
  );

  // 5. Text-only refusal (no malformed frame) -> 422 IMAGE_GENERATION_NO_IMAGE
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-img-1', normalizeImageGenerationRequest({ prompt: 'blocked prompt' }), {
        openTurn: () =>
          makeFakeTurn([
            buildImageGenResponseFrame({
              includeImage: false,
              text: 'I cannot generate that image due to safety guidelines.',
            }),
          ]),
      }),
    (err) => err?.code === 'IMAGE_GENERATION_NO_IMAGE' && err?.status === 422,
  );
});

test('MCP dispatcher requires explicit UI capability (Antigravity clientInfo.name alone does NOT unlock app-only tools)', async () => {
  const dispatcher = createMcpDispatcher({
    toolHandlers: {
      tools: [
        { name: 'gemini_account', inputSchema: { type: 'object', properties: {} } },
        {
          name: 'gemini_account_ui_action',
          inputSchema: { type: 'object', properties: {} },
          _meta: { ui: { visibility: ['app'] } },
        },
      ],
      callTool: async (name) => ({ content: [{ type: 'text', text: `ran ${name}` }] }),
    },
  });

  // Antigravity client name WITHOUT UI extension -> app-only tool hidden & blocked
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'antigravity-cli', version: '1.0' }, capabilities: {} },
  });
  const listNoCap = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.deepEqual(listNoCap.result.tools.map((t) => t.name), ['gemini_account']);
  const callNoCap = await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: {} },
  });
  assert.equal(callNoCap.result.isError, true);

  // Explicit com.google.antigravity/ui capability -> app-only tool visible & callable
  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'com.google.antigravity/ui': {} } },
    },
  });
  const listWithCap = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
  assert.deepEqual(listWithCap.result.tools.map((t) => t.name), ['gemini_account', 'gemini_account_ui_action']);
});

test('Gateway POST /v1/images/generations and POST /mcp enforce prompt limit, output_path block, and inline size limit', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-gw-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-imggen-password',
  });
  store.updateSettings({ maxPromptBytes: 256 });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  const accounts = {
    list: () => [
      {
        id: 'acc_pro',
        enabled: true,
        status: 'ready',
        subscription: { tier: 'pro', rpc: 'GetUserStatus' },
      },
    ],
    get: () => ({ id: 'acc_pro', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async () => 'tok-gw-pro',
    recordProviderSuccess: () => {},
    close: () => {},
  };

  let capturedTurnOpts = null;
  let openTurnCount = 0;
  let nextDownloadBytes = TINY_PNG;
  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: (_token, opts) => {
      openTurnCount++;
      capturedTurnOpts = opts;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => ({
      data: nextDownloadBytes,
      mimeType: 'image/png',
      width: 2048,
      height: 2048,
    }),
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  // 1. POST /v1/images/generations happy path
  const res = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A golden dragon sticker', size: '1024x1024' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.model, 'nano-banana');
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].b64_json, TINY_PNG.toString('base64'));
  assert.equal(capturedTurnOpts.modeCategory, null);
  assert.equal(capturedTurnOpts.thinkingLevel, null);
  assert.equal(capturedTurnOpts.smartModelSelection, true);
  assert.equal(capturedTurnOpts.temporaryChat, true);

  // 2. Gateway maxPromptBytes (256) is enforced on raw UTF-8 body for /v1/images/generations
  const longPromptRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'a'.repeat(300) }),
  });
  assert.equal(longPromptRes.status, 413);
  assert.equal((await longPromptRes.json()).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(longPromptRes.headers.get('x-should-retry'), 'false');

  // 2b. Short text prompt + inline image pushing raw HTTP body > 256 bytes also hits 413 PROMPT_SIZE_LIMIT with 0 upstream calls
  const turnsBeforeInlineLimit = openTurnCount;
  const inlineOverLimitRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      prompt: 'Edit this',
      images: [`data:image/png;base64,${TINY_PNG.toString('base64')}`, `data:image/png;base64,${TINY_PNG.toString('base64')}`],
    }),
  });
  assert.equal(inlineOverLimitRes.status, 413);
  assert.equal((await inlineOverLimitRes.json()).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(openTurnCount, turnsBeforeInlineLimit);

  // 2c. Unsupported model on /v1/images/generations reports image models (not text-only models like gemini-carbon)
  const badModelRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A star', model: 'not-a-model' }),
  });
  assert.equal(badModelRes.status, 400);
  const badModelBody = await badModelRes.json();
  assert.equal(badModelBody.error.code, 'UNSUPPORTED_MODEL');
  assert.match(badModelBody.error.message, /nano-banana/);
  assert.doesNotMatch(badModelBody.error.message, /gemini-carbon/);

  // 2d. Gateway maxRequestImages < 4 caps reference images on /v1/images/generations
  store.updateSettings({ maxPromptBytes: 65536, maxRequestImages: 1 });
  const tooManyRefsRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      prompt: 'Combine',
      images: [
        `data:image/png;base64,${TINY_PNG.toString('base64')}`,
        `data:image/png;base64,${TINY_PNG.toString('base64')}`,
      ],
    }),
  });
  assert.equal(tooManyRefsRes.status, 413);
  assert.equal((await tooManyRefsRes.json()).error.code, 'IMAGE_COUNT_EXCEEDED');
  store.updateSettings({ maxPromptBytes: 256, maxRequestImages: 16 });

  // 3. response_format=url returns 400 UNSUPPORTED_RESPONSE_FORMAT
  const badRes = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A dragon', response_format: 'url' }),
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, 'UNSUPPORTED_RESPONSE_FORMAT');

  // 4. POST /mcp rejects custom output_path without calling upstream
  const turnsBefore = openTurnCount;
  const mcpOutPathRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'star', output_path: '/tmp/evil.png' } },
    }),
  });
  const mcpOutPathJson = await mcpOutPathRes.json();
  assert.equal(mcpOutPathJson.result.isError, true);
  assert.match(mcpOutPathJson.result.content[0].text, /output_path/i);
  assert.equal(openTurnCount, turnsBefore);

  // 5. POST /mcp happy path
  const mcpRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'A cute star', aspect_ratio: '16:9' } },
    }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpJson = await mcpRes.json();
  assert.equal(mcpJson.result.isError, undefined);
  assert.equal(mcpJson.result.content[1].type, 'image');
  assert.equal(mcpJson.result.content[1].data, TINY_PNG.toString('base64'));

  // 6. POST /mcp image > 10 MiB returns explicit error (P2-2, never silent text-only success)
  nextDownloadBytes = Buffer.alloc(10 * 1024 * 1024 + 16, 0x41);
  const mcpBigRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'gemini_generate_image', arguments: { prompt: 'huge png' } },
    }),
  });
  const mcpBigJson = await mcpBigRes.json();
  assert.equal(mcpBigJson.result.isError, true);
  assert.match(mcpBigJson.result.content[0].text, /MCP_IMAGE_RESPONSE_TOO_LARGE/);
});

test('standalone mcp-gemini-app enforces create-only output_path, hardlink/symlink refusal, gRPC 16 auth refresh, and pre-write cancellation', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-imggen-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const refPath = path.join(dir, 'ref.png');
  fs.writeFileSync(refPath, TINY_PNG);

  let authCalls = 0;
  let turnCalls = 0;
  let abortControllerForCancelTest = null;
  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async ({ forceRefresh } = {}) => {
        authCalls++;
        return {
          access: forceRefresh ? 'tok-fresh' : 'tok-stale',
          subscriptionTier: 'pro',
          subscriptionRpc: 'GetUserStatus',
          accountEpoch: 1,
        };
      },
    },
    defaultOutputDir: path.join(dir, 'out'),
    uploadImages: async (_token, imgs) => [{ blobId: 'blob_local_ref', mimeType: imgs[0].mimeType }],
    openTurn: (token) => {
      turnCalls++;
      // Return real terminal gRPC 16 endEvent (P1-2) instead of throwing a synthetic exception!
      if (token === 'tok-stale') {
        return makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 16 });
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => {
      if (abortControllerForCancelTest) {
        abortControllerForCancelTest.abort(new Error('Client cancelled right after download'));
      }
      return {
        data: TINY_PNG,
        mimeType: 'image/png',
        width: 2048,
        height: 2048,
      };
    },
  });

  // 1. Explicit new output_path + local reference image + gRPC 16 terminal auth refresh
  const customOut = path.join(dir, 'saved', 'dragon.png');
  const res = await handlers.callTool('gemini_generate_image', {
    prompt: 'Make it sparkle',
    aspect_ratio: '1:1',
    images: [{ path: refPath }],
    output_path: customOut,
  });
  assert.equal(res.isError, undefined);
  assert.equal(authCalls, 2);
  assert.equal(turnCalls, 2);
  assert.equal(res._meta.path, customOut);
  assert.deepEqual(fs.readFileSync(customOut), TINY_PNG);
  assert.equal(res.content[1].type, 'image');

  // 2. Existing file output_path refused (OUTPUT_FILE_EXISTS) and original content preserved (P1-1)
  const existingPath = path.join(dir, 'existing.txt');
  fs.writeFileSync(existingPath, 'keep-me-intact');
  const existingRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Do not overwrite',
    output_path: existingPath,
  });
  assert.equal(existingRes.isError, true);
  assert.match(existingRes.content[0].text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  // 3. Hard-link output_path refused (OUTPUT_FILE_EXISTS) and original content preserved (P1-1)
  const hardlinkPath = path.join(dir, 'hardlink.txt');
  fs.linkSync(existingPath, hardlinkPath);
  const hardlinkRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Do not overwrite hardlink',
    output_path: hardlinkPath,
  });
  assert.equal(hardlinkRes.isError, true);
  assert.match(hardlinkRes.content[0].text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  // 4. Symlink output_path refused (O_EXCL | O_NOFOLLOW)
  const symlinkPath = path.join(dir, 'link.png');
  fs.symlinkSync(customOut, symlinkPath);
  const symRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Try symlink',
    output_path: symlinkPath,
  });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0].text, /OUTPUT_FILE_EXISTS|IMAGE_SAVE_FAILED/);

  // 5. Cancellation right after download prevents writing output_path (P2-6)
  const cancelOut = path.join(dir, 'never-written.png');
  abortControllerForCancelTest = new AbortController();
  const cancelRes = await handlers.callTool(
    'gemini_generate_image',
    { prompt: 'Cancelled before save', output_path: cancelOut },
    { signal: abortControllerForCancelTest.signal },
  );
  abortControllerForCancelTest = null;
  assert.equal(cancelRes.isError, true);
  assert.match(cancelRes.content[0].text, /REQUEST_CANCELLED/);
  assert.equal(fs.existsSync(cancelOut), false);

  // 6. Standalone MCP rejects >4 reference images BEFORE reading any local files or calling upstream
  const turnsBeforeTooMany = turnCalls;
  const authBeforeTooMany = authCalls;
  const tooManyLocalRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Too many refs',
    images: [
      { path: path.join(dir, 'nonexistent-1.png') },
      { path: path.join(dir, 'nonexistent-2.png') },
      { path: path.join(dir, 'nonexistent-3.png') },
      { path: path.join(dir, 'nonexistent-4.png') },
      { path: path.join(dir, 'nonexistent-5.png') },
    ],
  });
  assert.equal(tooManyLocalRes.isError, true);
  assert.match(tooManyLocalRes.content[0].text, /IMAGE_COUNT_EXCEEDED/);
  assert.equal(turnCalls, turnsBeforeTooMany);
  assert.equal(authCalls, authBeforeTooMany);
});

test('Post-image stream failure marks generationCommitted, blocks Gateway failover replay, and sets X-Should-Retry: false', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-commit-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-commit-password',
  });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  const accounts = {
    list: () => [
      { id: 'acc_a', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
      { id: 'acc_b', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    ],
    get: (id) => ({ id, enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async (id) => `tok-${id}`,
    recordProviderSuccess: () => {},
    close: () => {},
  };

  let openTurnCount = 0;
  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: () => {
      openTurnCount += 1;
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: buildImageGenResponseFrame() };
          throw Object.assign(new Error('Late stream reset'), {
            code: 'NATIVE_STREAM_FAILED',
            status: 502,
          });
        })(),
        cancel() {},
      };
    },
    downloadGeneratedImage: async () => ({
      data: TINY_PNG,
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
    }),
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const res = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ prompt: 'A crystal dragon' }),
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  assert.equal(openTurnCount, 1);
});

function buildImageGenFrameVariant({
  url = SAMPLE_GG_DL_URL,
  completed = true,
  text = '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
  includeImage = true,
  field2OnlyUrl = null,
  imageIdOnly = null,
} = {}) {
  const genImgParts = [];
  if (includeImage && url) {
    const dims = Buffer.concat([v(1, 1024), v(2, 1024), v(3, TINY_PNG.length)]);
    const asset = Buffer.concat([m(4, Buffer.from(url)), m(12, Buffer.from('image/png')), m(16, dims)]);
    const content31 = Buffer.concat([m(1, m(4, asset)), m(4, m(19, Buffer.from('imagen_default.ultra'))), m(9, Buffer.from('im_var_1'))]);
    genImgParts.push(m(1, Buffer.from(url)), m(3, m(1, content31)), m(8, m(12, Buffer.from('image/png'))), m(10, Buffer.from('im_var_1')));
  } else if (field2OnlyUrl) {
    genImgParts.push(m(2, Buffer.from(field2OnlyUrl)));
  } else if (imageIdOnly) {
    genImgParts.push(m(10, Buffer.from(imageIdOnly)));
  }
  const modelParts = [m(1, Buffer.from('rc_img_var')), m(2, m(1, Buffer.from(text)))];
  if (genImgParts.length) {
    modelParts.push(m(5, m(1, m(21, m(1, Buffer.concat(genImgParts))))));
  }
  const innerParts = [m(1, Buffer.concat(modelParts)), m(30, Buffer.from('Used Nano Banana 3 model')), m(52, Buffer.from('Nano Banana 3'))];
  if (completed) innerParts.push(v(9, 1));
  return m(1003, m(1, Buffer.concat(innerParts)));
}

function makeControllableTurn() {
  const queue = [];
  let waiting = null;
  let closed = false;
  let cancelled = false;
  return {
    get cancelled() { return cancelled; },
    push(ev) {
      if (closed) return;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.resolve({ value: ev, done: false });
      } else {
        queue.push({ ok: true, value: ev });
      }
    },
    fail(err) {
      if (closed) return;
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.reject(err);
      } else {
        queue.push({ ok: false, error: err });
      }
    },
    end() {
      if (closed) return;
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.resolve({ done: true });
      }
    },
    turn: {
      events: {
        [Symbol.asyncIterator]() { return this; },
        next() {
          if (queue.length) {
            const item = queue.shift();
            return item.ok ? Promise.resolve({ value: item.value, done: false }) : Promise.reject(item.error);
          }
          if (closed) return Promise.resolve({ done: true });
          return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
        },
      },
      cancel() {
        cancelled = true;
        closed = true;
        if (waiting) {
          const w = waiting;
          waiting = null;
          w.resolve({ done: true });
        }
      },
    },
  };
}

test('Image media turn completion: post_complete grace, post_asset idle with duplicate frames, placeholder wait, refusal grace, and late error preservation', async () => {
  const req = normalizeImageGenerationRequest({ prompt: 'A chibi dragon' });

  // 1. Image + completed=true, stream never sends END -> completes via complete_grace and downloads
  {
    const ctrl = makeControllableTurn();
    const diag = createMediaDiagnostics();
    let downloads = 0;
    const promise = runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 30,
      postAssetIdleMs: 500,
      timeoutMs: 5000,
      diagnostics: diag,
      openTurn: (_tok, opts) => {
        opts.onHeaders?.();
        setTimeout(() => ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ completed: true }) }), 5);
        return ctrl.turn;
      },
      downloadImage: async () => {
        downloads++;
        return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
      },
    });
    const out = await promise;
    assert.equal(out.images.length, 1);
    assert.equal(downloads, 1);
    assert.equal(ctrl.cancelled, true);
    const snap = diag.snapshot();
    assert.equal(snap.exitReason, 'complete_grace');
    assert.equal(snap.wireEnded, false);
    assert.equal(snap.modelCompleted, true);
    assert.equal(snap.generationCommitted, true);
  }

  // 2. Asset without completed=true + repeated duplicate frames -> duplicate frames do NOT extend postAssetIdleMs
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
      downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
    });
    if (timer) clearInterval(timer);
    assert.equal(out.images.length, 1);
    assert.equal(diag.snapshot().exitReason, 'asset_idle');
    assert.equal(diag.snapshot().wireEnded, false);
  }

  // 3. Progress text (completed=false) -> completed placeholder -> delayed real image -> does NOT prematurely fail as no-image (P1-01)
  {
    const ctrl = makeControllableTurn();
    const out = await runNativeImageGeneration('tok-ok', req, {
      postCompleteGraceMs: 30,
      postAssetIdleMs: 500,
      timeoutMs: 5000,
      openTurn: () => {
        ctrl.push({
          type: 'frame',
          bytes: buildImageGenFrameVariant({
            includeImage: false,
            completed: false,
            text: 'Generating your chibi dragon now...',
          }),
        });
        setTimeout(() => {
          ctrl.push({
            type: 'frame',
            bytes: buildImageGenFrameVariant({
              includeImage: false,
              completed: true,
              text: '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
            }),
          });
        }, 5);
        setTimeout(() => {
          ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ includeImage: true, completed: true }) });
        }, 70);
        return ctrl.turn;
      },
      downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
    });
    assert.equal(out.images.length, 1);
  }

  // 4. Clean refusal text + completed=true, stream never closes -> exits via complete_grace with IMAGE_GENERATION_NO_IMAGE
  {
    const ctrl = makeControllableTurn();
    await assert.rejects(
      () =>
        runNativeImageGeneration('tok-ok', req, {
          postCompleteGraceMs: 30,
          postAssetIdleMs: 500,
          timeoutMs: 5000,
          openTurn: () => {
            ctrl.push({
              type: 'frame',
              bytes: buildImageGenFrameVariant({
                includeImage: false,
                completed: true,
                text: 'I cannot generate that image due to policy.',
              }),
            });
            return ctrl.turn;
          },
        }),
      (err) => err?.code === 'IMAGE_GENERATION_NO_IMAGE' && err?.status === 422 && /cannot generate/i.test(err.publicMessage),
    );
  }

  // 5. Asset followed by late gRPC 8 BEFORE grace expires -> preserves NATIVE_QUOTA_EXHAUSTED + generationCommitted=true
  {
    const ctrl = makeControllableTurn();
    await assert.rejects(
      () =>
        runNativeImageGeneration('tok-ok', req, {
          postCompleteGraceMs: 200,
          postAssetIdleMs: 500,
          timeoutMs: 5000,
          openTurn: () => {
            ctrl.push({ type: 'frame', bytes: buildImageGenFrameVariant({ completed: true }) });
            setTimeout(() => {
              ctrl.push({ type: 'end', httpStatus: 200, grpcStatus: 8 });
              ctrl.end();
            }, 20);
            return ctrl.turn;
          },
        }),
      (err) => err?.code === 'NATIVE_QUOTA_EXHAUSTED' && err?.generationCommitted === true,
    );
  }

  // 6. Field-2-only and imageId-only frames set hasGeneratedImageEvidence=true without inventing downloadable URL
  {
    const f2 = buildImageGenFrameVariant({ includeImage: false, field2OnlyUrl: SAMPLE_GG_DL_URL });
    const inner2 = parse(parse(f2)[0].payload)[0].payload;
    const dec2 = decodeGeneratedImagesDetailed(parse(inner2));
    assert.equal(dec2.images.length, 0);
    assert.equal(dec2.hasGeneratedImageEvidence, true);

    const fId = buildImageGenFrameVariant({ includeImage: false, imageIdOnly: 'im_only_1' });
    const innerId = parse(parse(fId)[0].payload)[0].payload;
    const decId = decodeGeneratedImagesDetailed(parse(innerId));
    assert.equal(decId.images.length, 0);
    assert.equal(decId.hasGeneratedImageEvidence, true);
  }
});

test('I2I shared upload recovery: intra-batch dedup, blobCache reuse, and bounded RESET retry with concurrency=1', async () => {
  const TINY_PNG_B = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const PNG_B_DATA_URL = `data:image/png;base64,${TINY_PNG_B.toString('base64')}`;
  const req = normalizeImageGenerationRequest({
    prompt: 'Turnaround sheet',
    images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, PNG_B_DATA_URL],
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
        // First image succeeds via onUploaded before session RESET; second must be retried alone at concurrency=1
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
  // Batch dedup reduced 3 images (2 identical + 1 distinct) to 2 on attempt 1, then 1 remaining on attempt 2 at concurrency=1
  assert.deepEqual(uploadCalls, [
    { count: 2, concurrency: undefined },
    { count: 1, concurrency: 1 },
  ]);

  // Second call on same account + token hits blobCache -> ZERO upload calls
  const out2 = await runNativeImageGeneration('tok-shared', req, {
    accountId: 'acc_1',
    blobCache,
    uploadImages: async () => {
      throw new Error('should have hit blobCache');
    },
    openTurn: (_tok, opts) => {
      assert.equal(opts.images.length, 3);
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  assert.equal(out2.images.length, 1);

  // Third call hits stale cached blob and upstream rejects pre-frame with NATIVE_PRECONDITION_REQUIRED -> evicts cache without replaying (P2-03)
  assert.ok(blobCache.size > 0);
  await assert.rejects(
    () =>
      runNativeImageGeneration('tok-shared', req, {
        accountId: 'acc_1',
        blobCache,
        uploadImages: async () => {
          throw new Error('should not re-upload inside same turn');
        },
        openTurn: () => makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 9 }),
      }),
    (err) => err?.code === 'NATIVE_PRECONDITION_REQUIRED',
  );
  assert.equal(blobCache.size, 0);
});

test('Gateway /mcp media diagnostics: descriptive phase timeout (no duplicate [CODE] CODE), OAuth abort, post-commit replay block, and MCP_IMAGE_RESPONSE_TOO_LARGE committed', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-imggen-diag-')));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({
    directory: dir,
    adminPassword: 'synthetic-diag-password',
  });
  store.updateSettings({ timeoutMs: 1000 });
  const createdKey = store.createKey('test');
  const rawKey = createdKey.key ?? createdKey;

  let mode = 'pre_frame_hang';
  let openTurns = 0;
  const accounts = {
    list: () => [
      { id: 'acc_1', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
      { id: 'acc_2', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    ],
    get: (id) => ({ id, enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
    getValidAccessToken: async (id, opts) => {
      if (mode === 'auth_hang') {
        await new Promise(() => {});
      }
      if (mode === 'download_refresh_hang' && opts?.forceRefresh) {
        await new Promise(() => {});
      }
      return `tok-${id}`;
    },
    recordProviderSuccess: () => {},
    close: () => {},
  };

  const gw = createGateway({
    store,
    accounts,
    allowFailover: true,
    openTurn: (_tok, opts) => {
      openTurns++;
      if (mode === 'pre_frame_hang') {
        opts.onHeaders?.();
        const ctrl = makeControllableTurn();
        return ctrl.turn;
      }
      if (mode === 'untagged_post_commit_download_err') {
        return makeFakeTurn([buildImageGenResponseFrame()]);
      }
      if (mode === 'oversized_mcp_image') {
        return makeFakeTurn([buildImageGenResponseFrame()]);
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => {
      if (mode === 'download_refresh_hang') {
        throw Object.assign(new Error('auth expired'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
      }
      if (mode === 'untagged_post_commit_download_err') {
        // Deliberately throw a transient-coded error WITHOUT generationCommitted to prove
        // executeCommittedNativeMedia stamps generationCommitted BEFORE pool.planRetry() runs.
        throw Object.assign(new Error('transient download failure'), { code: 'NATIVE_STREAM_FAILED', status: 502 });
      }
      if (mode === 'oversized_mcp_image') {
        return { data: Buffer.alloc(10 * 1024 * 1024 + 16), mimeType: 'image/png', width: 4096, height: 4096 };
      }
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const callMcp = async (id, args) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'gemini_generate_image', arguments: args },
      }),
    });
    return { res, body: await res.json() };
  };

  // 1. Pre-frame hang produces descriptive phase timeout (NEVER `[NATIVE_TURN_TIMEOUT] NATIVE_TURN_TIMEOUT`)
  mode = 'pre_frame_hang';
  const r1 = await callMcp(1, { prompt: 'Test pre-frame stall' });
  assert.equal(r1.res.status, 200);
  assert.equal(r1.body.result.isError, true);
  const text1 = r1.body.result.content[0].text;
  assert.match(text1, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out waiting for the first upstream response frame/);
  assert.doesNotMatch(text1, /\[NATIVE_TURN_TIMEOUT\] NATIVE_TURN_TIMEOUT/);

  // 2. OAuth hang aborts cleanly at timeoutMs with auth phase
  mode = 'auth_hang';
  const r2 = await callMcp(2, { prompt: 'Test auth hang' });
  assert.equal(r2.body.result.isError, true);
  assert.match(r2.body.result.content[0].text, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out while refreshing OAuth credentials/);

  // 3. Untagged transient error after Phase 1 commit does NOT failover to acc_2 (openTurns increases by only 1)
  mode = 'untagged_post_commit_download_err';
  const beforeUntagged = openTurns;
  const r3 = await callMcp(3, { prompt: 'Test post-commit boundary' });
  assert.equal(r3.body.result.isError, true);
  assert.equal(r3.res.headers.get('x-should-retry'), 'false');
  assert.equal(r3.body.result._meta?.generationCommitted, true);
  assert.equal(openTurns - beforeUntagged, 1);

  // 4. MCP_IMAGE_RESPONSE_TOO_LARGE marks generationCommitted + X-Should-Retry: false
  mode = 'oversized_mcp_image';
  const r4 = await callMcp(4, { prompt: 'Test oversized image' });
  assert.equal(r4.body.result.isError, true);
  assert.equal(r4.res.headers.get('x-should-retry'), 'false');
  assert.equal(r4.body.result._meta?.generationCommitted, true);
  assert.match(r4.body.result.content[0].text, /^\[MCP_IMAGE_RESPONSE_TOO_LARGE\]/);

  // 5. Download OAuth forceRefresh hang aborts at timeoutMs with committed timeout semantics (P2-02)
  mode = 'download_refresh_hang';
  const beforeRefreshHang = openTurns;
  const r5 = await callMcp(5, { prompt: 'Test download refresh hang' });
  assert.equal(r5.body.result.isError, true);
  assert.equal(r5.res.headers.get('x-should-retry'), 'false');
  assert.equal(r5.body.result._meta?.generationCommitted, true);
  assert.equal(openTurns - beforeRefreshHang, 1);
  assert.match(r5.body.result.content[0].text, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out while downloading/);

  // 6. Standalone MCP post-commit file-save failure marks generationCommitted & retryable: false (P2-04)
  const racePath = path.join(dir, 'race-save.png');
  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({
        access: 'tok-mcp-save',
        accountKey: 'acc_save',
        accountEpoch: 1,
        subscriptionTier: 'pro',
        subscriptionRpc: 'GetUserStatus',
      }),
    },
    defaultOutputDir: dir,
    openTurn: () => makeFakeTurn([buildImageGenResponseFrame()]),
    downloadGeneratedImage: async () => {
      // Simulate file appearing after preflight check so saveGeneratedImageFile fails post-commit
      fs.writeFileSync(racePath, 'occupied');
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });
  const saveFailRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Post-commit save failure',
    output_path: racePath,
  });
  assert.equal(saveFailRes.isError, true);
  assert.equal(saveFailRes._meta?.generationCommitted, true);
  assert.equal(saveFailRes._meta?.retryable, false);
});

test('Image quality routing: auto prefers Pro/Ultra (2K) with fallback, high/hd strictly requires confirmed Pro/Ultra, standard prefers Free/Plus, and enforces Direct/Gateway-Mode parity', async (t) => {
  // 1. Normalization & alias validation (P2-04: empty string rejected; MCP rejects null too)
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube' }).quality, 'auto');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: null }).quality, 'auto');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: 'HD' }).quality, 'high');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: 'high' }).quality, 'high');
  assert.equal(normalizeImageGenerationRequest({ prompt: 'cube', quality: 'standard' }).quality, 'standard');
  for (const bad of ['', '   ', '4k', false, '__proto__']) {
    assert.throws(
      () => normalizeImageGenerationRequest({ prompt: 'cube', quality: bad }),
      (err) => err?.code === 'INVALID_IMAGE_QUALITY' && err?.status === 400,
    );
  }
  assert.throws(
    () => normalizeImageGenerationRequest({ prompt: 'cube', quality: null }, { allowNullQuality: false }),
    (err) => err?.code === 'INVALID_IMAGE_QUALITY' && err?.status === 400,
  );

  // 2. Mixed-tier Gateway pool: free + plus + 2 pro + unconfirmed unknown + plus-with-error-status (P1-01)
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'img-quality-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-password-img-quality' });
  const nowIso = new Date().toISOString();
  const makeOfficialSub = (nativeTier, status = 'ok') => ({
    source: 'official',
    provider: 'google-robin',
    rpc: 'GetUserStatus',
    status,
    nativeTier,
    updatedAt: nowIso,
    lastAttemptAt: nowIso,
  });
  store.data.accounts.push(
    { id: 'acc-free-1', label: 'Free 1', enabled: true, status: 'ready', refreshToken: 'r-free1', createdAt: Date.now(), subscription: makeOfficialSub(1) },
    { id: 'acc-free-2', label: 'Free 2', enabled: true, status: 'ready', refreshToken: 'r-free2', createdAt: Date.now(), subscription: makeOfficialSub(1) },
    { id: 'acc-plus-1', label: 'Plus 1', enabled: true, status: 'ready', refreshToken: 'r-plus', createdAt: Date.now(), subscription: makeOfficialSub(4) },
    { id: 'acc-plus-err', label: 'Plus Err', enabled: true, status: 'ready', refreshToken: 'r-plus-err', createdAt: Date.now(), subscription: makeOfficialSub(4, 'error') },
    { id: 'acc-unk-1', label: 'Unknown 1', enabled: true, status: 'ready', refreshToken: 'r-unk', createdAt: Date.now() },
    { id: 'acc-pro-1', label: 'Pro 1', enabled: true, status: 'ready', refreshToken: 'r-pro1', createdAt: Date.now(), subscription: makeOfficialSub(2) },
    { id: 'acc-pro-2', label: 'Pro 2', enabled: true, status: 'ready', refreshToken: 'r-pro2', createdAt: Date.now(), subscription: makeOfficialSub(2) },
  );
  store.save();
  const key = store.createKey('img-quality-key');

  const hitTokens = [], downloadQualities = [];
  let failProQuota = false;
  const accounts = new Accounts(store, {
    refresh: async () => ({ accessToken: 'unused', expiresInSeconds: 3600 }),
    quotaFetch: async () => ({ payload: Buffer.alloc(0), observedAt: nowIso }),
  });
  accounts.getValidAccessToken = async (id) => `tok-${id}`;

  const app = createGateway({
    store,
    accounts,
    allowFailover: true,
    allowQuotaFailover: true,
    openTurn: (token) => {
      hitTokens.push(token);
      if (failProQuota && token.startsWith('tok-acc-pro-')) {
        return {
          cancel() {},
          events: (async function* () {
            yield { type: 'end', httpStatus: 429, grpcStatus: 8 };
          })(),
        };
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async (_url, _token, options) => {
      downloadQualities.push(options.quality);
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const postImg = async (body) => {
    const res = await fetch(`${base}/v1/images/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };

  // 2a. Default quality ("auto"): deterministically round-robins across Pro accounts only, sets headers, and omits non-OpenAI quality field from JSON body (P2-01).
  hitTokens.length = 0;
  for (let i = 0; i < 4; i++) {
    const r = await postImg({ prompt: `auto ${i}` });
    assert.equal(r.status, 200);
    assert.equal(Object.hasOwn(r.body, 'quality'), false, 'REST JSON body must stay OpenAI ImagesResponse schema-clean');
    assert.equal(r.headers.get('x-gemini-image-quality'), 'auto');
    assert.equal(r.headers.get('x-gemini-image-quality-routing'), 'high_first');
  }
  assert.equal(hitTokens.every((tok) => tok.startsWith('tok-acc-pro-')), true, `auto must prefer Pro/Ultra: ${hitTokens}`);
  assert.equal(new Set(hitTokens).size, 2, 'auto must round-robin across both Pro accounts');

  // Confirmed Jio uses only standard downloads, including auto fallback. Keep
  // the requested quality intact and never spend quota for an ineligible high call.
  const jio = store.data.accounts.find(a => a.id === 'acc-pro-1');
  jio.subscription.nativePromo = 2;
  for (const quality of ['auto', 'high', 'hd']) {
    assert.equal((await postImg({prompt:'mixed',quality})).status,200);
    assert.equal(hitTokens.at(-1),'tok-acc-pro-2');
    assert.notEqual(downloadQualities.at(-1),'standard');
  }
  for (const a of store.data.accounts) a.enabled = a === jio;
  hitTokens.length = 0;
  assert.equal((await postImg({prompt:'strict',quality:'high'})).status,503);
  assert.equal(hitTokens.length,0);
  for (const quality of ['auto','standard']) {
    const r = await postImg({prompt:'fallback',quality});
    assert.equal(r.status,200);
    assert.equal(r.headers.get('x-gemini-image-quality'),quality);
    assert.equal(hitTokens.at(-1),'tok-acc-pro-1');
    assert.equal(downloadQualities.at(-1),'standard');
  }
  delete jio.subscription.nativePromo;
  for (const a of store.data.accounts) a.enabled = true;

  // 2b. Alternating auto <-> standard round-robins fairly across BOTH Pro accounts AND BOTH Free accounts (preserving Plus for Veo), then spills to Plus when Free is unavailable.
  hitTokens.length = 0;
  const autoHits = [];
  const stdHits = [];
  for (let i = 0; i < 4; i++) {
    const ra = await postImg({ prompt: `alt-auto-${i}` });
    assert.equal(ra.status, 200);
    autoHits.push(hitTokens.at(-1));
    const rs = await postImg({ prompt: `alt-std-${i}`, quality: 'standard' });
    assert.equal(rs.status, 200);
    assert.equal(rs.headers.get('x-gemini-image-quality'), 'standard');
    assert.equal(rs.headers.get('x-gemini-image-quality-routing'), 'standard_first');
    stdHits.push(hitTokens.at(-1));
  }
  assert.equal(autoHits.every((tok) => tok.startsWith('tok-acc-pro-')), true);
  assert.equal(new Set(autoHits).size, 2, `alternating auto must hit both Pro accounts: ${autoHits}`);
  assert.equal(stdHits.every((tok) => tok === 'tok-acc-free-1' || tok === 'tok-acc-free-2'), true, `standard must consume Free before Plus: ${stdHits}`);
  assert.equal(new Set(stdHits).size, 2, `alternating standard must round-robin across both Free accounts: ${stdHits}`);

  // When all Free accounts are disabled, quality="standard" spills cleanly to Plus before Unknown/Pro.
  for (const acc of store.data.accounts) {
    if (acc.id.startsWith('acc-free-')) acc.enabled = false;
  }
  const stdPlusRes = await postImg({ prompt: 'std spillover to plus', quality: 'standard' });
  assert.equal(stdPlusRes.status, 200);
  assert.equal(hitTokens.at(-1), 'tok-acc-plus-1', 'standard must spill from Free to Plus before Unknown/Pro');
  for (const acc of store.data.accounts) {
    if (acc.id.startsWith('acc-free-')) acc.enabled = true;
  }

  // 2c. quality="high" / "hd": when all Pro accounts hit 429, NEVER falls back to Free, Plus, Plus-error, or Unknown (P1-01)!
  failProQuota = true;
  hitTokens.length = 0;
  const highQuotaRes = await postImg({ prompt: 'need 2k', quality: 'hd' });
  assert.equal(highQuotaRes.status, 429);
  assert.equal(
    hitTokens.every((tok) => tok.startsWith('tok-acc-pro-')),
    true,
    `high/hd must never fail over to Free/Plus/Unknown: ${hitTokens}`,
  );

  // 2d. quality="auto" DOES gracefully fall back when Pro is exhausted!
  hitTokens.length = 0;
  const autoFallbackRes = await postImg({ prompt: 'auto fallback', quality: 'auto' });
  assert.equal(autoFallbackRes.status, 200);
  assert.equal(
    hitTokens.some((tok) => !tok.startsWith('tok-acc-pro-')),
    true,
    `auto must fall back when Pro is exhausted: ${hitTokens}`,
  );

  // 2e. Pool with ONLY Free, Plus, Plus-error, and Unknown (no confirmed Pro/Ultra): quality="high" fails fast with 503 NO_AVAILABLE_ACCOUNTS (P1-01)!
  failProQuota = false;
  for (const acc of store.data.accounts) {
    if (acc.id.startsWith('acc-pro-')) acc.enabled = false;
  }
  store.save();
  hitTokens.length = 0;
  const noHighRes = await postImg({ prompt: 'strict 2k', quality: 'high' });
  assert.equal(noHighRes.status, 503);
  assert.equal(noHighRes.body.error.code, 'NO_AVAILABLE_ACCOUNTS');
  assert.equal(hitTokens.length, 0);

  // 2f. HTTP /mcp gemini_generate_image honors quality="high" (fails closed), rejects null/"" (P2-04), and reports _meta.quality.
  const mcpCall = async (id, args) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'gemini_generate_image', arguments: args } }),
    });
    return await res.json();
  };
  const mcpHigh = await mcpCall(101, { prompt: 'mcp high', quality: 'high' });
  assert.equal(mcpHigh.result.isError, true);
  assert.match(mcpHigh.result.content[0].text, /NO_AVAILABLE_ACCOUNTS/);
  const mcpNullQ = await mcpCall(102, { prompt: 'mcp null', quality: null });
  assert.equal(mcpNullQ.result.isError, true);
  assert.match(mcpNullQ.result.content[0].text, /INVALID_IMAGE_QUALITY/);
  const mcpStd = await mcpCall(103, { prompt: 'mcp std', quality: 'standard' });
  assert.equal(mcpStd.result.isError, undefined);
  assert.equal(mcpStd.result._meta.quality, 'standard');

  // 3. Standalone mcp-gemini-app Direct OAuth mode: rejects high on Free, Plus, AND unconfirmed Unknown (P1-01),
  //    AND re-verifies tier after pre-commit 401 refresh so Pro->Plus downgrade never generates (P1-02).
  let directOpenCalls = 0;
  for (const [tier, rpc, expectedCode] of [
    ['free', 'GetUserStatus', /IMAGE_QUALITY_REQUIRES_PRO/],
    ['plus', 'GetUserStatus', /IMAGE_QUALITY_REQUIRES_PRO/],
    ['unknown', null, /IMAGE_QUALITY_TIER_UNCONFIRMED/],
  ]) {
    const directHandlers = createMcpToolHandlers({
      authManager: {
        getValidCredential: async () => ({
          access: `tok-direct-${tier}`,
          accountKey: `acc_${tier}`,
          accountEpoch: 1,
          subscriptionTier: tier,
          subscriptionRpc: rpc,
        }),
      },
      defaultOutputDir: dir,
      openTurn: () => {
        directOpenCalls++;
        return makeFakeTurn([buildImageGenResponseFrame()]);
      },
      downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
    });
    const rejected = await directHandlers.callTool('gemini_generate_image', { prompt: 'need 2k', quality: 'hd' });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, expectedCode);
    assert.equal(directOpenCalls, 0);
  }

  // P1-02: Direct Pro -> 401 before commit -> forceRefresh returns Plus -> rejected before 2nd openTurn!
  let refreshDowngradeTurns = 0;
  const downgradeHandlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async ({ forceRefresh } = {}) => ({
        access: forceRefresh ? 'tok-refreshed-plus' : 'tok-initial-pro',
        accountKey: 'acc_pro_downgraded',
        accountEpoch: 1,
        subscriptionTier: forceRefresh ? 'plus' : 'pro',
        subscriptionRpc: 'GetUserStatus',
      }),
    },
    defaultOutputDir: dir,
    openTurn: () => {
      refreshDowngradeTurns++;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
        })(),
      };
    },
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  const downgradeRes = await downgradeHandlers.callTool('gemini_generate_image', { prompt: 'need 2k', quality: 'hd' });
  assert.equal(downgradeRes.isError, true);
  assert.match(downgradeRes.content[0].text, /IMAGE_QUALITY_REQUIRES_PRO/);
  assert.equal(refreshDowngradeTurns, 1, 'must NOT open a second turn after refresh reveals Plus tier');

  // 4. MCP Gateway Mode: rejects legacy gateway missing X-Gemini-Image-Quality-Routing=confirmed_high_res on quality="high" with generationCommitted=true (P1-03),
  //    and succeeds cleanly against updated gateway acknowledging confirmed_high_res.
  const { createGatewayClient } = await import('../extensions/mcp/gateway-client.js');
  const legacyClient = createGatewayClient({
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          created: 1,
          model: 'nano-banana',
          data: [{ b64_json: TINY_PNG.toString('base64'), mime_type: 'image/png', width: 1024, height: 1024 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  await assert.rejects(
    legacyClient.runImageGeneration({
      url: 'http://127.0.0.1:49688',
      apiKey: 'k',
      body: { prompt: 'strict 2k', quality: 'high', response_format: 'b64_json' },
    }),
    (err) => err?.code === 'GATEWAY_IMAGE_QUALITY_UNSUPPORTED' && err?.generationCommitted === true,
  );
  // Updated gateway header succeeds cleanly:
  for (const acc of store.data.accounts) {
    if (acc.id === 'acc-pro-1') acc.enabled = true;
  }
  store.save();
  const realClient = createGatewayClient();
  const acked = await realClient.runImageGeneration({
    url: base,
    apiKey: key.key,
    body: { prompt: 'strict 2k ack', quality: 'high', response_format: 'b64_json' },
  });
  assert.equal(acked.model, 'nano-banana');
  assert.ok(acked.data.length > 0);
});
