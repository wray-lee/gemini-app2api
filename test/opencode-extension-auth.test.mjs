import test from 'node:test';
import assert from 'node:assert/strict';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.mjs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/plugin.js';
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
import { LONG_SYSTEM_BRIEF, okTurn } from './helpers/plugin-prefix-cache-helpers.mjs';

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

test('OpenCode Magpie multi-account: provider.models(provider, { auth }) isolates tiers across Pro/Free accounts with cold-start probe', async () => {
  const quotaBytes = usagePayload([{ label: 'Current usage', percent: 0.1, resetsAtSeconds: 1_799_000_000 }]);
  let probeCalls = 0;
  const hooks = await createGeminiAppOpenCodePlugin({
    fetchGoogleQuota: async () => ({ payload: quotaBytes }),
    fetchGoogleSubscription: async (token) => {
      probeCalls++;
      return { payload: Buffer.from(token === 'a-free' ? 'free' : 'pro') };
    },
    decodeSubscription: (buf) => ({ tier: buf.toString('utf8') }),
  })({});

  const proAuth = makeOAuthCred({ refresh: 'r-magpie-pro', access: 'a-pro' });
  const freeAuth = makeOAuthCred({ refresh: 'r-magpie-free', access: 'a-free' });

  // 1. Cold-start concurrent models() probes resolve per-account tiers without prior usage()/chat calls
  const [proCold, freeCold] = await Promise.all([
    hooks.provider.models({ models: OPENCODE_MODELS }, { auth: proAuth }),
    hooks.provider.models({ models: OPENCODE_MODELS }, { auth: freeAuth }),
  ]);
  assert.deepEqual(Object.keys(proCold), ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  assert.deepEqual(Object.keys(freeCold), ['gemini-auto']);
  assert.equal(probeCalls, 2);

  // 2. Subsequent usage() on Free MUST NOT contaminate Pro's model list, and vice versa
  assert.equal((await hooks.auth.usage(async () => freeAuth)).plan, 'Free');
  assert.deepEqual(Object.keys(await hooks.provider.models({ models: OPENCODE_MODELS }, { auth: proAuth })), [
    'gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto',
  ]);
  assert.equal((await hooks.auth.usage(async () => proAuth)).plan, 'AI Pro');
  assert.deepEqual(Object.keys(await hooks.provider.models({ models: OPENCODE_MODELS }, { auth: freeAuth })), ['gemini-auto']);

  // 3. Explicit signed-out context ({ auth: null }) never borrows another account's tier
  const signedOutModels = await hooks.provider.models({ models: OPENCODE_MODELS }, { auth: null });
  assert.equal(Object.keys(signedOutModels).length, 4);
});

test('OpenCode runtime ownership (P1): switching accounts on a shared runtime isolates continuationCache and autoCleanup across loaders', async () => {
  const seen = [];
  const deleted = [];
  let seq = 0;
  let auth1 = makeOAuthCred({ refresh: 'r-shared-A', access: 'a-shared-A' });
  let auth2 = makeOAuthCred({ refresh: 'r-shared-A', access: 'a-shared-A' });

  const hooks = await createGeminiAppOpenCodePlugin({
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    autoDeleteConversations: true,
    deleteConversation: async (tok, convId) => { deleted.push({ tok, convId }); return { ok: true }; },
    openTurn: (tok, opts) => {
      seq++;
      seen.push({ tok, continuation: opts.continuation, clientInstanceId: opts.clientInstanceId });
      return okTurn(`Reply ${seq}`, { convId: `c_rt_${seq}`, token: `tok_${seq}` });
    },
  })({});

  // Both loaders start on Account A (sharing initial runtime), then loader 2 switches to Account B
  const loader1 = await hooks.auth.loader(async () => auth1, {});
  const loader2 = await hooks.auth.loader(async () => auth2, {});
  auth2 = makeOAuthCred({ refresh: 'r-shared-B', access: 'a-shared-B' });

  const hist = [{ role: 'system', content: LONG_SYSTEM_BRIEF }, { role: 'user', content: 'Hello from B' }];
  const rB = await postChat(loader2.fetch, { model: 'gemini-neon', stream: false, messages: hist });
  assert.equal(rB.status, 200);
  assert.equal(rB.headers.get('x-gemini-prefix-cache'), 'seed');

  // Loader 1 (still on Account A) sends matching follow-up prefix -> MUST miss, never hit Account B's handle
  hist.push({ role: 'assistant', content: 'Reply 1' }, { role: 'user', content: 'Follow-up from A' });
  const rA = await postChat(loader1.fetch, { model: 'gemini-neon', stream: false, messages: hist });
  assert.equal(rA.status, 200);
  assert.equal(rA.headers.get('x-gemini-prefix-cache'), 'miss', 'Account A must never hit Account B continuation handle');
  assert.equal(seen.at(-1).tok, 'a-shared-A');
  assert.equal(seen.at(-1).continuation, undefined);
  assert.ok(seen[0].clientInstanceId && seen[1].clientInstanceId);
  assert.notEqual(seen[0].clientInstanceId, seen[1].clientInstanceId, 'distinct accounts must use distinct clientInstanceIds');
  assert.equal(deleted.some((d) => d.convId === 'c_rt_1' && d.tok === 'a-shared-A'), false);

  // Logout on loader 2 then re-login B while loader 1 remains on A -> still strictly isolated
  auth2 = null;
  assert.equal((await postChat(loader2.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'bye' }] })).status, 401);
  auth2 = makeOAuthCred({ refresh: 'r-shared-B2', access: 'a-shared-B2' });
  const hist2 = [{ role: 'system', content: LONG_SYSTEM_BRIEF }, { role: 'user', content: 'Fresh B2' }];
  assert.equal((await postChat(loader2.fetch, { model: 'gemini-neon', stream: false, messages: hist2 })).headers.get('x-gemini-prefix-cache'), 'seed');
  hist2.push({ role: 'assistant', content: `Reply ${seq}` }, { role: 'user', content: 'Cross check A' });
  const rA2 = await postChat(loader1.fetch, { model: 'gemini-neon', stream: false, messages: hist2 });
  assert.equal(rA2.headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(seen.at(-1).continuation, undefined);
});

test('OpenCode runtime rotation & tier authority (P2): verified rotation preserves cache for old loaders, failed auth.set keeps old key, and tier TTL + single-flight are unified', async () => {
  let fakeNow = 1_700_000_000_000;
  let currentTier = 'pro';
  let subCalls = 0;
  let releaseSub;
  const subGate = new Promise((r) => { releaseSub = r; });
  const modes = [];
  let seq = 0;
  let failPersist = false;
  let auth = makeOAuthCred({ refresh: 'r-rot-1', access: 'a-rot-1', expires: fakeNow + 600_000 });

  const hooks = await createGeminiAppOpenCodePlugin({
    now: () => fakeNow,
    refreshNativeCredential: async (_cfg, r) => ({ accessToken: `fresh-${r}`, refreshToken: r === 'r-rot-1' ? 'r-rot-2' : 'r-rot-3', expiresInSeconds: 3600 }),
    fetchGoogleQuota: async () => ({ payload: Buffer.alloc(0) }),
    fetchGoogleSubscription: async () => {
      subCalls++;
      if (subCalls === 1) await subGate;
      return { payload: Buffer.from(currentTier) };
    },
    decodeSubscription: (buf) => ({ tier: buf.toString('utf8') }),
    openTurn: (_tok, opts) => {
      seq++;
      modes.push({ modeCategory: opts.modeCategory, smartModelSelection: opts.smartModelSelection, clientInstanceId: opts.clientInstanceId });
      const cid = Buffer.isBuffer(opts.continuation) ? 'c_rot_1' : `c_rot_${seq}`;
      return okTurn(`R${seq}`, { convId: cid, token: `t${seq}` });
    },
  })({
    client: {
      auth: {
        set: async (p) => {
          if (failPersist) throw new Error('store busy');
          auth = { ...p.body };
        },
      },
    },
  });

  // 1. Concurrent cold-start across 2 loaders + 2 provider.models() shares ONE subscription probe
  const oldLoader = await hooks.auth.loader(async () => auth, {});
  const peerLoader = await hooks.auth.loader(async () => auth, {});
  const hist = [{ role: 'system', content: LONG_SYSTEM_BRIEF }, { role: 'user', content: 'Turn 1' }];
  const p1 = postChat(oldLoader.fetch, { model: 'gemini-neon', stream: false, messages: hist });
  const p2 = postChat(peerLoader.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Side' }] });
  const p3 = hooks.provider.models({ models: OPENCODE_MODELS }, { auth });
  const p4 = hooks.provider.models({ models: OPENCODE_MODELS }, { auth });
  releaseSub();
  const [res1, res2, m3, m4] = await Promise.all([p1, p2, p3, p4]);
  assert.equal(res1.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(res2.status, 200);
  assert.equal(Object.keys(m3).length, 4);
  assert.equal(Object.keys(m4).length, 4);
  assert.equal(subCalls, 1, 'concurrent loaders + provider.models() must share one single-flight probe');

  // 2. Refresh rotation via usage() -> oldLoader still recognizes verified rotation & preserves cache (hit)
  auth = { ...auth, expires: fakeNow - 1000 };
  assert.equal((await hooks.auth.usage(async () => auth)).signIn, 'renewed');
  assert.equal(auth.refresh, 'r-rot-2');
  hist.push({ role: 'assistant', content: 'R1' }, { role: 'user', content: 'Turn 2 via oldLoader' });
  const rOld = await postChat(oldLoader.fetch, { model: 'gemini-neon', stream: false, messages: hist });
  assert.equal(rOld.headers.get('x-gemini-prefix-cache'), 'hit', 'old loader must preserve cache across verified rotation');

  // 3. Failed auth.set() during rotation keeps registry aligned with store key (new loader still hits)
  failPersist = true;
  auth = { ...auth, expires: fakeNow - 1000 };
  assert.equal((await hooks.auth.usage(async () => auth)).signIn, 'renewed');
  assert.equal(auth.refresh, 'r-rot-2');
  auth = { ...auth, access: 'a-rot-2-valid', expires: fakeNow + 600_000 };
  const rebuilt = await hooks.auth.loader(async () => auth, {});
  hist.push({ role: 'assistant', content: `R${seq}` }, { role: 'user', content: 'Turn 3 after failed persist' });
  assert.equal((await postChat(rebuilt.fetch, { model: 'gemini-neon', stream: false, messages: hist })).headers.get('x-gemini-prefix-cache'), 'hit');

  // 4. Advance clock past 10-min tier TTL while account downgrades Pro -> Free:
  // BOTH provider.models() AND existing oldLoader must pick up Free (Auto mode 6)
  fakeNow += 11 * 60 * 1000;
  auth = { ...auth, expires: fakeNow + 600_000 };
  currentTier = 'free';
  assert.deepEqual(Object.keys(await hooks.provider.models({ models: OPENCODE_MODELS }, { auth })), ['gemini-auto']);
  const rDowngraded = await postChat(oldLoader.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Check tier TTL' }] });
  assert.equal(rDowngraded.status, 200);
  assert.equal((await rDowngraded.json()).model, 'gemini-auto', 'existing loader must respect 10-min registry tier TTL and route Free to Auto');
  assert.equal(modes.at(-1).modeCategory, null);
  assert.equal(modes.at(-1).smartModelSelection, true);
  const rotIds = new Set(modes.map((m) => m.clientInstanceId));
  assert.equal(rotIds.size, 1, 'same-account turns and verified refresh rotations must keep one stable clientInstanceId');
});

test('OpenCode auth.usage() (#70): coalesces concurrent quota/tier reads, caches 30s snapshots, honors asked:true without stale overwrite, decouples waiter aborts, and isolates accounts/signIn/logout', async () => {
  let fakeNow = 1_750_000_000_000, quotaRpcs = 0, tierRpcs = 0, nextPct = 0.2, holdBg = null, markBg = null, failOnce = false;
  const aborted = { quota: 0, tier: 0 }, gates = new Map();
  let activeAuth = makeOAuthCred({ refresh: 'r-70-pro', access: 'a-70-pro', expires: fakeNow + 600_000, accountId: 'burst@example.com' });
  const freeAuth = makeOAuthCred({ refresh: 'r-70-free', access: 'a-70-free', expires: fakeNow + 600_000, accountId: 'free@example.com' });
  let renewAuth = makeOAuthCred({ refresh: 'r-70-ren-1', access: 'expired', expires: fakeNow - 1 });
  const rowPayload = (pct) => ({ payload: usagePayload([{ label: 'Current usage', percent: pct, resetsAtSeconds: 1_800_000_000 }]) });
  const hooks = await createGeminiAppOpenCodePlugin({
    now: () => fakeNow,
    refreshNativeCredential: async (_cfg, r) => (r === 'r-70-ren-1' ? { accessToken: 'a-70-ren-fresh', refreshToken: 'r-70-ren-2', expiresInSeconds: 3600 } : { accessToken: 'a-70-rot-free', refreshToken: 'r-70-ren-3', expiresInSeconds: 3600 }),
    fetchGoogleQuota: async (tok, opts) => {
      quotaRpcs++; opts?.signal?.addEventListener('abort', () => { aborted.quota++; }, { once: true });
      if (gates.has(tok)) { gates.get(tok).onQuota?.(); await gates.get(tok).quota; }
      if (failOnce) { failOnce = false; throw Object.assign(new Error('QUOTA_TIMEOUT'), { code: 'QUOTA_TIMEOUT' }); }
      if (holdBg) { const wait = holdBg; holdBg = null; markBg?.(); return rowPayload(await wait); }
      return rowPayload(tok === 'a-70-free' ? 0.8 : nextPct);
    },
    fetchGoogleSubscription: async (tok, opts) => {
      tierRpcs++; opts?.signal?.addEventListener('abort', () => { aborted.tier++; }, { once: true });
      if (gates.has(tok)) { gates.get(tok).onTier?.(); await gates.get(tok).tier; }
      return { payload: Buffer.from(tok === 'a-70-free' || tok === 'a-70-rot-free' ? 'free' : 'pro') };
    },
    decodeSubscription: (buf) => ({ tier: buf.toString('utf8') }),
  })({ client: { auth: { set: async (p) => { renewAuth = { ...p.body }; } } } });
  // 1. Burst repro (3 concurrent + 1 immediate) => 1 quota RPC + 1 tier RPC; returned snapshots are cloned
  const [u1, u2, u3] = await Promise.all([hooks.auth.usage(async () => activeAuth), hooks.auth.usage(async () => activeAuth), hooks.auth.usage(async () => activeAuth)]);
  u1.windows[0].used = 99; const u4 = await hooks.auth.usage(async () => activeAuth);
  assert.deepEqual({ quotaRpcs, tierRpcs, u2: u2.windows[0].used, u3: u3.windows[0].used, u4: u4.windows[0].used, plan: u4.plan }, { quotaRpcs: 1, tierRpcs: 1, u2: 20, u3: 20, u4: 20, plan: 'AI Pro' });
  // 2. 30s snapshot TTL + warm tier cache (0 extra subscription lookups) + asked:true stale-overwrite guard
  fakeNow += 29_999; await hooks.auth.usage(async () => activeAuth); assert.deepEqual({ quotaRpcs, tierRpcs }, { quotaRpcs: 1, tierRpcs: 1 });
  fakeNow += 2; nextPct = 0.35; assert.deepEqual({ used: (await hooks.auth.usage(async () => activeAuth)).windows[0].used, quotaRpcs, tierRpcs }, { used: 35, quotaRpcs: 2, tierRpcs: 1 });
  fakeNow += 31_000; let releaseStaleBg; const bgStarted = new Promise((r) => { markBg = r; });
  holdBg = new Promise((r) => { releaseStaleBg = () => r(0.15); });
  const staleBgPromise = hooks.auth.usage(async () => activeAuth);
  await bgStarted; nextPct = 0.65; assert.equal((await hooks.auth.usage(async () => activeAuth, { asked: true })).windows[0].used, 65);
  releaseStaleBg(); await staleBgPromise;
  assert.deepEqual({ used: (await hooks.auth.usage(async () => activeAuth)).windows[0].used, quotaRpcs, tierRpcs }, { used: 65, quotaRpcs: 4, tierRpcs: 1 });
  // 3. Independent waiter cancellation (caller A abort leaves caller B succeeding; all-abort cancels underlying RPCs)
  const makeGate = () => {
    let relQ, relT, onQuota, onTier; const ready = Promise.all([new Promise((r) => { onQuota = r; }), new Promise((r) => { onTier = r; })]);
    return { quota: new Promise((r) => { relQ = r; }), tier: new Promise((r) => { relT = r; }), onQuota, onTier, ready, release: () => { relQ(); relT(); } };
  };
  const g1 = makeGate(), g2 = makeGate(); gates.set('a-cancel-1', g1); gates.set('a-cancel-all', g2);
  const cancelCred = makeOAuthCred({ refresh: 'r-cancel-70', access: 'a-cancel-1', expires: fakeNow + 600_000 }), acA = new AbortController(), acB = new AbortController();
  const pA = hooks.auth.usage(async () => cancelCred, { signal: acA.signal }), pB = hooks.auth.usage(async () => cancelCred, { signal: acB.signal });
  await g1.ready; acA.abort(new Error('caller A closed'));
  assert.deepEqual({ resA: await pA, aborted: { ...aborted } }, { resA: { error: 'QUOTA_CANCELLED', signIn: 'kept' }, aborted: { quota: 0, tier: 0 } });
  g1.release(); assert.equal((await pB).plan, 'AI Pro');
  const allCred = makeOAuthCred({ refresh: 'r-cancel-all', access: 'a-cancel-all', expires: fakeNow + 600_000 }), ac1 = new AbortController(), ac2 = new AbortController();
  const pAll = Promise.all([hooks.auth.usage(async () => allCred, { signal: ac1.signal }), hooks.auth.usage(async () => allCred, { signal: ac2.signal })]);
  await g2.ready; ac1.abort(); ac2.abort(); await pAll; assert.deepEqual(aborted, { quota: 1, tier: 1 });
  // 4. Multi-account isolation, non-cached errors, per-caller signIn, late rotated-tier preservation, and logout invalidation
  failOnce = true; assert.equal((await hooks.auth.usage(async () => freeAuth)).error, 'QUOTA_TIMEOUT');
  assert.deepEqual(await hooks.auth.usage(async () => freeAuth), { plan: 'Free', user: 'free@example.com', windows: [{ name: 'Current usage', used: 80, resetsAt: new Date(1_800_000_000 * 1000).toISOString() }], signIn: 'kept' });
  assert.equal((await hooks.auth.usage(async () => activeAuth)).windows[0].used, 65);
  assert.deepEqual([(await hooks.auth.usage(async () => renewAuth)).signIn, (await hooks.auth.usage(async () => renewAuth)).signIn], ['renewed', 'kept']);
  fakeNow += 31_000; let relRotBg; const rotBgStarted = new Promise((r) => { markBg = r; });
  holdBg = new Promise((r) => { relRotBg = () => r(0.4); });
  const lateUsage = hooks.auth.usage(async () => renewAuth);
  await rotBgStarted; renewAuth = { ...renewAuth, expires: fakeNow - 1 };
  assert.equal((await hooks.auth.usage(async () => renewAuth, { asked: true })).plan, 'Free');
  relRotBg(); assert.equal((await lateUsage).plan, 'Free');
  assert.deepEqual([Object.keys(await hooks.provider.models({ models: OPENCODE_MODELS }, { auth: renewAuth })), Object.keys(await hooks.provider.models({ models: OPENCODE_MODELS }))], [['gemini-auto'], ['gemini-auto']]);
  const rpcsBeforeLogout = quotaRpcs; activeAuth = null; assert.equal((await hooks.auth.usage(async () => activeAuth)).error, 'not signed in');
  activeAuth = makeOAuthCred({ refresh: 'r-70-pro', access: 'a-70-pro', expires: fakeNow + 600_000 }); await hooks.auth.usage(async () => activeAuth);
  assert.equal(quotaRpcs, rpcsBeforeLogout + 1, 'logout must invalidate cached quota snapshot');
});
