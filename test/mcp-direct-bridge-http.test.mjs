import test from 'node:test';
import assert from 'node:assert/strict';
import { DIRECT_BRIDGE_SERVICE_ID } from '../extensions/mcp/direct-bridge-config.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import {
  makeMockAuthManager,
  makeMockOpenTurn,
  rawHttpRequest,
  successTurn,
} from './helpers/mcp-direct-bridge-helpers.mjs';

test('direct-bridge HTTP security: Origin, Host, Bearer auth, /health privacy, and tier-filtered /v1/models', async (t) => {
  const authManager = makeMockAuthManager({
    signedIn: true,
    tier: 'pro',
    accountEmail: 'private-email@example.invalid',
    accessToken: 'secret-oauth-access-token',
  });
  const config = {
    version: 1,
    bridgeId: 'bridge-id-1234567890abcdef123456',
    port: 0,
    apiKey: 'gab_test_secret_api_key_0001',
  };
  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    version: '1.18.0',
    openTurn: makeMockOpenTurn(() => successTurn()),
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());

  const authHeader = { Authorization: `Bearer ${config.apiKey}` };

  // 1. Rejects Origin header -> 403 ORIGIN_NOT_ALLOWED
  const originRes = await rawHttpRequest({
    port,
    reqPath: '/health',
    headers: { ...authHeader, Origin: 'http://localhost:3000' },
  });
  assert.equal(originRes.status, 403);
  assert.equal(originRes.json?.error?.code, 'ORIGIN_NOT_ALLOWED');

  // 2. Rejects mismatched Host header -> 403 INVALID_HOST
  const hostRes = await rawHttpRequest({
    port,
    reqPath: '/health',
    headers: { ...authHeader, Host: `evil.example:${port}` },
  });
  assert.equal(hostRes.status, 403);
  assert.equal(hostRes.json?.error?.code, 'INVALID_HOST');

  // 3. Rejects missing or wrong Authorization: Bearer ... -> 401 AUTHENTICATION_REQUIRED
  const noAuthRes = await rawHttpRequest({ port, reqPath: '/health' });
  assert.equal(noAuthRes.status, 401);
  assert.equal(noAuthRes.json?.error?.code, 'AUTHENTICATION_REQUIRED');

  const wrongAuthRes = await rawHttpRequest({
    port,
    reqPath: '/v1/models',
    headers: { Authorization: 'Bearer gab_wrong_key' },
  });
  assert.equal(wrongAuthRes.status, 401);
  assert.equal(wrongAuthRes.json?.error?.code, 'AUTHENTICATION_REQUIRED');

  // 4. GET /health returns expected sanitized fields without bridgeId, email, OAuth token, or apiKey
  const healthRes = await rawHttpRequest({ port, reqPath: '/health', headers: authHeader });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json.ok, true);
  assert.equal(healthRes.json.service, DIRECT_BRIDGE_SERVICE_ID);
  assert.equal(Object.hasOwn(healthRes.json, 'bridgeId'), false);
  assert.equal(healthRes.json.signedIn, true);
  assert.equal(healthRes.json.subscriptionTier, 'pro');
  assert.deepEqual(healthRes.json.routableModels, [
    'gemini-neon',
    'gemini-carbon',
    'gemini-helium',
    'gemini-auto',
  ]);
  assert.equal(healthRes.text.includes(config.bridgeId), false);
  assert.equal(healthRes.text.includes(config.apiKey), false);
  assert.equal(healthRes.text.includes('private-email@example.invalid'), false);
  assert.equal(healthRes.text.includes('secret-oauth-access-token'), false);

  // 4b. Unauthenticated GET /health?nonce=<hex> returns HMAC proof without identity/tier/model fields
  const nonce = '0123456789abcdef0123456789abcdef';
  const challengeRes = await rawHttpRequest({
    port,
    reqPath: `/health?nonce=${nonce}`,
  });
  assert.equal(challengeRes.status, 200);
  assert.equal(challengeRes.json.ok, true);
  assert.equal(challengeRes.json.service, DIRECT_BRIDGE_SERVICE_ID);
  assert.match(challengeRes.json.proof, /^[0-9a-f]{64}$/);
  assert.equal(Object.hasOwn(challengeRes.json, 'bridgeId'), false);
  assert.equal(Object.hasOwn(challengeRes.json, 'signedIn'), false);
  assert.equal(Object.hasOwn(challengeRes.json, 'subscriptionTier'), false);
  assert.equal(Object.hasOwn(challengeRes.json, 'routableModels'), false);

  // 5. GET /v1/models returns exact tier-filtered models for free, plus, pro
  authManager.state.tier = 'free';
  const freeModels = await rawHttpRequest({ port, reqPath: '/v1/models', headers: authHeader });
  assert.equal(freeModels.status, 200);
  assert.deepEqual(freeModels.json.data.map((m) => m.id), ['gemini-auto']);

  authManager.state.tier = 'plus';
  const plusModels = await rawHttpRequest({ port, reqPath: '/v1/models', headers: authHeader });
  assert.equal(plusModels.status, 200);
  assert.deepEqual(plusModels.json.data.map((m) => m.id), ['gemini-helium', 'gemini-auto']);

  authManager.state.tier = 'pro';
  const proModels = await rawHttpRequest({ port, reqPath: '/v1/models', headers: authHeader });
  assert.equal(proModels.status, 200);
  assert.deepEqual(proModels.json.data.map((m) => m.id), [
    'gemini-neon',
    'gemini-carbon',
    'gemini-helium',
    'gemini-auto',
  ]);
});

test('direct-bridge OpenAI endpoints: /v1/chat/completions, SSE stream, auth retry, /v1/responses, and ContinuationCache Turn 2', async (t) => {
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  let turnBehavior = null;
  const openTurn = makeMockOpenTurn((_token, options, callIndex) => {
    if (turnBehavior) return turnBehavior(options, callIndex);
    return successTurn({
      text: `Reply #${callIndex}`,
      mode: options.modeCategory ?? 6,
      thinking: options.thinkingLevel ?? 1,
      attribution: options.modeCategory === 3 ? 'Used 4 Neon High model' : null,
      conversationId: 'conv-multi-1',
    });
  });

  const config = {
    version: 1,
    bridgeId: 'bridge-turns-0123456789abcdef',
    port: 0,
    apiKey: 'gab_test_turns_key_0001',
  };
  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    allowRemoteImages: false,
    openTurn,
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());

  const authHeader = { Authorization: `Bearer ${config.apiKey}` };

  // 1. Legacy alias normalization (gemini-flash-lite -> gemini-auto)
  const aliasRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-flash-lite',
      messages: [{ role: 'user', content: 'Say hi' }],
    },
  });
  assert.equal(aliasRes.status, 200);
  assert.equal(aliasRes.json.model, 'gemini-auto');
  assert.equal(aliasRes.json.choices[0].message.content, 'Reply #1');
  assert.equal(openTurn.calls.at(-1).options.smartModelSelection, true);
  assert.equal(openTurn.calls.at(-1).options.modeCategory, null);

  // 2. Rejects remote https:// image URLs with 403 REMOTE_IMAGES_DISABLED
  const remoteImgRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image_url', image_url: { url: 'https://example.com/image.png' } },
          ],
        },
      ],
    },
  });
  assert.equal(remoteImgRes.status, 403);
  assert.equal(remoteImgRes.json?.error?.code, 'REMOTE_IMAGES_DISABLED');

  // 3. Rejects native_youtube with 403 NATIVE_YOUTUBE_DISABLED
  const ytRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      native_youtube: true,
      messages: [{ role: 'user', content: 'Summarize https://youtube.com/watch?v=dQw4w9WgXcQ' }],
    },
  });
  assert.equal(ytRes.status, 403);
  assert.equal(ytRes.json?.error?.code, 'NATIVE_YOUTUBE_DISABLED');

  // 4. Returns 401 MCP_AUTH_REQUIRED when not signed in
  authManager.state.signedIn = false;
  const unauthTurnRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Hello?' }],
    },
  });
  assert.equal(unauthTurnRes.status, 401);
  assert.equal(unauthTurnRes.json?.error?.code, 'MCP_AUTH_REQUIRED');
  authManager.state.signedIn = true;

  // 5. Real stream: true SSE chunks ending with [DONE]
  turnBehavior = () =>
    successTurn({
      chunks: ['Hello ', 'Hello world!'],
      mode: 3,
      thinking: 2,
      attribution: 'Used 4 Neon High model',
    });
  const sseRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'Stream something' }],
    },
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers['content-type'] || '', /text\/event-stream/i);
  const sseDataLines = sseRes.text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice('data: '.length));
  assert.equal(sseDataLines.at(-1), '[DONE]');
  const sseChunks = sseDataLines.slice(0, -1).map((raw) => JSON.parse(raw));
  const combinedText = sseChunks.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  assert.equal(combinedText, 'Hello world!');

  // 6. Retries once with forceRefresh: true when first attempt rejects with OAuth auth error before output commits
  const callsBeforeRetry = authManager.credentialCalls.length;
  let attempt = 0;
  turnBehavior = () => {
    attempt++;
    if (attempt === 1) {
      return {
        events: {
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error('Permission or auth rejected'), {
              code: 'NATIVE_PERMISSION_OR_AUTH',
              status: 403,
            });
          },
        },
        cancel() {},
      };
    }
    return successTurn({ text: 'Recovered after token refresh', mode: 3, thinking: 2 });
  };
  const retryRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Retry auth' }],
    },
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.json.choices[0].message.content, 'Recovered after token refresh');
  const newCredCalls = authManager.credentialCalls.slice(callsBeforeRetry);
  assert.deepEqual(newCredCalls.map((c) => c.forceRefresh), [false, true]);
  assert.equal(openTurn.calls.at(-1).token, 'sentinel-access-token-001-refreshed');

  // 7. POST /v1/responses returns valid OpenAI Responses payload
  turnBehavior = () => successTurn({ text: 'Responses API reply', mode: 3, thinking: 2 });
  const responsesRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/responses',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      input: 'Ping responses endpoint',
    },
  });
  assert.equal(responsesRes.status, 200);
  assert.equal(responsesRes.json.object, 'response');
  assert.equal(responsesRes.json.status, 'completed');
  assert.equal(responsesRes.json.model, 'gemini-neon');
  const msgItem = responsesRes.json.output.find((item) => item.type === 'message');
  assert.equal(msgItem.content[0].text, 'Responses API reply');

  // 8. Multi-turn POST /v1/chat/completions hits ContinuationCache on Turn 2
  const callsBeforeMulti = openTurn.calls.length;
  turnBehavior = (_options, callIndex) =>
    successTurn({
      text: callIndex === callsBeforeMulti + 1 ? 'First turn answer' : 'Second turn answer',
      mode: 3,
      thinking: 2,
      attribution: 'Used 4 Neon High model',
      conversationId: 'conv-cache-1',
      includeContinuation: true,
    });

  const turn1Res = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Remember the code word: MANGO' }],
    },
  });
  assert.equal(turn1Res.status, 200);
  assert.equal(turn1Res.json.choices[0].message.content, 'First turn answer');
  assert.equal(openTurn.calls[callsBeforeMulti].options.continuation, undefined);

  const turn2Res = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [
        { role: 'user', content: 'Remember the code word: MANGO' },
        { role: 'assistant', content: 'First turn answer' },
        { role: 'user', content: 'What was the code word?' },
      ],
    },
  });
  assert.equal(turn2Res.status, 200);
  assert.equal(turn2Res.json.choices[0].message.content, 'Second turn answer');
  const turn2Options = openTurn.calls[callsBeforeMulti + 1].options;
  assert.equal(Buffer.isBuffer(turn2Options.continuation), true, 'Turn 2 must send continuation cursor buffer');
  assert.match(turn2Options.messages[0].content, /What was the code word\?/);
  assert.equal(turn2Options.messages[0].content.includes('MANGO'), false, 'Turn 2 delta must omit already-cached prefix');
});

test('Regression P1 #1, #2 & #4: Plus-tier rejection, CONVERSATIONS_BUSY 409, sync status() 500 safety, and 504 NATIVE_TURN_TIMEOUT', async (t) => {
  let throwOnStatus = false;
  let busy = false;
  const authManager = makeMockAuthManager({
    signedIn: true,
    tier: 'plus',
    onStatus: () => {
      if (throwOnStatus) throw new Error('synthetic status failure');
    },
  });
  const config = {
    version: 1,
    bridgeId: 'bridge-p1-guards-0123456789abcdef',
    port: 0,
    apiKey: 'gab_test_p1_guards_key_0001',
  };
  const openTurn = makeMockOpenTurn(() => {
    let cancelResolve;
    const cancelled = new Promise((resolve) => {
      cancelResolve = resolve;
    });
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await cancelled;
        },
      },
      cancel() {
        cancelResolve?.();
      },
    };
  });

  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    requestTimeoutMs: 60,
    isBusy: () => busy,
    openTurn,
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());

  const authHeader = { Authorization: `Bearer ${config.apiKey}` };

  // 1. Confirmed plus account requesting paid-only model fails closed with HTTP 400 MODEL_REQUIRES_PAID_PLAN
  const plusRejectRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Test plus rejection' }],
    },
  });
  assert.equal(plusRejectRes.status, 400);
  assert.equal(plusRejectRes.json?.error?.code, 'MODEL_REQUIRES_PAID_PLAN');

  // 2. isBusy() === true rejects POST /v1/chat/completions with HTTP 409 CONVERSATIONS_BUSY
  busy = true;
  const busyRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-auto',
      messages: [{ role: 'user', content: 'Test busy rejection' }],
    },
  });
  assert.equal(busyRes.status, 409);
  assert.equal(busyRes.json?.error?.code, 'CONVERSATIONS_BUSY');
  busy = false;

  // 3. authManager.status() throwing synchronously on GET /health returns HTTP 500 without crashing server
  throwOnStatus = true;
  const errHealthRes = await rawHttpRequest({
    port,
    reqPath: '/health',
    headers: authHeader,
  });
  assert.equal(errHealthRes.status, 500);
  assert.equal(errHealthRes.json?.error?.code, 'INTERNAL_ERROR');

  throwOnStatus = false;
  const okHealthRes = await rawHttpRequest({
    port,
    reqPath: '/health',
    headers: authHeader,
  });
  assert.equal(okHealthRes.status, 200);
  assert.equal(okHealthRes.json?.ok, true);

  // 4. requestTimeoutMs expiring on an unfinished turn returns HTTP 504 NATIVE_TURN_TIMEOUT (not 499)
  authManager.state.tier = 'pro';
  const timeoutRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'Hang forever until deadline' }],
    },
  });
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.json?.error?.code, 'NATIVE_TURN_TIMEOUT');
});

test('direct-bridge: inline screenshot delta hits continuation (image-1.png) and stale handle replays full history + images', async (t) => {
  const PNG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  let forceStale = false;
  let lastConvId = null;
  let uploads = 0;
  const openTurn = makeMockOpenTurn((_token, options, callIndex) => {
    const isDelta = Buffer.isBuffer(options.continuation);
    if (forceStale && isDelta) {
      forceStale = false;
      return {
        cancel() {},
        getSafeStatus() { return { httpStatus: 412, grpcStatus: 9, ended: true }; },
        events: (async function* () { yield { type: 'end', httpStatus: 412, grpcStatus: 9 }; })(),
      };
    }
    const cid = isDelta ? lastConvId : `conv-img-${callIndex}`;
    if (!isDelta) lastConvId = cid;
    return successTurn({
      text: `Bridge img #${callIndex}`,
      mode: 3,
      thinking: 2,
      attribution: 'Used 4 Neon High model',
      conversationId: cid,
      includeContinuation: true,
    });
  });

  const config = {
    version: 1,
    bridgeId: 'bridge-img-delta-0123456789abcdef',
    port: 0,
    apiKey: 'gab_test_img_delta_key_0001',
  };
  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    allowRemoteImages: false,
    uploadImages: async (_tok, imgs) => {
      uploads++;
      return imgs.map((img, i) => ({ mimeType: img.mimeType, blobId: `br_blob_${uploads}_${i}` }));
    },
    openTurn,
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());
  const authHeader = { Authorization: `Bearer ${config.apiKey}` };

  const r1 = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'First shot' }, { type: 'image_url', image_url: { url: PNG_DATA } }] }],
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(openTurn.calls[0].options.images.length, 1);

  const r2 = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'First shot' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
        { role: 'assistant', content: 'Bridge img #1' },
        { role: 'user', content: [{ type: 'text', text: 'Second shot' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
      ],
    },
  });
  assert.equal(r2.status, 200);
  const t2Opts = openTurn.calls[1].options;
  assert.equal(Buffer.isBuffer(t2Opts.continuation), true);
  assert.equal(t2Opts.images.length, 1);
  assert.match(t2Opts.messages[0].content, /\[Attached user image 1: image-1\.png\]/);
  assert.equal(t2Opts.messages[0].content.includes('First shot'), false);

  forceStale = true;
  const r3 = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: authHeader,
    body: {
      model: 'gemini-neon',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'First shot' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
        { role: 'assistant', content: 'Bridge img #1' },
        { role: 'user', content: [{ type: 'text', text: 'Second shot' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
        { role: 'assistant', content: 'Bridge img #2' },
        { role: 'user', content: [{ type: 'text', text: 'Third shot' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
      ],
    },
  });
  assert.equal(r3.status, 200);
  assert.equal(Buffer.isBuffer(openTurn.calls[2].options.continuation), true);
  assert.equal(openTurn.calls[2].options.images.length, 1);
  assert.equal(openTurn.calls[3].options.continuation, undefined);
  assert.equal(openTurn.calls[3].options.images.length, 3, 'stale fallback must replay all 3 images');
  assert.match(openTurn.calls[3].options.messages[0].content, /First shot/);
});

test('direct-bridge #65: local per-mode cooldown on NATIVE_QUOTA_EXHAUSTED stops retry storms, emits Retry-After + X-Should-Retry: false + reset time, and stays isolated across modes/accounts', async (t) => {
  let clock = Date.parse('2026-12-23T00:00:00.000Z');
  const resetIso = '2026-12-23T02:00:00.000Z';
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const config = { version: 1, bridgeId: 'bridge-quota-test', port: 0, apiKey: 'gab_test_quota_key' };

  const { protocolError } = await import('../src/tool-protocol.mjs');
  let usageProbeCalls = 0;
  let neonMode = 'exhausted'; // 'exhausted' | 'insufficient' | 'ok'
  const openTurn = makeMockOpenTurn((_token, opts) => {
    if (opts.modeCategory === 1) return successTurn({ text: 'Helium still works', mode: 1, attribution: 'Used Helium model' });
    if (neonMode === 'exhausted') {
      return {
        events: (async function* () {
          throw Object.assign(new Error('HTTP 429'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 });
        })(),
        getSafeStatus: () => ({ httpStatus: 429, grpcStatus: 8, ended: true, receivedBytes: 0 }),
        cancel() {},
      };
    }
    if (neonMode === 'insufficient') {
      return {
        events: (async function* () {
          throw protocolError('NATIVE_QUOTA_INSUFFICIENT', 429);
        })(),
        getSafeStatus: () => ({ httpStatus: 429, grpcStatus: 8, ended: true, receivedBytes: 0 }),
        cancel() {},
      };
    }
    return successTurn({ text: 'Neon recovered', mode: 3, attribution: 'Used 4 Neon High model' });
  });

  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    version: '1.20.0',
    openTurn,
    now: () => clock,
    defaultQuotaCooldownMs: 60_000,
    maxQuotaCooldownMs: 15 * 60_000,
    quotaUsageProbeIntervalMs: 60_000,
    fetchGoogleUsageInfo: async () => {
      usageProbeCalls++;
      return { payload: Buffer.from('synthetic-usage') };
    },
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Current usage', providerPercent: 100, providerTimestamp: resetIso }],
    }),
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());
  const headers = { Authorization: `Bearer ${config.apiKey}` };
  const chatReq = (model) =>
    rawHttpRequest({ port, method: 'POST', reqPath: '/v1/chat/completions', headers, body: { model, messages: [{ role: 'user', content: 'hi' }] } });

  // 1. First exhausted Neon turn hits upstream once, probes usage once, returns 429 + Retry-After + X-Should-Retry: false + reset time
  const r1 = await chatReq('gemini-neon');
  assert.equal(r1.status, 429);
  assert.equal(r1.headers['x-should-retry'], 'false');
  assert.equal(r1.headers['retry-after'], '900'); // capped at maxQuotaCooldownMs (15m)
  assert.equal(r1.json?.error?.code, 'NATIVE_QUOTA_EXHAUSTED');
  assert.match(r1.json?.error?.message, /usage limit reached for gemini-neon/i);
  assert.match(r1.json?.error?.message, /resets in 2h/i);
  assert.match(r1.json?.error?.message, /gemini-helium/i);
  assert.equal(openTurn.calls.length, 1);
  assert.equal(usageProbeCalls, 1);

  // 2. Repeated retries during cooldown are rejected locally with 0 upstream calls and 0 usage probes
  clock += 30_000;
  const r2 = await chatReq('gemini-neon');
  assert.equal(r2.status, 429);
  assert.equal(r2.headers['x-should-retry'], 'false');
  assert.equal(r2.headers['retry-after'], '870');
  assert.equal(openTurn.calls.length, 1);
  assert.equal(usageProbeCalls, 1);

  // 3. Mode isolation: gemini-helium (mode 1) is unaffected by gemini-neon (mode 3) cooldown
  const rHelium = await chatReq('gemini-helium');
  assert.equal(rHelium.status, 200);
  assert.equal(openTurn.calls.length, 2);

  // 4. Account switch (accountEpoch increment) immediately clears prior epoch cooldown
  authManager.state.accountEpoch = 2;
  neonMode = 'ok';
  const rSwitched = await chatReq('gemini-neon');
  assert.equal(rSwitched.status, 200);
  assert.equal(openTurn.calls.length, 3);

  // 5. Transient NATIVE_QUOTA_INSUFFICIENT does NOT set hard cooldown or X-Should-Retry: false
  neonMode = 'insufficient';
  const rTrans1 = await chatReq('gemini-neon');
  assert.equal(rTrans1.status, 429);
  assert.equal(rTrans1.headers['retry-after'], '5');
  assert.equal(rTrans1.headers['x-should-retry'], undefined);
  assert.match(rTrans1.json?.error?.message, /temporarily rate-limited gemini-neon/i);
  neonMode = 'ok';
  const rTrans2 = await chatReq('gemini-neon');
  assert.equal(rTrans2.status, 200);
  assert.equal(openTurn.calls.length, 5);
});
