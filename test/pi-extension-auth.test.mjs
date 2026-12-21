import test from 'node:test';
import assert from 'node:assert/strict';

import { startLoopbackLogin } from '../native-wire/oauth-loopback.mjs';
import { varintField as v } from '../native-wire/protobuf.mjs';
import { createGeminiOAuthAuth, resolveOAuthConfig } from '../extensions/pi/auth.js';
import { MODELS, filterGeminiModels } from '../extensions/pi/provider.js';
import {
  TEST_PROFILE,
  installIsolatedPiHome,
  jsonReply,
  makeMockOAuthAuth,
  registerTestExtension,
  startLoopbackAttempt,
} from './helpers/pi-extension-helpers.mjs';

installIsolatedPiHome();

test('OAuth SSH manual callback paste races loopback server, validates state, exchanges scoped token, and tolerates ToS failure', async () => {
  const tokenRequests = [];
  const notifications = [];
  let promptSignal;
  let resolvePrompt;

  const auth = makeMockOAuthAuth({
    onTokenRequest: (body) => tokenRequests.push(body),
    refreshNativeCredential: async (cfg, refreshToken) => {
      assert.equal(refreshToken, 'initial-refresh-token');
      assert.deepEqual(cfg.refreshScopes, TEST_PROFILE.scopes);
      return { accessToken: 'scoped-robin-access-token', refreshToken: null, expiresInSeconds: 3600 };
    },
    acceptGoogleMainTerms: async (accessToken) => {
      assert.equal(accessToken, 'scoped-robin-access-token');
      throw Object.assign(new Error('Transient ToS error'), { code: 'TOS_PRECONDITION_REQUIRED' });
    },
  });

  const before = Date.now();
  const credentialPromise = auth.login({
    signal: new AbortController().signal,
    notify: (event) => notifications.push(event),
    prompt: (opts) => {
      promptSignal = opts.signal;
      assert.equal(opts.type, 'manual_code');
      return new Promise((resolve) => { resolvePrompt = resolve; });
    },
  });

  while (notifications.length === 0 || !resolvePrompt) {
    await new Promise((r) => setImmediate(r));
  }

  const authEvent = notifications.find((e) => e.type === 'auth_url');
  assert.ok(authEvent);
  assert.match(authEvent.instructions, /accepts native Gemini Terms of Service/i);
  const authUrl = new URL(authEvent.url);
  const state = authUrl.searchParams.get('state');
  assert.equal(authUrl.searchParams.get('scope'), 'https://www.googleapis.com/auth/flexible-api');

  resolvePrompt(`http://localhost:9999/?state=${state}&code=ssh-pasted-code`);

  const credential = await credentialPromise;
  assert.equal(credential.type, 'oauth');
  assert.equal(credential.refresh, 'initial-refresh-token');
  assert.equal(credential.access, 'scoped-robin-access-token');
  assert.ok(credential.expires >= before + 3200 * 1000);
  assert.equal(promptSignal.aborted, true);
  assert.equal(tokenRequests.length, 1);
  assert.equal(tokenRequests[0].code, 'ssh-pasted-code');
  assert.ok(notifications.some((e) => e.type === 'progress' && e.message.includes('TOS_PRECONDITION_REQUIRED')));
  assert.deepEqual(await auth.toAuth(credential), { apiKey: 'scoped-robin-access-token' });
});

test('OAuth local HTTP loopback callback wins race, aborts manual prompt, and refresh preserves prior refresh token', async () => {
  let manualAborted = false;
  const auth = makeMockOAuthAuth({
    tokenResponse: { access_token: 'bootstrap-local', refresh_token: 'local-refresh-token', expires_in: 3600 },
    refreshNativeCredential: async (_cfg, refreshToken) => ({
      accessToken: `scoped-for-${refreshToken}`,
      refreshToken: null,
      expiresInSeconds: 1800,
    }),
  });

  const attempt = await startLoopbackAttempt(auth, {
    prompt: ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          manualAborted = true;
          reject(new Error('Prompt aborted'));
        }, { once: true });
      }),
  });

  const res = await attempt.sendRedirect('local-browser-code');
  assert.equal(res.status, 200);
  const cred = await attempt.loginPromise;
  assert.equal(cred.access, 'scoped-for-local-refresh-token');
  assert.equal(manualAborted, true);

  const refreshed = await auth.refresh(cred, new AbortController().signal);
  assert.equal(refreshed.refresh, 'local-refresh-token');
  assert.equal(refreshed.access, 'scoped-for-local-refresh-token');
  assert.ok(refreshed.expires > Date.now() + 1400 * 1000);
});

test('completeCallbackUrl rejects mismatched state, oversized input, and replay attempts', async () => {
  const session = await startLoopbackLogin(
    { ...TEST_PROFILE, scopes: ['https://www.googleapis.com/auth/flexible-api'], nativeLoopback: true, redirectHost: 'localhost' },
    { fetchImpl: async () => jsonReply({ access_token: 'ok', refresh_token: 'ref', expires_in: 3600 }) },
  );
  try {
    const state = new URL(session.authorizationUrl).searchParams.get('state');
    await assert.rejects(() => session.completeCallbackUrl('x'.repeat(5000)), { code: 'INVALID_CALLBACK_URL' });
    await assert.rejects(() => session.completeCallbackUrl('http://localhost:8080/?state=wrong&code=abc'), { code: 'INVALID_LOGIN_STATE' });
    const tokens = await session.completeCallbackUrl(`?state=${state}&code=valid-code`);
    assert.equal(tokens.accessToken, 'ok');
    await assert.rejects(() => session.completeCallbackUrl(`?state=${state}&code=valid-code`), { code: 'LOGIN_ALREADY_USED' });
  } finally {
    session.close();
  }
});

test('completeCallbackUrl throws INVALID_CALLBACK_URL when code is missing without closing session', async () => {
  const session = await startLoopbackLogin(TEST_PROFILE, {
    fetchImpl: async () => jsonReply({ access_token: 'ok-access', refresh_token: 'ok-refresh', expires_in: 3600 }),
  });
  try {
    const state = new URL(session.authorizationUrl).searchParams.get('state');
    await assert.rejects(session.completeCallbackUrl(`http://localhost:9999/?state=${state}`), { code: 'INVALID_CALLBACK_URL' });
    const tokens = await session.completeCallbackUrl(`http://localhost:9999/?state=${state}&code=full-code`);
    assert.equal(tokens.refreshToken, 'ok-refresh');
  } finally {
    session.close();
  }
});

test('OAuth login aborts cleanly on Esc signal without leaving listeners open', async () => {
  const controller = new AbortController();
  const auth = createGeminiOAuthAuth({ defaultProfile: TEST_PROFILE, startLoopbackLogin });
  let started = false;
  const promise = auth.login({
    signal: controller.signal,
    notify: (e) => { if (e.type === 'auth_url') started = true; },
    prompt: ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      }),
  });
  while (!started) await new Promise((r) => setImmediate(r));
  controller.abort();
  await assert.rejects(promise);
});

test('resolveOAuthConfig honors environment overrides without leaking credentials', () => {
  const cfg = resolveOAuthConfig({
    defaultProfile: TEST_PROFILE,
    env: { GEMINI_OAUTH_CLIENT_ID: '99999-override.apps.googleusercontent.com', GEMINI_OAUTH_CLIENT_SECRET: '' },
  });
  assert.equal(cfg.clientId, '99999-override.apps.googleusercontent.com');
  assert.equal('clientSecret' in cfg, false);
});

test('OAuth login closes loopback session if interaction.notify throws on auth_url', async () => {
  let closed = false;
  const auth = createGeminiOAuthAuth({
    defaultProfile: TEST_PROFILE,
    startLoopbackLogin: async (cfg, deps) => {
      const session = await startLoopbackLogin(cfg, deps);
      return {
        ...session,
        close(code) {
          closed = true;
          session.close(code);
        },
      };
    },
  });

  await assert.rejects(
    auth.login({
      signal: new AbortController().signal,
      notify: () => { throw new Error('UI notify boom'); },
      prompt: () => new Promise(() => {}),
    }),
    /UI notify boom/,
  );
  assert.equal(closed, true);
});

test('OAuth login propagates non-TOS auth errors during terms verification', async () => {
  const auth = makeMockOAuthAuth({
    refreshNativeCredential: async () => ({ accessToken: 'revoked-access-token', refreshToken: null, expiresInSeconds: 3600 }),
    acceptGoogleMainTerms: async () => {
      throw Object.assign(new Error('Permission denied'), { code: 'NATIVE_PERMISSION_OR_AUTH' });
    },
  });

  const attempt = await startLoopbackAttempt(auth);
  const rejected = assert.rejects(attempt.loginPromise, { code: 'NATIVE_PERMISSION_OR_AUTH' });
  await attempt.sendRedirect('auth-code');
  await rejected;
});

test('auth.login and auth.refresh detect subscriptionTier via GetUserStatus with non-fatal fallback', async () => {
  let currentTierWire = 1; // free
  let failUsage = false;

  const auth = makeMockOAuthAuth({
    tokenResponse: { access_token: 'bootstrap', refresh_token: 'ref-tier', expires_in: 3600 },
    refreshNativeCredential: async () => ({ accessToken: 'scoped-tier-token', refreshToken: null, expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async (token) => {
      assert.equal(token, 'scoped-tier-token');
      if (failUsage) throw Object.assign(new Error('Subscription unavailable'), { code: 'SUBSCRIPTION_TIMEOUT' });
      return { payload: v(21, currentTierWire) };
    },
  });

  const attempt1 = await startLoopbackAttempt(auth);
  await attempt1.sendRedirect('tier-code');
  const freeCred = await attempt1.loginPromise;
  assert.equal(freeCred.subscriptionTier, 'free');
  assert.equal(freeCred.subscriptionRpc, 'GetUserStatus');
  assert.ok(attempt1.notifications.some((e) => e.type === 'progress' && e.message.includes('Free account (gemini-auto enabled)')));

  // Refresh upgrades detected tier to pro
  currentTierWire = 2;
  const proCred = await auth.refresh(freeCred, new AbortController().signal);
  assert.equal(proCred.subscriptionTier, 'pro');
  assert.equal(proCred.subscriptionRpc, 'GetUserStatus');

  // Refresh outage preserves prior GetUserStatus-verified subscriptionTier cleanly
  failUsage = true;
  const keptCred = await auth.refresh(proCred, new AbortController().signal);
  assert.equal(keptCred.subscriptionTier, 'pro');
  assert.equal(keptCred.subscriptionRpc, 'GetUserStatus');

  // Refresh outage drops legacy un-provenanced subscriptionTier (no subscriptionRpc)
  const droppedLegacy = await auth.refresh(
    { type: 'oauth', refresh: 'ref-tier', access: 'old', expires: 0, subscriptionTier: 'pro' },
    new AbortController().signal,
  );
  assert.equal('subscriptionTier' in droppedLegacy, false);
  assert.equal('subscriptionRpc' in droppedLegacy, false);

  // Login outage does not fail sign-in and omits unknown subscriptionTier
  const attempt2 = await startLoopbackAttempt(auth);
  await attempt2.sendRedirect('tier-code-2');
  const fallbackCred = await attempt2.loginPromise;
  assert.equal(fallbackCred.access, 'scoped-tier-token');
  assert.equal('subscriptionTier' in fallbackCred, false);
});

test('filterGeminiModels restricts Free accounts to the free-tier IDs on both createProvider and 2-arg hosts while preserving other providers', () => {
  const mixedModels = [
    ...MODELS,
    { id: 'claude-sonnet', name: 'Claude', provider: 'anthropic', api: 'anthropic-messages' },
  ];

  const freeFiltered = filterGeminiModels(mixedModels, { type: 'oauth', subscriptionTier: 'free', subscriptionRpc: 'GetUserStatus' });
  assert.deepEqual(freeFiltered.map((m) => `${m.provider}/${m.id}`), ['gemini-app/gemini-auto', 'anthropic/claude-sonnet']);

  const [claude] = mixedModels.slice(-1);
  assert.deepEqual(
    filterGeminiModels([claude, ...MODELS, claude], { type: 'oauth', subscriptionTier: 'free', subscriptionRpc: 'GetUserStatus' }).map((m) => m.id),
    ['claude-sonnet', 'gemini-auto', 'claude-sonnet'],
  );

  assert.deepEqual(
    filterGeminiModels(MODELS, { type: 'oauth', subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }).map((m) => m.id),
    ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
  );
  assert.deepEqual(
    filterGeminiModels(MODELS, { type: 'oauth', subscriptionTier: 'plus', subscriptionRpc: 'GetUserStatus' }).map((m) => m.id),
    ['gemini-helium', 'gemini-auto'],
  );
  assert.deepEqual(
    filterGeminiModels(MODELS, { type: 'oauth', subscriptionTier: 'plus' }).map((m) => m.id),
    ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
  );
  assert.deepEqual(
    filterGeminiModels(MODELS, { type: 'oauth', subscriptionTier: 'free' }).map((m) => m.id),
    ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
  );
  assert.deepEqual(
    filterGeminiModels(MODELS, undefined).map((m) => m.id),
    ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
  );

  const { registeredProvider: createdDef } = registerTestExtension();
  assert.equal(typeof createdDef.filterModels, 'function');
  assert.deepEqual(
    createdDef.filterModels(MODELS, { type: 'oauth', subscriptionTier: 'free', subscriptionRpc: 'GetUserStatus' }).map((m) => m.id),
    ['gemini-auto'],
  );

  const { registeredByName } = registerTestExtension({ createProvider: undefined });
  const registeredConfig = registeredByName[0]?.config;
  assert.equal(typeof registeredConfig.oauth?.modifyModels, 'function');
  assert.deepEqual(
    registeredConfig.oauth.modifyModels(mixedModels, { type: 'oauth', subscriptionTier: 'free', subscriptionRpc: 'GetUserStatus' }).map((m) => `${m.provider}/${m.id}`),
    ['gemini-app/gemini-auto', 'anthropic/claude-sonnet'],
  );
});

test('Pi registers gemini-carbon with Neon-equivalent metadata and hides it from Free and Plus accounts only', () => {
  assert.deepEqual(MODELS.map((m) => m.id), ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  const carbon = MODELS.find((m) => m.id === 'gemini-carbon');
  const neon = MODELS.find((m) => m.id === 'gemini-neon');
  assert.equal(carbon.name, 'Gemini Carbon');
  assert.equal(carbon.provider, 'gemini-app');
  assert.equal(carbon.api, 'gemini-app-api');
  assert.equal(carbon.contextWindow, 256000);
  assert.equal(carbon.maxTokens, 16384);
  assert.equal(carbon.reasoning, true);
  assert.deepEqual(carbon.input, ['text', 'image']);
  assert.deepEqual(carbon.thinkingLevelMap, neon.thinkingLevelMap);

  const mixed = [
    ...MODELS,
    { id: 'gemini-neon', name: 'Foreign Neon', provider: 'other-provider', api: 'other-api' },
    { id: 'gemini-carbon', name: 'Foreign Carbon', provider: 'other-provider', api: 'other-api' },
  ];
  const listed = (credential) => filterGeminiModels(mixed, credential).map((m) => `${m.provider}/${m.id}`);
  const allIds = mixed.map((m) => `${m.provider}/${m.id}`);
  const withoutOwnProModels = allIds.filter((id) => id !== 'gemini-app/gemini-neon' && id !== 'gemini-app/gemini-carbon');

  assert.deepEqual(listed({ type: 'oauth', subscriptionTier: 'plus', subscriptionRpc: 'GetUserStatus' }), withoutOwnProModels, 'confirmed tier plus');
  assert.deepEqual(listed({ type: 'oauth', subscriptionTier: 'plus' }), allIds, 'unconfirmed tier plus keeps all');
  assert.deepEqual(listed({ type: 'oauth', subscriptionTier: 'free', subscriptionRpc: 'GetUserStatus' }), ['gemini-app/gemini-auto', 'other-provider/gemini-neon', 'other-provider/gemini-carbon']);
  assert.deepEqual(listed({ type: 'oauth', subscriptionTier: 'free' }), allIds, 'unconfirmed tier free keeps all');
  for (const tier of ['pro', 'ultra', 'ultra_neon', 'unknown', undefined]) {
    assert.deepEqual(listed({ type: 'oauth', subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' }), allIds, `tier ${tier}`);
  }
  assert.deepEqual(listed({ type: 'api_key', subscriptionTier: 'plus', subscriptionRpc: 'GetUserStatus' }), allIds);
  assert.deepEqual(listed(undefined), allIds);
  for (const hostile of ['__proto__', 'constructor', 'prototype']) {
    assert.deepEqual(listed({ type: 'oauth', subscriptionTier: hostile, subscriptionRpc: 'GetUserStatus' }), allIds, `tier ${hostile}`);
  }
  const hostileModels = ['__proto__', 'constructor', 'prototype'].map((id) => ({ id, name: id, provider: 'gemini-app', api: 'gemini-app-api' }));
  assert.deepEqual(
    filterGeminiModels(hostileModels, { type: 'oauth', subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }).map((m) => m.id),
    ['__proto__', 'constructor', 'prototype'],
  );
  assert.deepEqual(
    filterGeminiModels(hostileModels, { type: 'oauth', subscriptionTier: 'free', subscriptionRpc: 'GetUserStatus' }).map((m) => m.id),
    [],
  );
});

test('auth.login emits a Gemini History warning only when History is explicitly OFF', async () => {
  const runLogin = async (fetchGoogleHistory) => {
    const notifications = [];
    const auth = makeMockOAuthAuth({
      startLoopbackLogin: async () => ({
        authorizationUrl: 'https://accounts.example.test/auth',
        done: Promise.resolve({ refreshToken: 'ref-hint', expiresInSeconds: 3600 }),
        close() {},
        completeCallbackUrl: async () => ({}),
      }),
      refreshNativeCredential: async () => ({ accessToken: 'scoped-hint-token', refreshToken: null, expiresInSeconds: 3600 }),
      fetchGoogleHistory,
    });
    const cred = await auth.login({
      signal: new AbortController().signal,
      notify: (event) => notifications.push(event),
    });
    return { cred, notifications };
  };

  const offRes = await runLogin(async (tk, opts) => {
    assert.equal(tk, 'scoped-hint-token');
    assert.equal(opts.timeoutMs, 3000);
    return false;
  });
  assert.equal(offRes.cred.access, 'scoped-hint-token');
  const warnMessages = offRes.notifications.filter((e) => e.type === 'progress' && /History.*OFF/.test(e.message));
  assert.equal(warnMessages.length, 1);
  assert.match(warnMessages[0].message, /forces Auto model selection/);
  assert.match(warnMessages[0].message, /https:\/\/myactivity\.google\.com\/product\/gemini/);

  for (const fn of [async () => true, async () => null, async () => { throw new Error('offline'); }]) {
    const res = await runLogin(fn);
    assert.equal(res.cred.access, 'scoped-hint-token');
    assert.equal(res.notifications.some((e) => /History.*OFF/.test(e.message)), false);
  }
});
