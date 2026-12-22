import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createMcpAuthManager } from '../extensions/mcp/auth.js';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import { MCP_TOOL_DEFINITIONS } from '../extensions/mcp/tools.js';
import { buildMcpToolDefinitions } from '../src/gateway/mcp-tools-schema.mjs';
import { createMcpServer } from '../extensions/mcp/server.js';
import {
  TINY_GIF,
  TINY_GIF_URL,
  TINY_PNG,
  TINY_PNG_URL,
  createIsolatedHandlers,
  createTempDir,
  isolatedEnvFor,
  makeTurnFrame,
  makeTurnResponse,
} from './helpers/mcp-extension-helpers.mjs';

test('ask_gemini, gemini_search, and gemini_quota work in direct mode and free-tier auto mode (ignoring GEMINI_GATEWAY_URL)', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-tools-test-');
  const env = isolatedEnvFor(tmpDir);
  const imgPath = path.join(tmpDir, 'sample.png');
  fs.writeFileSync(imgPath, TINY_PNG);
  const symImgPath = path.join(tmpDir, 'link.png');
  fs.symlinkSync(imgPath, symImgPath);

  let tier = 'pro';
  let subscriptionRpc = 'GetUserStatus';
  let forceAuthFailOnce = true;
  const seenTurns = [];
  const authManager = {
    getValidCredential: async ({ forceRefresh = false } = {}) => ({
      type: 'oauth',
      refresh: 'r1',
      access: forceRefresh ? 'tok-refreshed' : 'tok-1',
      expires: Date.now() + 600_000,
      subscriptionTier: tier,
      ...(subscriptionRpc ? { subscriptionRpc } : {}),
    }),
  };

  const handlers = createIsolatedHandlers(t, tmpDir, {
    authManager,
    env,
    uploadImages: async (_token, imgs) => imgs.map((img, i) => ({ blobId: `mcp_blob_${i}`, mimeType: img.mimeType })),
    openTurn: (accessToken, opts) => {
      seenTurns.push({ accessToken, opts });
      if (forceAuthFailOnce) {
        forceAuthFailOnce = false;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
          events: (async function* () {
            throw Object.assign(new Error('auth expired'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 401 });
          })(),
        };
      }
      const isSearch = Boolean(opts.allowNativeTools);
      const isAuto = Boolean(opts.smartModelSelection);
      const isHydrogen = opts.modeCategory === 1;
      const text = isSearch ? 'Grounded answer.' : isAuto ? 'reply:gemini-auto' : isHydrogen ? 'reply:gemini-helium' : 'reply:gemini-neon';
      return makeTurnResponse({
        bytes: makeTurnFrame(text, {
          mode: isAuto || isHydrogen ? 1 : 3,
          thinking: opts.thinkingLevel ?? 2,
          attribution: isAuto || isHydrogen ? 'Used 4 Hydrogen model' : 'Used 4 Neon High model',
          search: isSearch,
        }),
      });
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Daily limit', providerPercent: 25, percentMeaning: 'used' }],
    }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });

  // 1. ask_gemini retries once after auth refresh and loads both local file PNG and inline data URL
  const askRes = await handlers.callTool('ask_gemini', {
    prompt: 'Review these images',
    system: 'Be concise',
    model: 'gemini-argon',
    thinking_level: 'low',
    images: [{ path: imgPath }, { url: TINY_PNG_URL }],
  });
  assert.equal(askRes.isError, undefined, askRes.content?.[0]?.text);
  assert.equal(askRes.content[0].text, 'reply:gemini-neon');
  assert.equal(seenTurns.length, 2);
  assert.equal(seenTurns[1].accessToken, 'tok-refreshed');
  assert.equal(seenTurns[1].opts.thinkingLevel, 1);
  assert.equal(seenTurns[1].opts.images.length, 2);

  // 1a. ask_gemini maps medium and numeric 4 to Robin Medium (thinkingLevel=4)
  for (const rawThinking of ['medium', 4]) {
    const medRes = await handlers.callTool('ask_gemini', { prompt: 'Medium check', model: 'gemini-neon', thinking_level: rawThinking });
    assert.equal(medRes.isError, undefined, medRes.content?.[0]?.text);
    assert.equal(seenTurns.at(-1).opts.thinkingLevel, 4);
  }

  // 1b. ask_gemini accepts local .gif files (magic-byte detected) and inline data:image/gif URLs
  const gifPath = path.join(tmpDir, 'sample.gif');
  fs.writeFileSync(gifPath, TINY_GIF);
  const gifAskRes = await handlers.callTool('ask_gemini', {
    prompt: 'Inspect these GIFs',
    images: [{ path: gifPath }, { url: TINY_GIF_URL }],
  });
  assert.equal(gifAskRes.isError, undefined, gifAskRes.content?.[0]?.text);
  assert.deepEqual(seenTurns.at(-1).opts.images.map((img) => img.mimeType), ['image/gif', 'image/gif']);

  // 2. Symlinked image path is rejected safely
  const symRes = await handlers.callTool('ask_gemini', { prompt: 'x', images: [{ path: symImgPath }] });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0].text, /INVALID_IMAGE_PATH/);

  // 3. Free tier auto-routes ask_gemini to gemini-auto
  tier = 'free';
  const freeRes = await handlers.callTool('ask_gemini', { prompt: 'hello', model: 'gemini-neon' });
  assert.equal(freeRes.isError, undefined, freeRes.content?.[0]?.text);
  assert.equal(freeRes.content[0].text, 'reply:gemini-auto');
  assert.equal(seenTurns.at(-1).opts.smartModelSelection, true);

  // 3b. Confirmed Plus defaults omitted ask_gemini model to gemini-helium, keeps explicit gemini-neon untouched,
  //     and unconfirmed Plus (no subscriptionRpc) keeps default gemini-neon.
  tier = 'plus';
  subscriptionRpc = 'GetUserStatus';
  const plusDefaultRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus default' });
  assert.equal(plusDefaultRes.isError, undefined, plusDefaultRes.content?.[0]?.text);
  assert.equal(plusDefaultRes.content[0].text, 'reply:gemini-helium');
  assert.equal(seenTurns.at(-1).opts.modeCategory, 1);

  const plusExplicitRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus explicit', model: 'gemini-neon' });
  assert.equal(plusExplicitRes.isError, undefined, plusExplicitRes.content?.[0]?.text);
  assert.equal(plusExplicitRes.content[0].text, 'reply:gemini-neon');
  assert.equal(seenTurns.at(-1).opts.modeCategory, 3);

  subscriptionRpc = null;
  const plusUnconfirmedRes = await handlers.callTool('ask_gemini', { prompt: 'hello plus unconfirmed' });
  assert.equal(plusUnconfirmedRes.isError, undefined, plusUnconfirmedRes.content?.[0]?.text);
  assert.equal(plusUnconfirmedRes.content[0].text, 'reply:gemini-neon');
  assert.equal(seenTurns.at(-1).opts.modeCategory, 3);
  subscriptionRpc = 'GetUserStatus';

  // 4. gemini_search routes native_search=true through gemini-auto with allowNativeTools=true and renders verified Markdown sources
  tier = 'plus';
  const searchRes = await handlers.callTool('gemini_search', { query: 'latest node lts' });
  assert.equal(searchRes.isError, undefined, searchRes.content?.[0]?.text);
  assert.match(searchRes.content[0].text, /Grounded answer\./);
  assert.match(searchRes.content[0].text, /### Sources/);
  assert.match(searchRes.content[0].text, /- \[Example A\]\(https:\/\/example\.com\/a\)/);
  assert.match(searchRes.content[0].text, /- \[Example B\]\(https:\/\/example\.com\/b\)/);
  assert.equal(seenTurns.at(-1).opts.allowNativeTools, true);
  assert.equal(seenTurns.at(-1).opts.modeCategory, null);
  assert.equal(seenTurns.at(-1).opts.thinkingLevel, null);
  assert.equal(seenTurns.at(-1).opts.smartModelSelection, true);
  assert.equal(seenTurns.at(-1).opts.temporaryChat, true);

  // 5. gemini_quota returns formatted subscription + usage rows
  const quotaRes = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaRes.isError, undefined);
  assert.match(quotaRes.content[0].text, /AI Ultra/);
  assert.match(quotaRes.content[0].text, /Daily limit/);

  // 6. Direct-only contract: GEMINI_GATEWAY_URL in env is ignored; status stays oauth and tools include gemini-auto
  const gwEnv = isolatedEnvFor(tmpDir, {
    GEMINI_GATEWAY_URL: 'http://127.0.0.1:49688',
    GEMINI_GATEWAY_API_KEY: 'gw-key',
  });
  const ignoredGwAuth = createMcpAuthManager({
    authPath: path.join(tmpDir, 'mcp-unused.json'),
    env: gwEnv,
  });
  t.after(() => ignoredGwAuth.dispose());
  assert.equal(ignoredGwAuth.status().mode, 'oauth');
  assert.equal(ignoredGwAuth.status().signedIn, false);
  const directHandlers = createIsolatedHandlers(t, tmpDir, { authManager: ignoredGwAuth, env: gwEnv });
  const askToolEnum = directHandlers.tools.find((x) => x.name === 'ask_gemini').inputSchema.properties.model.enum;
  assert.equal(askToolEnum.includes('gemini-auto'), true);
  const unsignedRes = await directHandlers.callTool('ask_gemini', { prompt: 'hello' });
  assert.equal(unsignedRes.isError, true);
  assert.match(unsignedRes.content[0].text, /npx mcp-gemini-app login/);
});

test('MCP ask_gemini offers gemini-carbon in the direct schema, sends native mode 8 on Ultra, and still routes Free to gemini-auto', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-carbon-');
  const direct = MCP_TOOL_DEFINITIONS.find((x) => x.name === 'ask_gemini').inputSchema.properties.model.enum;
  assert.deepEqual(direct, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  const handlerEnum = createIsolatedHandlers(t, tmpDir, { authManager: {} }).tools.find((x) => x.name === 'ask_gemini').inputSchema.properties.model.enum;
  assert.deepEqual(handlerEnum, direct);

  const run = async (tier) => {
    const seen = [];
    const handlers = createIsolatedHandlers(t, tmpDir, {
      authManager: {
        getValidCredential: async () => ({ type: 'oauth', refresh: 'r1', access: 'tok-1', expires: Date.now() + 600_000, subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' }),
      },
      openTurn: (_token, opts) => {
        seen.push(opts);
        const bytes = tier === 'free'
          ? makeTurnFrame('reply:gemini-auto', { mode: 1, thinking: 0, attribution: 'Used 4 Hydrogen model' })
          : makeTurnFrame('reply:gemini-carbon', { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' });
        return makeTurnResponse({ bytes });
      },
    });
    const res = await handlers.callTool('ask_gemini', { prompt: 'hello', model: 'gemini-carbon' });
    return { res, seen };
  };

  const ultra = await run('ultra');
  assert.equal(ultra.res.isError, undefined, ultra.res.content?.[0]?.text);
  assert.equal(ultra.res.content[0].text, 'reply:gemini-carbon');
  assert.equal(ultra.seen.length, 1);
  assert.equal(ultra.seen[0].modeCategory, 8);

  const free = await run('free');
  assert.equal(free.res.isError, undefined, free.res.content?.[0]?.text);
  assert.equal(free.res.content[0].text, 'reply:gemini-auto');
  assert.equal(free.seen.at(-1).smartModelSelection, true);
});

test('MCP async local image preload preserves symlink/regular-file guards, error precedence, and same-process cache handoff', async (t) => {
  const dir = createTempDir(t, 'mcp-async-img-');
  const pngPath = path.join(dir, 'pixel.png');
  fs.writeFileSync(pngPath, TINY_PNG);
  const symPath = path.join(dir, 'link.png');
  fs.symlinkSync(pngPath, symPath);
  const subDir = path.join(dir, 'subdir');
  fs.mkdirSync(subDir);

  let uploadedCount = 0;
  const handlers = createIsolatedHandlers(t, dir, {
    authManager: {
      getValidCredential: async () => ({ access: 'tok-async-img', accountEpoch: 1 }),
    },
    uploadImages: async (_tok, imgs) => {
      uploadedCount += imgs.length;
      return imgs.map((img, idx) => ({ blobId: `blob_async_${idx}`, mimeType: img.mimeType }));
    },
    openTurn: (_tok, opts) => {
      assert.equal(opts.images.length, 1);
      assert.equal(opts.images[0].blobId, 'blob_async_0');
      return makeTurnResponse({
        bytes: makeTurnFrame('Async image ok', { id: 'resp_async_img', mode: 3, thinking: 2 }),
      });
    },
  });

  // 1. Valid local file loads asynchronously and populates private validated imageCache.
  const cache = handlers.createImageCache();
  const parts = await handlers.loadLocalOrInlineImagePartsAsync([{ path: pngPath }], { imageCache: cache });
  assert.equal(parts.length, 1);
  assert.equal(cache.size, 1);
  assert.match(parts[0].image_url.url, /^data:image\/png;base64,/);

  // 2. Symlink and directory are rejected asynchronously.
  await assert.rejects(() => handlers.loadLocalOrInlineImagePartsAsync([{ path: symPath }]), { code: 'INVALID_IMAGE_PATH' });
  await assert.rejects(() => handlers.loadLocalOrInlineImagePartsAsync([{ path: subDir }]), { code: 'INVALID_IMAGE_PATH' });

  // 3. Invalid model rejects with UNSUPPORTED_MODEL BEFORE touching a missing image path on disk.
  await assert.rejects(
    () => handlers.runAskGemini({ prompt: 'hi', model: 'nonexistent-model', images: [{ path: path.join(dir, 'does-not-exist.png') }] }),
    { code: 'UNSUPPORTED_MODEL' },
  );

  // 4. Direct runAskGemini succeeds end-to-end with async preloaded image.
  const res = await handlers.runAskGemini({ prompt: 'describe', images: [{ path: pngPath }] });
  assert.equal(res.content, 'Async image ok');
  assert.equal(uploadedCount, 1);
});

test('MCP profile-scoped feature settings store, dynamic tools/list, notifications/tools/list_changed, and [FEATURE_DISABLED] gate work end-to-end', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-feature-settings-');
  const env = isolatedEnvFor(tmpDir);
  const settingsPath = path.join(tmpDir, 'settings.json');

  // 1. Store defaults, profile isolation, 0600 atomic persistence, and cross-instance reload
  const agyStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  const defaultStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'default' });
  assert.deepEqual(agyStore.readState().features, {
    image: true, music: true, video: true, search: true, youtube: false, worker: true,
  });
  assert.equal(agyStore.readState().defaultModel, 'auto');

  agyStore.setFeature('image', false);
  agyStore.setFeature('youtube', true);
  agyStore.setDefaultModel('gemini-hydrogen');
  assert.equal(agyStore.readState().defaultModel, 'gemini-helium');
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
  assert.deepEqual(defaultStore.readState().features, {
    image: true, music: true, video: true, search: true, youtube: false, worker: true,
  });
  assert.equal(defaultStore.readState().defaultModel, 'auto');

  const agyReloaded = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  assert.deepEqual(agyReloaded.readState().features, {
    image: false, music: true, video: true, search: true, youtube: true, worker: true,
  });
  assert.equal(agyReloaded.readState().defaultModel, 'gemini-helium');
  assert.throws(() => agyStore.setDefaultModel('not-a-model'), { code: 'INVALID_MODEL' });

  // 2. Legacy unknown key is ignored safely; corrupt flag fails closed
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  raw.profiles.default = { features: { image: false, search: true, youtube: false, legacy_unknown: false } };
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), { mode: 0o600 });
  assert.equal(defaultStore.readState().corrupt, false);
  assert.equal(defaultStore.readState().features.image, false);

  raw.profiles.antigravity.features.image = 'not-a-boolean';
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), { mode: 0o600 });
  const corruptProfileState = agyStore.readState();
  assert.equal(corruptProfileState.corrupt, true);
  assert.deepEqual(corruptProfileState.features, { image: false, music: false, video: false, search: false, youtube: false, worker: false });
  assert.throws(() => agyStore.setFeature('search', true), { code: 'SETTINGS_CORRUPT' });
  assert.throws(() => agyStore.setDefaultModel('gemini-neon'), { code: 'SETTINGS_CORRUPT' });
  const recovered = agyStore.resetFeatures();
  assert.equal(recovered.corrupt, false);
  assert.deepEqual(recovered.features, { image: true, music: true, video: true, search: true, youtube: false, worker: true });
  assert.equal(recovered.defaultModel, 'auto');
  assert.equal(defaultStore.readState().features.image, false);

  // 3. Top-level corrupt JSON fails closed, reset preserves 0600 backup, unsupported version refuses reset, symlink refused
  const corruptPayload = '{corrupt json payload';
  fs.writeFileSync(settingsPath, corruptPayload, { mode: 0o600 });
  assert.equal(agyStore.readState().corrupt, true);
  assert.deepEqual(agyStore.readState().features, { image: false, music: false, video: false, search: false, youtube: false, worker: false });
  assert.throws(() => agyStore.setFeature('image', true), { code: 'SETTINGS_CORRUPT' });
  const resetAfterCorrupt = agyStore.resetFeatures();
  assert.equal(resetAfterCorrupt.corrupt, false);
  assert.ok(resetAfterCorrupt.backupPath && fs.existsSync(resetAfterCorrupt.backupPath));
  assert.equal(fs.readFileSync(resetAfterCorrupt.backupPath, 'utf8'), corruptPayload);
  assert.equal(fs.statSync(resetAfterCorrupt.backupPath).mode & 0o777, 0o600);

  const v2Payload = JSON.stringify({ version: 2, profiles: { antigravity: { features: { image: false } } } });
  fs.writeFileSync(settingsPath, v2Payload, { mode: 0o600 });
  assert.equal(agyStore.readState().corrupt, true);
  assert.throws(() => agyStore.setFeature('image', true), { code: 'SETTINGS_UNSUPPORTED_VERSION' });
  assert.throws(() => agyStore.resetFeatures(), { code: 'SETTINGS_UNSUPPORTED_VERSION' });
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), v2Payload, 'unsupported version file must not be overwritten');
  fs.rmSync(settingsPath, { force: true });

  // Transient youtubeDefault (--enable-youtube) must NOT be persisted when toggling another switch
  const ytFlagStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity', youtubeDefault: true });
  ytFlagStore.setFeature('image', false);
  const persistedJson = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(persistedJson.profiles.antigravity.features, { image: false });
  assert.equal(Object.hasOwn(persistedJson.profiles.antigravity.features, 'youtube'), false);
  const noFlagStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity', youtubeDefault: false });
  assert.equal(noFlagStore.readState().features.image, false);
  assert.equal(noFlagStore.readState().features.youtube, false);
  agyStore.resetFeatures();

  // Multi-process concurrent writes must not lose updates
  const settingsModUrl = new URL('../extensions/mcp/settings.js', import.meta.url).href;
  const runChildToggle = (profileName, featureId, value) =>
    new Promise((resolve, reject) => {
      const script = [
        `import { createMcpFeatureSettingsStore } from ${JSON.stringify(settingsModUrl)};`,
        `const store = createMcpFeatureSettingsStore({ settingsPath: ${JSON.stringify(settingsPath)}, profile: ${JSON.stringify(profileName)} });`,
        `for (let i = 0; i < 6; i++) store.setFeature(${JSON.stringify(featureId)}, ${JSON.stringify(value)});`,
      ].join('\n');
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe', env: { ...process.env, ...env } });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Child exited ${code}: ${stderr}`))));
    });
  await Promise.all([
    runChildToggle('antigravity', 'image', false),
    runChildToggle('antigravity', 'youtube', true),
    runChildToggle('default', 'search', false),
  ]);
  const afterConcurrentAgy = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' }).readState();
  const afterConcurrentDef = createMcpFeatureSettingsStore({ settingsPath, profile: 'default' }).readState();
  assert.equal(afterConcurrentAgy.features.image, false);
  assert.equal(afterConcurrentAgy.features.youtube, true);
  assert.equal(afterConcurrentAgy.features.search, true);
  assert.equal(afterConcurrentDef.features.search, false);
  assert.equal(afterConcurrentDef.features.image, true);
  agyStore.resetFeatures();

  const symSettingsPath = path.join(tmpDir, 'sym-settings.json');
  fs.symlinkSync(settingsPath, symSettingsPath);
  const symStore = createMcpFeatureSettingsStore({ settingsPath: symSettingsPath, profile: 'antigravity' });
  assert.equal(symStore.readState().corrupt, true);
  assert.throws(() => symStore.resetFeatures(), { code: 'SETTINGS_WRITE_FAILED' });

  // 4. End-to-end stdio server: set_feature updates tools/list, emits notifications/tools/list_changed, and blocks disabled tools before auth
  let authCalls = 0;
  const handlers = createIsolatedHandlers(t, tmpDir, {
    authManager: {
      getValidCredential: async () => { authCalls += 1; return { access: 'tok', accountEpoch: 1 }; },
      getStatus: () => ({
        signedIn: false,
        authPath: path.join(tmpDir, 'auth.json'),
        externalAuth: false,
        subscriptionTier: 'unknown',
        subscriptionVerified: false,
        tokenExpiresAt: null,
        pendingLogin: null,
        lastLoginOutcome: null,
      }),
    },
    featureSettings: agyStore,
    env,
  });

  const input = new PassThrough();
  const output = new PassThrough();
  let stdoutText = '';
  output.on('data', (chunk) => { stdoutText += chunk.toString('utf8'); });

  const server = createMcpServer({ toolHandlers: handlers, version: '0.1.17' });
  const running = server.startStdio({ input, output });
  t.after(() => running.stop());

  const send = (obj) => input.write(JSON.stringify(obj) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'image', enabled: false } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'youtube', enabled: true } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'gemini_generate_image', arguments: { prompt: 'A red square' } } });
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'gemini_account_ui_action', arguments: { action: 'reset_features' } } });
  send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'gemini_youtube', arguments: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } } });
  input.end();
  await running.done;

  const messages = stdoutText.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const byId = (id) => messages.find((msg) => msg.id === id);

  assert.deepEqual(byId(1).result.capabilities, { tools: { listChanged: true }, resources: {} });
  assert.deepEqual(
    byId(2).result.tools.map((tool) => tool.name),
    ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action'],
  );
  assert.equal(byId(3).result.isError, undefined);
  assert.equal(byId(3).result.structuredContent.features.items.find((f) => f.id === 'image').enabled, false);
  assert.equal(byId(4).result.structuredContent.features.items.find((f) => f.id === 'youtube').enabled, true);
  assert.deepEqual(
    byId(5).result.tools.map((tool) => tool.name),
    ['ask_gemini', 'gemini_search', 'gemini_youtube', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action'],
  );

  assert.equal(byId(6).result.isError, true);
  assert.match(byId(6).result.content[0].text, /^\[FEATURE_DISABLED\]/);
  assert.equal(authCalls, 0);

  assert.equal(byId(7).result.structuredContent.features.items.find((f) => f.id === 'image').enabled, true);
  assert.equal(byId(7).result.structuredContent.features.items.find((f) => f.id === 'youtube').enabled, false);
  assert.equal(byId(8).result.isError, true);
  assert.match(byId(8).result.content[0].text, /^\[FEATURE_DISABLED\].*NATIVE_YOUTUBE_DISABLED/);
  assert.equal(authCalls, 0);

  const listChangedCount = messages.filter((msg) => msg.method === 'notifications/tools/list_changed').length;
  assert.equal(listChangedCount, 3, 'Expected 3 notifications/tools/list_changed events (image off, youtube on, reset)');

  // 5. Settings HTML includes Tool Routing + Worker Subagent defaultModel selector, no Switch Account, no unsafe DOM patterns
  const html = (await server.handleMessage({ jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }))
    .result.contents[0].text;
  for (const needle of [
    /featuresCard/, /workerCard/, /set_feature/, /set_default_model/, /worker-default-model/, /reset_features/,
    /accept_terms/, /Accept terms/, /I agree · accept terms/, /Acceptance recorded/, /Troubleshooting & Gemini Terms \(optional\)/,
    /not confirmed locally/, /manual-copy-url/, /TERMS_RPC_TIMEOUT_MS = 35000/, /account-email/, /role/,
    /data-feature-toggle/, /workerDisabledDesc/,
  ]) {
    assert.match(html, needle);
  }
  for (const forbidden of [/Switch Account/, /How to use:/, /TOS_NOT_ACCEPTED/, /innerHTML/]) {
    assert.doesNotMatch(html, forbidden);
  }

  // 6. Worker defaultModel controls ask_gemini when model is omitted, with tier-safe fallback on Plus and Free
  let activeTier = 'pro';
  const seenModes = [];
  const defaultModelStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  defaultModelStore.resetFeatures();
  const dmHandlers = createIsolatedHandlers(t, tmpDir, {
    authManager: {
      getValidCredential: async () => ({ access: 'tok-dm', subscriptionTier: activeTier, subscriptionRpc: 'GetUserStatus', accountEpoch: 1 }),
      status: () => ({ signedIn: true, subscriptionTier: activeTier, subscriptionRpc: 'GetUserStatus', accountEpoch: 1 }),
    },
    featureSettings: defaultModelStore,
    env,
    openTurn: (_tok, opts) => {
      seenModes.push({ modeCategory: opts.modeCategory, smartModelSelection: opts.smartModelSelection });
      return makeTurnResponse({
        bytes: makeTurnFrame('ok', { id: 'resp_dm', mode: opts.modeCategory || 1, thinking: 2, attribution: 'Used model' }),
      });
    },
  });

  const setDmRes = await dmHandlers.callTool('gemini_account_ui_action', { action: 'set_default_model', model: 'gemini-helium' }, { clientSupportsMcpApps: true });
  assert.equal(setDmRes.isError, undefined);
  assert.equal(setDmRes.structuredContent.features.defaultModel, 'gemini-helium');
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello' });
  assert.equal(seenModes.at(-1).modeCategory, 1);

  await dmHandlers.callTool('gemini_account_ui_action', { action: 'set_default_model', model: 'gemini-neon' }, { clientSupportsMcpApps: true });
  activeTier = 'plus';
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello on plus' });
  assert.equal(seenModes.at(-1).modeCategory, 1);

  activeTier = 'free';
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello on free' });
  assert.equal(seenModes.at(-1).smartModelSelection, true);
});

test('ask_gemini defers thinking validation until the effective model is known: Helium Low default and Free-tier Auto fallback ignore hints', async (t) => {
  const dir = createTempDir(t, 'mcp-deferred-thinking-');
  const settingsPath = path.join(dir, 'settings.json');
  const store = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  store.resetFeatures();
  let activeTier = 'pro';
  const seen = [];
  const handlers = createIsolatedHandlers(t, dir, {
    authManager: {
      getValidCredential: async () => ({ access: 'tok-defer', subscriptionTier: activeTier, subscriptionRpc: 'GetUserStatus', accountEpoch: 1 }),
      status: () => ({ signedIn: true, subscriptionTier: activeTier, subscriptionRpc: 'GetUserStatus', accountEpoch: 1 }),
    },
    featureSettings: store,
    openTurn: (_tok, opts) => {
      seen.push({ modeCategory: opts.modeCategory, thinkingLevel: opts.thinkingLevel, smartModelSelection: opts.smartModelSelection });
      return makeTurnResponse({
        bytes: makeTurnFrame('ok', {
          id: 'resp_defer',
          mode: opts.modeCategory === null ? 6 : 1,
          thinking: opts.thinkingLevel ?? 0,
          attribution: opts.modeCategory === null ? 'Used auto model selection' : 'Used 4 Hydrogen High model',
        }),
      });
    },
  });

  const setRes = await handlers.callTool('gemini_account_ui_action', { action: 'set_default_model', model: 'gemini-helium-low' }, { clientSupportsMcpApps: true });
  assert.equal(setRes.isError, undefined);
  const low = await handlers.callTool('ask_gemini', { prompt: 'hi', thinking_level: 3 });
  assert.equal(low.isError, undefined, low.content?.[0]?.text);
  assert.equal(seen.at(-1).modeCategory, null);
  assert.equal(seen.at(-1).smartModelSelection, true);
  assert.equal(seen.at(-1).thinkingLevel, null);

  activeTier = 'free';
  const free = await handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon', thinking_level: 3 });
  assert.equal(free.isError, undefined, free.content?.[0]?.text);
  assert.equal(seen.at(-1).modeCategory, null);
  assert.equal(seen.at(-1).smartModelSelection, true);
  assert.equal(seen.at(-1).thinkingLevel, null);

  activeTier = 'pro';
  const neon = await handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon', thinking_level: 3 });
  assert.equal(neon.isError, true);
  assert.match(neon.content?.[0]?.text ?? '', /Invalid `thinking_level`/);

  // Public MCP schema: ask_gemini exposes 0/1/2/4 & medium; gemini_youtube omits medium & 4.
  const toolsList = buildMcpToolDefinitions({ includeYoutube: true });
  const askSchema = toolsList.find((t) => t.name === 'ask_gemini').inputSchema.properties.thinking_level;
  const ytSchema = toolsList.find((t) => t.name === 'gemini_youtube').inputSchema.properties.thinking_level;
  assert.deepEqual(askSchema.oneOf[0].enum, [0, 1, 2, 4]);
  assert.ok(askSchema.oneOf[1].enum.includes('medium'));
  assert.deepEqual(ytSchema.oneOf[0].enum, [0, 1, 2]);
  assert.equal(ytSchema.oneOf[1].enum.includes('medium'), false);
});

test('Worker Subagent toggle disables ask_gemini, emits toolsChanged, blocks with [FEATURE_DISABLED], and restores cleanly', async (t) => {
  const dir = createTempDir(t, 'mcp-worker-toggle-');
  const settingsPath = path.join(dir, 'settings.json');
  const store = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });

  let authCalls = 0;
  const handlers = createIsolatedHandlers(t, dir, {
    authManager: {
      getValidCredential: async () => { authCalls += 1; return { access: 'tok', accountEpoch: 1 }; },
      status: () => ({ signedIn: false }),
    },
    featureSettings: store,
  });

  let toolsChangedCount = 0;
  handlers.onToolsChanged(() => { toolsChangedCount += 1; });

  assert.equal(handlers.getTools().some((tool) => tool.name === 'ask_gemini'), true);

  const offRes = await handlers.callTool('gemini_account_ui_action', { action: 'set_feature', feature: 'worker', enabled: false }, { clientSupportsMcpApps: true });
  assert.equal(offRes.isError, undefined);
  assert.equal(offRes.structuredContent.features.items.find((f) => f.id === 'worker').enabled, false);
  assert.equal(toolsChangedCount, 1);
  assert.equal(handlers.getTools().some((tool) => tool.name === 'ask_gemini'), false);

  const blocked = await handlers.callTool('ask_gemini', { prompt: 'hi' });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /^\[FEATURE_DISABLED\]/);
  assert.equal(authCalls, 0);

  const onRes = await handlers.callTool('gemini_account_ui_action', { action: 'set_feature', feature: 'worker', enabled: true }, { clientSupportsMcpApps: true });
  assert.equal(onRes.isError, undefined);
  assert.equal(onRes.structuredContent.features.items.find((f) => f.id === 'worker').enabled, true);
  assert.equal(toolsChangedCount, 2);
  assert.equal(handlers.getTools().some((tool) => tool.name === 'ask_gemini'), true);
});
