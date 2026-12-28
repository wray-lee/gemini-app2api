import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { decodeConversationTurnVideosDetailed } from '../native-wire/robin-video.mjs';
import {
  TINY_PNG,
  TINY_PNG_DATA_URL,
  TINY_GIF,
  makeValidMp4Bytes,
  makeFakeTurn,
  makeVideoProcessQueryFrame,
  makeGetConversationTurnPayload,
  installIsolatedMediaHome,
  setupMediaGateway,
} from './helpers/native-media-helpers.mjs';
import {
  MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
  MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES,
} from '../src/gateway/native-video-generation.mjs';

installIsolatedMediaHome();

test('Gateway POST /v1/videos/generations, POST /mcp gemini_generate_video, and committed X-Should-Retry: false', async (t) => {
  const mp4 = makeValidMp4Bytes();
  let openCount = 0;
  let forceDownloadFail = false;
  let forceHugeMp4 = false;
  const deletedConversations = [];

  const { postJson, callMcp } = await setupMediaGateway(t, {
    prefix: 'gw-video-test-',
    settings: { maxPromptBytes: 256 },
    accountList: [
      { id: 'acc-1', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
      { id: 'acc-2', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
    ],
    videoPollIntervalMs: 1,
    openTurn: (_token, opts) => {
      openCount++;
      assert.equal(opts.nativeToolMode, 'video_generation');
      assert.equal(opts.temporaryChat, false);
      return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]);
    },
    pollVideoTurn: async () => decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' })),
    deleteConversation: async (_token, convId) => { deletedConversations.push(convId); return { ok: true }; },
    downloadGeneratedVideo: async () => {
      if (forceDownloadFail) throw Object.assign(new Error('download boom'), { code: 'GENERATED_VIDEO_DOWNLOAD_FAILED', status: 502, generationCommitted: true });
      if (forceHugeMp4) return { data: Buffer.alloc(MAX_HTTP_MCP_INLINE_VIDEO_BYTES + 16), mimeType: 'video/mp4', filename: 'huge.mp4' };
      return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
    },
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });

  const rTooBig = await postJson('/v1/videos/generations', { prompt: 'a'.repeat(300) });
  assert.equal(rTooBig.status, 413);
  assert.equal(rTooBig.headers.get('x-should-retry'), 'false');

  const r1 = await postJson('/v1/videos/generations', { prompt: 'Neon rain alley', aspect_ratio: '9:16', include_thumbnail: true });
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
  assert.equal(Buffer.from(j1.data[0].thumbnail_b64_json, 'base64').equals(TINY_PNG), true);
  assert.deepEqual(deletedConversations, ['c_veo_123']);

  openCount = 0;
  forceDownloadFail = true;
  const rFail = await postJson('/v1/videos/generations', { prompt: 'No double burn' });
  forceDownloadFail = false;
  assert.equal(rFail.status, 502);
  assert.equal(rFail.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  const mcpBadPath = await callMcp(1, 'gemini_generate_video', { prompt: 'x', output_path: '/tmp/nope.mp4' });
  assert.equal(mcpBadPath.body.result.isError, true);
  assert.match(mcpBadPath.body.result.content[0].text, /OUTPUT_PATH_DISABLED|stdio MCP/i);

  const mcpOk = await callMcp(2, 'gemini_generate_video', { prompt: 'Mountain sunrise', include_thumbnail: true });
  assert.notEqual(mcpOk.body.result.isError, true);
  assert.equal(mcpOk.body.result.content[1].type, 'resource');
  assert.equal(mcpOk.body.result.content[1].resource.mimeType, 'video/mp4');
  assert.equal(mcpOk.body.result.content[2].type, 'image');
  assert.equal(mcpOk.body.result._meta.width, 1280);

  forceHugeMp4 = true;
  const mcpHuge = await callMcp(3, 'gemini_generate_video', { prompt: 'Too big' });
  forceHugeMp4 = false;
  assert.equal(mcpHuge.res.status, 200);
  assert.equal(mcpHuge.res.headers.get('x-should-retry'), 'false');
  assert.equal(mcpHuge.body.result.isError, true);
  assert.equal(mcpHuge.body.result._meta?.retryable, false);
  assert.equal(mcpHuge.body.result._meta?.generationCommitted, true);
  assert.ok(MAX_HTTP_MCP_INLINE_VIDEO_BYTES < MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES);
});

test('Review P1 Gateway regressions: early turn IDs / malformed field 38 block failover replay and mixed Free/Paid pool routing skips Free and prefers Plus', async (t) => {
  const mp4 = makeValidMp4Bytes();
  let mode = 'happy';
  let pollCalls = 0;
  const openedTokens = [];
  const { postJson } = await setupMediaGateway(t, {
    prefix: 'gw-video-p1-',
    accountList: [
      { id: 'acc-pro-1', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, tier: 'pro' } },
      { id: 'acc-free', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 1, tier: 'free' } },
      { id: 'acc-plus-1', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' } },
      { id: 'acc-plus-2', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' } },
    ],
    videoPollIntervalMs: 1,
    pollVideoTurn: async () => {
      pollCalls++;
      if (mode === 'poll2_quota_stays_committed' && pollCalls === 1) {
        return decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'pending' }));
      }
      return decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'error', errorType: 5, errorMessage: 'Daily Veo limit reached' }));
    },
    openTurn: (tok) => {
      openedTokens.push(tok);
      if (mode === 'ids_then_unavailable') {
        return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'text_only' })], { type: 'end', httpStatus: 200, grpcStatus: 14, grpcMessage: 'unavailable' });
      }
      if (mode === 'malformed_block_then_unavailable') {
        return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'malformed' })], { type: 'end', httpStatus: 200, grpcStatus: 14, grpcMessage: 'unavailable' });
      }
      if (mode === 'quota_failover_once' && openedTokens.length === 1) {
        const quotaToolInner = m(2, Buffer.concat([m(1, Buffer.from('video_generation')), v(3, 4), m(4, m(2, m(9, v(1, 1))))]));
        const quotaFrame = Buffer.concat([
          v(1, 1),
          m(1003, m(1, Buffer.concat([
            m(2, Buffer.concat([m(1, Buffer.from('c_quota_1')), m(2, Buffer.from('r_quota_1'))])),
            m(8, quotaToolInner),
            v(9, 1),
          ]))),
        ]);
        return makeFakeTurn([quotaFrame]);
      }
      if (mode === 'field38_quota_failover_once' && openedTokens.length === 1) {
        return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'error', errorType: 5, errorMessage: 'Daily Veo limit reached' })]);
      }
      if (mode === 'pending_then_quota_failover_once' && openedTokens.length === 1) {
        // Real Google Veo wire pattern: early transient video_pending frame followed ~25ms later by ToolReport OUT_OF_QUOTA in the same ProcessQuery stream.
        const quotaToolInner = m(2, Buffer.concat([m(1, Buffer.from('video_generation')), v(3, 4), m(4, m(2, m(9, v(1, 1))))]));
        const pendingFrame = makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_pend_q', reqId: 'r_pend_q' });
        const quotaFrame = Buffer.concat([v(1, 1), m(1003, m(1, Buffer.concat([m(2, Buffer.concat([m(1, Buffer.from('c_pend_q')), m(2, Buffer.from('r_pend_q'))])), m(8, quotaToolInner), v(9, 1)])))]);
        return makeFakeTurn([pendingFrame, quotaFrame]);
      }
      if (mode === 'available_then_quota_stays_committed' && openedTokens.length === 1) {
        const availFrame = makeVideoProcessQueryFrame({ mode: 'available', convId: 'c_avail_q', reqId: 'r_avail_q' });
        const quotaFrame = makeVideoProcessQueryFrame({ mode: 'error', errorType: 5, errorMessage: 'Late quota error', convId: 'c_avail_q', reqId: 'r_avail_q' });
        return makeFakeTurn([availFrame, quotaFrame]);
      }
      if (mode === 'malformed_then_quota' && openedTokens.length === 1) {
        const quotaToolInner = m(2, Buffer.concat([m(1, Buffer.from('video_generation')), v(3, 4), m(4, m(2, m(9, v(1, 1))))]));
        const badTreeFrame = Buffer.concat([v(1, 1), m(1003, m(1, Buffer.concat([m(1, Buffer.from([0x2a, 0xff, 0xff])), m(2, Buffer.concat([m(1, Buffer.from('c_bad_q')), m(2, Buffer.from('r_bad_q'))])), v(9, 1)])))]);
        const quotaFrame = Buffer.concat([v(1, 1), m(1003, m(1, Buffer.concat([m(2, Buffer.concat([m(1, Buffer.from('c_bad_q')), m(2, Buffer.from('r_bad_q'))])), m(8, quotaToolInner), v(9, 1)])))]);
        return makeFakeTurn([badTreeFrame, quotaFrame]);
      }
      if (mode === 'bad_model_wire_then_quota' && openedTokens.length === 1) {
        const quotaToolInner = m(2, Buffer.concat([m(1, Buffer.from('video_generation')), v(3, 4), m(4, m(2, m(9, v(1, 1))))]));
        const badWireFrame = Buffer.concat([v(1, 1), m(1003, m(1, Buffer.concat([v(1, 99), m(2, Buffer.concat([m(1, Buffer.from('c_wire_q')), m(2, Buffer.from('r_wire_q'))])), m(8, quotaToolInner), v(9, 1)])))]);
        return makeFakeTurn([badWireFrame]);
      }
      if (mode === 'poll1_quota_failover_once' && openedTokens.length === 1) {
        return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_p1_q', reqId: 'r_p1_q' })]);
      }
      if (mode === 'malformed_pending_then_poll1_quota' && openedTokens.length === 1) {
        const badFrame = Buffer.concat([v(1, 1), m(1003, m(1, Buffer.concat([v(1, 99), m(2, Buffer.concat([m(1, Buffer.from('c_mp_q')), m(2, Buffer.from('r_mp_q'))]))])))]);
        return makeFakeTurn([badFrame, makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_mp_q', reqId: 'r_mp_q' })]);
      }
      if (mode === 'available_pending_then_poll1_quota' && openedTokens.length === 1) {
        return makeFakeTurn([
          makeVideoProcessQueryFrame({ mode: 'available', convId: 'c_ap_q', reqId: 'r_ap_q' }),
          makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_ap_q', reqId: 'r_ap_q' }),
        ]);
      }
      if (mode === 'poll2_quota_stays_committed' && openedTokens.length === 1) {
        return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending', convId: 'c_p2_q', reqId: 'r_p2_q' })]);
      }
      return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]);
    },
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });

  const rPaid = await postJson('/v1/videos/generations', { prompt: 'Must skip free tier' });
  assert.equal(rPaid.status, 200);
  assert.equal((await rPaid.json()).conversation_cleaned_up, undefined);
  assert.equal(openedTokens.includes('tok-acc-free'), false);
  assert.equal(openedTokens[0], 'tok-acc-plus-1');

  for (const [nextMode, prompt] of [
    ['ids_then_unavailable', 'Do not replay after turn IDs'],
    ['malformed_block_then_unavailable', 'Do not replay after field 38'],
  ]) {
    openedTokens.length = 0;
    mode = nextMode;
    const rFail = await postJson('/v1/videos/generations', { prompt });
    assert.equal(rFail.status, 503);
    assert.equal(rFail.headers.get('x-should-retry'), 'false');
    assert.equal(openedTokens.length, 1);
  }

  // Clean Phase-1/Poll-1 OUT_OF_QUOTA fails over to next paid account;
  // malformed, bad wire type, completed-video, or Poll-2+ OUT_OF_QUOTA stays committed (no replay)
  for (const [mName, expectStatus, expectAttempts] of [
    ['quota_failover_once', 200, 2],
    ['field38_quota_failover_once', 200, 2],
    ['pending_then_quota_failover_once', 200, 2],
    ['poll1_quota_failover_once', 200, 2],
    ['available_then_quota_stays_committed', 429, 1],
    ['malformed_then_quota', 429, 1],
    ['bad_model_wire_then_quota', 429, 1],
    ['malformed_pending_then_poll1_quota', 429, 1],
    ['available_pending_then_poll1_quota', 429, 1],
    ['poll2_quota_stays_committed', 429, 1],
  ]) {
    openedTokens.length = 0;
    pollCalls = 0;
    mode = mName;
    const r = await postJson('/v1/videos/generations', { prompt: `Failover check ${mName}` });
    assert.equal(r.status, expectStatus);
    assert.equal(openedTokens.length, expectAttempts);
    if (expectStatus === 429) assert.equal(r.headers.get('x-should-retry'), 'false');
  }
});

test('Gateway Veo / Omni 1.2 Image-to-Video & Video-to-Video and animated GIF generation on HTTP + /mcp', async (t) => {
  const mp4 = makeValidMp4Bytes();
  const mp4DataUrl = `data:video/mp4;base64,${mp4.toString('base64')}`;
  const gwUploads = [];
  const { postJson, callMcp } = await setupMediaGateway(t, {
    prefix: 'gw-video-i2v-',
    accountList: [{ id: 'acc-pro', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, tier: 'pro' } }],
    uploadImages: async (_tok, imgs) => {
      gwUploads.push(imgs.map((i) => i.mimeType));
      return imgs.map((img, i) => ({ blobId: `gw-ref-${i}`, mimeType: img.mimeType }));
    },
    openTurn: (_tok, opts) => {
      assert.ok(opts.images?.length >= 1);
      return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]);
    },
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'gw-i2v.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });

  const rHttp = await postJson('/v1/videos/generations', {
    model: 'omni-1.2',
    prompt: 'Pan across all five objects next to the reference video',
    images: Array(5).fill(TINY_PNG_DATA_URL),
    videos: [mp4DataUrl],
  });
  assert.equal(rHttp.status, 200);
  assert.equal(gwUploads.length, 1);
  assert.equal(gwUploads[0].length, 6);
  assert.equal(gwUploads[0][5], 'video/mp4');

  const rMcpOk = await callMcp(1, 'gemini_generate_video', {
    prompt: 'Animate frame and reference clip',
    images: [{ url: TINY_PNG_DATA_URL }],
    videos: [{ url: mp4DataUrl }],
  });
  assert.notEqual(rMcpOk.body.result?.isError, true);
  assert.deepEqual(gwUploads[1], ['image/png', 'video/mp4']);

  const rMcpLfi = await callMcp(2, 'gemini_generate_video', { prompt: 'Block LFI', images: [{ path: '/etc/passwd' }] });
  assert.equal(rMcpLfi.body.result?.isError, true);
  assert.match(rMcpLfi.body.result?.content?.[0]?.text || '', /disabled on HTTP \/mcp/i);

  const rMcpVidLfi = await callMcp(3, 'gemini_generate_video', { prompt: 'Block video LFI', videos: [{ path: '/etc/passwd' }] });
  assert.equal(rMcpVidLfi.body.result?.isError, true);
  assert.match(rMcpVidLfi.body.result?.content?.[0]?.text || '', /LOCAL_VIDEO_PATH_DISABLED|disabled on HTTP \/mcp/i);

  // GIF on Gateway HTTP + /mcp
  const gifImageBlock = m(21, m(1, Buffer.concat([
    m(2, Buffer.from('https://lh3.googleusercontent.com/gg/AHlF8ZfTUPe-nYz3C04WCbkwQ9jHAg3GHUFttNigGjD975NzzS7OPsEnC=s0')),
    m(8, Buffer.concat([m(3, Buffer.from('animated_image.gif')), m(12, Buffer.from('image/gif'))])),
    m(14, Buffer.concat([v(1, 640), v(2, 360)])),
  ])));
  const decoded21 = decodeConversationTurnVideosDetailed(m(1, m(4, m(1, m(5, m(1, gifImageBlock))))));

  const gifGw = await setupMediaGateway(t, {
    prefix: 'gw-video-gif-',
    accountList: [{ id: 'acc-plus-gif', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' } }],
    openTurn: (_tok, opts) => {
      assert.equal(opts.videoFormat, 'gif');
      return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]);
    },
    pollVideoTurn: async () => decoded21,
    videoPollIntervalMs: 0,
    downloadGeneratedImage: async () => ({ data: TINY_GIF, mimeType: 'image/gif', width: 640, height: 360 }),
    deleteConversation: async () => ({ ok: true }),
  });

  const rGifHttp = await gifGw.postJson('/v1/videos/generations', { prompt: 'Sparkling dragon', aspect_ratio: '16:9', format: 'gif' });
  assert.equal(rGifHttp.status, 200);
  const jGifHttp = await rGifHttp.json();
  assert.equal(jGifHttp.data[0].format, 'gif');
  assert.equal(jGifHttp.data[0].mime_type, 'image/gif');
  assert.equal(jGifHttp.data[0].filename, 'animated_image.gif');
  assert.deepEqual(Buffer.from(jGifHttp.data[0].b64_json, 'base64'), TINY_GIF);

  const rGifMcp = await gifGw.callMcp(1, 'gemini_generate_video', { prompt: 'Sparkling dragon', format: 'gif' });
  assert.equal(rGifMcp.res.status, 200);
  assert.equal(rGifMcp.body.result?.isError, undefined);
  assert.equal(rGifMcp.body.result?._meta?.format, 'gif');
  assert.equal(rGifMcp.body.result?._meta?.mimeType, 'image/gif');
  assert.equal(rGifMcp.body.result?.content?.[1]?.resource?.mimeType, 'image/gif');
});
