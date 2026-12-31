import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createMcpDispatcher } from '../src/gateway/mcp-core.mjs';
import { createGatewayClient } from '../extensions/mcp/gateway-client.js';
import {
  TINY_PNG,
  makeFakeTurn,
  buildImageGenResponseFrame,
  makeTempDir,
  installIsolatedMediaHome,
  makeMockAuthManager,
  createIsolatedMcpHandlers,
  setupMediaGateway,
} from './helpers/native-media-helpers.mjs';

installIsolatedMediaHome();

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

  await dispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: { extensions: { 'com.google.antigravity/ui': {} } } },
  });
  const listWithCap = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
  assert.deepEqual(listWithCap.result.tools.map((t) => t.name), ['gemini_account', 'gemini_account_ui_action']);
});

test('standalone mcp-gemini-app enforces create-only output_path, hardlink/symlink refusal, gRPC 16 auth refresh, pre-write cancellation, and post-commit save failure', async (t) => {
  const dir = makeTempDir(t, 'gemini-mcp-imggen-');
  const refPath = path.join(dir, 'ref.png');
  fs.writeFileSync(refPath, TINY_PNG);

  let authCalls = 0;
  let turnCalls = 0;
  let abortControllerForCancelTest = null;
  const handlers = createIsolatedMcpHandlers(t, dir, {
    authManager: makeMockAuthManager({
      getValidCredential: async ({ forceRefresh } = {}) => {
        authCalls++;
        return {
          access: forceRefresh ? 'tok-fresh' : 'tok-stale',
          subscriptionTier: 'pro',
          subscriptionRpc: 'GetUserStatus',
          accountEpoch: 1,
        };
      },
    }),
    defaultOutputDir: path.join(dir, 'out'),
    uploadImages: async (_token, imgs) => [{ blobId: 'blob_local_ref', mimeType: imgs[0].mimeType }],
    openTurn: (token) => {
      turnCalls++;
      if (token === 'tok-stale') return makeFakeTurn([], { type: 'end', httpStatus: 200, grpcStatus: 16 });
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedImage: async () => {
      if (abortControllerForCancelTest) {
        abortControllerForCancelTest.abort(new Error('Client cancelled right after download'));
      }
      return { data: TINY_PNG, mimeType: 'image/png', width: 2048, height: 2048 };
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

  // 2. Existing file & hard-link & symlink output_path refused without overwriting
  const existingPath = path.join(dir, 'existing.txt');
  fs.writeFileSync(existingPath, 'keep-me-intact');
  const existingRes = await handlers.callTool('gemini_generate_image', { prompt: 'Do not overwrite', output_path: existingPath });
  assert.equal(existingRes.isError, true);
  assert.match(existingRes.content[0].text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  const hardlinkPath = path.join(dir, 'hardlink.txt');
  fs.linkSync(existingPath, hardlinkPath);
  const hardlinkRes = await handlers.callTool('gemini_generate_image', { prompt: 'Do not overwrite hardlink', output_path: hardlinkPath });
  assert.equal(hardlinkRes.isError, true);
  assert.match(hardlinkRes.content[0].text, /OUTPUT_FILE_EXISTS/);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'keep-me-intact');

  const symlinkPath = path.join(dir, 'link.png');
  fs.symlinkSync(customOut, symlinkPath);
  const symRes = await handlers.callTool('gemini_generate_image', { prompt: 'Try symlink', output_path: symlinkPath });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0].text, /OUTPUT_FILE_EXISTS|IMAGE_SAVE_FAILED/);

  // 5. Cancellation right after download prevents writing output_path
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

  // 6. Rejects >10 reference images BEFORE reading any local files or calling upstream
  const turnsBeforeTooMany = turnCalls;
  const authBeforeTooMany = authCalls;
  const tooManyLocalRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'Too many refs',
    images: Array.from({ length: 11 }, (_, i) => ({ path: path.join(dir, `nonexistent-${i + 1}.png`) })),
  });
  assert.equal(tooManyLocalRes.isError, true);
  assert.match(tooManyLocalRes.content[0].text, /IMAGE_COUNT_EXCEEDED/);
  assert.equal(turnCalls, turnsBeforeTooMany);
  assert.equal(authCalls, authBeforeTooMany);

  // 7. Post-commit file-save failure marks generationCommitted & retryable: false
  const racePath = path.join(dir, 'race-save.png');
  const raceHandlers = createIsolatedMcpHandlers(t, dir, {
    authManager: makeMockAuthManager({ access: 'tok-mcp-save', accountKey: 'acc_save', subscriptionTier: 'pro' }),
    defaultOutputDir: dir,
    openTurn: () => makeFakeTurn([buildImageGenResponseFrame()]),
    downloadGeneratedImage: async () => {
      fs.writeFileSync(racePath, 'occupied');
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });
  const saveFailRes = await raceHandlers.callTool('gemini_generate_image', { prompt: 'Post-commit save failure', output_path: racePath });
  assert.equal(saveFailRes.isError, true);
  assert.equal(saveFailRes._meta?.generationCommitted, true);
  assert.equal(saveFailRes._meta?.retryable, false);
});

test('Image quality routing: Direct OAuth mode tier enforcement, 401 downgrade guard, and MCP Gateway Mode header parity', async (t) => {
  const dir = makeTempDir(t, 'mcp-img-quality-');
  let directOpenCalls = 0;
  for (const [tier, rpc, expectedCode] of [
    ['free', 'GetUserStatus', /IMAGE_QUALITY_REQUIRES_PRO/],
    ['plus', 'GetUserStatus', /IMAGE_QUALITY_REQUIRES_PRO/],
    ['unknown', null, /IMAGE_QUALITY_TIER_UNCONFIRMED/],
  ]) {
    const directHandlers = createIsolatedMcpHandlers(t, dir, {
      authManager: makeMockAuthManager({ access: `tok-direct-${tier}`, accountKey: `acc_${tier}`, subscriptionTier: tier, subscriptionRpc: rpc }),
      defaultOutputDir: dir,
      openTurn: () => { directOpenCalls++; return makeFakeTurn([buildImageGenResponseFrame()]); },
      downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
    });
    const rejected = await directHandlers.callTool('gemini_generate_image', { prompt: 'need 2k', quality: 'hd' });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, expectedCode);
    assert.equal(directOpenCalls, 0);
  }

  // Direct Pro -> 401 before commit -> forceRefresh returns Plus -> rejected before 2nd openTurn
  let refreshDowngradeTurns = 0;
  const downgradeHandlers = createIsolatedMcpHandlers(t, dir, {
    authManager: makeMockAuthManager({
      getValidCredential: async ({ forceRefresh } = {}) => ({
        access: forceRefresh ? 'tok-refreshed-plus' : 'tok-initial-pro',
        accountKey: 'acc_pro_downgraded',
        accountEpoch: 1,
        subscriptionTier: forceRefresh ? 'plus' : 'pro',
        subscriptionRpc: 'GetUserStatus',
      }),
    }),
    defaultOutputDir: dir,
    openTurn: () => {
      refreshDowngradeTurns++;
      return makeFakeTurn([], { type: 'end', httpStatus: 401, grpcStatus: 16 });
    },
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  const downgradeRes = await downgradeHandlers.callTool('gemini_generate_image', { prompt: 'need 2k', quality: 'hd' });
  assert.equal(downgradeRes.isError, true);
  assert.match(downgradeRes.content[0].text, /IMAGE_QUALITY_REQUIRES_PRO/);
  assert.equal(refreshDowngradeTurns, 1);

  // MCP Gateway Mode: rejects legacy gateway missing X-Gemini-Image-Quality-Routing=confirmed_high_res
  const legacyClient = createGatewayClient({
    fetchImpl: async () => new Response(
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

  // Updated gateway header succeeds cleanly
  const { base, apiKey } = await setupMediaGateway(t, {
    prefix: 'mcp-gw-quality-',
    accountList: [{
      id: 'acc-pro',
      enabled: true,
      status: 'ready',
      subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, tier: 'pro' },
    }],
    openTurn: () => makeFakeTurn([buildImageGenResponseFrame()]),
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  const realClient = createGatewayClient();
  const acked = await realClient.runImageGeneration({
    url: base,
    apiKey,
    body: { prompt: 'strict 2k ack', quality: 'high', response_format: 'b64_json' },
  });
  assert.equal(acked.model, 'nano-banana');
  assert.ok(acked.data.length > 0);
});
