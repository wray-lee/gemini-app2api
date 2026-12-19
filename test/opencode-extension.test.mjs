import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.js';
import {
  DEFAULT_OPENCODE_TIMEOUT_MS,
  MAX_OPENCODE_TIMEOUT_MS,
  MIN_OPENCODE_TIMEOUT_MS,
  OPENCODE_TIMEOUT_MS_ENV,
  parseOpenCodeTimeoutMs,
  resolveOpenCodeTimeoutMs,
} from '../extensions/opencode/auth.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import {
  createGeminiAppOpenCodeV2Plugin,
  OPENCODE_V2_PLUGIN_ID,
  OPENCODE_V2_OAUTH_METHOD_ID,
  BRIDGE_TOKEN_HEADER,
} from '../extensions/opencode/v2.js';
import { PROVIDER_ID, VIRTUAL_BASE_URL, OPENCODE_MODELS, buildOpenCodeV2Models, mergeOpenCodeConfig, filterOpenCodeModels } from '../extensions/opencode/models.js';
import { MODEL_SPECS } from '../src/openai-contract.mjs';

// Plus accounts keep helium, flash-lite, and auto (Neon and Carbon are excluded on Free and Plus).
const MODEL_IDS_FOR_PLUS = Object.keys(MODEL_SPECS).filter((id) => id !== 'gemini-neon' && id !== 'gemini-carbon');

function makeFrame(text, { mode = 3, thinking = 2, attribution = 'Used 4 Neon High model', complete = true } = {}) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from('resp-1')), m(2, m(1, Buffer.from(text)))])),
        v(9, Number(complete)),
        m(30, Buffer.from(attribution)),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
}

const floatField = (number, value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeFloatLE(value);
  return Buffer.concat([Buffer.from([number * 8 + 5]), bytes]);
};

const usagePayload = (rows) => m(3, Buffer.concat(rows.map(({ label, percent, resetsAtSeconds }) => m(2, Buffer.concat([
  ...(resetsAtSeconds ? [m(1, v(1, resetsAtSeconds))] : []),
  ...(typeof percent === 'number' ? [floatField(2, percent)] : []),
  m(3, Buffer.from(label)),
])))));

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

  // Free tier filter keeps only the free-tier IDs; Pro keeps all models; Plus hides gemini-neon and gemini-carbon
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'free')), ['gemini-helium-low', 'gemini-auto']);
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'pro')), Object.keys(MODEL_SPECS));
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'plus')), MODEL_IDS_FOR_PLUS);
});

test('OpenCode registers gemini-carbon with Neon-equivalent metadata and lists it for Pro, Ultra, or unknown tiers (hidden on Free and Plus)', () => {
  const expectedOrder = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite', 'gemini-auto'];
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

  const v2Carbon = buildOpenCodeV2Models().find((m) => m.id === 'gemini-carbon');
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
  assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, 'free')), ['gemini-helium-low', 'gemini-auto']);
  // The filter copies its input: hiding Carbon never mutates the shared model table.
  assert.deepEqual(Object.keys(OPENCODE_MODELS), expectedOrder);
  // Tier strings that look like prototype keys behave like an unknown tier.
  for (const hostile of ['__proto__', 'constructor', 'prototype']) {
    assert.deepEqual(Object.keys(filterOpenCodeModels(OPENCODE_MODELS, hostile)), expectedOrder, `tier ${hostile}`);
  }
});

test('OpenCode fetch sends gemini-carbon as native mode 8 on a Google AI Ultra account and still routes Free accounts to gemini-auto', async () => {
  const runCarbon = async (tier) => {
    let seenMode = 'unset';
    const plugin = createGeminiAppOpenCodePlugin({
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier }),
      openTurn: (_tok, opts) => {
        seenMode = opts.modeCategory;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (async function* () {
            yield {
              type: 'frame',
              bytes: tier === 'free'
                ? makeFrame('free auto ok', { mode: 4, thinking: 0 })
                : makeFrame('carbon ok', { mode: 8, thinking: 2, attribution: 'Used 4 Carbon High model' }),
            };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });
    const hooks = await plugin({});
    const loaded = await hooks.auth.loader(async () => ({
      type: 'oauth',
      refresh: `carbon-refresh-${tier}`,
      access: `carbon-access-${tier}`,
      expires: Date.now() + 600_000,
    }));
    const res = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-app/gemini-carbon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { res, seenMode };
  };

  const ultra = await runCarbon('ultra');
  assert.equal(ultra.res.status, 200);
  const ultraJson = await ultra.res.json();
  assert.equal(ultraJson.model, 'gemini-carbon');
  assert.equal(ultra.seenMode, 8);

  const free = await runCarbon('free');
  assert.equal(free.res.status, 200);
  assert.equal((await free.res.json()).model, 'gemini-auto');
  assert.equal(free.seenMode, null, 'a Free account never sends Carbon mode 8');
});

test('OpenCode auth methods perform real loopback OAuth + scoped exchange for both auto and code flows', async () => {
  const fetchCalls = [];
  const syntheticFetch = async (url, init) => {
    const bodyText = String(init?.body ?? '');
    fetchCalls.push({ url: String(url), bodyText });
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: 'initial-flex', refresh_token: 'oc-refresh-1', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: `oc-scoped-${fetchCalls.length}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  let termsCalls = 0;
  const plugin = createGeminiAppOpenCodePlugin({
    startLoopbackLogin: (cfg, opts) => realStartLoopbackLogin(cfg, { ...opts, fetchImpl: syntheticFetch }),
    refreshNativeCredential: (cfg, token, opts) => realRefreshNativeCredential(cfg, token, { ...opts, fetchImpl: syntheticFetch }),
    acceptGoogleMainTerms: async () => { termsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'dev@example.invalid' }),
  });

  const hooks = await plugin({});
  assert.equal(hooks.auth.provider, 'gemini-app');
  assert.equal(hooks.auth.methods.length, 2);
  assert.match(hooks.auth.methods[0].label, /accepts native Gemini Terms/i);
  assert.match(hooks.auth.methods[1].label, /accepts native Gemini Terms/i);

  // 1. Auto localhost loopback method
  const autoFlow = await hooks.auth.methods[0].authorize();
  assert.equal(autoFlow.method, 'auto');
  assert.match(autoFlow.instructions, /accept native Gemini Terms of Service/i);
  assert.match(autoFlow.instructions, /Gemini History/);
  assert.match(autoFlow.instructions, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  assert.match(autoFlow.instructions, /dedicated Google account/i);
  assert.match(autoFlow.instructions, /force Auto model selection/);
  assert.match(autoFlow.url, /^https:\/\/accounts\.google\.com\//);
  const autoUrl = new URL(autoFlow.url);
  const autoRedirect = autoUrl.searchParams.get('redirect_uri');
  const autoState = autoUrl.searchParams.get('state');
  const autoCbPromise = autoFlow.callback();
  const cbRes = await fetch(`${autoRedirect}?code=auto-code-1&state=${autoState}`);
  assert.equal(cbRes.status, 200);
  const autoResult = await autoCbPromise;
  assert.equal(autoResult.type, 'success');
  assert.equal(autoResult.refresh, 'oc-refresh-1');
  assert.match(autoResult.access, /^oc-scoped-/);
  assert.equal(autoResult.accountId, 'dev@example.invalid');

  // 2. Remote copy-paste code method
  const codeFlow = await hooks.auth.methods[1].authorize();
  assert.equal(codeFlow.method, 'code');
  assert.match(codeFlow.instructions, /accepts native Gemini Terms of Service/i);
  assert.match(codeFlow.instructions, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  const codeUrl = new URL(codeFlow.url);
  const codeRedirect = codeUrl.searchParams.get('redirect_uri');
  const codeState = codeUrl.searchParams.get('state');
  const codeResult = await codeFlow.callback(`${codeRedirect}?code=remote-code-2&state=${codeState}`);
  assert.equal(codeResult.type, 'success');
  assert.equal(codeResult.refresh, 'oc-refresh-1');
  assert.match(codeResult.access, /^oc-scoped-/);
  assert.equal(termsCalls, 2, 'Default OAuth login accepts native Gemini ToS as disclosed in /connect');

  // 3. Explicit opt-out via GEMINI_OPENCODE_ACCEPT_TERMS=0 skips acceptGoogleMainTerms
  let optOutTermsCalls = 0;
  const optOutPlugin = createGeminiAppOpenCodePlugin({
    env: { GEMINI_OPENCODE_ACCEPT_TERMS: '0' },
    startLoopbackLogin: (cfg, opts) => realStartLoopbackLogin(cfg, { ...opts, fetchImpl: syntheticFetch }),
    refreshNativeCredential: (cfg, token, opts) => realRefreshNativeCredential(cfg, token, { ...opts, fetchImpl: syntheticFetch }),
    acceptGoogleMainTerms: async () => { optOutTermsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'dev@example.invalid' }),
  });
  const optOutHooks = await optOutPlugin({});
  assert.doesNotMatch(optOutHooks.auth.methods[0].label, /accepts native Gemini Terms/i);
  const optOutFlow = await optOutHooks.auth.methods[1].authorize();
  assert.match(optOutFlow.instructions, /GEMINI_OPENCODE_ACCEPT_TERMS=0/);
  assert.match(optOutFlow.instructions, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  const optOutUrl = new URL(optOutFlow.url);
  const optOutResult = await optOutFlow.callback(
    `${optOutUrl.searchParams.get('redirect_uri')}?code=optout-code&state=${optOutUrl.searchParams.get('state')}`,
  );
  assert.equal(optOutResult.type, 'success');
  assert.equal(optOutTermsCalls, 0, 'GEMINI_OPENCODE_ACCEPT_TERMS=0 must skip acceptGoogleMainTerms');
});

test('OpenCode V1 shows the History privacy notice once on first use via host toast and never immediately after sign-in', async () => {
  const toasts = [];
  let lookupCalls = 0;
  const plugin = createGeminiAppOpenCodePlugin({
    client: {
      tui: {
        showToast: (arg) => {
          toasts.push(arg);
          return Promise.resolve();
        },
      },
    },
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=synthetic',
      done: Promise.resolve({ accessToken: 'initial-flex', refreshToken: 'oc-login-refresh', expiresInSeconds: 3600 }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    refreshNativeCredential: async () => ({ accessToken: 'oc-scoped', refreshToken: 'oc-login-refresh', expiresInSeconds: 3600 }),
    acceptGoogleMainTerms: async () => {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => {
      lookupCalls++;
      return { email: 'dev@example.invalid' };
    },
  });
  const hooks = await plugin({});

  // Already-connected upgraded account (no sign-in yet in this plugin instance): toast once only.
  const loader = hooks.auth.loader;
  const legacyAuth = { type: 'oauth', refresh: 'oc-legacy-refresh', access: 'oc-legacy-access', expires: Date.now() + 3_600_000 };
  const providerConfig = await loader(async () => legacyAuth, {});
  assert.equal(typeof providerConfig.fetch, 'function');
  assert.equal(toasts.length, 1, 'first use after upgrade shows the notice exactly once');
  assert.equal(toasts[0].body.variant, 'warning');
  assert.match(toasts[0].body.message, /Gemini History/);
  assert.match(toasts[0].body.message, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  assert.match(toasts[0].body.message, /dedicated Google account/i);
  assert.match(toasts[0].body.message, /force Auto model selection/);
  assert.equal(lookupCalls, 0, 'privacy notice must not trigger any account lookup');

  // Repeated loader creation for the same credential stays silent (no spam).
  await loader(async () => legacyAuth, {});
  await loader(async () => ({ ...legacyAuth, access: 'oc-legacy-access-2' }), {});
  assert.equal(toasts.length, 1);

  // Sign-in already prints the full notice in /connect instructions, so the following loader is silent.
  const loginFlow = await hooks.auth.methods[0].authorize();
  assert.match(loginFlow.instructions, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  const loginRes = await loginFlow.callback();
  assert.equal(loginRes.type, 'success');
  const lookupsAfterLogin = lookupCalls;
  await loader(async () => ({ type: 'oauth', refresh: loginRes.refresh, access: loginRes.access, expires: Date.now() + 3_600_000 }), {});
  assert.equal(toasts.length, 1, 'post-sign-in first use must not repeat the notice');
  assert.equal(lookupCalls, lookupsAfterLogin, 'privacy notice adds no lookup after sign-in');
});

test('OpenCode V1 privacy notice is a no-op when the host exposes no toast hook (no stdout/stderr writes)', async () => {
  const plugin = createGeminiAppOpenCodePlugin({
    env: { GEMINI_OPENCODE_ACCEPT_TERMS: '1' },
  });
  const hooks = await plugin({});
  const providerConfig = await hooks.auth.loader(
    async () => ({ type: 'oauth', refresh: 'oc-silent-refresh', access: 'oc-silent-access', expires: Date.now() + 3_600_000 }),
    {},
  );
  assert.equal(typeof providerConfig.fetch, 'function');
});

test('OpenCode auth.loader returns in-process fetch supporting SSE streaming, tool calls, JSON, usage, refresh, and errors', async () => {
  const persistedAuths = [];
  let refreshCount = 0;
  let forceAuthFailOnce = true;
  const seenTurns = [];

  const plugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => {
      refreshCount++;
      return { accessToken: `fresh-token-${refreshCount}`, expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (accessToken, opts) => {
      seenTurns.push({ accessToken, opts });
      if (forceAuthFailOnce) {
        forceAuthFailOnce = false;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
          events: (async function* () {
            throw Object.assign(new Error('expired'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 401 });
          })(),
        };
      }
      const promptText = opts.messages?.[0]?.content || '';
      const wantsTool = promptText.includes('read_file');
      const replyText = wantsTool
        ? 'Checking file.\n```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```'
        : 'Hello from OpenCode in-process HTTP/2!';
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(replyText, { mode: 3, thinking: 2 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const hooks = await plugin({
    client: {
      auth: {
        set: async (payload) => { persistedAuths.push(payload); },
      },
    },
  });

  // Unauthenticated returns {}
  assert.deepEqual(await hooks.auth.loader(async () => ({ type: 'api', key: 'x' })), {});

  // Authenticated returns { apiKey, fetch }
  const loaded = await hooks.auth.loader(async () => ({
    type: 'oauth',
    refresh: 'oc-refresh-1',
    access: 'initial-access',
    expires: Date.now() + 600_000,
  }));
  assert.equal(typeof loaded.fetch, 'function');

  // 1. Streaming SSE text + usage + 1x force-refresh retry on auth error
  const sseRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'Say hello' }],
    }),
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
  const sseText = await sseRes.text();
  assert.match(sseText, /Hello from OpenCode in-process HTTP\/2!/);
  assert.match(sseText, /"finish_reason":"stop"/);
  assert.match(sseText, /"choices":\[\],"usage":\{"prompt_tokens":/);
  assert.match(sseText, /data: \[DONE\]/);
  assert.equal(refreshCount, 1);
  assert.equal(persistedAuths.length, 1);
  assert.equal(seenTurns[1].accessToken, 'fresh-token-1');

  // 2. Streaming SSE tool_call emission
  const toolRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: [{
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        },
      }],
      messages: [{ role: 'user', content: 'Use read_file on README.md' }],
    }),
  });
  assert.equal(toolRes.status, 200);
  const toolSse = await toolRes.text();
  assert.match(toolSse, /"tool_calls":\[/);
  assert.match(toolSse, /"name":"read_file"/);
  assert.match(toolSse, /"finish_reason":"tool_calls"/);

  // 3. Non-streaming JSON completion
  const jsonRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [{ role: 'user', content: 'Hi JSON' }],
    }),
  });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.equal(jsonBody.choices[0].message.content, 'Hello from OpenCode in-process HTTP/2!');
  assert.equal(jsonBody.choices[0].finish_reason, 'stop');
  assert.ok(jsonBody.usage.prompt_tokens > 0);

  // 4. Invalid JSON body returns standard OpenAI 400 error JSON
  const badRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{invalid',
  });
  assert.equal(badRes.status, 400);
  const badJson = await badRes.json();
  assert.equal(badJson.error.code, 'INVALID_JSON');
});

test('OpenCode auth handles account switch and logout cleanly without stale token reuse or cross-account writeback, and cancels upstream on stream cancel', async () => {
  let currentAuth = {
    type: 'oauth',
    refresh: 'acct-A-refresh',
    access: 'acct-A-access',
    expires: Date.now() + 600_000,
  };
  const persisted = [];
  const seenTokens = [];
  let upstreamCancelled = false;

  const plugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async (_cfg, refreshTok) => {
      // Simulate account switch happening mid-refresh for acct-A
      if (refreshTok === 'acct-A-refresh') {
        currentAuth = {
          type: 'oauth',
          refresh: 'acct-B-refresh',
          access: 'acct-B-access',
          expires: Date.now() + 120_000, // Earlier expiry than A's old token!
        };
      }
      return { accessToken: `refreshed-${refreshTok}`, expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (accessToken, opts) => {
      seenTokens.push(accessToken);
      const isHang = (opts.messages?.[0]?.content || '').includes('HANG_STREAM');
      if (isHang) {
        return {
          cancel() { upstreamCancelled = true; },
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false }),
          events: (async function* () {
            yield { type: 'frame', bytes: makeFrame('part 1', { mode: 3, thinking: 2 }) };
            await new Promise((resolve) => {
              opts.signal?.addEventListener('abort', () => {
                upstreamCancelled = true;
                resolve();
              }, { once: true });
            });
          })(),
        };
      }
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(`ok:${accessToken}`, { mode: 3, thinking: 2 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const hooks = await plugin({
    client: { auth: { set: async (p) => persisted.push(p) } },
  });
  const loaded = await hooks.auth.loader(async () => currentAuth);

  // 1. Account switch to acct-B with earlier expiry immediately uses acct-B (never reuses acct-A)
  currentAuth = {
    type: 'oauth',
    refresh: 'acct-B-refresh',
    access: 'acct-B-access',
    expires: Date.now() + 120_000,
  };
  const bRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi B' }] }),
  });
  assert.equal(bRes.status, 200);
  assert.equal((await bRes.json()).choices[0].message.content, 'ok:acct-B-access');
  assert.equal(seenTokens.at(-1), 'acct-B-access');

  // 2. Mid-refresh account switch refuses stale writeback via client.auth.set and returns 401
  currentAuth = { type: 'oauth', refresh: 'acct-A-refresh', access: 'stale', expires: 1 };
  const switchRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(switchRes.status, 401);
  assert.equal((await switchRes.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(persisted.length, 0);

  // 3. Logout immediately returns HTTP 401 JSON even on stream: true (not HTTP 200 SSE!)
  currentAuth = null;
  const logoutRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(logoutRes.status, 401);
  assert.equal((await logoutRes.json()).error.code, 'OAUTH_LOGGED_OUT');

  // 4. ReadableStream.cancel() aborts the underlying upstream turn
  currentAuth = { type: 'oauth', refresh: 'acct-B-refresh', access: 'acct-B-access', expires: Date.now() + 600_000 };
  const streamRes = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'HANG_STREAM' }] }),
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body.getReader();
  await reader.read();
  await reader.cancel('consumer done');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(upstreamCancelled, true);

  // 5. Account switch DURING detectSubscriptionTier() (after refresh succeeded) rejects without writeback
  let switchDuringTierAuth = { type: 'oauth', refresh: 'tier-A', access: 'stale', expires: 1 };
  const tierPersisted = [];
  const tierPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => ({ accessToken: 'tier-A-fresh', expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => {
      // Simulate switching to account B while tier probe is awaiting network
      switchDuringTierAuth = { type: 'oauth', refresh: 'tier-B', access: 'tier-B-tok', expires: Date.now() + 600_000 };
      return { payload: Buffer.alloc(0) };
    },
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => { throw new Error('must not open turn after account switch during tier probe'); },
  });
  const tierHooks = await tierPlugin({ client: { auth: { set: async (p) => tierPersisted.push(p) } } });
  const tierLoaded = await tierHooks.auth.loader(async () => switchDuringTierAuth);
  const tierRaceRes = await tierLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(tierRaceRes.status, 401);
  assert.equal((await tierRaceRes.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(tierPersisted.length, 0);

  // 6. Restart with already-valid Free-tier token probes tier BEFORE selecting model and routes to gemini-auto
  let seenFreeMode = null;
  let seenFreeThinking = 'unset';
  const freePlugin = createGeminiAppOpenCodePlugin({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'free' }),
    openTurn: (_tok, opts) => {
      seenFreeMode = opts.modeCategory;
      seenFreeThinking = opts.thinkingLevel;
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('free auto ok', { mode: 4, thinking: 0 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const freeHooks = await freePlugin({});
  const freeLoaded = await freeHooks.auth.loader(async () => ({
    type: 'oauth',
    refresh: 'free-refresh-1',
    access: 'free-valid-access',
    expires: Date.now() + 600_000,
  }));
  const freeRes = await freeLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', thinking_level: 2, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(freeRes.status, 200);
  const freeJson = await freeRes.json();
  assert.equal(freeJson.model, 'gemini-auto');
  assert.equal(seenFreeMode, null, 'gemini-auto omits modeCategory so Google routes automatically');
  assert.equal(seenFreeThinking, null, 'gemini-auto strips thinking_level');

  // 7. Retry after NATIVE_PERMISSION_OR_AUTH pins original account epoch: never replays A's prompt to B
  let retryAuth = { type: 'oauth', refresh: 'retry-A', access: 'retry-A-tok', expires: Date.now() + 600_000 };
  const retrySeenTokens = [];
  const retryPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async (_cfg, r) => ({ accessToken: `refreshed-${r}`, expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (tok) => {
      retrySeenTokens.push(tok);
      // Switch to Account B before retry runs!
      retryAuth = { type: 'oauth', refresh: 'retry-B', access: 'retry-B-tok', expires: Date.now() + 600_000 };
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
        events: (async function* () {
          yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
        })(),
      };
    },
  });
  const retryHooks = await retryPlugin({});
  const retryLoaded = await retryHooks.auth.loader(async () => retryAuth);
  const retryRes = await retryLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'A secret' }] }),
  });
  assert.equal(retryRes.status, 401);
  assert.equal((await retryRes.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.deepEqual(retrySeenTokens, ['retry-A-tok']);
});

test('OpenCode fetch: post_tool stall delivers validated tool_calls cleanly, salvages valid Call #1 on Call #2 INVALID_TOOL_JSON, and caps uncommitted tool_protocol recovery at 2 retries', async () => {
  const toolDef = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'Lookup key',
      parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    },
  }];
  const validCall = '```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```\n';
  const badCall = '```tool_call\n{"name":"lookup","arguments":{"key":"line1\nline2"}}\n```\n';
  const validAuth = async () => ({
    type: 'oauth',
    refresh: 'r-tool',
    access: 'a-tool',
    expires: Date.now() + 600_000,
  });

  // 1. post_tool stall (NATIVE_TURN_TIMEOUT after valid toolCallCount > 0, postOutputIdleStall not set)
  //    MUST finish cleanly with finish_reason: 'tool_calls' and NOT drop the validated call.
  const stallPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame(validCall) };
        throw Object.assign(new Error('post_tool timeout'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 });
      })(),
    }),
  });
  const stallLoaded = await (await stallPlugin({})).auth.loader(validAuth);
  const stallRes = await stallLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, tools: toolDef, messages: [{ role: 'user', content: 'Run lookup' }] }),
  });
  assert.equal(stallRes.status, 200);
  const stallWire = await stallRes.text();
  assert.match(stallWire, /"name":"lookup"/);
  assert.match(stallWire, /"finish_reason":"tool_calls"/);
  assert.doesNotMatch(stallWire, /NATIVE_TURN_TIMEOUT/);

  // 2. Multi-call tail salvage: Frame 1 commits valid Call #1, Frame 2 appends broken Call #2 (INVALID_TOOL_JSON);
  //    must finish cleanly with Call #1 delivered rather than crashing the turn.
  const salvagePlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame(validCall) };
        yield { type: 'frame', bytes: makeFrame(validCall + badCall) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const salvageLoaded = await (await salvagePlugin({})).auth.loader(validAuth);
  const salvageRes = await salvageLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, tools: toolDef, messages: [{ role: 'user', content: 'Run two lookups' }] }),
  });
  assert.equal(salvageRes.status, 200);
  const salvageWire = await salvageRes.text();
  assert.match(salvageWire, /"name":"lookup"/);
  assert.match(salvageWire, /"finish_reason":"tool_calls"/);
  assert.doesNotMatch(salvageWire, /INVALID_TOOL_JSON/);

  // 3. Uncommitted INVALID_TOOL_JSON retries up to 2 times (3 attempts total) and injects targeted reason hint at prompt tail.
  let attempts = 0;
  const seenPrompts = [];
  const recoverPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok, opts) => {
      attempts++;
      seenPrompts.push(opts.messages.map((m) => m.content).join('\n'));
      const reply = attempts < 3 ? badCall : validCall;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(reply) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const recoverLoaded = await (await recoverPlugin({})).auth.loader(validAuth);
  const recoverRes = await recoverLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, tools: toolDef, messages: [{ role: 'user', content: 'Run lookup' }] }),
  });
  assert.equal(recoverRes.status, 200);
  assert.equal(attempts, 3);
  assert.match(seenPrompts[1], /encode all newlines.*\\n/i);
  const recoverJson = await recoverRes.json();
  assert.equal(recoverJson.choices[0].message.tool_calls[0].function.name, 'lookup');
});

function createMockOpenCodeV2Context({ initialCred = null } = {}) {
  let activeCred = initialCred;
  const integrations = new Map();
  const oauthMethods = new Map();
  const providers = new Map();
  const modelTransforms = [];
  const eventQueue = [];
  let eventWake = null;
  let modelReloadCount = 0;

  const ctx = {
    integration: {
      async transform(cb) {
        cb({
          list: () => [...integrations.values()],
          get: (id) => integrations.get(id),
          update: (id, fn) => {
            const cur = integrations.get(id) || { id, name: id };
            fn(cur);
            integrations.set(id, cur);
          },
          remove: (id) => integrations.delete(id),
          method: {
            list: (id) => oauthMethods.get(id) || [],
            update: (reg) => {
              const list = oauthMethods.get(reg.integrationID) || [];
              const idx = list.findIndex((x) => x.method?.id === reg.method?.id);
              if (idx === -1) list.push(reg);
              else list[idx] = reg;
              oauthMethods.set(reg.integrationID, list);
            },
            remove: () => {},
          },
        });
        return { async dispose() {} };
      },
      async reload() {},
      connection: {
        async active(id) {
          if (id !== PROVIDER_ID || !activeCred) return undefined;
          return { type: 'credential', id: 'cred-1' };
        },
        async resolve() {
          return activeCred ? structuredClone(activeCred) : undefined;
        },
      },
    },
    provider: {
      async transform(cb) {
        cb({
          add(entry) {
            // Mirror OpenCode V2 packages/core/src/provider.ts structuredClone(definition.info)
            providers.set(entry.info.id, {
              info: structuredClone(entry.info),
              models: structuredClone(entry.models),
            });
          },
        });
        return { async dispose() {} };
      },
      async reload() {},
    },
    model: {
      async transform(cb) {
        modelTransforms.push(cb);
        return { async dispose() {} };
      },
      async reload() {
        modelReloadCount++;
      },
    },
    event: {
      subscribe({ signal } = {}) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              if (eventQueue.length > 0) {
                yield eventQueue.shift();
                continue;
              }
              await new Promise((resolve) => {
                eventWake = resolve;
                signal?.addEventListener('abort', () => resolve(), { once: true });
              });
              eventWake = null;
            }
          },
        };
      },
    },
  };

  return {
    ctx,
    integrations,
    oauthMethods,
    providers,
    setActiveCred(next) {
      activeCred = next;
    },
    emitEvent(ev) {
      eventQueue.push(ev);
      eventWake?.();
    },
    getModelReloadCount: () => modelReloadCount,
    evaluateEnabledModels() {
      const entry = providers.get(PROVIDER_ID);
      const list = structuredClone(entry.models);
      for (const cb of modelTransforms) {
        cb({
          list: (pid) => (pid ? list.filter((m) => m.providerID === pid) : list),
          update: (pid, mid, fn) => {
            const target = list.find((m) => m.providerID === pid && m.id === mid);
            if (target) fn(target);
          },
        });
      }
      return list.filter((m) => m.enabled).map((m) => m.id);
    },
  };
}

test('OpenCode V2 plugin registers integration, structuredClone-safe provider, and proxies streaming + non-streaming via authenticated loopback bridge', async () => {
  const v2Models = buildOpenCodeV2Models();
  assert.deepEqual(v2Models.map((m) => m.id), Object.keys(MODEL_SPECS));

  let seenTokens = [];
  let v2TermsCalls = 0;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    refreshNativeCredential: async (_cfg, refreshToken) => ({
      accessToken: `access-for-${refreshToken}`,
      refreshToken,
      expiresInSeconds: 3600,
    }),
    acceptGoogleMainTerms: async () => { v2TermsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'v2-user@example.com' }),
    startLoopbackLogin: async () => {
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      return {
        authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=v2',
        done,
        async completeCallbackUrl(pasted) {
          assert.match(pasted, /code=v2-code/);
          resolveDone({ refreshToken: 'v2-refresh-1', expiresInSeconds: 3600 });
        },
        close() {},
      };
    },
    openTurn: (token) => {
      seenTokens.push(token);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('Hello from OpenCode V2!') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  assert.equal(plugin.id, OPENCODE_V2_PLUGIN_ID);
  assert.equal(typeof plugin.setup, 'function');

  const mock = createMockOpenCodeV2Context();
  const cleanup = await plugin.setup(mock.ctx);
  assert.equal(typeof cleanup, 'function');

  try {
    const methods = mock.oauthMethods.get(PROVIDER_ID);
    assert.equal(methods.length, 1);
    assert.equal(methods[0].method.id, OPENCODE_V2_OAUTH_METHOD_ID);
    assert.equal(methods[0].method.type, 'oauth');
    assert.match(methods[0].method.label, /accepts native Gemini Terms/i);

    // Verify OAuth authorize + remote submit + credential shape + label + refresh
    const authAttempt = await methods[0].authorize({});
    assert.equal(authAttempt.mode, 'auto');
    assert.match(authAttempt.instructions, /accepts native Gemini Terms of Service/i);
    assert.match(authAttempt.instructions, /Gemini History/);
    assert.match(authAttempt.instructions, /https:\/\/myactivity\.google\.com\/product\/gemini/);
    assert.match(authAttempt.instructions, /dedicated Google account/i);
    assert.match(authAttempt.instructions, /force Auto model selection/);
    assert.match(authAttempt.url, /accounts\.google\.com/);
    await authAttempt.submit('http://127.0.0.1:43210/callback?code=v2-code&state=v2');
    const savedCred = await authAttempt.callback;
    assert.equal(v2TermsCalls, 1, 'OpenCode V2 default OAuth login accepts native Gemini ToS');
    assert.equal(savedCred.type, 'oauth');
    assert.equal(savedCred.methodID, OPENCODE_V2_OAUTH_METHOD_ID);
    assert.equal(savedCred.refresh, 'v2-refresh-1');
    assert.equal(savedCred.access, 'access-for-v2-refresh-1');
    assert.equal(Number.isInteger(savedCred.expires), true);
    assert.equal(methods[0].label(savedCred), 'v2-user@example.com');

    const refreshedCred = await methods[0].refresh(savedCred);
    assert.equal(refreshedCred.access, 'access-for-v2-refresh-1');
    assert.equal(refreshedCred.metadata?.tier, 'pro');

    // Verify provider info + bridge security
    const providerEntry = mock.providers.get(PROVIDER_ID);
    assert.equal(providerEntry.info.package, '@opencode/ai/providers/openai-compatible');
    assert.equal(providerEntry.info.activation, 'auto');
    const baseUrl = providerEntry.info.settings.baseURL;
    const bridgeToken = providerEntry.info.headers[BRIDGE_TOKEN_HEADER];
    assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.ok(bridgeToken && bridgeToken.length >= 32);

    // Reject missing/wrong bridge token with 401
    const unauth = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(unauth.status, 401);

    // Reject unknown endpoint with 404
    const notFound = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { [BRIDGE_TOKEN_HEADER]: bridgeToken },
    });
    assert.equal(notFound.status, 404);

    // Activate OAuth credential and send non-streaming + streaming chat completions
    mock.setActiveCred(savedCred);
    const nonStreamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(nonStreamRes.status, 200);
    const nonStreamJson = await nonStreamRes.json();
    assert.equal(nonStreamJson.choices[0].message.content, 'Hello from OpenCode V2!');

    const streamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);
    const sseText = await streamRes.text();
    assert.match(sseText, /Hello from OpenCode V2!/);
    assert.match(sseText, /data: \[DONE\]/);
    assert.deepEqual(seenTokens, ['access-for-v2-refresh-1', 'access-for-v2-refresh-1']);
  } finally {
    await cleanup();
  }
});

test('OpenCode V2 plugin enforces free-tier model gating and reloads on credential.switched event', async () => {
  const plugin = createGeminiAppOpenCodeV2Plugin({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-free',
      access: 'a-free',
      expires: Date.now() + 600_000,
      metadata: { tier: 'free', tierRpc: 'GetUserStatus' },
    },
  });
  const cleanup = await plugin.setup(mock.ctx);
  try {
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-helium-low', 'gemini-auto']);

    // Switch active credential to Plus and emit credential.switched event: Carbon stays hidden
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-plus',
      access: 'a-plus',
      expires: Date.now() + 600_000,
      metadata: { tier: 'plus', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(mock.getModelReloadCount() >= 1);
    assert.deepEqual(mock.evaluateEnabledModels(), MODEL_IDS_FOR_PLUS);

    // Switch to a Google AI Pro account: Carbon is enabled together with every other model
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-pro',
      access: 'a-pro',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));
    assert.ok(mock.evaluateEnabledModels().includes('gemini-carbon'));

    // Switch to a Google AI Ultra account: Carbon remains enabled together with every other model
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-ultra',
      access: 'a-ultra',
      expires: Date.now() + 600_000,
      metadata: { tier: 'ultra', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));
    assert.ok(mock.evaluateEnabledModels().includes('gemini-carbon'));
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: first-time Free OAuth login reloads models and secondary method.refresh does not clobber active tier', async () => {
  let detectedTier = 'free';
  let freeTermsCalls = 0;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    env: { GEMINI_OPENCODE_ACCEPT_TERMS: '0' },
    refreshNativeCredential: async (_cfg, refreshToken) => ({
      accessToken: `access-${refreshToken}`,
      refreshToken,
      expiresInSeconds: 3600,
    }),
    acceptGoogleMainTerms: async () => { freeTermsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: detectedTier }),
    identifyGoogleAccount: async () => ({ email: `${detectedTier}@example.com` }),
    startLoopbackLogin: async () => {
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      return {
        authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=free1',
        done,
        async completeCallbackUrl() {
          resolveDone({ refreshToken: 'r-free-login', expiresInSeconds: 3600 });
        },
        close() {},
      };
    },
  });

  const mock = createMockOpenCodeV2Context();
  const cleanup = await plugin.setup(mock.ctx);
  try {
    // Initially signed out -> all models enabled until Free account connects
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));
    const method = mock.oauthMethods.get(PROVIDER_ID)[0];
    assert.doesNotMatch(method.method.label, /accepts native Gemini Terms/i);
    const attempt = await method.authorize({});
    assert.match(attempt.instructions, /GEMINI_OPENCODE_ACCEPT_TERMS=0/);
    await attempt.submit('http://127.0.0.1:43210/callback?code=ok&state=free1');
    const savedFree = await attempt.callback;
    assert.equal(freeTermsCalls, 0, 'OpenCode V2 GEMINI_OPENCODE_ACCEPT_TERMS=0 must skip acceptGoogleMainTerms');
    assert.equal(savedFree.metadata?.tier, 'free');

    // finalizeOAuthCredential must NOT pre-mutate activeTier; when OpenCode saves & emits switched, reload MUST fire
    mock.setActiveCred(savedFree);
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(mock.getModelReloadCount() >= 1, 'first-time Free login must trigger model.reload()');
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-helium-low', 'gemini-auto']);

    // Switch to Pro active account, then refresh a secondary Free credential -> active Pro models MUST NOT be clobbered!
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-pro-active',
      access: 'a-pro-active',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));

    detectedTier = 'free';
    const secondaryRefreshed = await method.refresh({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-secondary-free',
      access: 'old',
      expires: Date.now() - 1000,
    });
    assert.equal(secondaryRefreshed.metadata?.tier, 'free');
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS), 'refreshing secondary Free account must not clobber active Pro tier');
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: active()/resolve() race rejects stale Account A lookup instead of sending old token after switch to B', async () => {
  const credsByConn = new Map([
    ['conn-a', { type: 'oauth', methodID: OPENCODE_V2_OAUTH_METHOD_ID, refresh: 'r-a', access: 'token-A', expires: Date.now() + 600_000, metadata: { tier: 'pro', tierRpc: 'GetUserStatus' } }],
    ['conn-b', { type: 'oauth', methodID: OPENCODE_V2_OAUTH_METHOD_ID, refresh: 'r-b', access: 'token-B', expires: Date.now() + 600_000, metadata: { tier: 'pro', tierRpc: 'GetUserStatus' } }],
  ]);
  let activeConnId = 'conn-a';
  let releaseResolveA = null;
  let resolveAStarted = null;
  const resolveAStartedPromise = new Promise((r) => { resolveAStarted = r; });
  const dispatchedTokens = [];

  const mock = createMockOpenCodeV2Context();
  mock.ctx.integration.connection.active = async (id) => (id === PROVIDER_ID && activeConnId ? { type: 'credential', id: activeConnId } : undefined);
  mock.ctx.integration.connection.resolve = async (conn) => {
    if (conn.id === 'conn-a') {
      resolveAStarted?.();
      await new Promise((r) => { releaseResolveA = r; });
    }
    return structuredClone(credsByConn.get(conn.id));
  };

  const plugin = createGeminiAppOpenCodeV2Plugin({
    openTurn: (token) => {
      dispatchedTokens.push(token);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(`ok:${token}`) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  // Start with conn-b active initially so setup finishes immediately, then switch to conn-a to trigger the delayed resolve
  activeConnId = 'conn-b';
  const cleanup = await plugin.setup(mock.ctx);
  try {
    const providerEntry = mock.providers.get(PROVIDER_ID);
    const baseUrl = providerEntry.info.settings.baseURL;
    const bridgeToken = providerEntry.info.headers[BRIDGE_TOKEN_HEADER];

    activeConnId = 'conn-a';
    const reqA = fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'from A' }] }),
    });
    await resolveAStartedPromise;

    // While A's resolve() is paused, switch active connection back to B and emit switch event
    activeConnId = 'conn-b';
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 20));

    // Release A's stale resolve(); it MUST fail 401 OAUTH_ACCOUNT_CHANGED and NEVER dispatch token-A!
    releaseResolveA();
    const resA = await reqA;
    assert.equal(resA.status, 401);
    const bodyA = await resA.json();
    assert.equal(bodyA.error.code, 'OAUTH_ACCOUNT_CHANGED');
    assert.deepEqual(dispatchedTokens, []);

    // Next request cleanly uses token-B
    const resB = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'from B' }] }),
    });
    assert.equal(resB.status, 200);
    assert.deepEqual(dispatchedTokens, ['token-B']);
  } finally {
    await cleanup();
  }
});

test('OpenCode V2 bridge: 413 on keep-alive socket closes cleanly without poisoning next request, and cleanup() aborts in-flight turn immediately', async () => {
  let upstreamAborted = false;
  let turnStarted = null;
  const turnStartedPromise = new Promise((r) => { turnStarted = r; });
  let stallFirstTurn = false;

  const plugin = createGeminiAppOpenCodeV2Plugin({
    maxBodyBytes: 1024,
    maxTotalBodyBytes: 2048,
    openTurn: (_tok, opts) => ({
      cancel() { upstreamAborted = true; },
      events: (async function* () {
        if (stallFirstTurn) {
          turnStarted?.();
          await new Promise((resolve) => {
            if (opts.signal?.aborted) { upstreamAborted = true; resolve(); return; }
            opts.signal?.addEventListener('abort', () => { upstreamAborted = true; resolve(); }, { once: true });
          });
          return;
        }
        yield { type: 'frame', bytes: makeFrame('alive') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-ka',
      access: 'a-ka',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    },
  });
  const cleanup = await plugin.setup(mock.ctx);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const providerEntry = mock.providers.get(PROVIDER_ID);
    const baseUrl = new URL(providerEntry.info.settings.baseURL);
    const bridgeToken = providerEntry.info.headers[BRIDGE_TOKEN_HEADER];

    const sendRaw = (bodyStr, { chunked = false } = {}) =>
      new Promise((resolve, reject) => {
        const headers = {
          'content-type': 'application/json',
          [BRIDGE_TOKEN_HEADER]: bridgeToken,
          ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(bodyStr) }),
        };
        const req = http.request({ hostname: baseUrl.hostname, port: baseUrl.port, path: '/v1/chat/completions', method: 'POST', headers, agent }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(bodyStr);
      });

    // 1. Oversized chunked payload (>1024 bytes) returns 413 with Connection: close
    const huge = JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'x'.repeat(4096) }] });
    const r413 = await sendRaw(huge, { chunked: true });
    assert.equal(r413.status, 413);
    assert.equal(r413.connection, 'close');

    // 2. Subsequent valid request on the same keepAlive agent MUST succeed without hanging!
    const ok = await sendRaw(JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(ok.status, 200);
    assert.match(ok.body, /alive/);

    // 3. In-flight pre-header turn must be aborted when cleanup() runs and cleanup() must resolve quickly!
    stallFirstTurn = true;
    const inflightReq = fetch(`${providerEntry.info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hang' }] }),
    }).catch(() => null);
    await turnStartedPromise;

    const closeStart = Date.now();
    await cleanup();
    assert.ok(Date.now() - closeStart < 1500, 'cleanup() must not hang while a pre-header turn is active');
    assert.equal(upstreamAborted, true, 'cleanup() must abort in-flight upstream turns');
    await inflightReq;
  } finally {
    agent.destroy();
    await cleanup();
  }
});

test('OpenCode V2: shared tier probe/refresh decouples caller abort, does not permanently cache unknown, and closes pending OAuth login on cleanup', async () => {
  let usageProbeCalls = 0;
  let releaseFirstProbe = null;
  let firstProbeStarted = null;
  const firstProbeStartedPromise = new Promise((r) => { firstProbeStarted = r; });
  let loginSessionClosed = false;
  let submittedErrorUrl = null;

  const plugin = createGeminiAppOpenCodeV2Plugin({
    fetchGoogleUsageInfo: async () => {
      usageProbeCalls++;
      if (usageProbeCalls === 1) {
        firstProbeStarted?.();
        await new Promise((r) => { releaseFirstProbe = r; });
        throw new Error('transient network timeout');
      }
      return { payload: Buffer.alloc(0) };
    },
    decodeSubscription: () => ({ tier: 'pro' }),
    startLoopbackLogin: async (_cfg, deps) => {
      let rejectDone;
      const done = new Promise((_, rej) => { rejectDone = rej; });
      done.catch(() => {});
      const close = (reason) => {
        loginSessionClosed = true;
        rejectDone(Object.assign(new Error(reason || 'closed'), { code: reason || 'LOGIN_ABORTED' }));
      };
      deps?.signal?.addEventListener('abort', () => close('ABORTED'), { once: true });
      return {
        authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=canceltest',
        done,
        close,
        async completeCallbackUrl(u) {
          submittedErrorUrl = u;
          close('LOGIN_DECLINED');
        },
      };
    },
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame('ok') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  // Credential without metadata.tier triggers fetchGoogleUsageInfo probe
  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-probe',
      access: 'a-probe',
      expires: Date.now() + 600_000,
    },
  });
  const cleanup = await plugin.setup(mock.ctx);
  try {
    const providerEntry = mock.providers.get(PROVIDER_ID);
    const baseUrl = providerEntry.info.settings.baseURL;
    const bridgeToken = providerEntry.info.headers[BRIDGE_TOKEN_HEADER];

    // Two concurrent requests share the first tier probe; aborting Request 1 must NOT fail Request 2
    const ac1 = new AbortController();
    const p1 = fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r1' }] }),
      signal: ac1.signal,
    }).catch((e) => e);
    await firstProbeStartedPromise;

    const p2 = fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r2' }] }),
    });
    ac1.abort();
    releaseFirstProbe();

    const res2 = await p2;
    assert.equal(res2.status, 200);
    await p1;

    // Because probe #1 threw -> returned 'unknown', it MUST NOT be permanently cached: next request re-probes!
    const res3 = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r3' }] }),
    });
    assert.equal(res3.status, 200);
    assert.equal(usageProbeCalls, 2, 'transient unknown tier must not be permanently cached');

    // OAuth ?error=access_denied redirect URL must be accepted by submit() and forwarded to completeCallbackUrl
    const method = mock.oauthMethods.get(PROVIDER_ID)[0];
    const errAttempt = await method.authorize({});
    await errAttempt.submit('http://127.0.0.1:43210/callback?error=access_denied&state=canceltest');
    assert.match(submittedErrorUrl, /error=access_denied/);

    // Pending OAuth session must be closed cleanly on plugin cleanup() with no unhandled rejection
    loginSessionClosed = false;
    await method.authorize({});
    await cleanup();
    assert.equal(loginSessionClosed, true, 'cleanup() must close active OAuth loopback login sessions');
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: legacy metadata.tier without tierRpc triggers GetUserStatus re-probe and corrects stale pro to free', async () => {
  let subProbeCalls = 0;
  let seenSmart = null;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    fetchGoogleSubscription: async () => {
      subProbeCalls++;
      return { payload: Buffer.alloc(0) };
    },
    decodeSubscription: () => ({ tier: 'free' }),
    openTurn: (_tok, opts) => {
      seenSmart = Boolean(opts.smartModelSelection);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('ok-free') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-legacy-pro',
      access: 'a-legacy-pro',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro' }, // legacy GetUsageInfo metadata without tierRpc
    },
  });
  const cleanup = await plugin.setup(mock.ctx);
  try {
    const providerEntry = mock.providers.get(PROVIDER_ID);
    const res = await fetch(`${providerEntry.info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BRIDGE_TOKEN_HEADER]: providerEntry.info.headers[BRIDGE_TOKEN_HEADER],
      },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(subProbeCalls, 1, 'legacy metadata without tierRpc must trigger fresh GetUserStatus probe');
    assert.equal(seenSmart, true, 're-probed free account must route to gemini-auto');
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-helium-low', 'gemini-auto']);
  } finally {
    await cleanup();
  }
});

test('OpenCode fetch: byte-bounded SSE backpressure pauses slow consumer without dropping data, coalesces keepalives, delivers [DONE], and wakes on cancel', async () => {
  // 1. Slow reader pauses upstream producer after high-water mark, skips keepalive spam, then receives 100% data + [DONE].
  let producedFrames = 0;
  const customFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-bp', subscriptionTier: 'pro' }),
    keepaliveMs: 5,
    sseHighWaterBytes: 300,
    sseMaxBufferedBytes: 64 * 1024,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        let acc = '';
        for (let i = 0; i < 12; i++) {
          producedFrames = i + 1;
          acc += `CHUNK_${String(i).padStart(2, '0')}_${'X'.repeat(180)}\n`;
          yield { type: 'frame', bytes: makeFrame(acc, { mode: 3, thinking: 2 }) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  // Initial Response MUST resolve without waiting for consumer reads.
  const res = await customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'slow reader' }] }),
  });
  assert.equal(res.status, 200);

  // Give upstream ~80ms (~15 keepalive ticks) while consumer hasn't started reading yet.
  // Without coalescing under backpressure, >10 keepalive comments would accumulate.
  await new Promise(r => setTimeout(r, 80));
  const pausedCount = producedFrames;
  assert.ok(pausedCount < 12, `expected backpressure to pause upstream before frame 12, got ${pausedCount}`);

  // Now drain the stream completely: every single chunk and [DONE] must arrive intact.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let wire = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    wire += decoder.decode(value, { stream: true });
  }
  wire += decoder.decode();
  assert.equal(producedFrames, 12);
  for (let i = 0; i < 12; i++) {
    assert.ok(wire.includes(`CHUNK_${String(i).padStart(2, '0')}_`), `missing chunk ${i}`);
  }
  assert.match(wire, /data: \[DONE\]/);
  const keepaliveCount = (wire.match(/: keepalive/g) || []).length;
  assert.ok(keepaliveCount <= 2, `expected keepalive coalescing under backpressure, got ${keepaliveCount}`);

  // 2. Cancelling a paused slow consumer wakes blocked onDelta and cancels upstream immediately.
  let cancelledUpstream = false;
  const cancelFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-bp-cancel', subscriptionTier: 'pro' }),
    keepaliveMs: 0,
    sseHighWaterBytes: 256,
    sseMaxBufferedBytes: 64 * 1024,
    openTurn: () => ({
      cancel() { cancelledUpstream = true; },
      events: (async function* () {
        let acc = '';
        for (let i = 0; i < 50; i++) {
          acc += `CANCEL_${i}_${'Y'.repeat(200)}\n`;
          yield { type: 'frame', bytes: makeFrame(acc, { mode: 3, thinking: 2 }) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const cancelRes = await cancelFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'cancel while paused' }] }),
  });
  assert.equal(cancelRes.status, 200);
  await new Promise(r => setTimeout(r, 20));
  await cancelRes.body.cancel(new Error('consumer gave up'));
  for (let i = 0; i < 40 && !cancelledUpstream; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(cancelledUpstream, true, 'cancelling paused slow consumer must wake producer and cancel upstream');

  // 3. Pre-start hard-cap overflow when role chunk itself exceeds maxBufferedBytes returns 503 JSON (never hangs startGate).
  const roleOverflowFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-role-over', subscriptionTier: 'pro' }),
    keepaliveMs: 0,
    sseHighWaterBytes: 32,
    sseMaxBufferedBytes: 64,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame('hello', { mode: 3, thinking: 2 }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const roleOverflowRes = await roleOverflowFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'role overflow' }] }),
  });
  assert.equal(roleOverflowRes.status, 503);
  assert.equal((await roleOverflowRes.json()).error.code, 'SLOW_CONSUMER_BUFFER_LIMIT');

  // 4. Pre-start overflow when role fits (startGate resolves) but first content chunk exceeds maxBufferedBytes
  //    must propagate SLOW_CONSUMER_BUFFER_LIMIT to ReadableStream.start(controller) instead of hanging.
  const firstChunkOverflowFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-first-over', subscriptionTier: 'pro' }),
    keepaliveMs: 0,
    sseHighWaterBytes: 256,
    sseMaxBufferedBytes: 300,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame('Z'.repeat(400), { mode: 3, thinking: 2 }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const firstOverRes = await firstChunkOverflowFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'first chunk overflow' }] }),
  });
  assert.equal(firstOverRes.status, 200);
  await assert.rejects(
    async () => {
      const r = firstOverRes.body.getReader();
      while (!(await r.read()).done) {}
    },
    err => err?.code === 'SLOW_CONSUMER_BUFFER_LIMIT',
  );

  // 5. Stream timeout wakes a paused consumer without pull() or cancel() and cancels upstream cleanly.
  let timedOutCancel = false;
  const timeoutFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-bp-timeout', subscriptionTier: 'pro' }),
    keepaliveMs: 10,
    timeoutMs: 60,
    sseHighWaterBytes: 256,
    sseMaxBufferedBytes: 64 * 1024,
    openTurn: () => ({
      cancel() { timedOutCancel = true; },
      events: (async function* () {
        let acc = '';
        for (let i = 0; i < 40; i++) {
          acc += `TO_${i}_${'T'.repeat(200)}\n`;
          yield { type: 'frame', bytes: makeFrame(acc, { mode: 3, thinking: 2 }) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const timeoutRes = await timeoutFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'timeout paused' }] }),
  });
  assert.equal(timeoutRes.status, 200);
  // Deliberately never call reader.read() or cancel(): timeoutMs must wake waitForDrain and cancel upstream.
  for (let i = 0; i < 50 && !timedOutCancel; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(timedOutCancel, true, 'stream timeout must wake paused onDelta and cancel upstream without consumer pull/cancel');
  // Draining afterwards must still terminate cleanly (no hang).
  const timeoutWire = await timeoutRes.text();
  assert.match(timeoutWire, /data: \[DONE\]/);
});

test('OpenCode surfaces sanitized upstream grpc-message on NATIVE_PRECONDITION_REQUIRED (JSON + pre-output stream + mid-stream SSE), returns 412 + x-should-retry: false, and never retries internally', async () => {
  const { extractSafeUpstreamMessage } = await import('../src/gateway/native-evidence.mjs');
  assert.equal(
    extractSafeUpstreamMessage(
      { nativeEvidence: { upstreamMessage: 'Before proceeding\r\naccept ToS for user@example.com https://gemini.google.com/tos ya29.secretToken\x7f\x9b31m' } },
      { singleLine: true },
    ),
    'Before proceeding accept ToS for [email redacted] [URL redacted] [credential redacted]31m',
  );

  // 1. Pre-output JSON and stream=true both return 412 + x-should-retry: false with sanitized upstream detail and 1 attempt.
  for (const [label, grpcMessage, stream] of [
    ['JSON with grpc-message', 'BardStatusException: TOS_NOT_ACCEPTED for user@example.com\nBearer ya29.secret123', false],
    ['stream pre-output with grpc-message', 'BardStatusException: REQUIRES_ADVANCED\x1b[31m\x9b2J', true],
    ['JSON without grpc-message', null, false],
  ]) {
    let calls = 0;
    const fn = createOpenCodeFetch({
      resolveAccessToken: async () => ({ accessToken: 'tok-precond', subscriptionTier: 'pro' }),
      keepaliveMs: 0,
      openTurn: () => {
        calls++;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, ...(grpcMessage ? { grpcMessage } : {}) }),
          events: (async function* () {
            yield { type: 'end', httpStatus: 200, grpcStatus: 9 };
          })(),
        };
      },
    });
    const res = await fn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-helium', stream, messages: [{ role: 'user', content: 'Reply only with OK.' }] }),
    });
    assert.equal(calls, 1, `${label}: must not retry NATIVE_PRECONDITION_REQUIRED`);
    assert.equal(res.status, 412, `${label}: standalone bridge maps precondition to 412`);
    assert.equal(res.headers.get('x-should-retry'), 'false', `${label}: emits x-should-retry: false`);
    const body = await res.json();
    assert.equal(body.error.code, 'NATIVE_PRECONDITION_REQUIRED');
    assert.match(body.error.message, /run \/connect again/);
    assert.match(body.error.message, /GEMINI_OPENCODE_ACCEPT_TERMS/);
    assert.match(body.error.message, /gemini-app\/gemini-auto/);
    if (grpcMessage) {
      assert.match(body.error.message, /upstream:/);
      assert.doesNotMatch(body.error.message, /user@example\.com|ya29\.secret|[\x00-\x1f\x7f-\x9f]/);
    } else {
      assert.doesNotMatch(body.error.message, /upstream:/);
    }
  }

  // 2. Mid-stream SSE error after initial output also surfaces sanitized nativeEvidence.upstreamMessage.
  const midStreamFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-mid', subscriptionTier: 'pro' }),
    keepaliveMs: 0,
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, grpcMessage: 'Midstream precondition for alice@example.com' }),
      events: (async function* () {
        yield {
          type: 'frame',
          bytes: m(
            1003,
            m(
              1,
              Buffer.concat([
                m(1, Buffer.concat([m(1, Buffer.from('resp-mid')), m(2, m(1, Buffer.from('A'.repeat(2100))))])),
                v(9, 0),
                m(30, Buffer.from('Used 4 Hydrogen model')),
                v(41, 1),
                v(42, 2),
              ]),
            ),
          ),
        };
        yield { type: 'end', httpStatus: 200, grpcStatus: 9 };
      })(),
    }),
  });
  const midRes = await midStreamFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', stream: true, messages: [{ role: 'user', content: 'Stream test' }] }),
  });
  assert.equal(midRes.status, 200);
  const sseText = await midRes.text();
  assert.match(sseText, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(sseText, /Midstream precondition for \[email redacted\]/);
  assert.doesNotMatch(sseText, /alice@example\.com/);
});

test('OpenCode V2: cancelling login during scoped token exchange aborts before submitting Terms acceptance', async () => {
  let resolveRefresh;
  let termsCalls = 0;
  let observedRefreshSignal = null;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=abort-test',
      done: Promise.resolve({ refreshToken: 'r-abort-1', expiresInSeconds: 3600 }),
      close() {},
    }),
    refreshNativeCredential: async (_cfg, _refresh, opts) => {
      observedRefreshSignal = opts?.signal ?? null;
      return await new Promise((resolve) => { resolveRefresh = resolve; });
    },
    acceptGoogleMainTerms: async () => { termsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'abort@example.com' }),
  });

  const mock = createMockOpenCodeV2Context();
  const cleanup = await plugin.setup(mock.ctx);
  try {
    const method = mock.oauthMethods.get(PROVIDER_ID)[0];
    const abortCtrl = new AbortController();
    const attempt = await method.authorize({ signal: abortCtrl.signal });
    while (!resolveRefresh) {
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(observedRefreshSignal instanceof AbortSignal, 'refreshNativeCredential must receive loginSignal');
    abortCtrl.abort(new Error('user cancelled login'));
    resolveRefresh({ accessToken: 'late-access-token', refreshToken: 'r-abort-1', expiresInSeconds: 3600 });
    await assert.rejects(attempt.callback, /user cancelled login/);
    assert.equal(termsCalls, 0, 'cancelled V2 login must not submit native Gemini Terms acceptance');
  } finally {
    await cleanup();
  }
});

test('Magpie host metadata: config exposes api/baseURL, reasoning variants, 5 modalities, usage hook, and compact PNG icon', async () => {
  const plugin = createGeminiAppOpenCodePlugin({});
  const hooks = await plugin({});
  const cfg = { provider: {} };
  await hooks.config(cfg);
  const provider = cfg.provider[PROVIDER_ID];
  assert.equal(provider.api, VIRTUAL_BASE_URL);
  assert.equal(provider.options.baseURL, VIRTUAL_BASE_URL);
  const expectedVariants = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
  const expectedInputs = ['text', 'image', 'audio', 'video', 'pdf'];
  for (const [id, spec] of Object.entries(MODEL_SPECS)) {
    const model = provider.models[id];
    const modelUrl = model.provider?.api ?? provider.api ?? '';
    assert.equal(modelUrl, VIRTUAL_BASE_URL);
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

  const loaded = await hooks.auth.loader(async () => ({
    type: 'oauth',
    refresh: 'r-meta',
    access: 'a-meta',
    expires: Date.now() + 600_000,
  }));
  assert.equal(loaded.baseURL, VIRTUAL_BASE_URL);
});

test('OpenCode reasoning effort: maps x-magpie-effort (V1 & V2), normalizes reasoningEffort, and preserves invalid thinking_level rejection', async () => {
  const seenThinking = [];
  const customFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-effort', subscriptionTier: 'pro' }),
    openTurn: (_tok, opts) => {
      seenThinking.push(opts.thinkingLevel);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('ok', { mode: 3, thinking: opts.thinkingLevel }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  // 1. x-magpie-effort header overrides valid thinking_level (0, 1, 2)
  const r1 = await customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'low' },
    body: JSON.stringify({ model: 'gemini-neon', thinking_level: 2, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r1.status, 200);

  // 2. camelCase reasoningEffort is trimmed/lowercased
  const r2 = await customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', reasoningEffort: ' Minimal ', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r2.status, 200);
  assert.deepEqual(seenThinking, [1, 0]);

  // 3. Invalid x-magpie-effort returns 400 INVALID_REASONING_EFFORT
  const rBadHeader = await customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'turbo' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rBadHeader.status, 400);
  assert.equal((await rBadHeader.json()).error.code, 'INVALID_REASONING_EFFORT');

  // 4. Conflicting reasoning_effort and reasoningEffort returns 400 CONFLICTING_THINKING_SETTINGS
  const rConflict = await customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      reasoning_effort: 'high',
      reasoningEffort: 'low',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(rConflict.status, 400);
  assert.equal((await rConflict.json()).error.code, 'CONFLICTING_THINKING_SETTINGS');

  // 5. Invalid/Deep-Think thinking_level: 3 must NOT be silently stripped by x-magpie-effort
  const rDeepThink = await customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'low' },
    body: JSON.stringify({ model: 'gemini-neon', thinking_level: 3, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rDeepThink.status, 400);
  assert.equal((await rDeepThink.json()).error.code, 'CONFLICTING_THINKING_SETTINGS');

  // 6. V2 loopback bridge forwards x-magpie-effort header
  const v2Thinking = [];
  const v2Plugin = createGeminiAppOpenCodeV2Plugin({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok, opts) => {
      v2Thinking.push(opts.thinkingLevel);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('v2 effort ok', { mode: 3, thinking: opts.thinkingLevel }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const mock = createMockOpenCodeV2Context();
  mock.setActiveCred({
    type: 'oauth',
    refresh: 'r-v2-effort',
    access: 'a-v2-effort',
    expires: Date.now() + 600_000,
  });
  const cleanup = await v2Plugin.setup(mock.ctx);
  try {
    const provider = mock.providers.get(PROVIDER_ID);
    const res = await fetch(`${provider.info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BRIDGE_TOKEN_HEADER]: provider.info.headers[BRIDGE_TOKEN_HEADER],
        'x-magpie-effort': 'low',
      },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi v2' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(v2Thinking, [1]);
  } finally {
    await cleanup();
  }
});

test('OpenCode auth.usage(): returns sorted windows, shares single-flight refresh with loader, prevents cross-account writeback, and retries only 401/gRPC-16', async () => {
  // 1. Happy path: deterministic sort (Current usage before Weekly limit), plan label, user email, displayTierState sync
  const quotaBytes = usagePayload([
    { label: 'Weekly limit', percent: 0.42, resetsAtSeconds: 1_800_000_000 },
    { label: 'Current usage', percent: 0.125, resetsAtSeconds: 1_799_000_000 },
  ]);
  const basicPlugin = createGeminiAppOpenCodePlugin({
    fetchGoogleQuota: async () => ({ payload: quotaBytes }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });
  const basicHooks = await basicPlugin({});
  const usageOk = await basicHooks.auth.usage(async () => ({
    type: 'oauth',
    refresh: 'r-ok',
    access: 'a-ok',
    expires: Date.now() + 600_000,
    accountId: 'user@example.com',
  }));
  assert.equal(usageOk.plan, 'AI Ultra');
  assert.equal(usageOk.user, 'user@example.com');
  assert.equal(usageOk.signIn, 'kept');
  assert.deepEqual(usageOk.windows, [
    { name: 'Current usage', used: 12.5, resetsAt: new Date(1_799_000_000 * 1000).toISOString() },
    { name: 'Weekly limit', used: 42, resetsAt: new Date(1_800_000_000 * 1000).toISOString() },
  ]);
  const visibleModels = await basicHooks.provider.models({ models: OPENCODE_MODELS });
  assert.ok(visibleModels['gemini-neon'], 'confirmed ultra tier should keep Neon visible');

  // 2. Concurrent loader() + usage() share a single refreshNativeCredential call (bounded barrier, no spin)
  let sfRefreshCalls = 0;
  let releaseSfRefresh;
  let markSfStarted;
  const sfStarted = new Promise((resolve) => { markSfStarted = resolve; });
  let sfAuth = { type: 'oauth', refresh: 'r-sf-1', access: 'expired', expires: 1, accountId: 'sf@example.com' };
  const sfPersisted = [];
  const sfPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => {
      sfRefreshCalls++;
      markSfStarted();
      return await new Promise((resolve) => {
        releaseSfRefresh = () => resolve({ accessToken: 'a-sf-fresh', refreshToken: 'r-sf-2', expiresInSeconds: 3600 });
      });
    },
    fetchGoogleQuota: async (tok) => {
      assert.equal(tok, 'a-sf-fresh');
      return { payload: quotaBytes };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (tok) => {
      assert.equal(tok, 'a-sf-fresh');
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('sf ok') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const sfHooks = await sfPlugin({
    client: { auth: { set: async (p) => { sfPersisted.push(p); sfAuth = { ...p.body }; } } },
  });
  const sfLoaded = await sfHooks.auth.loader(async () => sfAuth);
  const pChat = sfLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const pUsage = sfHooks.auth.usage(async () => sfAuth);
  await sfStarted;
  releaseSfRefresh();
  const [chatRes, sfUsageRes] = await Promise.all([pChat, pUsage]);
  assert.equal(chatRes.status, 200);
  assert.equal(sfUsageRes.signIn, 'renewed');
  assert.equal(sfUsageRes.plan, 'AI Pro');
  assert.equal(sfRefreshCalls, 1, 'concurrent loader() and usage() must share one OAuth refresh');
  assert.equal(sfPersisted.length, 1);

  // 3. Account switch during usage() refresh rejects without writing back stale account
  let switchedAuth = { type: 'oauth', refresh: 'r-acct-A', access: 'stale-A', expires: 1 };
  const switchPersisted = [];
  const switchPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => {
      switchedAuth = { type: 'oauth', refresh: 'r-acct-B', access: 'fresh-B', expires: Date.now() + 600_000 };
      return { accessToken: 'fresh-A', refreshToken: 'r-acct-A2', expiresInSeconds: 3600 };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  const switchHooks = await switchPlugin({
    client: { auth: { set: async (p) => switchPersisted.push(p) } },
  });
  const switchedRes = await switchHooks.auth.usage(async () => switchedAuth);
  assert.equal(switchedRes.error, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(switchPersisted.length, 0);

  // 4. Account switch during fetchGoogleQuota prevents returning Account A's quota under Account B
  let midQuotaAuth = { type: 'oauth', refresh: 'r-mid-A', access: 'tok-mid-A', expires: Date.now() + 600_000 };
  const midQuotaPlugin = createGeminiAppOpenCodePlugin({
    fetchGoogleQuota: async () => {
      midQuotaAuth = { type: 'oauth', refresh: 'r-mid-B', access: 'tok-mid-B', expires: Date.now() + 600_000 };
      return { payload: quotaBytes };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  const midQuotaHooks = await midQuotaPlugin({});
  const midQuotaRes = await midQuotaHooks.auth.usage(async () => midQuotaAuth);
  assert.equal(midQuotaRes.error, 'OAUTH_ACCOUNT_CHANGED');

  // 5. QUOTA_AUTH_REJECTED: retries ONCE on HTTP 401 and gRPC 16, NEVER retries on HTTP 403 or gRPC 7
  for (const [label, quotaEvidence, status, shouldRetry] of [
    ['HTTP 401', { httpStatus: 401, grpcStatus: null }, 401, true],
    ['gRPC 16', { httpStatus: 200, grpcStatus: 16 }, 403, true],
    ['HTTP 403', { httpStatus: 403, grpcStatus: null }, 403, false],
    ['gRPC 7', { httpStatus: 200, grpcStatus: 7 }, 403, false],
  ]) {
    let refreshes = 0;
    let quotaCalls = 0;
    let tierAborted = false;
    const retryPlugin = createGeminiAppOpenCodePlugin({
      refreshNativeCredential: async () => {
        refreshes++;
        return { accessToken: 'a-retried', expiresInSeconds: 3600 };
      },
      fetchGoogleQuota: async (tok) => {
        quotaCalls++;
        if (tok === 'a-stale') {
          throw Object.assign(new Error('QUOTA_AUTH_REJECTED'), {
            code: 'QUOTA_AUTH_REJECTED',
            status,
            quotaEvidence,
          });
        }
        return { payload: quotaBytes };
      },
      fetchGoogleSubscription: async (_tok, opts) => {
        if (!shouldRetry) {
          return await new Promise((resolve) => {
            opts?.signal?.addEventListener('abort', () => {
              tierAborted = true;
              resolve({ payload: Buffer.alloc(0) });
            }, { once: true });
          });
        }
        return { payload: Buffer.alloc(0) };
      },
      decodeSubscription: () => ({ tier: 'pro' }),
    });
    const retryHooks = await retryPlugin({});
    const out = await retryHooks.auth.usage(async () => ({
      type: 'oauth',
      refresh: 'r-retry',
      access: 'a-stale',
      expires: Date.now() + 600_000,
    }));
    if (shouldRetry) {
      assert.equal(refreshes, 1, `${label} should refresh once`);
      assert.equal(quotaCalls, 2, `${label} should retry quota once`);
      assert.equal(out.signIn, 'renewed');
      assert.equal(out.windows.length, 2);
    } else {
      assert.equal(refreshes, 0, `${label} must not refresh`);
      assert.equal(quotaCalls, 1, `${label} must not retry quota`);
      assert.equal(tierAborted, true, `${label} should abort parallel subscription fetch on fast quota failure`);
      assert.equal(out.error, 'QUOTA_AUTH_REJECTED');
    }
  }

  // 6. Distinct error codes: getAuth failure vs refresh failure vs signed out
  const errPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => { throw new Error('network down'); },
  });
  const errHooks = await errPlugin({});
  assert.deepEqual(await errHooks.auth.usage(async () => { throw new Error('store read failed'); }), {
    error: 'AUTH_STORE_UNAVAILABLE',
    signIn: 'kept',
  });
  assert.deepEqual(await errHooks.auth.usage(async () => ({ type: 'oauth', refresh: 'r-no-access' })), {
    error: 'OAUTH_REFRESH_FAILED',
    signIn: 'kept',
  });
  assert.deepEqual(await errHooks.auth.usage(async () => null), {
    error: 'not signed in',
    signIn: 'kept',
  });
});

test('OpenCode media normalization: uploads 5-modality mixed attachments in order, reuses blob cache, and preserves strict validation', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const wav = 'UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAAAAAAA';
  const mp4 = 'AAAAFGZ0eXBpc29tAAAAAAAAAAA=';
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n').toString('base64');
  const audio = `data:audio/wav;base64,${wav}`;
  const video = `data:video/mp4;base64,${mp4}`;
  const image = (url) => ({ type: 'image_url', image_url: { url } });
  const file = (file_data, filename = 'sample') => ({ type: 'file', file: { file_data, filename } });
  const uploads = [];
  const turns = [];
  const customFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-media', subscriptionTier: 'pro' }),
    uploadImages: async (_token, items) => {
      uploads.push(items.map((i) => i.data.toString('base64')));
      return items.map(({ mimeType }, i) => ({ mimeType, blobId: `blob-${i}` }));
    },
    openTurn: (_tok, options) => {
      turns.push(options);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('OK') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const send = (content) => customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content }], stream: false }),
  });

  for (const [a, vPart] of [
    [{ type: 'input_audio', input_audio: { data: wav, format: 'wav' } }, { type: 'video_url', video_url: { url: video } }],
    [{ type: 'audio_url', audio_url: { url: audio } }, image(video)],
    [file(audio), file(video)],
    [image(audio), { type: 'video_url', video_url: video }],
  ]) {
    const res = await send([
      { type: 'text', text: 'hi' },
      image(`data:image/png;base64,${png}`),
      a,
      vPart,
      file(`data:application/pdf;base64,${pdf}`, 'report.pdf'),
    ]);
    const json = await res.json();
    assert.equal(res.status, 200, `${a.type}/${vPart.type}: ${json.error?.code}`);
    assert.equal(json.usage.prompt_tokens, 259, 'estimated image tokens should count images only');
    assert.deepEqual(uploads, [[png, wav, mp4, pdf]]);
    assert.deepEqual(
      turns.at(-1).images,
      ['image/png', 'audio/wav', 'video/mp4', 'application/pdf'].map((mimeType, i) => ({ mimeType, blobId: `blob-${i}` })),
    );
    assert.match(turns.at(-1).messages[0].content, /audio-2\.wav[\s\S]*video-3\.mp4/);
  }

  // Non-image media wrapped in image_url with valid detail hints ('high'/'low') rewrites cleanly;
  // invalid detail still fails closed with 400.
  const pdfDataUrl = `data:application/pdf;base64,${pdf}`;
  for (const detail of ['high', 'low']) {
    const wrappedRes = await send([{ type: 'image_url', image_url: { url: pdfDataUrl, detail } }]);
    assert.equal(wrappedRes.status, 200, `image_url PDF wrapper with detail=${detail} must succeed`);
  }
  const invalidDetailRes = await send([{ type: 'image_url', image_url: { url: pdfDataUrl, detail: 'original' } }]);
  assert.equal(invalidDetailRes.status, 400);

  for (const bad of [
    { type: 'audio_url', audio_url: { url: 'https://example.invalid/audio.wav' } },
    file(`data:audio/wav;base64,${mp4}`),
    image(`data:video/mp4;base64,${wav}`),
    { type: 'file', file: { file_data: audio, file_id: 'unexpected' } },
    { type: 'file', file: { file_data: audio, filename: 'bad\u0000name.wav' } },
    { type: 'file', file: { file_data: audio, filename: '   ' } },
    { type: 'input_audio', input_audio: { data: audio } },
    { type: 'input_audio', input_audio: { data: audio, format: 'toString' } },
  ]) {
    const res = await send([bad]);
    assert.equal(res.status, 400, `expected 400 for invalid media part: ${JSON.stringify(bad)}`);
  }
  assert.equal(turns.length, 6);
  assert.equal(uploads.length, 1);
});

test('OpenCode REQUEST_DEADLINE: reports 504 phase diagnostic before output and cleanly completes salvaged deferred tool calls', async () => {
  // 1. Pre-output timeout reports HTTP 504 with safe phase diagnostic
  const preTimeoutFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-timeout', subscriptionTier: 'pro' }),
    timeoutMs: 40,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        await new Promise(() => {});
      })(),
    }),
  });
  const preRes = await preTimeoutFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  assert.equal(preRes.status, 504);
  const { error } = await preRes.json();
  assert.equal(error.code, 'NATIVE_TURN_TIMEOUT');
  assert.match(error.message, /during read\./);

  // 2. Post-deferred-tool-call REQUEST_DEADLINE releases valid tool_calls and finishes cleanly (no trailing error event)
  const toolJson = '```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```\n';
  const salvageFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-salvage', subscriptionTier: 'pro' }),
    timeoutMs: 80,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame(toolJson, { complete: false }) };
        await new Promise(() => {});
      })(),
    }),
  });
  const salvageRes = await salvageFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: [{
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        },
      }],
      messages: [{ role: 'user', content: 'Use read_file on README.md' }],
    }),
  });
  assert.equal(salvageRes.status, 200);
  const sseText = await salvageRes.text();
  assert.match(sseText, /"tool_calls":\[/);
  assert.match(sseText, /"name":"read_file"/);
  assert.match(sseText, /"finish_reason":"tool_calls"/);
  assert.match(sseText, /"incomplete":true/);
  assert.doesNotMatch(sseText, /"error":\{/, 'salvaged tool_calls on REQUEST_DEADLINE must not emit a trailing error event');
  assert.match(sseText, /data: \[DONE\]/);
});

test('OpenCode review regressions: decoupled shared refresh cancellation, post-persist logout guard, store fail-closed, displayTierState clear, auth deadline 504, and strict media/effort parity', async () => {
  const quotaBytes = usagePayload([
    { label: 'Current usage', percent: 0.1, resetsAtSeconds: 1_799_000_000 },
  ]);

  // 1. P1-1: Cancelling usage() that started shared refresh must NOT abort concurrent chat request
  let releaseCancelRefresh;
  let markCancelStarted;
  const cancelStarted = new Promise((resolve) => { markCancelStarted = resolve; });
  let cancelAuth = { type: 'oauth', refresh: 'r-cancel-1', access: 'expired', expires: 1 };
  const cancelPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => {
      markCancelStarted();
      return await new Promise((resolve) => {
        releaseCancelRefresh = () => resolve({ accessToken: 'a-cancel-fresh', refreshToken: 'r-cancel-2', expiresInSeconds: 3600 });
      });
    },
    fetchGoogleQuota: async () => ({ payload: quotaBytes }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (tok) => {
      assert.equal(tok, 'a-cancel-fresh');
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('chat survived usage cancel') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const cancelHooks = await cancelPlugin({
    client: { auth: { set: async (p) => { cancelAuth = { ...p.body }; } } },
  });
  const cancelLoaded = await cancelHooks.auth.loader(async () => cancelAuth);
  const usageAbort = new AbortController();
  const pCanceledUsage = cancelHooks.auth.usage(async () => cancelAuth, undefined, { signal: usageAbort.signal });
  await cancelStarted;
  const pSurvivingChat = cancelLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'survive' }] }),
  });
  usageAbort.abort(new Error('panel closed'));
  const canceledUsageRes = await pCanceledUsage;
  assert.equal(canceledUsageRes.error, 'QUOTA_CANCELLED');
  releaseCancelRefresh();
  const survivingChatRes = await pSurvivingChat;
  assert.equal(survivingChatRes.status, 200);
  assert.equal((await survivingChatRes.json()).choices[0].message.content, 'chat survived usage cancel');

  // 2. P1-2: Logout DURING client.auth.set() must reject loader() BEFORE openTurn()
  let logoutAuth = { type: 'oauth', refresh: 'r-toctou-1', access: 'expired', expires: 1 };
  let openTurnCalled = false;
  const toctouPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => ({ accessToken: 'a-toctou-fresh', refreshToken: 'r-toctou-2', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => {
      openTurnCalled = true;
      throw new Error('must not dispatch openTurn after logout during auth.set');
    },
  });
  const toctouHooks = await toctouPlugin({
    client: {
      auth: {
        set: async () => {
          // Simulate logout finishing while auth.set() is awaiting persistence
          await new Promise((r) => setTimeout(r, 15));
          logoutAuth = null;
        },
      },
    },
  });
  const toctouLoaded = await toctouHooks.auth.loader(async () => logoutAuth);
  const toctouRes = await toctouLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'no dispatch' }] }),
  });
  assert.equal(toctouRes.status, 401);
  assert.equal((await toctouRes.json()).error.code, 'OAUTH_LOGGED_OUT');
  assert.equal(openTurnCalled, false);

  // 3. P2-2: Auth-store error during refresh verification fails closed (never falls back to stale access token)
  let storeReadCount = 0;
  let quotaSentOnStoreErr = false;
  const storeErrPlugin = createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => ({ accessToken: 'fresh', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    fetchGoogleQuota: async () => {
      quotaSentOnStoreErr = true;
      return { payload: quotaBytes };
    },
  });
  const storeErrHooks = await storeErrPlugin({});
  const storeErrRes = await storeErrHooks.auth.usage(async () => {
    storeReadCount++;
    if (storeReadCount === 1) {
      return { type: 'oauth', refresh: 'r-store', access: 'stale-tok', expires: 1 };
    }
    throw new Error('keychain locked');
  });
  assert.equal(storeErrRes.error, 'AUTH_STORE_UNAVAILABLE');
  assert.equal(quotaSentOnStoreErr, false);

  // 4. P2-3: Free-tier displayTierState clears on logout so provider.models() does not stay pinned to Free
  let tierLogoutAuth = { type: 'oauth', refresh: 'r-free', access: 'a-free', expires: Date.now() + 600_000 };
  const tierClearPlugin = createGeminiAppOpenCodePlugin({
    fetchGoogleQuota: async () => ({ payload: quotaBytes }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'free' }),
  });
  const tierClearHooks = await tierClearPlugin({});
  const freeUsage = await tierClearHooks.auth.usage(async () => tierLogoutAuth);
  assert.equal(freeUsage.plan, 'Free');
  assert.deepEqual(Object.keys(await tierClearHooks.provider.models({ models: OPENCODE_MODELS })), ['gemini-helium-low', 'gemini-auto']);
  tierLogoutAuth = null;
  const afterLogoutUsage = await tierClearHooks.auth.usage(async () => tierLogoutAuth);
  assert.equal(afterLogoutUsage.error, 'not signed in');
  assert.ok(
    (await tierClearHooks.provider.models({ models: OPENCODE_MODELS }))['gemini-neon'],
    'displayTierState must reset after logout',
  );

  // 5. P2-4: REQUEST_DEADLINE during resolveAccessToken returns 504 NATIVE_TURN_TIMEOUT (not 401)
  const authDeadlineFetch = createOpenCodeFetch({
    timeoutMs: 35,
    resolveAccessToken: ({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    openTurn: () => { throw new Error('must not reach openTurn'); },
  });
  const keepLoopAlive = setTimeout(() => {}, 500);
  let authDeadlineRes;
  try {
    authDeadlineRes = await authDeadlineFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'slow auth' }] }),
    });
  } finally {
    clearTimeout(keepLoopAlive);
  }
  assert.equal(authDeadlineRes.status, 504);
  assert.equal((await authDeadlineRes.json()).error.code, 'NATIVE_TURN_TIMEOUT');

  // 6. P2-1 & P2-5: Whitespace-padded input_audio.format is rejected; matching reasoning_effort/reasoningEffort normalizes cleanly; thinking_level: 4 is overridable by x-magpie-effort
  const seenLevels = [];
  const parityFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-parity', subscriptionTier: 'pro' }),
    openTurn: (_tok, opts) => {
      seenLevels.push(opts.thinkingLevel);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('parity ok', { mode: 3, thinking: opts.thinkingLevel }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const wav = 'UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAAAAAAA';
  const paddedAudioRes = await parityFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      messages: [{
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wav}`, format: '  wav  ' } }],
      }],
    }),
  });
  assert.equal(paddedAudioRes.status, 400, 'whitespace-padded audio format must be rejected like core');

  const sameCasingRes = await parityFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      reasoning_effort: ' LOW ',
      reasoningEffort: 'low',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(sameCasingRes.status, 200);

  const level4Res = await parityFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'low' },
    body: JSON.stringify({
      model: 'gemini-neon',
      thinking_level: 4,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(level4Res.status, 200);
  assert.deepEqual(seenLevels, [1, 1]);
});

test('OpenCode V1 & V2 opt-in thought streaming: default OFF preserves retry; provider.options.streamThoughts and GEMINI_OPENCODE_STREAM_THOUGHTS emit reasoning_content', async () => {
  const makeThoughtFrame = ({ thought = null, text = null, complete = false, mode = 3, thinking = 2 } = {}) =>
    m(
      1003,
      m(
        1,
        Buffer.concat([
          m(
            1,
            Buffer.concat([
              m(1, Buffer.from('resp-oc-think')),
              ...(text !== null ? [m(2, m(1, Buffer.from(text)))] : []),
              ...(thought !== null ? [m(12, m(1, Buffer.from(thought)))] : []),
            ]),
          ),
          v(9, Number(complete)),
          m(30, Buffer.from('Used 4 Neon High model')),
          v(41, mode),
          v(42, thinking),
        ]),
      ),
    );

  // 1. Default OFF: omits reasoning_content and preserves thoughts_only retry.
  let offAttempts = 0;
  const offFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-oc-off', subscriptionTier: 'pro' }),
    openTurn: () => {
      offAttempts++;
      const a = offAttempts;
      return {
        cancel() {},
        events: (async function* () {
          if (a === 1) {
            yield { type: 'frame', bytes: makeThoughtFrame({ thought: 'Only thoughts', complete: true }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          yield { type: 'frame', bytes: makeThoughtFrame({ thought: 'Hidden thought', text: 'Recovered OC', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const offRes = await offFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(offRes.status, 200);
  const offWire = await offRes.text();
  assert.equal(offAttempts, 2);
  assert.equal(offWire.includes('reasoning_content'), false);
  assert.equal(offWire.includes('Recovered OC'), true);

  // 2. V1 plugin loader honors provider.options.streamThoughts (both true and false override over env).
  const v1PluginFactory = createGeminiAppOpenCodePlugin({
    env: { GEMINI_OPENCODE_STREAM_THOUGHTS: '1' },
    fetchGoogleSubscription: async () => ({ payload: v(21, 3) }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeThoughtFrame({ thought: 'OC step 1.', complete: false }) };
        yield { type: 'frame', bytes: makeThoughtFrame({ thought: 'OC step 1. Step 2.', text: 'OC answer.', complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const v1Plugin = await v1PluginFactory({});
  const getAuth = async () => ({ type: 'oauth', refresh: 'r-oc-think', access: 'a-oc-think', expires: Date.now() + 600_000 });

  // Enabled via env
  const loadedOn = await v1Plugin.auth.loader(getAuth, { options: {} });
  const sseRes = await loadedOn.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'think' }],
    }),
  });
  assert.equal(sseRes.status, 200);
  const sseChunks = (await sseRes.text())
    .split('\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)));
  assert.deepEqual(
    sseChunks.map((c) => c.choices?.[0]?.delta?.reasoning_content).filter(Boolean),
    ['OC step 1.', ' Step 2.'],
  );
  assert.deepEqual(
    sseChunks.map((c) => c.choices?.[0]?.delta?.content).filter(Boolean),
    ['OC answer.'],
  );
  const usageChunk = sseChunks.find((c) => c.usage && c.choices.length === 0);
  assert.ok(usageChunk.usage.completion_tokens >= 7, 'OpenCode SSE usage must include thought bytes');

  // Non-streaming JSON also includes message.reasoning_content
  const jsonRes = await loadedOn.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] }),
  });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.equal(jsonBody.choices[0].message.reasoning_content, 'OC step 1. Step 2.');
  assert.equal(jsonBody.choices[0].message.content, 'OC answer.');

  // Explicit provider.options.streamThoughts: false overrides env var!
  const loadedExplicitOff = await v1Plugin.auth.loader(getAuth, { options: { streamThoughts: false } });
  const explicitOffRes = await loadedExplicitOff.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] }),
  });
  assert.equal(explicitOffRes.status, 200);
  const explicitOffBody = await explicitOffRes.json();
  assert.equal(Object.hasOwn(explicitOffBody.choices[0].message, 'reasoning_content'), false);

  // 2b. V1 host plugin options (2nd arg) honor boolean streamThoughts with precedence: provider.options > plugin options > env.
  const v1HostOptFactory = createGeminiAppOpenCodePlugin({
    env: {},
    fetchGoogleSubscription: async () => ({ payload: v(21, 3) }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeThoughtFrame({ thought: 'Host opt thought.', text: 'Host opt answer.', complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const v1HostOn = await v1HostOptFactory({}, { streamThoughts: true });
  const loadedHostOn = await v1HostOn.auth.loader(getAuth, {});
  const hostOnBody = await (await loadedHostOn.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] }),
  })).json();
  assert.equal(hostOnBody.choices[0].message.reasoning_content, 'Host opt thought.');

  // provider.options.streamThoughts: false still overrides plugin options { streamThoughts: true }.
  const loadedHostProvOff = await v1HostOn.auth.loader(getAuth, { options: { streamThoughts: false } });
  const hostProvOffBody = await (await loadedHostProvOff.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] }),
  })).json();
  assert.equal(Object.hasOwn(hostProvOffBody.choices[0].message, 'reasoning_content'), false);

  // plugin options { streamThoughts: false } overrides GEMINI_OPENCODE_STREAM_THOUGHTS=1 env default.
  const v1HostOffOverEnv = await v1PluginFactory({}, { streamThoughts: false });
  const loadedHostOff = await v1HostOffOverEnv.auth.loader(getAuth, {});
  const hostOffBody = await (await loadedHostOff.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] }),
  })).json();
  assert.equal(Object.hasOwn(hostOffBody.choices[0].message, 'reasoning_content'), false);

  // Non-boolean or null plugin options are ignored and preserve GEMINI_OPENCODE_STREAM_THOUGHTS=1 env default.
  for (const badOpts of [null, 'bad', { streamThoughts: 'false' }, { streamThoughts: 0 }]) {
    const v1BadOverEnv = await v1PluginFactory({}, badOpts);
    const loadedBadOverEnv = await v1BadOverEnv.auth.loader(getAuth, {});
    const badOverEnvBody = await (await loadedBadOverEnv.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] }),
    })).json();
    assert.equal(badOverEnvBody.choices[0].message.reasoning_content, 'OC step 1. Step 2.');
  }

  // 3. Post-thought drop in OpenCode SSE must NOT retry and must NOT emit finish_reason: 'stop'.
  let dropAttempts = 0;
  const dropFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-oc-drop', subscriptionTier: 'pro' }),
    streamThoughts: true,
    openTurn: () => {
      dropAttempts++;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeThoughtFrame({ thought: 'Thought before drop', complete: false }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const dropRes = await dropFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'drop' }] }),
  });
  assert.equal(dropRes.status, 200);
  const dropWire = await dropRes.text();
  assert.equal(dropAttempts, 1);
  assert.equal(dropWire.includes('"finish_reason":"stop"'), false);
  assert.equal(dropWire.includes('"incomplete":true'), true);
  assert.equal(dropWire.includes('INCOMPLETE_NATIVE_RESPONSE'), true);

  // 4. OpenCode V2 honors GEMINI_OPENCODE_STREAM_THOUGHTS=1 through the loopback bridge.
  const v2Plugin = createGeminiAppOpenCodeV2Plugin({
    env: { GEMINI_OPENCODE_STREAM_THOUGHTS: '1' },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeThoughtFrame({ thought: 'V2 thought', text: 'V2 answer', complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const mockV2 = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-v2-think',
      access: 'a-v2-think',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    },
  });
  const cleanupV2 = await v2Plugin.setup(mockV2.ctx);
  try {
    const providerEntry = mockV2.providers.get(PROVIDER_ID);
    const v2Res = await fetch(`${providerEntry.info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BRIDGE_TOKEN_HEADER]: providerEntry.info.headers[BRIDGE_TOKEN_HEADER],
      },
      body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'v2' }] }),
    });
    assert.equal(v2Res.status, 200);
    const v2Wire = await v2Res.text();
    assert.equal(v2Wire.includes('"reasoning_content":"V2 thought"'), true);
    assert.equal(v2Wire.includes('"content":"V2 answer"'), true);
  } finally {
    await cleanupV2();
  }
});

test('OpenCode V1 & V2 configurable request/bridge timeout: bounded 10s-600s, default 300s, and precedence (#49)', async () => {
  assert.equal(DEFAULT_OPENCODE_TIMEOUT_MS, 300_000);
  assert.equal(MIN_OPENCODE_TIMEOUT_MS, 10_000);
  assert.equal(MAX_OPENCODE_TIMEOUT_MS, 600_000);
  assert.equal(resolveOpenCodeTimeoutMs({}), 300_000);
  assert.equal(resolveOpenCodeTimeoutMs({ [OPENCODE_TIMEOUT_MS_ENV]: '600000' }), 600_000);
  assert.equal(resolveOpenCodeTimeoutMs({ [OPENCODE_TIMEOUT_MS_ENV]: ' 10000 ' }), 10_000);
  assert.equal(parseOpenCodeTimeoutMs(450_000), 450_000);
  for (const bad of [undefined, null, '', ' ', '0', '-1', '300', '9999', '600001', '1.5', 'abc', 9_999, 600_001, 1.5, NaN, true, {}]) {
    assert.equal(parseOpenCodeTimeoutMs(bad), undefined, `invalid timeout ${String(bad)} must return undefined`);
  }
  assert.equal(resolveOpenCodeTimeoutMs({ [OPENCODE_TIMEOUT_MS_ENV]: '999999' }), 300_000);

  // V1 precedence: provider.options.timeoutMs > host plugin options.timeoutMs > GEMINI_OPENCODE_TIMEOUT_MS > 300_000
  const observedTimeouts = [];
  const makeV1 = (env = {}) => createGeminiAppOpenCodePlugin({
    env,
    fetchGoogleSubscription: async () => ({ payload: v(21, 3) }),
    openTurn: (_tok, opts) => {
      observedTimeouts.push(opts.timeoutMs);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('OK') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const getAuth = async () => ({ type: 'oauth', refresh: 'r-timeout', access: 'a-timeout', expires: Date.now() + 600_000 });
  const runTurn = async (loaded) => {
    const res = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
  };

  // Default 300_000
  const defHooks = await makeV1({})({});
  await runTurn(await defHooks.auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 300_000);

  // Env 480_000
  const envHooks = await makeV1({ [OPENCODE_TIMEOUT_MS_ENV]: '480000' })({});
  await runTurn(await envHooks.auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 480_000);

  // Invalid host option falls back to env 480_000 (not 300_000)
  const badHostHooks = await makeV1({ [OPENCODE_TIMEOUT_MS_ENV]: '480000' })({}, { timeoutMs: '999999' });
  await runTurn(await badHostHooks.auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 480_000);

  // Valid host option 540_000 overrides env 480_000
  const hostHooks = await makeV1({ [OPENCODE_TIMEOUT_MS_ENV]: '480000' })({}, { timeoutMs: 540_000 });
  await runTurn(await hostHooks.auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 540_000);

  // provider.options.timeoutMs 600_000 overrides host option 540_000; invalid provider option keeps host 540_000
  await runTurn(await hostHooks.auth.loader(getAuth, { options: { timeoutMs: 600_000 } }));
  assert.equal(observedTimeouts.at(-1), 600_000);
  await runTurn(await hostHooks.auth.loader(getAuth, { options: { timeoutMs: 500 } }));
  assert.equal(observedTimeouts.at(-1), 540_000);

  // V2 propagates GEMINI_OPENCODE_TIMEOUT_MS to both provider.settings.timeout and openTurn timeoutMs.
  const v2Observed = [];
  const v2Plugin = createGeminiAppOpenCodeV2Plugin({
    env: { [OPENCODE_TIMEOUT_MS_ENV]: '600000' },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok, opts) => {
      v2Observed.push(opts.timeoutMs);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('V2 timeout ok') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const mockV2 = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-v2-timeout',
      access: 'a-v2-timeout',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    },
  });
  const cleanupV2 = await v2Plugin.setup(mockV2.ctx);
  try {
    const providerEntry = mockV2.providers.get(PROVIDER_ID);
    assert.equal(providerEntry.info.settings.timeout, 600_000);
    const v2Res = await fetch(`${providerEntry.info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BRIDGE_TOKEN_HEADER]: providerEntry.info.headers[BRIDGE_TOKEN_HEADER],
      },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'v2 timeout' }] }),
    });
    assert.equal(v2Res.status, 200);
    assert.equal(v2Observed.at(-1), 600_000);
  } finally {
    await cleanupV2();
  }

  // P3-1: Invalid injected deps.timeoutMs falls back to GEMINI_OPENCODE_TIMEOUT_MS (both V1 and V2).
  const v1InvalidDep = createGeminiAppOpenCodePlugin({
    env: { [OPENCODE_TIMEOUT_MS_ENV]: '480000' },
    timeoutMs: 600_001,
    fetchGoogleSubscription: async () => ({ payload: v(21, 3) }),
    openTurn: (_tok, opts) => {
      observedTimeouts.push(opts.timeoutMs);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('OK') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  await runTurn(await (await v1InvalidDep({})).auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 480_000);

  const v2InvalidDep = createGeminiAppOpenCodeV2Plugin({
    env: { [OPENCODE_TIMEOUT_MS_ENV]: '480000' },
    timeoutMs: 600_001,
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok, opts) => {
      v2Observed.push(opts.timeoutMs);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('OK') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const mockV2Bad = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-v2-bad-dep',
      access: 'a-v2-bad-dep',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    },
  });
  const cleanupV2Bad = await v2InvalidDep.setup(mockV2Bad.ctx);
  try {
    assert.equal(mockV2Bad.providers.get(PROVIDER_ID).info.settings.timeout, 480_000);
  } finally {
    await cleanupV2Bad();
  }

  // P2-2: Non-streaming JSON enforces a request-wide deadline across slow credential resolution / retries.
  const slowJsonFetch = createOpenCodeFetch({
    timeoutMs: 45,
    resolveAccessToken: async ({ signal }) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 250);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
      return { accessToken: 'tok-never', subscriptionTier: 'pro' };
    },
    openTurn: () => { throw new Error('must not dispatch after deadline'); },
  });
  const slowJsonRes = await slowJsonFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'slow json' }] }),
  });
  assert.equal(slowJsonRes.status, 504);
  assert.equal((await slowJsonRes.json()).error.code, 'NATIVE_TURN_TIMEOUT');
});

test('OpenCode ignores conflicting or unknown thinking inputs for thinking-control-free models (Helium Low / Auto)', async () => {
  // Helium Low (fixed level 1) must ignore, not reject, effort hints that a thinking-capable model rejects.
  const heliumLowLevels = [];
  const lowFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-low', subscriptionTier: 'pro' }),
    openTurn: (_tok, opts) => {
      heliumLowLevels.push(opts.thinkingLevel);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('low ok', { mode: 1, thinking: opts.thinkingLevel, attribution: 'Used Helium High model' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const lowRes = await lowFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'turbo' },
    body: JSON.stringify({
      model: 'gemini-helium-low',
      reasoning_effort: 'high',
      reasoningEffort: 'low',
      thinking_level: 3,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(lowRes.status, 200);
  assert.deepEqual(heliumLowLevels, [1]);

  // Free-tier requests resolve to gemini-auto, which also ignores caller thinking controls.
  const autoLevels = [];
  const freeFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-free', subscriptionTier: 'free' }),
    openTurn: (_tok, opts) => {
      autoLevels.push(opts.thinkingLevel);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('auto ok', { mode: 4, thinking: 0, attribution: 'Used auto model selection' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const autoRes = await freeFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'turbo' },
    body: JSON.stringify({
      model: 'gemini-neon',
      reasoning_effort: 'high',
      reasoningEffort: 'low',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(autoRes.status, 200);
  assert.deepEqual(autoLevels, [null]);
});

test('OpenCode fetch surfaces History-ON guidance on MODEL_DOWNGRADE_REJECTED', async () => {
  const ocFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-off',
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame('downgraded to auto', { mode: 6, thinking: 0, attribution: 'Used auto model selection' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const res = await ocFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-helium',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  const body = await res.json();
  assert.equal(body?.error?.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.match(body?.error?.message || '', /myactivity\.google\.com\/product\/gemini/);
  assert.match(body?.error?.message || '', /gemini-app\/gemini-auto/);
});

test('OpenCode JSON and SSE usage stay identical on prefix-cache bypass (gemini-auto)', async () => {
  const makeAutoFetch = () => createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-auto-parity',
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame('Parity ok', { mode: 4, thinking: 0, attribution: 'Used auto model selection' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const messages = [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Hello auto parity test' },
  ];
  const jsonRes = await makeAutoFetch()(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-auto', stream: false, messages }),
  });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();

  const sseRes = await makeAutoFetch()(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-auto', stream: true, stream_options: { include_usage: true }, messages }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  const usageChunk = sseText
    .split('\n\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice(6)))
    .find((chunk) => chunk.usage && typeof chunk.usage.prompt_tokens === 'number');
  assert.ok(usageChunk, 'SSE stream must emit a final usage chunk');
  assert.equal(usageChunk.usage.prompt_tokens, jsonBody.usage.prompt_tokens, 'SSE bypass prompt_tokens must match JSON bypass prompt_tokens');
  assert.equal(usageChunk.usage.prompt_tokens_details?.cached_tokens ?? 0, 0);
});
