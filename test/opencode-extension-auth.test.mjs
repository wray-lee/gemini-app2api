import test from 'node:test';
import assert from 'node:assert/strict';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.mjs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.js';
import { OPENCODE_MODELS } from '../extensions/opencode/models.js';
import {
  VIRTUAL_BASE_URL,
  installIsolatedOpenCodeHome,
  loadV1PluginFetch,
  makeOAuthCred,
  makeOkTurn,
  makeSyntheticOAuthFetch,
  makeTurnFromFrames,
  postChat,
  usagePayload,
} from './helpers/opencode-extension-helpers.mjs';

installIsolatedOpenCodeHome();

test('OpenCode auth methods perform real loopback OAuth + scoped exchange for both auto and code flows', async () => {
  const { fetchImpl: syntheticFetch } = makeSyntheticOAuthFetch();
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
  const autoCbPromise = autoFlow.callback();
  const cbRes = await fetch(`${autoUrl.searchParams.get('redirect_uri')}?code=auto-code-1&state=${autoUrl.searchParams.get('state')}`);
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
  const codeResult = await codeFlow.callback(
    `${codeUrl.searchParams.get('redirect_uri')}?code=remote-code-2&state=${codeUrl.searchParams.get('state')}`,
  );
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

test('OpenCode V1 shows the History privacy notice once on first use via host toast and stays silent without toast hook', async () => {
  const toasts = [];
  let lookupCalls = 0;
  const plugin = createGeminiAppOpenCodePlugin({
    client: { tui: { showToast: (arg) => { toasts.push(arg); return Promise.resolve(); } } },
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
    identifyGoogleAccount: async () => { lookupCalls++; return { email: 'dev@example.invalid' }; },
  });
  const hooks = await plugin({});

  const legacyAuth = makeOAuthCred({ refresh: 'oc-legacy-refresh', access: 'oc-legacy-access', expires: Date.now() + 3_600_000 });
  const providerConfig = await hooks.auth.loader(async () => legacyAuth, {});
  assert.equal(typeof providerConfig.fetch, 'function');
  assert.equal(toasts.length, 1, 'first use after upgrade shows the notice exactly once');
  assert.equal(toasts[0].body.variant, 'warning');
  assert.match(toasts[0].body.message, /Gemini History/);
  assert.match(toasts[0].body.message, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  assert.match(toasts[0].body.message, /dedicated Google account/i);
  assert.match(toasts[0].body.message, /force Auto model selection/);
  assert.equal(lookupCalls, 0, 'privacy notice must not trigger any account lookup');

  await hooks.auth.loader(async () => legacyAuth, {});
  await hooks.auth.loader(async () => ({ ...legacyAuth, access: 'oc-legacy-access-2' }), {});
  assert.equal(toasts.length, 1);

  const loginFlow = await hooks.auth.methods[0].authorize();
  assert.match(loginFlow.instructions, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  const loginRes = await loginFlow.callback();
  assert.equal(loginRes.type, 'success');
  const lookupsAfterLogin = lookupCalls;
  await hooks.auth.loader(async () => makeOAuthCred({ refresh: loginRes.refresh, access: loginRes.access, expires: Date.now() + 3_600_000 }), {});
  assert.equal(toasts.length, 1, 'post-sign-in first use must not repeat the notice');
  assert.equal(lookupCalls, lookupsAfterLogin, 'privacy notice adds no lookup after sign-in');

  // No toast hook -> no-op without stdout/stderr writes
  const silentHooks = await createGeminiAppOpenCodePlugin({ env: { GEMINI_OPENCODE_ACCEPT_TERMS: '1' } })({});
  const silentCfg = await silentHooks.auth.loader(async () => makeOAuthCred({ refresh: 'oc-silent-refresh', access: 'oc-silent-access' }), {});
  assert.equal(typeof silentCfg.fetch, 'function');
});

test('OpenCode auth handles account switch, logout, tier probe race, retry epoch pinning, and post-persist logout guard', async () => {
  let currentAuth = makeOAuthCred({ refresh: 'acct-A-refresh', access: 'acct-A-access' });
  const persisted = [];
  const seenTokens = [];
  const { loaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async (_cfg, refreshTok) => {
        if (refreshTok === 'acct-A-refresh') {
          currentAuth = makeOAuthCred({ refresh: 'acct-B-refresh', access: 'acct-B-access', expires: Date.now() + 120_000 });
        }
        return { accessToken: `refreshed-${refreshTok}`, expiresInSeconds: 3600 };
      },
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (accessToken) => {
        seenTokens.push(accessToken);
        return makeOkTurn(`ok:${accessToken}`);
      },
    },
    () => currentAuth,
    { input: { client: { auth: { set: async (p) => persisted.push(p) } } } },
  );

  // 1. Account switch to acct-B with earlier expiry immediately uses acct-B
  currentAuth = makeOAuthCred({ refresh: 'acct-B-refresh', access: 'acct-B-access', expires: Date.now() + 120_000 });
  const bRes = await postChat(loaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi B' }] });
  assert.equal(bRes.status, 200);
  assert.equal((await bRes.json()).choices[0].message.content, 'ok:acct-B-access');
  assert.equal(seenTokens.at(-1), 'acct-B-access');

  // 2. Mid-refresh account switch refuses stale writeback and returns 401
  currentAuth = makeOAuthCred({ refresh: 'acct-A-refresh', access: 'stale', expires: 1 });
  const switchRes = await postChat(loaded.fetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(switchRes.status, 401);
  assert.equal((await switchRes.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(persisted.length, 0);

  // 3. Logout returns HTTP 401 JSON even on stream: true
  currentAuth = null;
  const logoutRes = await postChat(loaded.fetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(logoutRes.status, 401);
  assert.equal((await logoutRes.json()).error.code, 'OAUTH_LOGGED_OUT');

  // 4. Account switch DURING detectSubscriptionTier() rejects without writeback
  let switchDuringTierAuth = makeOAuthCred({ refresh: 'tier-A', access: 'stale', expires: 1 });
  const tierPersisted = [];
  const { loaded: tierLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => ({ accessToken: 'tier-A-fresh', expiresInSeconds: 3600 }),
      fetchGoogleUsageInfo: async () => {
        switchDuringTierAuth = makeOAuthCred({ refresh: 'tier-B', access: 'tier-B-tok' });
        return { payload: Buffer.alloc(0) };
      },
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => { throw new Error('must not open turn after account switch during tier probe'); },
    },
    () => switchDuringTierAuth,
    { input: { client: { auth: { set: async (p) => tierPersisted.push(p) } } } },
  );
  const tierRaceRes = await postChat(tierLoaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(tierRaceRes.status, 401);
  assert.equal((await tierRaceRes.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(tierPersisted.length, 0);

  // 5. Retry after NATIVE_PERMISSION_OR_AUTH pins original account epoch
  let retryAuth = makeOAuthCred({ refresh: 'retry-A', access: 'retry-A-tok' });
  const retrySeenTokens = [];
  const { loaded: retryLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async (_cfg, r) => ({ accessToken: `refreshed-${r}`, expiresInSeconds: 3600 }),
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (tok) => {
        retrySeenTokens.push(tok);
        retryAuth = makeOAuthCred({ refresh: 'retry-B', access: 'retry-B-tok' });
        return makeTurnFromFrames([], { httpStatus: 401, grpcStatus: 16 });
      },
    },
    () => retryAuth,
  );
  const retryRes = await postChat(retryLoaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'A secret' }] });
  assert.equal(retryRes.status, 401);
  assert.equal((await retryRes.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.deepEqual(retrySeenTokens, ['retry-A-tok']);

  // 6. Logout DURING client.auth.set() rejects loader() BEFORE openTurn()
  let toctouAuth = makeOAuthCred({ refresh: 'r-toctou-1', access: 'expired', expires: 1 });
  let openTurnCalled = false;
  const { loaded: toctouLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => ({ accessToken: 'a-toctou-fresh', refreshToken: 'r-toctou-2', expiresInSeconds: 3600 }),
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => { openTurnCalled = true; throw new Error('must not dispatch openTurn after logout during auth.set'); },
    },
    () => toctouAuth,
    { input: { client: { auth: { set: async () => { await new Promise((r) => setTimeout(r, 15)); toctouAuth = null; } } } } },
  );
  const toctouRes = await postChat(toctouLoaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'no dispatch' }] });
  assert.equal(toctouRes.status, 401);
  assert.equal((await toctouRes.json()).error.code, 'OAUTH_LOGGED_OUT');
  assert.equal(openTurnCalled, false);
});

test('OpenCode auth.usage(): returns sorted windows, shares single-flight refresh, prevents cross-account writeback, and retries only 401/gRPC-16', async () => {
  const quotaBytes = usagePayload([
    { label: 'Weekly limit', percent: 0.42, resetsAtSeconds: 1_800_000_000 },
    { label: 'Current usage', percent: 0.125, resetsAtSeconds: 1_799_000_000 },
  ]);

  // 1. Happy path: deterministic sort, plan label, user email, displayTierState sync
  const basicHooks = await createGeminiAppOpenCodePlugin({
    fetchGoogleQuota: async () => ({ payload: quotaBytes }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  })({});
  const usageOk = await basicHooks.auth.usage(async () => makeOAuthCred({ refresh: 'r-ok', access: 'a-ok', accountId: 'user@example.com' }));
  assert.equal(usageOk.plan, 'AI Ultra');
  assert.equal(usageOk.user, 'user@example.com');
  assert.equal(usageOk.signIn, 'kept');
  assert.deepEqual(usageOk.windows, [
    { name: 'Current usage', used: 12.5, resetsAt: new Date(1_799_000_000 * 1000).toISOString() },
    { name: 'Weekly limit', used: 42, resetsAt: new Date(1_800_000_000 * 1000).toISOString() },
  ]);
  assert.ok((await basicHooks.provider.models({ models: OPENCODE_MODELS }))['gemini-neon']);

  // 2. Concurrent loader() + usage() share a single refreshNativeCredential call
  let sfRefreshCalls = 0;
  let releaseSfRefresh;
  let markSfStarted;
  const sfStarted = new Promise((resolve) => { markSfStarted = resolve; });
  let sfAuth = makeOAuthCred({ refresh: 'r-sf-1', access: 'expired', expires: 1, accountId: 'sf@example.com' });
  const sfPersisted = [];
  const { hooks: sfHooks, loaded: sfLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => {
        sfRefreshCalls++;
        markSfStarted();
        return await new Promise((resolve) => {
          releaseSfRefresh = () => resolve({ accessToken: 'a-sf-fresh', refreshToken: 'r-sf-2', expiresInSeconds: 3600 });
        });
      },
      fetchGoogleQuota: async (tok) => { assert.equal(tok, 'a-sf-fresh'); return { payload: quotaBytes }; },
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (tok) => { assert.equal(tok, 'a-sf-fresh'); return makeOkTurn('sf ok'); },
    },
    () => sfAuth,
    { input: { client: { auth: { set: async (p) => { sfPersisted.push(p); sfAuth = { ...p.body }; } } } } },
  );
  const pChat = postChat(sfLoaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] });
  const pUsage = sfHooks.auth.usage(async () => sfAuth);
  await sfStarted;
  releaseSfRefresh();
  const [chatRes, sfUsageRes] = await Promise.all([pChat, pUsage]);
  assert.equal(chatRes.status, 200);
  assert.equal(sfUsageRes.signIn, 'renewed');
  assert.equal(sfUsageRes.plan, 'AI Pro');
  assert.equal(sfRefreshCalls, 1);
  assert.equal(sfPersisted.length, 1);

  // 3. Account switch during usage() refresh & during fetchGoogleQuota
  let switchedAuth = makeOAuthCred({ refresh: 'r-acct-A', access: 'stale-A', expires: 1 });
  const switchPersisted = [];
  const switchHooks = await createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => {
      switchedAuth = makeOAuthCred({ refresh: 'r-acct-B', access: 'fresh-B' });
      return { accessToken: 'fresh-A', refreshToken: 'r-acct-A2', expiresInSeconds: 3600 };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })({ client: { auth: { set: async (p) => switchPersisted.push(p) } } });
  assert.equal((await switchHooks.auth.usage(async () => switchedAuth)).error, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(switchPersisted.length, 0);

  let midQuotaAuth = makeOAuthCred({ refresh: 'r-mid-A', access: 'tok-mid-A' });
  const midQuotaHooks = await createGeminiAppOpenCodePlugin({
    fetchGoogleQuota: async () => { midQuotaAuth = makeOAuthCred({ refresh: 'r-mid-B', access: 'tok-mid-B' }); return { payload: quotaBytes }; },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })({});
  assert.equal((await midQuotaHooks.auth.usage(async () => midQuotaAuth)).error, 'OAUTH_ACCOUNT_CHANGED');

  // 4. QUOTA_AUTH_REJECTED: retries ONCE on HTTP 401 and gRPC 16, NEVER retries on HTTP 403 or gRPC 7
  for (const [label, quotaEvidence, status, shouldRetry] of [
    ['HTTP 401', { httpStatus: 401, grpcStatus: null }, 401, true],
    ['gRPC 16', { httpStatus: 200, grpcStatus: 16 }, 403, true],
    ['HTTP 403', { httpStatus: 403, grpcStatus: null }, 403, false],
    ['gRPC 7', { httpStatus: 200, grpcStatus: 7 }, 403, false],
  ]) {
    let refreshes = 0;
    let quotaCalls = 0;
    let tierAborted = false;
    const retryHooks = await createGeminiAppOpenCodePlugin({
      refreshNativeCredential: async () => { refreshes++; return { accessToken: 'a-retried', expiresInSeconds: 3600 }; },
      fetchGoogleQuota: async (tok) => {
        quotaCalls++;
        if (tok === 'a-stale') {
          throw Object.assign(new Error('QUOTA_AUTH_REJECTED'), { code: 'QUOTA_AUTH_REJECTED', status, quotaEvidence });
        }
        return { payload: quotaBytes };
      },
      fetchGoogleSubscription: async (_tok, opts) => {
        if (!shouldRetry) {
          return await new Promise((resolve) => {
            opts?.signal?.addEventListener('abort', () => { tierAborted = true; resolve({ payload: Buffer.alloc(0) }); }, { once: true });
          });
        }
        return { payload: Buffer.alloc(0) };
      },
      decodeSubscription: () => ({ tier: 'pro' }),
    })({});
    const out = await retryHooks.auth.usage(async () => makeOAuthCred({ refresh: 'r-retry', access: 'a-stale' }));
    if (shouldRetry) {
      assert.equal(refreshes, 1, `${label} should refresh once`);
      assert.equal(quotaCalls, 2, `${label} should retry quota once`);
      assert.equal(out.signIn, 'renewed');
      assert.equal(out.windows.length, 2);
    } else {
      assert.equal(refreshes, 0, `${label} must not refresh`);
      assert.equal(quotaCalls, 1, `${label} must not retry quota`);
      assert.equal(tierAborted, true, `${label} should abort parallel subscription fetch`);
      assert.equal(out.error, 'QUOTA_AUTH_REJECTED');
    }
  }

  // 5. Distinct error codes
  const errHooks = await createGeminiAppOpenCodePlugin({ refreshNativeCredential: async () => { throw new Error('network down'); } })({});
  assert.deepEqual(await errHooks.auth.usage(async () => { throw new Error('store read failed'); }), { error: 'AUTH_STORE_UNAVAILABLE', signIn: 'kept' });
  assert.deepEqual(await errHooks.auth.usage(async () => ({ type: 'oauth', refresh: 'r-no-access' })), { error: 'OAUTH_REFRESH_FAILED', signIn: 'kept' });
  assert.deepEqual(await errHooks.auth.usage(async () => null), { error: 'not signed in', signIn: 'kept' });
});

test('OpenCode usage/store regressions: decoupled shared refresh cancellation, store fail-closed, and displayTierState reset on logout', async () => {
  const quotaBytes = usagePayload([{ label: 'Current usage', percent: 0.1, resetsAtSeconds: 1_799_000_000 }]);

  // 1. Cancelling usage() that started shared refresh must NOT abort concurrent chat request
  let releaseCancelRefresh;
  let markCancelStarted;
  const cancelStarted = new Promise((resolve) => { markCancelStarted = resolve; });
  let cancelAuth = makeOAuthCred({ refresh: 'r-cancel-1', access: 'expired', expires: 1 });
  const { hooks: cancelHooks, loaded: cancelLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => {
        markCancelStarted();
        return await new Promise((resolve) => {
          releaseCancelRefresh = () => resolve({ accessToken: 'a-cancel-fresh', refreshToken: 'r-cancel-2', expiresInSeconds: 3600 });
        });
      },
      fetchGoogleQuota: async () => ({ payload: quotaBytes }),
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (tok) => { assert.equal(tok, 'a-cancel-fresh'); return makeOkTurn('chat survived usage cancel'); },
    },
    () => cancelAuth,
    { input: { client: { auth: { set: async (p) => { cancelAuth = { ...p.body }; } } } } },
  );
  const usageAbort = new AbortController();
  const pCanceledUsage = cancelHooks.auth.usage(async () => cancelAuth, undefined, { signal: usageAbort.signal });
  await cancelStarted;
  const pSurvivingChat = postChat(cancelLoaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'survive' }] });
  usageAbort.abort(new Error('panel closed'));
  assert.equal((await pCanceledUsage).error, 'QUOTA_CANCELLED');
  releaseCancelRefresh();
  const survivingChatRes = await pSurvivingChat;
  assert.equal(survivingChatRes.status, 200);
  assert.equal((await survivingChatRes.json()).choices[0].message.content, 'chat survived usage cancel');

  // 2. Auth-store error during refresh verification fails closed
  let storeReadCount = 0;
  let quotaSentOnStoreErr = false;
  const storeErrHooks = await createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async () => ({ accessToken: 'fresh', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    fetchGoogleQuota: async () => { quotaSentOnStoreErr = true; return { payload: quotaBytes }; },
  })({});
  const storeErrRes = await storeErrHooks.auth.usage(async () => {
    storeReadCount++;
    if (storeReadCount === 1) return makeOAuthCred({ refresh: 'r-store', access: 'stale-tok', expires: 1 });
    throw new Error('keychain locked');
  });
  assert.equal(storeErrRes.error, 'AUTH_STORE_UNAVAILABLE');
  assert.equal(quotaSentOnStoreErr, false);

  // 3. Free-tier displayTierState clears on logout so provider.models() does not stay pinned to Free
  let tierLogoutAuth = makeOAuthCred({ refresh: 'r-free', access: 'a-free' });
  const tierClearHooks = await createGeminiAppOpenCodePlugin({
    fetchGoogleQuota: async () => ({ payload: quotaBytes }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'free' }),
  })({});
  assert.equal((await tierClearHooks.auth.usage(async () => tierLogoutAuth)).plan, 'Free');
  assert.deepEqual(Object.keys(await tierClearHooks.provider.models({ models: OPENCODE_MODELS })), ['gemini-auto']);
  tierLogoutAuth = null;
  assert.equal((await tierClearHooks.auth.usage(async () => tierLogoutAuth)).error, 'not signed in');
  assert.ok((await tierClearHooks.provider.models({ models: OPENCODE_MODELS }))['gemini-neon'], 'displayTierState must reset after logout');
});
