import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/plugin.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import {
  OPENCODE_MODELS,
  buildOpenCodeV2Models,
  mergeOpenCodeConfig,
  filterOpenCodeModels,
} from '../extensions/opencode/models.js';
import {
  MODEL_IDS_FOR_PLUS,
  MODEL_SPECS,
  PROVIDER_ID,
  VIRTUAL_BASE_URL,
  installIsolatedOpenCodeHome,
  loadV1PluginFetch,
  makeFrame,
  makeOAuthCred,
  makeOkTurn,
  makeV2OAuthCred,
  postChat,
  setupV2TestBridge,
} from './helpers/opencode-extension-helpers.mjs';

installIsolatedOpenCodeHome();

test('OpenCode config hook registers gemini-app provider from MODEL_SPECS and preserves user overrides', async () => {
  assert.deepEqual(Object.keys(OPENCODE_MODELS), Object.keys(MODEL_SPECS));
  for (const [id, spec] of Object.entries(MODEL_SPECS)) {
    assert.equal(OPENCODE_MODELS[id].limit.context, spec.contextWindow);
    assert.equal(OPENCODE_MODELS[id].limit.output, spec.maxTokens);
    assert.equal(OPENCODE_MODELS[id].reasoning, spec.reasoning);
  }

  const cfg = {
    provider: {
      'gemini-app': {
        options: { customFlag: true },
        models: { 'gemini-neon': { name: 'Custom Neon' } },
      },
    },
  };
  mergeOpenCodeConfig(cfg);
  assert.equal(cfg.provider[PROVIDER_ID].npm, '@ai-sdk/openai-compatible');
  assert.equal(cfg.provider[PROVIDER_ID].options.baseURL, VIRTUAL_BASE_URL);
  assert.equal(cfg.provider[PROVIDER_ID].options.customFlag, true);
  assert.equal(cfg.provider[PROVIDER_ID].models['gemini-neon'].name, 'Custom Neon');
  assert.equal(cfg.provider[PROVIDER_ID].models['gemini-helium'].limit.context, 256000);

  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'free')), ['gemini-auto']);
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'pro')), Object.keys(MODEL_SPECS));
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'plus')), MODEL_IDS_FOR_PLUS);
});

test('OpenCode registers gemini-carbon with Neon-equivalent metadata and lists it for Pro, Ultra, or unknown tiers (hidden on Free and Plus)', () => {
  const expectedOrder = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'];
  assert.deepEqual(Object.keys(OPENCODE_MODELS), expectedOrder);
  const carbon = OPENCODE_MODELS['gemini-carbon'];
  assert.equal(carbon.id, 'gemini-carbon');
  assert.equal(carbon.name, 'Gemini Carbon');
  assert.equal(carbon.reasoning, true);
  assert.equal(carbon.tool_call, true);
  assert.equal(carbon.attachment, true);
  assert.equal(carbon.limit.context, 256000);
  assert.equal(carbon.limit.output, 16384);
  assert.deepEqual(carbon.modalities.input, ['text', 'image', 'audio', 'video', 'pdf']);

  const v2Carbon = buildOpenCodeV2Models().find((item) => item.id === 'gemini-carbon');
  assert.equal(v2Carbon.modelID, 'gemini-carbon');
  assert.equal(v2Carbon.name, 'Gemini Carbon');
  assert.equal(v2Carbon.limit.context, 256000);
  assert.equal(v2Carbon.limit.output, 16384);
  assert.equal(v2Carbon.enabled, true);
  assert.deepEqual(v2Carbon.capabilities.input, carbon.modalities.input);

  const cfg = {};
  mergeOpenCodeConfig(cfg);
  assert.deepEqual(Object.keys(cfg.provider[PROVIDER_ID].models), expectedOrder);

  for (const tier of ['pro', 'ultra', 'ultra_neon', 'unknown', undefined]) {
    assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, tier)), expectedOrder, `tier ${tier} keeps Carbon`);
  }
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'plus')), MODEL_IDS_FOR_PLUS, 'tier plus hides Neon and Carbon');
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'free')), ['gemini-auto']);
  assert.deepEqual(Object.keys(OPENCODE_MODELS), expectedOrder);
  for (const hostile of ['__proto__', 'constructor', 'prototype']) {
    assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, hostile)), expectedOrder, `tier ${hostile}`);
  }
});

test('OpenCode fetch sends gemini-carbon as native mode 8 on Ultra and routes Free accounts to gemini-auto', async () => {
  const runCarbon = async (tier) => {
    let seenMode = 'unset';
    const { loaded } = await loadV1PluginFetch(
      {
        fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
        decodeSubscription: () => ({ tier }),
        openTurn: (_tok, opts) => {
          seenMode = opts.modeCategory;
          return makeOkTurn(
            tier === 'free' ? 'free auto ok' : 'carbon ok',
            tier === 'free' ? { mode: 4, thinking: 0 } : { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' },
          );
        },
      },
      makeOAuthCred({ refresh: `carbon-refresh-${tier}`, access: `carbon-access-${tier}` }),
    );
    const res = await postChat(loaded.fetch, { model: 'gemini-app/gemini-carbon', stream: false, messages: [{ role: 'user', content: 'hi' }] });
    return { res, seenMode };
  };

  const ultra = await runCarbon('ultra');
  assert.equal(ultra.res.status, 200);
  assert.equal((await ultra.res.json()).model, 'gemini-carbon');
  assert.equal(ultra.seenMode, 8);

  const free = await runCarbon('free');
  assert.equal(free.res.status, 200);
  assert.equal((await free.res.json()).model, 'gemini-auto');
  assert.equal(free.seenMode, null, 'a Free account never sends Carbon mode 8');

  // Restart with already-valid Free-tier token probes tier BEFORE selecting model and strips thinking_level
  let seenFreeMode = null;
  let seenFreeThinking = 'unset';
  const { loaded: freeLoaded } = await loadV1PluginFetch(
    {
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'free' }),
      openTurn: (_tok, opts) => {
        seenFreeMode = opts.modeCategory;
        seenFreeThinking = opts.thinkingLevel;
        return makeOkTurn('free auto ok', { mode: 4, thinking: 0 });
      },
    },
    makeOAuthCred({ refresh: 'free-refresh-1', access: 'free-valid-access' }),
  );
  const freeRes = await postChat(freeLoaded.fetch, { model: 'gemini-neon', thinking_level: 2, stream: false, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(freeRes.status, 200);
  assert.equal((await freeRes.json()).model, 'gemini-auto');
  assert.equal(seenFreeMode, null, 'gemini-auto omits modeCategory so Google routes automatically');
  assert.equal(seenFreeThinking, null, 'gemini-auto strips thinking_level');
});

test('Magpie host metadata: config exposes api/baseURL, reasoning variants, 5 modalities, usage hook, and compact PNG icon', async () => {
  const hooks = await createGeminiAppOpenCodePlugin({})({});
  const cfg = { provider: {} };
  await hooks.config(cfg);
  const provider = cfg.provider[PROVIDER_ID];
  assert.equal(provider.api, VIRTUAL_BASE_URL);
  assert.equal(provider.options.baseURL, VIRTUAL_BASE_URL);
  const expectedVariants = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
  const expectedInputs = ['text', 'image', 'audio', 'video', 'pdf'];

  for (const [id, spec] of Object.entries(MODEL_SPECS)) {
    const model = provider.models[id];
    assert.equal(model.provider?.api ?? provider.api ?? '', VIRTUAL_BASE_URL);
    assert.deepEqual(model.modalities.input, expectedInputs);
    if (spec.reasoning) {
      assert.deepEqual(Object.keys(model.variants), expectedVariants);
      for (const effort of expectedVariants) {
        assert.deepEqual(model.variants[effort], { reasoningEffort: effort });
      }
    } else {
      assert.equal(model.variants, undefined);
    }
  }

  for (const model of buildOpenCodeV2Models()) {
    assert.deepEqual(model.capabilities.input, expectedInputs);
    if (MODEL_SPECS[model.id].reasoning) {
      assert.deepEqual(model.variants.map((item) => item.id), expectedVariants);
    } else {
      assert.deepEqual(model.variants, []);
    }
  }

  assert.equal(typeof hooks.auth.usage, 'function');
  assert.match(hooks.auth.icon, /^data:image\/png;base64,/);
  const iconBytes = Buffer.from(hooks.auth.icon.slice('data:image/png;base64,'.length), 'base64');
  assert.equal(iconBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(iconBytes.readUInt32BE(16), 48);
  assert.equal(iconBytes.readUInt32BE(20), 48);
  assert.ok(iconBytes.length < 8192, `icon PNG should stay compact (<8KB), got ${iconBytes.length} bytes`);

  const loaded = await hooks.auth.loader(async () => makeOAuthCred({ refresh: 'r-meta', access: 'a-meta' }));
  assert.equal(loaded.baseURL, VIRTUAL_BASE_URL);
});

test('OpenCode reasoning effort: maps x-magpie-effort (V1 & V2), normalizes reasoningEffort, and preserves invalid thinking_level rejection', async () => {
  const seenThinking = [];
  const customFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-effort', subscriptionTier: 'pro' }),
    openTurn: (_tok, opts) => {
      seenThinking.push(opts.thinkingLevel);
      return makeOkTurn('ok', { mode: 3, thinking: opts.thinkingLevel });
    },
  });

  const r1 = await postChat(
    customFetch,
    { model: 'gemini-neon', thinking_level: 2, messages: [{ role: 'user', content: 'hi' }] },
    { headers: { 'x-magpie-effort': 'low' } },
  );
  assert.equal(r1.status, 200);

  const r2 = await postChat(customFetch, { model: 'gemini-neon', reasoningEffort: ' Minimal ', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r2.status, 200);

  const rSameCasing = await postChat(customFetch, {
    model: 'gemini-neon',
    reasoning_effort: ' LOW ',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(rSameCasing.status, 200);

  const rLevel4 = await postChat(
    customFetch,
    { model: 'gemini-neon', thinking_level: 4, messages: [{ role: 'user', content: 'hi' }] },
    { headers: { 'x-magpie-effort': 'low' } },
  );
  assert.equal(rLevel4.status, 200);

  // Magpie-specific x-magpie-effort aliases: off -> 0 (none), medium -> 4, max -> 2 (xhigh)
  for (const [hdr, expectedLevel] of [['off', 0], ['medium', 4], ['max', 2]]) {
    const rMag = await postChat(
      customFetch,
      { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] },
      { headers: { 'x-magpie-effort': hdr } },
    );
    assert.equal(rMag.status, 200, `x-magpie-effort: ${hdr}`);
    assert.equal(seenThinking.at(-1), expectedLevel);
  }
  assert.deepEqual(seenThinking, [1, 0, 1, 1, 0, 4, 2]);

  const rBadHeader = await postChat(
    customFetch,
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] },
    { headers: { 'x-magpie-effort': 'turbo' } },
  );
  assert.equal(rBadHeader.status, 400);
  assert.equal((await rBadHeader.json()).error.code, 'INVALID_REASONING_EFFORT');

  const rConflict = await postChat(customFetch, {
    model: 'gemini-neon',
    reasoning_effort: 'high',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(rConflict.status, 400);
  assert.equal((await rConflict.json()).error.code, 'CONFLICTING_THINKING_SETTINGS');

  const rDeepThink = await postChat(
    customFetch,
    { model: 'gemini-neon', thinking_level: 3, messages: [{ role: 'user', content: 'hi' }] },
    { headers: { 'x-magpie-effort': 'low' } },
  );
  assert.equal(rDeepThink.status, 400);
  assert.equal((await rDeepThink.json()).error.code, 'CONFLICTING_THINKING_SETTINGS');

  // V2 loopback bridge forwards x-magpie-effort header
  const v2Thinking = [];
  const { cleanup, callBridge } = await setupV2TestBridge(
    {
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_tok, opts) => {
        v2Thinking.push(opts.thinkingLevel);
        return makeOkTurn('v2 effort ok', { mode: 3, thinking: opts.thinkingLevel });
      },
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-v2-effort', access: 'a-v2-effort', metadata: undefined }) },
  );
  try {
    const res = await callBridge(
      { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi v2' }] },
      { 'x-magpie-effort': 'low' },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(v2Thinking, [1]);
  } finally {
    await cleanup();
  }
});

test('OpenCode ignores conflicting or unknown thinking inputs for thinking-control-free models (Helium Low alias / Auto)', async () => {
  const heliumLowLevels = [];
  const lowFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-low', subscriptionTier: 'pro' }),
    openTurn: (_tok, opts) => {
      heliumLowLevels.push(opts.thinkingLevel);
      return makeOkTurn('low ok', { mode: 6, thinking: 1, attribution: 'Used auto model selection' });
    },
  });
  const lowRes = await postChat(
    lowFetch,
    { model: 'gemini-helium-low', reasoning_effort: 'high', reasoningEffort: 'low', thinking_level: 3, messages: [{ role: 'user', content: 'hi' }] },
    { headers: { 'x-magpie-effort': 'turbo' } },
  );
  assert.equal(lowRes.status, 200);
  assert.deepEqual(heliumLowLevels, [null]);

  const autoLevels = [];
  const freeFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-free', subscriptionTier: 'free' }),
    openTurn: (_tok, opts) => {
      autoLevels.push(opts.thinkingLevel);
      return makeOkTurn('auto ok', { mode: 4, thinking: 0, attribution: 'Used auto model selection' });
    },
  });
  const autoRes = await postChat(
    freeFetch,
    { model: 'gemini-neon', reasoning_effort: 'high', reasoningEffort: 'low', messages: [{ role: 'user', content: 'hi' }] },
    { headers: { 'x-magpie-effort': 'turbo' } },
  );
  assert.equal(autoRes.status, 200);
  assert.deepEqual(autoLevels, [null]);
});

test('OpenCode supports opt-in advertised limit.output overrides across V1/V2 and exposes advisory X-Gemini-Token-Limit headers on JSON & SSE (#71)', async () => {
  // 1) Env global + per-model CSV/JSON + plugin options + provider.options + partial models[id].limit.output precedence
  const env = {
    GEMINI_OPENCODE_OUTPUT_LIMIT: '32768',
    GEMINI_OPENCODE_MODEL_OUTPUT_LIMITS: 'gemini-app/gemini-neon=49152,gemini-argon=65536,__proto__=99999,bad=0',
  };
  const v2Models = buildOpenCodeV2Models({ env });
  assert.equal(v2Models.find((m) => m.id === 'gemini-neon').limit.output, 65536);
  assert.equal(v2Models.find((m) => m.id === 'gemini-carbon').limit.output, 32768);
  assert.equal(v2Models.find((m) => m.id === 'gemini-auto').limit.output, 32768);

  const v2Overridden = buildOpenCodeV2Models({
    env,
    outputLimit: 24576,
    modelOutputLimits: { 'gemini-carbon': 65536, 'gemini-helium': 999999 },
  });
  assert.equal(v2Overridden.find((m) => m.id === 'gemini-carbon').limit.output, 65536);
  assert.equal(v2Overridden.find((m) => m.id === 'gemini-helium').limit.output, 24576, 'out-of-range per-model falls back to valid global');

  const plugin = createGeminiAppOpenCodePlugin({ env: { GEMINI_OPENCODE_MODEL_OUTPUT_LIMITS: '{"gemini-helium":32768}' } });
  const hooks = await plugin({}, { outputLimit: 20000, modelOutputLimits: { 'gemini-carbon': 40000 } });
  const cfg = {
    provider: {
      'gemini-app': {
        options: { modelOutputLimits: { 'gemini-carbon': 50000 } },
        models: { 'gemini-neon': { limit: { output: 65536 } } },
      },
    },
  };
  await hooks.config(cfg);
  const models = cfg.provider[PROVIDER_ID].models;
  assert.equal(models['gemini-neon'].limit.output, 65536);
  assert.equal(models['gemini-neon'].limit.context, 256000, 'partial limit.output override preserves context & capabilities');
  assert.equal(models['gemini-neon'].tool_call, true);
  assert.ok(models['gemini-neon'].variants?.high);
  assert.equal(models['gemini-carbon'].limit.output, 50000, 'provider.options beats plugin options');
  assert.equal(models['gemini-helium'].limit.output, 20000, 'plugin global outputLimit beats env per-model');
  assert.equal(models['gemini-auto'].limit.output, 20000);

  // V2 plugin forwards outputLimit & modelOutputLimits into registered provider catalog
  const v2Setup = await setupV2TestBridge(
    {
      env: { GEMINI_OPENCODE_OUTPUT_LIMIT: '32768' },
      modelOutputLimits: { 'gemini-neon': 65536 },
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => makeOkTurn('ok'),
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-71', access: 'a-71' }) },
  );
  try {
    const regModels = v2Setup.providerEntry?.models;
    assert.ok(Array.isArray(regModels), 'V2 provider registers models array');
    assert.equal(regModels.find((m) => m.id === 'gemini-neon').limit.output, 65536);
    assert.equal(regModels.find((m) => m.id === 'gemini-helium').limit.output, 32768);
  } finally {
    await v2Setup.cleanup();
  }

  // 2) Diagnostic headers X-Gemini-Token-Limit & X-Gemini-Ignored-Parameters on JSON & SSE without local clipping
  const longText = 'A'.repeat(24000);
  const seenOpenOpts = [];
  const send = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-71',
    getSubscriptionTier: () => 'pro',
    autoDeleteConversations: false,
    openTurn: (_tok, opts) => {
      seenOpenOpts.push(opts);
      return makeOkTurn(longText);
    },
  });

  const noLimitJson = await postChat(send, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(noLimitJson.headers.get('x-gemini-token-limit'), null);
  assert.equal(noLimitJson.headers.get('x-gemini-ignored-parameters'), null);

  const jsonWithLimits = await postChat(send, {
    model: 'gemini-neon',
    stream: false,
    max_completion_tokens: 1,
    max_tokens: 65536,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(jsonWithLimits.status, 200);
  assert.equal(jsonWithLimits.headers.get('x-gemini-token-limit'), 'not-enforced');
  assert.equal(jsonWithLimits.headers.get('x-gemini-ignored-parameters'), 'max_tokens, max_completion_tokens');
  assert.equal((await jsonWithLimits.json()).choices[0].message.content.length, 24000);

  const sseWithLimits = await postChat(send, {
    model: 'gemini-neon',
    stream: true,
    max_completion_tokens: 1,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(sseWithLimits.status, 200);
  assert.equal(sseWithLimits.headers.get('x-gemini-token-limit'), 'not-enforced');
  assert.equal(sseWithLimits.headers.get('x-gemini-ignored-parameters'), 'max_completion_tokens');
  const sseBody = await sseWithLimits.text();
  assert.ok(sseBody.includes('AAAA'), 'full reply streams without local clipping');
  assert.equal(Object.hasOwn(seenOpenOpts[1], 'maxTokens'), false);
});
