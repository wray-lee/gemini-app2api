import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/gateway/app.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { Accounts } from '../src/gateway/accounts.mjs';
import {
  TINY_PNG,
  TINY_PNG_DATA_URL,
  makeFakeTurn,
  makeControllableTurn,
  buildImageGenResponseFrame,
  makeTempDir,
  installIsolatedMediaHome,
  setupMediaGateway,
} from './helpers/native-media-helpers.mjs';

installIsolatedMediaHome();

test('Gateway POST /v1/images/generations and POST /mcp enforce prompt limit, output_path block, and inline size limit', async (t) => {
  let capturedTurnOpts = null;
  let openTurnCount = 0;
  let nextDownloadBytes = TINY_PNG;
  const { store, postJson, callMcp } = await setupMediaGateway(t, {
    prefix: 'gemini-imggen-gw-',
    settings: { maxPromptBytes: 256 },
    accountList: [{ id: 'acc_pro', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }],
    openTurn: (_token, opts) => {
      openTurnCount++;
      capturedTurnOpts = opts;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => ({ data: nextDownloadBytes, mimeType: 'image/png', width: 2048, height: 2048 }),
  });

  // 1. POST /v1/images/generations happy path
  const res = await postJson('/v1/images/generations', { prompt: 'A golden dragon sticker', size: '1024x1024' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.model, 'nano-banana');
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].b64_json, TINY_PNG.toString('base64'));
  assert.equal(capturedTurnOpts.modeCategory, null);
  assert.equal(capturedTurnOpts.thinkingLevel, null);
  assert.equal(capturedTurnOpts.smartModelSelection, true);
  assert.equal(capturedTurnOpts.temporaryChat, true);

  // 2. Gateway maxPromptBytes (256) enforced on raw UTF-8 body + inline image body
  const longPromptRes = await postJson('/v1/images/generations', { prompt: 'a'.repeat(300) });
  assert.equal(longPromptRes.status, 413);
  assert.equal((await longPromptRes.json()).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(longPromptRes.headers.get('x-should-retry'), 'false');

  const turnsBeforeInlineLimit = openTurnCount;
  const inlineOverLimitRes = await postJson('/v1/images/generations', {
    prompt: 'Edit this',
    images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
  });
  assert.equal(inlineOverLimitRes.status, 413);
  assert.equal((await inlineOverLimitRes.json()).error.code, 'PROMPT_SIZE_LIMIT');
  assert.equal(openTurnCount, turnsBeforeInlineLimit);

  // 2c. Unsupported model reports image models (not text-only models like gemini-carbon)
  const badModelRes = await postJson('/v1/images/generations', { prompt: 'A star', model: 'not-a-model' });
  assert.equal(badModelRes.status, 400);
  const badModelBody = await badModelRes.json();
  assert.equal(badModelBody.error.code, 'UNSUPPORTED_MODEL');
  assert.match(badModelBody.error.message, /nano-banana/);
  assert.doesNotMatch(badModelBody.error.message, /gemini-carbon/);

  // 2d. Gateway maxRequestImages < 4 caps reference images
  store.updateSettings({ maxPromptBytes: 65536, maxRequestImages: 1 });
  const tooManyRefsRes = await postJson('/v1/images/generations', {
    prompt: 'Combine',
    images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
  });
  assert.equal(tooManyRefsRes.status, 413);
  assert.equal((await tooManyRefsRes.json()).error.code, 'IMAGE_COUNT_EXCEEDED');
  store.updateSettings({ maxPromptBytes: 256, maxRequestImages: 16 });

  // 3. response_format=url returns 400 UNSUPPORTED_RESPONSE_FORMAT
  const badRes = await postJson('/v1/images/generations', { prompt: 'A dragon', response_format: 'url' });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, 'UNSUPPORTED_RESPONSE_FORMAT');

  // 4. POST /mcp rejects custom output_path without calling upstream
  const turnsBefore = openTurnCount;
  const mcpOutPath = await callMcp(6, 'gemini_generate_image', { prompt: 'star', output_path: '/tmp/evil.png' });
  assert.equal(mcpOutPath.body.result.isError, true);
  assert.match(mcpOutPath.body.result.content[0].text, /output_path/i);
  assert.equal(openTurnCount, turnsBefore);

  // 5. POST /mcp happy path
  const mcpOk = await callMcp(7, 'gemini_generate_image', { prompt: 'A cute star', aspect_ratio: '16:9' });
  assert.equal(mcpOk.res.status, 200);
  assert.equal(mcpOk.body.result.isError, undefined);
  assert.equal(mcpOk.body.result.content[1].type, 'image');
  assert.equal(mcpOk.body.result.content[1].data, TINY_PNG.toString('base64'));

  // 6. POST /mcp image > 10 MiB returns explicit error (never silent text-only success)
  nextDownloadBytes = Buffer.alloc(10 * 1024 * 1024 + 16, 0x41);
  const mcpBig = await callMcp(8, 'gemini_generate_image', { prompt: 'huge png' });
  assert.equal(mcpBig.body.result.isError, true);
  assert.match(mcpBig.body.result.content[0].text, /MCP_IMAGE_RESPONSE_TOO_LARGE/);
});

test('Post-image stream failure marks generationCommitted, blocks Gateway failover replay, and sets X-Should-Retry: false', async (t) => {
  let openTurnCount = 0;
  const { postJson } = await setupMediaGateway(t, {
    prefix: 'gemini-imggen-commit-',
    accountList: [
      { id: 'acc_a', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
      { id: 'acc_b', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    ],
    openTurn: () => {
      openTurnCount += 1;
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: buildImageGenResponseFrame() };
          throw Object.assign(new Error('Late stream reset'), { code: 'NATIVE_STREAM_FAILED', status: 502 });
        })(),
        cancel() {},
      };
    },
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1024, height: 1024 }),
  });

  const res = await postJson('/v1/images/generations', { prompt: 'A crystal dragon' });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  assert.equal(openTurnCount, 1);
});

test('Gateway /mcp media diagnostics: descriptive phase timeout (no duplicate [CODE] CODE), OAuth abort, post-commit replay block, and MCP_IMAGE_RESPONSE_TOO_LARGE committed', async (t) => {
  let mode = 'pre_frame_hang';
  let openTurns = 0;
  const accountList = [
    { id: 'acc_1', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    { id: 'acc_2', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
  ];
  const { callMcp } = await setupMediaGateway(t, {
    prefix: 'gemini-imggen-diag-',
    settings: { timeoutMs: 1000 },
    accounts: {
      list: () => accountList,
      get: (id) => ({ id, enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } }),
      getValidAccessToken: async (id, opts) => {
        if (mode === 'auth_hang') await new Promise(() => {});
        if (mode === 'download_refresh_hang' && opts?.forceRefresh) await new Promise(() => {});
        return `tok-${id}`;
      },
      recordProviderSuccess: () => {},
      close: () => {},
    },
    openTurn: (_tok, opts) => {
      openTurns++;
      if (mode === 'pre_frame_hang') {
        opts.onHeaders?.();
        return makeControllableTurn().turn;
      }
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => {
      if (mode === 'download_refresh_hang') {
        throw Object.assign(new Error('auth expired'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 502, generationCommitted: true });
      }
      if (mode === 'untagged_post_commit_download_err') {
        throw Object.assign(new Error('transient download failure'), { code: 'NATIVE_STREAM_FAILED', status: 502 });
      }
      if (mode === 'oversized_mcp_image') {
        return { data: Buffer.alloc(10 * 1024 * 1024 + 16), mimeType: 'image/png', width: 4096, height: 4096 };
      }
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });

  mode = 'pre_frame_hang';
  const r1 = await callMcp(1, 'gemini_generate_image', { prompt: 'Test pre-frame stall' });
  assert.equal(r1.res.status, 200);
  assert.equal(r1.body.result.isError, true);
  assert.match(r1.body.result.content[0].text, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out waiting for the first upstream response frame/);
  assert.doesNotMatch(r1.body.result.content[0].text, /\[NATIVE_TURN_TIMEOUT\] NATIVE_TURN_TIMEOUT/);

  mode = 'auth_hang';
  const r2 = await callMcp(2, 'gemini_generate_image', { prompt: 'Test auth hang' });
  assert.equal(r2.body.result.isError, true);
  assert.match(r2.body.result.content[0].text, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out while refreshing OAuth credentials/);

  mode = 'untagged_post_commit_download_err';
  const beforeUntagged = openTurns;
  const r3 = await callMcp(3, 'gemini_generate_image', { prompt: 'Test post-commit boundary' });
  assert.equal(r3.body.result.isError, true);
  assert.equal(r3.res.headers.get('x-should-retry'), 'false');
  assert.equal(r3.body.result._meta?.generationCommitted, true);
  assert.equal(openTurns - beforeUntagged, 1);

  mode = 'oversized_mcp_image';
  const r4 = await callMcp(4, 'gemini_generate_image', { prompt: 'Test oversized image' });
  assert.equal(r4.body.result.isError, true);
  assert.equal(r4.res.headers.get('x-should-retry'), 'false');
  assert.equal(r4.body.result._meta?.generationCommitted, true);
  assert.match(r4.body.result.content[0].text, /^\[MCP_IMAGE_RESPONSE_TOO_LARGE\]/);

  mode = 'download_refresh_hang';
  const beforeRefreshHang = openTurns;
  const r5 = await callMcp(5, 'gemini_generate_image', { prompt: 'Test download refresh hang' });
  assert.equal(r5.body.result.isError, true);
  assert.equal(r5.res.headers.get('x-should-retry'), 'false');
  assert.equal(r5.body.result._meta?.generationCommitted, true);
  assert.equal(openTurns - beforeRefreshHang, 1);
  assert.match(r5.body.result.content[0].text, /^\[NATIVE_TURN_TIMEOUT\] Image generation timed out while downloading/);
});

test('Image quality routing: Gateway auto prefers Pro/Ultra (2K) with fallback, high/hd strictly requires confirmed Pro/Ultra, and standard prefers Free/Plus', async (t) => {
  const dir = makeTempDir(t, 'img-quality-');
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-password-img-quality' });
  const nowIso = new Date().toISOString();
  const makeOfficialSub = (nativeTier, status = 'ok') => ({
    source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status, nativeTier, updatedAt: nowIso, lastAttemptAt: nowIso,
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

  const hitTokens = [];
  const downloadQualities = [];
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
        return makeFakeTurn([], { type: 'end', httpStatus: 429, grpcStatus: 8 });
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

  // 2a. Default quality ("auto"): round-robins across Pro accounts, omits non-OpenAI quality field from JSON body
  for (let i = 0; i < 4; i++) {
    const r = await postImg({ prompt: `auto ${i}` });
    assert.equal(r.status, 200);
    assert.equal(Object.hasOwn(r.body, 'quality'), false);
    assert.equal(r.headers.get('x-gemini-image-quality'), 'auto');
    assert.equal(r.headers.get('x-gemini-image-quality-routing'), 'high_first');
  }
  assert.equal(hitTokens.every((tok) => tok.startsWith('tok-acc-pro-')), true);
  assert.equal(new Set(hitTokens).size, 2);

  // Confirmed Jio promo skips high-res, uses standard downloads, and blocks strict high when alone
  const jio = store.data.accounts.find((a) => a.id === 'acc-pro-1');
  jio.subscription.nativePromo = 2;
  for (const quality of ['auto', 'high', 'hd']) {
    assert.equal((await postImg({ prompt: 'mixed', quality })).status, 200);
    assert.equal(hitTokens.at(-1), 'tok-acc-pro-2');
    assert.notEqual(downloadQualities.at(-1), 'standard');
  }
  for (const a of store.data.accounts) a.enabled = a === jio;
  hitTokens.length = 0;
  assert.equal((await postImg({ prompt: 'strict', quality: 'high' })).status, 503);
  assert.equal(hitTokens.length, 0);
  for (const quality of ['auto', 'standard']) {
    const r = await postImg({ prompt: 'fallback', quality });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-gemini-image-quality'), quality);
    assert.equal(hitTokens.at(-1), 'tok-acc-pro-1');
    assert.equal(downloadQualities.at(-1), 'standard');
  }
  delete jio.subscription.nativePromo;
  for (const a of store.data.accounts) a.enabled = true;

  // 2b. Alternating auto <-> standard round-robins Pro and Free, then spills to Plus
  hitTokens.length = 0;
  const autoHits = [];
  const stdHits = [];
  for (let i = 0; i < 4; i++) {
    assert.equal((await postImg({ prompt: `alt-auto-${i}` })).status, 200);
    autoHits.push(hitTokens.at(-1));
    const rs = await postImg({ prompt: `alt-std-${i}`, quality: 'standard' });
    assert.equal(rs.status, 200);
    assert.equal(rs.headers.get('x-gemini-image-quality'), 'standard');
    assert.equal(rs.headers.get('x-gemini-image-quality-routing'), 'standard_first');
    stdHits.push(hitTokens.at(-1));
  }
  assert.equal(autoHits.every((tok) => tok.startsWith('tok-acc-pro-')), true);
  assert.equal(new Set(autoHits).size, 2);
  assert.equal(stdHits.every((tok) => tok === 'tok-acc-free-1' || tok === 'tok-acc-free-2'), true);
  assert.equal(new Set(stdHits).size, 2);

  for (const acc of store.data.accounts) if (acc.id.startsWith('acc-free-')) acc.enabled = false;
  assert.equal((await postImg({ prompt: 'std spillover', quality: 'standard' })).status, 200);
  assert.equal(hitTokens.at(-1), 'tok-acc-plus-1');
  for (const acc of store.data.accounts) if (acc.id.startsWith('acc-free-')) acc.enabled = true;

  // 2c-2e. high/hd never falls back on 429; auto falls back; pool without Pro fails 503 for high
  failProQuota = true;
  hitTokens.length = 0;
  assert.equal((await postImg({ prompt: 'need 2k', quality: 'hd' })).status, 429);
  assert.equal(hitTokens.every((tok) => tok.startsWith('tok-acc-pro-')), true);

  hitTokens.length = 0;
  assert.equal((await postImg({ prompt: 'auto fallback', quality: 'auto' })).status, 200);
  assert.equal(hitTokens.some((tok) => !tok.startsWith('tok-acc-pro-')), true);

  failProQuota = false;
  for (const acc of store.data.accounts) if (acc.id.startsWith('acc-pro-')) acc.enabled = false;
  store.save();
  hitTokens.length = 0;
  const noHighRes = await postImg({ prompt: 'strict 2k', quality: 'high' });
  assert.equal(noHighRes.status, 503);
  assert.equal(noHighRes.body.error.code, 'NO_AVAILABLE_ACCOUNTS');
  assert.equal(hitTokens.length, 0);

  // 2f. HTTP /mcp gemini_generate_image honors quality="high" (fails closed), rejects null/"" and reports _meta.quality
  const mcpCall = async (id, args) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'gemini_generate_image', arguments: args } }),
    });
    return res.json();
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
});
