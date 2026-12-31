import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createGeminiAppOpenCodeV2Plugin,
  OPENCODE_V2_PLUGIN_ID,
} from '../extensions/opencode/v2.js';
import { buildOpenCodeV2Models } from '../extensions/opencode/models.js';
import {
  BRIDGE_TOKEN_HEADER,
  MODEL_IDS_FOR_PLUS,
  MODEL_SPECS,
  OPENCODE_V2_OAUTH_METHOD_ID,
  PROVIDER_ID,
  createMockOpenCodeV2Context,
  installIsolatedOpenCodeHome,
  makeOkTurn,
  makeV2OAuthCred,
  setupV2TestBridge,
} from './helpers/opencode-extension-helpers.mjs';

installIsolatedOpenCodeHome();

test('OpenCode V2 plugin registers integration, structuredClone-safe provider, and proxies streaming + non-streaming via authenticated loopback bridge', async () => {
  const v2Models = buildOpenCodeV2Models();
  assert.deepEqual(v2Models.map((m) => m.id), Object.keys(MODEL_SPECS));

  const seenTokens = [];
  let v2TermsCalls = 0;
  const { plugin, mock, cleanup, providerEntry, baseUrl, bridgeToken, callBridge } = await setupV2TestBridge({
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
      return makeOkTurn('Hello from OpenCode V2!');
    },
  });

  assert.equal(plugin.id, OPENCODE_V2_PLUGIN_ID);
  assert.equal(typeof plugin.setup, 'function');
  assert.equal(typeof cleanup, 'function');

  try {
    const methods = mock.oauthMethods.get(PROVIDER_ID);
    assert.equal(methods.length, 1);
    assert.equal(methods[0].method.id, OPENCODE_V2_OAUTH_METHOD_ID);
    assert.equal(methods[0].method.type, 'oauth');
    assert.match(methods[0].method.label, /accepts native Gemini Terms/i);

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

    assert.equal(providerEntry.info.package, '@opencode/ai/providers/openai-compatible');
    assert.equal(providerEntry.info.activation, 'auto');
    assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.ok(bridgeToken && bridgeToken.length >= 32);

    const unauth = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(unauth.status, 401);

    const notFound = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { [BRIDGE_TOKEN_HEADER]: bridgeToken },
    });
    assert.equal(notFound.status, 404);

    mock.setActiveCred(savedCred);
    const nonStreamRes = await callBridge({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(nonStreamRes.status, 200);
    assert.equal((await nonStreamRes.json()).choices[0].message.content, 'Hello from OpenCode V2!');

    const streamRes = await callBridge({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] });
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

test('OpenCode V2 plugin enforces tier model gating and reloads on credential.switched event', async () => {
  const { mock, cleanup } = await setupV2TestBridge(
    { fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }), decodeSubscription: () => ({ tier: 'pro' }) },
    { initialCred: makeV2OAuthCred({ refresh: 'r-free', access: 'a-free', metadata: { tier: 'free', tierRpc: 'GetUserStatus' } }) },
  );
  try {
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-auto']);

    for (const [tier, expectedModels] of [
      ['plus', MODEL_IDS_FOR_PLUS],
      ['pro', Object.keys(MODEL_SPECS)],
      ['ultra', Object.keys(MODEL_SPECS)],
    ]) {
      mock.setActiveCred(makeV2OAuthCred({ refresh: `r-${tier}`, access: `a-${tier}`, metadata: { tier, tierRpc: 'GetUserStatus' } }));
      mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(mock.getModelReloadCount() >= 1);
      assert.deepEqual(mock.evaluateEnabledModels(), expectedModels);
    }
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: first-time Free OAuth login reloads models and secondary method.refresh does not clobber active tier', async () => {
  let detectedTier = 'free';
  let freeTermsCalls = 0;
  const { mock, cleanup } = await setupV2TestBridge({
    env: { GEMINI_OPENCODE_ACCEPT_TERMS: '0' },
    refreshNativeCredential: async (_cfg, refreshToken) => ({ accessToken: `access-${refreshToken}`, refreshToken, expiresInSeconds: 3600 }),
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
        async completeCallbackUrl() { resolveDone({ refreshToken: 'r-free-login', expiresInSeconds: 3600 }); },
        close() {},
      };
    },
  });
  try {
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));
    const method = mock.oauthMethods.get(PROVIDER_ID)[0];
    assert.doesNotMatch(method.method.label, /accepts native Gemini Terms/i);
    const attempt = await method.authorize({});
    assert.match(attempt.instructions, /GEMINI_OPENCODE_ACCEPT_TERMS=0/);
    await attempt.submit('http://127.0.0.1:43210/callback?code=ok&state=free1');
    const savedFree = await attempt.callback;
    assert.equal(freeTermsCalls, 0);
    assert.equal(savedFree.metadata?.tier, 'free');

    mock.setActiveCred(savedFree);
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(mock.getModelReloadCount() >= 1, 'first-time Free login must trigger model.reload()');
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-auto']);

    mock.setActiveCred(makeV2OAuthCred({ refresh: 'r-pro-active', access: 'a-pro-active', metadata: { tier: 'pro', tierRpc: 'GetUserStatus' } }));
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));

    detectedTier = 'free';
    const secondaryRefreshed = await method.refresh(makeV2OAuthCred({ refresh: 'r-secondary-free', access: 'old', expires: Date.now() - 1000, metadata: undefined }));
    assert.equal(secondaryRefreshed.metadata?.tier, 'free');
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS), 'refreshing secondary Free account must not clobber active Pro tier');
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: active()/resolve() race rejects stale Account A lookup instead of sending old token after switch to B', async () => {
  const credsByConn = new Map([
    ['conn-a', makeV2OAuthCred({ refresh: 'r-a', access: 'token-A' })],
    ['conn-b', makeV2OAuthCred({ refresh: 'r-b', access: 'token-B' })],
  ]);
  let activeConnId = 'conn-b';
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
    openTurn: (token) => { dispatchedTokens.push(token); return makeOkTurn(`ok:${token}`); },
  });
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

    activeConnId = 'conn-b';
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 20));

    releaseResolveA();
    const resA = await reqA;
    assert.equal(resA.status, 401);
    assert.equal((await resA.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
    assert.deepEqual(dispatchedTokens, []);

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

  const { cleanup, baseUrl, bridgeToken, callBridge } = await setupV2TestBridge(
    {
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
          yield* makeOkTurn('alive').events;
        })(),
      }),
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-ka', access: 'a-ka' }) },
  );
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const parsedUrl = new URL(baseUrl);
    const sendRaw = (bodyStr, { chunked = false } = {}) =>
      new Promise((resolve, reject) => {
        const headers = {
          'content-type': 'application/json',
          [BRIDGE_TOKEN_HEADER]: bridgeToken,
          ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(bodyStr) }),
        };
        const req = http.request({ hostname: parsedUrl.hostname, port: parsedUrl.port, path: '/v1/chat/completions', method: 'POST', headers, agent }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(bodyStr);
      });

    const huge = JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'x'.repeat(4096) }] });
    const r413 = await sendRaw(huge, { chunked: true });
    assert.equal(r413.status, 413);
    assert.equal(r413.connection, 'close');

    const ok = await sendRaw(JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(ok.status, 200);
    assert.match(ok.body, /alive/);

    stallFirstTurn = true;
    const inflightReq = callBridge({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hang' }] }).catch(() => null);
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

test('OpenCode V2: shared tier probe/refresh decouples caller abort, does not permanently cache unknown, closes login on cleanup, and re-probes legacy tier', async () => {
  let usageProbeCalls = 0;
  let releaseFirstProbe = null;
  let firstProbeStarted = null;
  const firstProbeStartedPromise = new Promise((r) => { firstProbeStarted = r; });
  let loginSessionClosed = false;
  let submittedErrorUrl = null;

  const { mock, cleanup, callBridge } = await setupV2TestBridge(
    {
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
          async completeCallbackUrl(u) { submittedErrorUrl = u; close('LOGIN_DECLINED'); },
        };
      },
      openTurn: () => makeOkTurn('ok'),
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-probe', access: 'a-probe', metadata: undefined }) },
  );
  try {
    const ac1 = new AbortController();
    const p1 = fetch(`${mock.providers.get(PROVIDER_ID).info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: mock.providers.get(PROVIDER_ID).info.headers[BRIDGE_TOKEN_HEADER] },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r1' }] }),
      signal: ac1.signal,
    }).catch((e) => e);
    await firstProbeStartedPromise;

    const p2 = callBridge({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r2' }] });
    ac1.abort();
    releaseFirstProbe();
    assert.equal((await p2).status, 200);
    await p1;

    assert.equal((await callBridge({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r3' }] })).status, 200);
    assert.equal(usageProbeCalls, 2, 'transient unknown tier must not be permanently cached');

    const method = mock.oauthMethods.get(PROVIDER_ID)[0];
    const errAttempt = await method.authorize({});
    await errAttempt.submit('http://127.0.0.1:43210/callback?error=access_denied&state=canceltest');
    assert.match(submittedErrorUrl, /error=access_denied/);

    loginSessionClosed = false;
    await method.authorize({});
    await cleanup();
    assert.equal(loginSessionClosed, true, 'cleanup() must close active OAuth loopback login sessions');
  } finally {
    await cleanup();
  }

  // Legacy metadata.tier without tierRpc triggers GetUserStatus re-probe and corrects stale pro to free
  let subProbeCalls = 0;
  let seenSmart = null;
  const legacyBridge = await setupV2TestBridge(
    {
      fetchGoogleSubscription: async () => { subProbeCalls++; return { payload: Buffer.alloc(0) }; },
      decodeSubscription: () => ({ tier: 'free' }),
      openTurn: (_tok, opts) => { seenSmart = Boolean(opts.smartModelSelection); return makeOkTurn('ok-free'); },
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-legacy-pro', access: 'a-legacy-pro', metadata: { tier: 'pro' } }) },
  );
  try {
    const res = await legacyBridge.callBridge({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(subProbeCalls, 1, 'legacy metadata without tierRpc must trigger fresh GetUserStatus probe');
    assert.equal(seenSmart, true, 're-probed free account must route to gemini-auto');
    assert.deepEqual(legacyBridge.mock.evaluateEnabledModels(), ['gemini-auto']);
  } finally {
    await legacyBridge.cleanup();
  }
});

test('OpenCode V2: cancelling login during scoped token exchange aborts before submitting Terms acceptance', async () => {
  let resolveRefresh;
  let termsCalls = 0;
  let observedRefreshSignal = null;
  const { mock, cleanup } = await setupV2TestBridge({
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

test('OpenCode V2: honors opt-in ssePrefixBufferBytes via deps and GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES', async () => {
  const preamble = 'Q'.repeat(3000) + '\n';
  const badReply = preamble + '```tool_call\n{"name":"ping","arguments":{"x":}\n```';
  const goodReply = 'V2 recovered\n```tool_call\n{"name":"ping","arguments":{"x":"1"}}\n```';
  let attempts = 0;
  const { callBridge, cleanup } = await setupV2TestBridge(
    {
      ssePrefixBufferBytes: 8192,
      autoDeleteConversations: false,
      prefixCache: false,
      openTurn: () => makeOkTurn(++attempts === 1 ? badReply : goodReply, { mode: 6, thinking: 0, attribution: 'Used auto model selection' }),
    },
    { initialCred: makeV2OAuthCred() },
  );
  try {
    const res = await callBridge({
      model: 'gemini-auto',
      stream: true,
      tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } } }],
      messages: [{ role: 'user', content: 'ping' }],
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(attempts, 2);
    assert.ok(text.includes('V2 recovered'));
  } finally {
    await cleanup();
  }
});
