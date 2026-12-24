import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.mjs';
import {
  createGeminiAppOpenClawPlugin,
  buildGeminiAppOpenClawProvider,
  PLUGIN_ID,
} from '../extensions/openclaw/index.js';
import {
  normalizeGeminiAppModelId,
  resolveDynamicGeminiAppModel,
  buildOpenClawProviderConfig,
  filterOpenClawModels,
  MODEL_ALIASES,
  OPENCLAW_MODELS,
} from '../extensions/openclaw/models.js';
import {
  classifyOpenClawFailoverReason,
  matchesOpenClawContextOverflow,
} from '../extensions/openclaw/stream.js';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { MODEL_SPECS } from '../src/openai-contract.mjs';

function makeNeonFrame(text, { complete = true, mode = 3, thinking = 2, attribution = 'Used 4 Neon High model' } = {}) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from('resp-1')), m(2, m(1, Buffer.from(text)))])),
        v(9, complete ? 1 : 0),
        m(30, Buffer.from(attribution)),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
}

test('openclaw.plugin.json manifest declares valid provider, schema, aliases, and 256k catalog', () => {
  const manifestPath = path.resolve(import.meta.dirname, '..', 'extensions/openclaw/openclaw.plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.id, 'gemini-app');
  assert.deepEqual(manifest.providers, ['gemini-app']);
  assert.deepEqual(manifest.autoEnableWhenConfiguredProviders, ['gemini-app']);
  assert.equal(manifest.configSchema.type, 'object');
  assert.equal(manifest.modelIdNormalization.providers['gemini-app'].aliases['gemini-argon'], 'gemini-neon');
  const models = manifest.modelCatalog.providers['gemini-app'].models;
  assert.deepEqual(
    models.map((x) => ({
      id: x.id,
      name: x.name,
      contextWindow: x.contextWindow,
      maxTokens: x.maxTokens,
      reasoning: x.reasoning,
    })),
    Object.entries(MODEL_SPECS).map(([id, spec]) => ({
      id,
      name: spec.name,
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens,
      reasoning: spec.reasoning,
    })),
  );
});

test('model normalization, alias resolution, and Free-tier filtering work deterministically', () => {
  assert.equal(normalizeGeminiAppModelId('gemini-argon'), 'gemini-neon');
  assert.equal(normalizeGeminiAppModelId('gemini-app/gemini-argon'), 'gemini-neon');
  for (const alias of ['models/gemini-helium','gemini-hydrogen','models/gemini-hydrogen','gemini-app/gemini-hydrogen','hydrogen','helium']) {
    assert.equal(normalizeGeminiAppModelId(alias), 'gemini-helium');
  }
  assert.equal(normalizeGeminiAppModelId('neon'), 'gemini-neon');
  for (const alias of ['flash-lite', 'gemini-flash-lite', 'models/gemini-flash-lite', 'gemini-app/gemini-flash-lite']) {
    assert.equal(normalizeGeminiAppModelId(alias), 'gemini-auto');
  }
  assert.equal(normalizeGeminiAppModelId('unknown-model'), null);

  const resolved = resolveDynamicGeminiAppModel('gemini-argon');
  assert.equal(resolved.id, 'gemini-neon');
  assert.equal(resolved.provider, 'gemini-app');
  assert.equal(resolved.api, 'openai-completions');
  assert.equal(resolved.contextWindow, 256000);

  assert.deepEqual(filterOpenClawModels(OPENCLAW_MODELS, 'free').map((x) => x.id), ['gemini-auto']);
  assert.equal(buildOpenClawProviderConfig({ subscriptionTier: 'pro' }).models.length, 4);
  assert.equal(buildOpenClawProviderConfig({ subscriptionTier: 'plus' }).models.length, 2);
  assert.equal(buildOpenClawProviderConfig({ subscriptionTier: 'free' }).models.length, 1);
});

test('Gemini Carbon is cataloged with Neon-equivalent metadata, aliased, and listed for Pro, Ultra, or unknown tiers (hidden on Free and Plus)', () => {
  const manifestPath = path.resolve(import.meta.dirname, '..', 'extensions/openclaw/openclaw.plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const catalog = manifest.modelCatalog.providers['gemini-app'].models;
  assert.deepEqual(catalog.map((x) => x.id), ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  assert.deepEqual(catalog.find((x) => x.id === 'gemini-carbon'), {
    id: 'gemini-carbon',
    name: 'Gemini Carbon',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 256000,
    maxTokens: 16384,
  });
  assert.deepEqual(manifest.modelIdNormalization.providers['gemini-app'].aliases, MODEL_ALIASES);
  assert.equal(MODEL_ALIASES.carbon, 'gemini-carbon');
  assert.equal(MODEL_ALIASES['gemini-argon'], 'gemini-neon');

  const runtimeCarbon = OPENCLAW_MODELS.find((x) => x.id === 'gemini-carbon');
  assert.equal(runtimeCarbon.name, 'Gemini Carbon');
  assert.equal(runtimeCarbon.contextWindow, 256000);
  assert.equal(runtimeCarbon.maxTokens, 16384);
  assert.equal(runtimeCarbon.reasoning, true);
  assert.equal(typeof runtimeCarbon.thinkingLevelMap, 'object');
  assert.equal(OPENCLAW_MODELS.findIndex((x) => x.id === 'gemini-carbon'), OPENCLAW_MODELS.findIndex((x) => x.id === 'gemini-neon') + 1);

  assert.equal(normalizeGeminiAppModelId('carbon'), 'gemini-carbon');
  assert.equal(normalizeGeminiAppModelId('gemini-carbon'), 'gemini-carbon');
  assert.equal(normalizeGeminiAppModelId('gemini-app/gemini-carbon'), 'gemini-carbon');
  assert.equal(normalizeGeminiAppModelId('models/gemini-carbon'), 'gemini-carbon');
  assert.equal(normalizeGeminiAppModelId('GEMINI-CARBON'), 'gemini-carbon');
  for (const hostile of ['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString']) {
    assert.equal(normalizeGeminiAppModelId(hostile), null, `${hostile} must not resolve to a model`);
    assert.equal(resolveDynamicGeminiAppModel(hostile), null, `${hostile} must not resolve dynamically`);
  }
  const resolved = resolveDynamicGeminiAppModel('carbon');
  assert.equal(resolved.id, 'gemini-carbon');
  assert.equal(resolved.provider, 'gemini-app');
  assert.equal(resolved.contextWindow, 256000);
  assert.equal(resolved.maxTokens, 16384);

  const carbonIds = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'];
  const plusIds = carbonIds.filter((id) => id !== 'gemini-neon' && id !== 'gemini-carbon');
  for (const tier of ['pro', 'ultra', 'ultra_neon', 'unknown', undefined]) {
    assert.deepEqual(filterOpenClawModels(OPENCLAW_MODELS, tier).map((x) => x.id), carbonIds, `tier ${tier} keeps Neon and Carbon`);
    assert.deepEqual(buildOpenClawProviderConfig({ subscriptionTier: tier }).models.map((x) => x.id), carbonIds);
  }
  assert.deepEqual(filterOpenClawModels(OPENCLAW_MODELS, 'plus').map((x) => x.id), plusIds, 'tier plus hides Neon and Carbon');
  assert.deepEqual(buildOpenClawProviderConfig({ subscriptionTier: 'plus' }).models.map((x) => x.id), plusIds);
  assert.deepEqual(filterOpenClawModels(OPENCLAW_MODELS, 'free').map((x) => x.id), ['gemini-auto']);
  // Tier strings are not property lookups: prototype names behave like an unknown tier.
  for (const hostile of ['__proto__', 'constructor', 'prototype']) {
    assert.deepEqual(filterOpenClawModels(OPENCLAW_MODELS, hostile).map((x) => x.id), carbonIds);
  }

  const providers = [];
  createGeminiAppOpenClawPlugin().register({ registerProvider: (p) => providers.push(p), registerCommand: () => {} });
  assert.equal(providers[0].isModernModelRef({ modelId: 'gemini-carbon' }), true);
  assert.equal(providers[0].isModernModelRef({ modelId: 'carbon' }), true);
  // Helium Low now aliases to gemini-auto (temporaryChat), while explicit helium stays a modern ref.
  assert.equal(providers[0].isModernModelRef({ modelId: 'gemini-helium' }), true);
  assert.equal(providers[0].isModernModelRef({ modelId: 'gemini-helium-low' }), false);
});

test('plugin register(api) registers gemini-app provider, /gemini-quota, and /gemini-clear-chats commands', () => {
  const providers = [];
  const commands = [];
  const plugin = createGeminiAppOpenClawPlugin();
  assert.equal(plugin.id, PLUGIN_ID);
  plugin.register({
    registerProvider: (p) => providers.push(p),
    registerCommand: (c) => commands.push(c),
  });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'gemini-app');
  assert.equal(providers[0].auth[0].kind, 'oauth');
  assert.equal(providers[0].isModernModelRef({ modelId: 'gemini-neon' }), true);
  assert.equal(providers[0].isModernModelRef({ modelId: 'gemini-flash-lite' }), false);
  assert.equal(providers[0].formatApiKey({ type: 'oauth', access: 'tok_123' }), 'tok_123');
  assert.deepEqual(commands.map((c) => c.name), ['gemini-quota', 'gemini-clear-chats']);
});

test('OpenClaw privacy notice appears in auth hint and login notes without extra account lookups', async () => {
  let identityCalls = 0;
  const provider = buildGeminiAppOpenClawProvider({
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=synthetic',
      done: Promise.resolve({ accessToken: 'tok_initial', refreshToken: 'tok_refresh_1', expiresInSeconds: 3600 }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    acceptGoogleMainTerms: async () => ({ accepted: true }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => { identityCalls++; return { email: 'Dev@Example.com', subject: 'sub_1' }; },
    refreshNativeCredential: async () => ({ accessToken: 'tok_scoped', refreshToken: 'tok_refresh_1', expiresInSeconds: 3600 }),
  });
  assert.match(provider.auth[0].hint, /Privacy: Neon\/Carbon\/Helium require Gemini History ON/i);
  assert.match(provider.auth[0].hint, /dedicated Google account/i);
  assert.match(provider.auth[0].hint, /turning History off forces Auto/i);

  const promptNotes = [];
  const res = await provider.auth[0].run({
    isRemote: false,
    openUrl: async () => {},
    prompter: { note: async (msg) => { promptNotes.push(msg); }, progress: () => ({ update() {}, stop() {} }) },
  });
  assert.match(promptNotes[0], /Gemini History/);
  assert.match(promptNotes[0], /https:\/\/myactivity\.google\.com\/product\/gemini/);
  assert.equal(res.notes.some((n) => /Gemini History/.test(n) && /myactivity\.google\.com\/product\/gemini/.test(n)), true);
  assert.equal(res.notes.some((n) => /force Auto model selection/.test(n)), true);
  assert.equal(identityCalls, 1, 'privacy notice must not add any account lookup');
});

test('OpenClaw first-use privacy notice logs once per host log channel and never after sign-in', () => {
  const logs = [];
  const provider = buildGeminiAppOpenClawProvider({
    privacyNoticeLog: (msg) => logs.push(msg),
    openTurn: () => { throw new Error('stream must not be started'); },
  });
  const fnA = provider.createStreamFn({ modelId: 'gemini-neon' });
  assert.equal(typeof fnA, 'function');
  const fnB = provider.createStreamFn({ modelId: 'gemini-neon' });
  assert.equal(typeof fnB, 'function');
  provider.createStreamFn({ modelId: 'gemini-neon' });
  assert.equal(logs.length, 1, 'first-use notice must not spam across provider uses');
  assert.match(logs[0], /Gemini History/);
  assert.match(logs[0], /https:\/\/myactivity\.google\.com\/product\/gemini/);
  assert.match(logs[0], /dedicated Google account/i);
  assert.match(logs[0], /force Auto model selection/);

  // register(api) passes the OpenClaw host logger through and never writes to stdout/stderr.
  const registerLogs = [];
  const providers = [];
  const commands = [];
  const pluginLogs = [];
  createGeminiAppOpenClawPlugin({ openTurn: () => { throw new Error('stream must not be started'); } }).register({
    logger: { warn: (msg) => registerLogs.push(msg), info: (msg) => pluginLogs.push(msg) },
    registerProvider: (p) => providers.push(p),
    registerCommand: (c) => commands.push(c),
  });
  providers[0].createStreamFn({ modelId: 'gemini-neon' });
  providers[0].createStreamFn({ modelId: 'gemini-helium' });
  assert.equal(registerLogs.length, 1, 'host logger receives one warning per provider instance');
  assert.equal(pluginLogs.length, 0);
  assert.match(registerLogs[0], /https:\/\/myactivity\.google\.com\/product\/gemini/);
});

test('OpenClaw no log channel and post-login stream setup stay silent (no notice repeat)', async () => {
  const logs = [];
  const provider = buildGeminiAppOpenClawProvider({
    privacyNoticeLog: (msg) => logs.push(msg),
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=synthetic',
      done: Promise.resolve({ accessToken: 'tok_initial', refreshToken: 'tok_refresh_1', expiresInSeconds: 3600 }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    acceptGoogleMainTerms: async () => ({ accepted: true }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'Dev@Example.com', subject: 'sub_1' }),
    refreshNativeCredential: async () => ({ accessToken: 'tok_scoped', refreshToken: 'tok_refresh_1', expiresInSeconds: 3600 }),
  });
  await provider.auth[0].run({
    isRemote: false,
    openUrl: async () => {},
    prompter: { note: async () => {}, progress: () => ({ update() {}, stop() {} }) },
  });
  provider.createStreamFn({ modelId: 'gemini-neon' });
  assert.equal(logs.length, 0, 'sign-in notes already displayed the notice, so no duplicate log line');

  const silent = buildGeminiAppOpenClawProvider({ openTurn: () => { throw new Error('stream must not be started'); } });
  assert.equal(typeof silent.createStreamFn({ modelId: 'gemini-neon' }), 'function');
});

test('OAuth login supports local browser flow, remote VPS callback flow, scoped exchange, and real refreshOAuth', async () => {
  let completedUrl = null;
  const openUrls = [];
  const notes = [];
  let refreshCount = 0;
  const provider = buildGeminiAppOpenClawProvider({
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=synthetic',
      done: Promise.resolve({ accessToken: 'tok_initial_flexible', refreshToken: 'tok_refresh_1', expiresInSeconds: 3600 }),
      completeCallbackUrl: async (u) => { completedUrl = u; },
      close() {},
    }),
    acceptGoogleMainTerms: async () => ({ accepted: true }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'Dev@Example.com', subject: 'sub_1' }),
    refreshNativeCredential: async (config, refreshToken) => {
      assert.equal(typeof config?.clientId, 'string', 'refreshNativeCredential must receive config as arg 1');
      assert.equal(typeof refreshToken, 'string', 'refreshNativeCredential must receive refreshToken as arg 2');
      refreshCount++;
      return {
        accessToken: `tok_scoped_${refreshCount}`,
        refreshToken: refreshToken + '_rotated',
        expiresInSeconds: 3600,
      };
    },
  });

  // Local browser login
  const localRes = await provider.auth[0].run({
    isRemote: false,
    openUrl: async (u) => { openUrls.push(u); },
    prompter: { note: async (msg) => { notes.push(msg); }, progress: () => ({ update() {}, stop() {} }) },
    assertCurrent() {},
  });
  assert.equal(openUrls.length, 1);
  assert.equal(openUrls[0], 'https://accounts.google.com/o/oauth2/auth?state=synthetic');
  assert.match(notes[0], /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?state=synthetic/);
  assert.match(notes[0], /accepts native Gemini Terms of Service/i);
  assert.equal(notes[0].includes('undefined'), false);
  assert.equal(localRes.profiles[0].profileId, 'gemini-app:dev@example.com');
  assert.equal(localRes.profiles[0].credential.type, 'oauth');
  assert.equal(localRes.profiles[0].credential.access, 'tok_scoped_1');
  assert.equal(localRes.defaultModel, 'gemini-app/gemini-neon');
  assert.equal(localRes.configPatch.models.providers['gemini-app'].models.length, 4);
  // The end-of-login text follows the plan: Pro and Ultra mention Carbon, Plus does not.
  const loginNotes = (res) => res.notes[res.notes.length - 1];
  assert.equal(localRes.notes[0].includes('(AI Pro'), true);
  assert.equal(loginNotes(localRes).includes('gemini-carbon (256k, Google AI Pro / Ultra)'), true);
  const plusProvider = buildGeminiAppOpenClawProvider({
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=synthetic',
      done: Promise.resolve({ accessToken: 'tok_initial_flexible', refreshToken: 'tok_refresh_1', expiresInSeconds: 3600 }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    acceptGoogleMainTerms: async () => ({ accepted: true }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic') }),
    decodeSubscription: () => ({ tier: 'plus' }),
    identifyGoogleAccount: async () => ({ email: 'Dev@Example.com', subject: 'sub_1' }),
    refreshNativeCredential: async () => ({ accessToken: 'tok_scoped_plus', refreshToken: 'tok_refresh_plus', expiresInSeconds: 3600 }),
  });
  const plusRes = await plusProvider.auth[0].run({
    isRemote: false,
    openUrl: async () => {},
    prompter: { note: async () => {}, progress: () => ({ update() {}, stop() {} }) },
    assertCurrent() {},
  });
  assert.equal(plusRes.profiles[0].credential.subscriptionTier, 'plus');
  assert.equal(plusRes.defaultModel, 'gemini-app/gemini-helium');
  assert.equal(loginNotes(plusRes).includes('gemini-neon'), false);
  assert.equal(loginNotes(plusRes).includes('gemini-carbon'), false);
  assert.equal(plusRes.configPatch.models.providers['gemini-app'].models.length, 2);
  const ultraProvider = buildGeminiAppOpenClawProvider({
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=synthetic',
      done: Promise.resolve({ accessToken: 'tok_initial_flexible', refreshToken: 'tok_refresh_1', expiresInSeconds: 3600 }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    acceptGoogleMainTerms: async () => ({ accepted: true }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic') }),
    decodeSubscription: () => ({ tier: 'ultra' }),
    identifyGoogleAccount: async () => ({ email: 'Dev@Example.com', subject: 'sub_1' }),
    refreshNativeCredential: async () => ({ accessToken: 'tok_scoped_ultra', refreshToken: 'tok_refresh_ultra', expiresInSeconds: 3600 }),
  });
  const ultraRes = await ultraProvider.auth[0].run({
    isRemote: false,
    openUrl: async () => {},
    prompter: { note: async () => {}, progress: () => ({ update() {}, stop() {} }) },
    assertCurrent() {},
  });
  assert.equal(ultraRes.profiles[0].credential.subscriptionTier, 'ultra');
  assert.equal(loginNotes(ultraRes).includes('gemini-carbon (256k, Google AI Pro / Ultra)'), true);
  assert.equal(ultraRes.configPatch.models.providers['gemini-app'].models.length, 4);

  // Remote VPS flow (copy-paste localhost callback URL)
  const remoteRes = await provider.auth[0].run({
    isRemote: true,
    openUrl: async () => { throw new Error('Should not open browser in remote mode'); },
    prompter: {
      note: async (msg) => { notes.push(msg); },
      progress: () => ({ update() {}, stop() {} }),
      text: async () => 'http://localhost:54321/?code=abc&state=synthetic',
    },
  });
  assert.equal(completedUrl, 'http://localhost:54321/?code=abc&state=synthetic');
  assert.match(notes[1], /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?state=synthetic/);
  assert.equal(remoteRes.profiles[0].credential.access, 'tok_scoped_2');

  // refreshOAuth rotates credentials cleanly
  const refreshed = await provider.refreshOAuth(localRes.profiles[0].credential);
  assert.equal(refreshed.access, 'tok_scoped_3');
  assert.equal(refreshed.refresh, 'tok_refresh_1_rotated_rotated');
  assert.equal(refreshed.subscriptionTier, 'pro');

  // Real startLoopbackLogin + real refreshNativeCredential integration (no mocked session shape)
  const realFetchCalls = [];
  const syntheticFetch = async (_url, init) => {
    const body = String(init?.body ?? '');
    realFetchCalls.push(body);
    const isRefresh = body.includes('grant_type=refresh_token');
    return new Response(
      JSON.stringify({
        access_token: isRefresh ? 'tok_real_scoped' : 'tok_real_flex',
        refresh_token: isRefresh ? 'tok_real_refresh_2' : 'tok_real_refresh_1',
        expires_in: 3600,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const realNotes = [];
  const realProvider = buildGeminiAppOpenClawProvider({
    defaultProfile: {
      clientId: '123456789-synthetic.apps.googleusercontent.com',
      clientSecret: 'synthetic-secret',
      scopes: ['https://www.googleapis.com/auth/assistant', 'https://www.googleapis.com/auth/gemini'],
    },
    startLoopbackLogin: (cfg, deps) => realStartLoopbackLogin(cfg, { ...deps, fetchImpl: syntheticFetch }),
    refreshNativeCredential: (cfg, rt, deps) => realRefreshNativeCredential(cfg, rt, { ...deps, fetchImpl: syntheticFetch }),
    acceptGoogleMainTerms: async () => ({ accepted: true }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'Real@Example.com', subject: 'sub_real' }),
  });
  const realRes = await realProvider.auth[0].run({
    isRemote: false,
    openUrl: async (authUrl) => {
      assert.match(authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
      const parsed = new URL(authUrl);
      const redirectUri = parsed.searchParams.get('redirect_uri');
      const state = parsed.searchParams.get('state');
      const cb = await fetch(`${redirectUri}/?code=synthetic_code&state=${encodeURIComponent(state)}`);
      assert.equal(cb.status, 200);
    },
    prompter: { note: async (msg) => { realNotes.push(msg); }, progress: () => ({ update() {}, stop() {} }) },
    assertCurrent() {},
  });
  assert.match(realNotes[0], /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
  assert.equal(realNotes[0].includes('undefined'), false);
  assert.equal(realRes.profiles[0].credential.access, 'tok_real_scoped');
  assert.equal(realRes.profiles[0].credential.refresh, 'tok_real_refresh_2');
  assert.equal(realFetchCalls.length, 2, 'must perform auth_code exchange followed by scoped refresh exchange');
  const realRefreshed = await realProvider.refreshOAuth(realRes.profiles[0].credential);
  assert.equal(realRefreshed.access, 'tok_real_scoped');
  assert.equal(realFetchCalls.length, 3);
});

test('createStreamFn honors OpenClaw requestAuth v1 with assertCurrent() and streams text & tool calls', async () => {
  let resolveCount = 0;
  let assertCurrentCount = 0;
  let seenToken = null;
  const provider = buildGeminiAppOpenClawProvider({
    openTurn: (token) => {
      seenToken = token;
      const toolWire = 'Checking file.\n```tool_call\n{"name":"read","arguments":{"path":"README.md"}}\n```\n';
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeNeonFrame(toolWire, { complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const streamFn = provider.createStreamFn({
    provider: 'gemini-app',
    modelId: 'gemini-argon',
    requestAuth: {
      version: 1,
      resolve: async () => {
        resolveCount++;
        return {
          apiKey: 'fresh_oauth_token',
          assertCurrent: () => { assertCurrentCount++; },
        };
      },
    },
  });

  const stream = streamFn(
    { id: 'gemini-argon', provider: 'gemini-app', api: 'openai-completions' },
    {
      messages: [{ role: 'user', content: 'Read README.md' }],
      tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    },
    { reasoning: 'medium' },
  );

  const events = [];
  for await (const ev of stream) events.push(ev);
  const doneEvent = events.at(-1);
  assert.equal(doneEvent.type, 'done');
  assert.equal(doneEvent.reason, 'toolUse');
  assert.equal(seenToken, 'fresh_oauth_token');
  assert.equal(resolveCount, 1);
  // 1 pre-dispatch check + 1 pre-commit prefix-cache guard (default ON).
  assert.equal(assertCurrentCount, 2);
  assert.equal(doneEvent.message.content.some((b) => b.type === 'toolCall' && b.name === 'read'), true);
});

test('createStreamFn rejects without falling back to stale apiKey when requestAuth v1 rejects', async () => {
  const provider = buildGeminiAppOpenClawProvider({
    openTurn: () => { throw new Error('Must not dispatch when requestAuth rejects'); },
  });
  const streamFn = provider.createStreamFn({
    provider: 'gemini-app',
    modelId: 'gemini-neon',
    requestAuth: {
      version: 1,
      resolve: async () => { throw Object.assign(new Error('Credential revoked'), { code: 'ACCOUNT_LOGIN_REQUIRED', status: 401 }); },
    },
  });

  const stream = streamFn(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { messages: [{ role: 'user', content: 'hi' }] },
    { apiKey: 'stale_captured_token' },
  );
  const events = [];
  for await (const ev of stream) events.push(ev);
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).error.errorMessage, /authentication expired|ACCOUNT_LOGIN_REQUIRED/i);
});

test('fetchUsageSnapshot maps GetUsageInfo rows and subscription tier to ProviderUsageSnapshot', async () => {
  const provider = buildGeminiAppOpenClawProvider({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('synthetic-sub') }),
    decodeUsageInfo: () => ({
      usageRows: [
        { label: 'Weekly limit', providerPercent: 52, providerTimestamp: null },
        { label: 'Current usage', providerPercent: 24.6, providerTimestamp: '2026-11-20T12:00:00Z' },
      ],
    }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });

  const snap = await provider.fetchUsageSnapshot({ token: 'tok_ok', timeoutMs: 5000 });
  assert.equal(snap.provider, 'gemini-app');
  assert.equal(snap.displayName, 'Gemini App');
  assert.equal(snap.plan, 'AI Ultra');
  assert.equal(snap.windows.length, 2);
  assert.equal(snap.windows[0].label, 'Current usage');
  assert.equal(snap.windows[0].usedPercent, 25);
  assert.equal(typeof snap.windows[0].resetAt, 'number');
  assert.equal(snap.windows[1].label, 'Weekly limit');
  assert.equal(snap.windows[1].usedPercent, 52);

  const rejectedProvider = buildGeminiAppOpenClawProvider({
    fetchGoogleUsageInfo: async () => { throw Object.assign(new Error('HTTP 403'), { code: 'QUOTA_AUTH_REJECTED', status: 403 }); },
  });
  const rejectedSnap = await rejectedProvider.fetchUsageSnapshot({ token: 'tok_ok', timeoutMs: 5000 });
  assert.match(rejectedSnap.error, /QUOTA_AUTH_REJECTED[\s\S]*Google Workspace or managed accounts/);

  // Injecting only fetchGoogleUsageInfo must NOT mis-decode GetUsageInfo payload as GetUserStatus tier
  const usageOnlyProvider = buildGeminiAppOpenClawProvider({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('synthetic-usage-only') }),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Current usage', providerPercent: 10, providerTimestamp: null }] }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });
  const usageOnlySnap = await usageOnlyProvider.fetchUsageSnapshot({ token: 'tok_ok', timeoutMs: 5000 });
  assert.equal(usageOnlySnap.plan, undefined);
  assert.equal(usageOnlySnap.windows.length, 1);

  // refreshOAuth drops legacy un-provenanced subscriptionTier on outage, but keeps GetUserStatus-verified tier
  const outageProvider = buildGeminiAppOpenClawProvider({
    refreshNativeCredential: async () => ({ accessToken: 'tok_refreshed', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => { throw new Error('network down'); },
  });
  const fromLegacy = await outageProvider.refreshOAuth({
    type: 'oauth',
    provider: 'gemini-app',
    refresh: 'ref_1',
    access: 'old',
    expires: 0,
    subscriptionTier: 'pro',
  });
  assert.equal(fromLegacy.subscriptionTier, 'unknown');
  assert.equal(fromLegacy.subscriptionRpc, undefined);
  const fromVerified = await outageProvider.refreshOAuth({
    type: 'oauth',
    provider: 'gemini-app',
    refresh: 'ref_1',
    access: 'old',
    expires: 0,
    subscriptionTier: 'free',
    subscriptionRpc: 'GetUserStatus',
  });
  assert.equal(fromVerified.subscriptionTier, 'free');
  assert.equal(fromVerified.subscriptionRpc, 'GetUserStatus');
});

test('failover and context-overflow classifiers map native Gemini errors accurately', () => {
  assert.equal(classifyOpenClawFailoverReason({ status: 429, errorMessage: 'quota exhausted' }), 'rate_limit');
  assert.equal(classifyOpenClawFailoverReason({ code: 'NATIVE_PERMISSION_OR_AUTH', errorMessage: '' }), 'auth');
  assert.equal(classifyOpenClawFailoverReason({ status: 504, errorMessage: 'NATIVE_TURN_TIMEOUT' }), 'timeout');
  assert.equal(classifyOpenClawFailoverReason({ status: 503, code: 'NATIVE_UPSTREAM_UNAVAILABLE', errorMessage: '' }), 'overloaded');
  assert.equal(matchesOpenClawContextOverflow({ status: 413, errorMessage: '413 request_too_large' }), true);
  assert.equal(matchesOpenClawContextOverflow({ status: 500, errorMessage: 'unrelated' }), false);
});

test('createStreamFn recovers from verified EMPTY_NATIVE_RESPONSE and re-resolves requestAuth v1 on retry (#20)', async () => {
  let resolveCount = 0;
  const seenTokens = [];
  let attempts = 0;
  const provider = buildGeminiAppOpenClawProvider({
    openTurn: (token) => {
      seenTokens.push(token);
      attempts++;
      const n = attempts;
      return {
        cancel() {},
        events: (async function* () {
          if (n === 1) {
            yield { type: 'frame', bytes: makeNeonFrame('', { complete: true }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          yield { type: 'frame', bytes: makeNeonFrame('OpenClaw recovered cleanly.', { complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const streamFn = provider.createStreamFn({
    provider: 'gemini-app',
    modelId: 'gemini-neon',
    requestAuth: {
      version: 1,
      resolve: async () => {
        resolveCount++;
        return {
          apiKey: `fresh_token_${resolveCount}`,
          assertCurrent: () => {},
        };
      },
    },
  });

  const stream = streamFn(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { messages: [{ role: 'user', content: 'Hello' }] },
    { reasoning: 'medium' },
  );
  const events = [];
  for await (const ev of stream) events.push(ev);
  const finalMsg = await stream.result();
  assert.equal(attempts, 2);
  assert.equal(resolveCount, 2);
  assert.deepEqual(seenTokens, ['fresh_token_1', 'fresh_token_2']);
  assert.equal(finalMsg.stopReason, 'stop');
  assert.equal(finalMsg.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), 'OpenClaw recovered cleanly.');
});

test('createStreamFn fails closed on ordinary recovery when active OpenClaw account switches mid-request', async () => {
  let activeProfile = 'account-A';
  let resolveCount = 0;
  const seenTokens = [];
  let attempts = 0;
  const provider = buildGeminiAppOpenClawProvider({
    openTurn: (token) => {
      seenTokens.push(token);
      attempts++;
      return {
        cancel() {},
        events: (async function* () {
          // Simulate host switching active profile from account-A to account-B during attempt 1
          activeProfile = 'account-B';
          yield { type: 'frame', bytes: makeNeonFrame('', { complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const streamFn = provider.createStreamFn({
    provider: 'gemini-app',
    modelId: 'gemini-neon',
    requestAuth: {
      version: 1,
      resolve: async () => {
        resolveCount++;
        const boundProfile = activeProfile;
        return {
          apiKey: `token_${boundProfile}_${resolveCount}`,
          assertCurrent: () => {
            if (activeProfile !== boundProfile) {
              throw Object.assign(new Error('Active profile switched'), { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 });
            }
          },
        };
      },
    },
  });

  const stream = streamFn(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { messages: [{ role: 'user', content: 'Private prompt for account A' }] },
    { reasoning: 'medium' },
  );
  for await (const _ev of stream) {}
  const finalMsg = await stream.result();
  assert.equal(finalMsg.stopReason, 'error');
  assert.match(finalMsg.errorMessage || '', /Credential identity changed|OAUTH_ACCOUNT_CHANGED/i);
  assert.equal(attempts, 1, 'must NEVER replay account A prompt under account B');
  assert.deepEqual(seenTokens, ['token_account-A_1']);
});
