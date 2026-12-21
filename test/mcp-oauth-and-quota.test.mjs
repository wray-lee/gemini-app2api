import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  startLoopbackLogin as realStartLoopbackLogin,
  refreshNativeCredential as realRefreshNativeCredential,
} from '../native-wire/oauth-loopback.mjs';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.js';
import { renderAccountAppHtml } from '../extensions/mcp/account-app.js';
import {
  createIsolatedHandlers,
  createTempDir,
  isolatedEnvFor,
  makeSyntheticOAuthFetch,
} from './helpers/mcp-extension-helpers.mjs';

test('MCP authManager performs real loopback login + scoped refresh + 0600 storage + single-flight refresh', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-auth-test-');
  const authPath = path.join(tmpDir, 'auth.json');
  const env = isolatedEnvFor(tmpDir);
  const { fetchImpl } = makeSyntheticOAuthFetch();

  let termsCalled = 0;
  let refreshCalls = 0;
  const auth = createMcpAuthManager({
    authPath,
    env,
    startLoopbackLogin: (cfg, opts) => realStartLoopbackLogin(cfg, { ...opts, fetchImpl }),
    refreshNativeCredential: async (cfg, token, opts) => {
      refreshCalls++;
      return realRefreshNativeCredential(cfg, token, { ...opts, fetchImpl });
    },
    acceptGoogleMainTerms: async () => { termsCalled++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => auth.dispose());

  const runRemoteLogin = async (codeSuffix, opts = {}) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk) => {
      printed += chunk.toString('utf8');
      const match = printed.match(/https:\/\/accounts\.google\.com\/\S+/);
      if (match && !input.writableEnded) {
        const authUrl = new URL(match[0]);
        input.end(`${authUrl.searchParams.get('redirect_uri')}?code=${codeSuffix}&state=${authUrl.searchParams.get('state')}\n`);
      }
    });
    const res = await auth.login({ remote: true, input, output, ...opts });
    return { res, printed };
  };

  // Trigger real loopback login via remote callback paste on PassThrough streams.
  const { res: loginRes, printed } = await runRemoteLogin('synthetic-mcp-code');
  assert.equal(loginRes.subscriptionTier, 'pro');
  assert.equal(termsCalled, 1, 'CLI login accepts native Gemini ToS by default after upfront disclosure');
  assert.match(printed, /accepts native Gemini Terms of Service/i);
  assert.match(printed, /--no-accept-terms/);
  assert.equal(refreshCalls, 1);
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  assert.equal(auth.status().signedIn, true);
  assert.equal(auth.status().subscriptionTier, 'pro');

  // Explicit --no-accept-terms (acceptTerms: false) skips acceptGoogleMainTerms and discloses opt-out
  const { printed: optOutPrinted } = await runRemoteLogin('synthetic-mcp-optout', { acceptTerms: false });
  assert.equal(termsCalled, 1, 'acceptTerms: false must skip acceptGoogleMainTerms');
  assert.match(optOutPrinted, /Native Gemini Terms of Service acceptance is disabled/i);

  // Expire access token on disk and fire 3 concurrent getValidCredential calls -> single-flight refresh only calls refresh once!
  writeStoredCredential(authPath, { refresh: 'refresh-mcp-1', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  const [c1, c2, c3] = await Promise.all([
    auth.getValidCredential(),
    auth.getValidCredential(),
    auth.getValidCredential(),
  ]);
  assert.equal(refreshCalls, 3);
  assert.equal(c1.access, c2.access);
  assert.equal(c2.access, c3.access);

  // Logout removes stored credentials.
  assert.equal(auth.logout(), true);
  assert.equal(auth.status().signedIn, false);
});

test('MCP authManager treats external multi-provider Pi auth.json as strictly read-only on refresh, login, and logout', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-pi-auth-ro-');
  const env = isolatedEnvFor(tmpDir);
  const piAuthPath = path.join(tmpDir, 'auth.json');
  const originalPiAuth = {
    anthropic: { type: 'api', key: 'sk-ant-keep-me' },
    'gemini-app': { type: 'oauth', refresh: 'pi-refresh-1', access: 'stale-access', expires: 1, subscriptionTier: 'pro' },
  };
  fs.writeFileSync(piAuthPath, JSON.stringify(originalPiAuth, null, 2), { mode: 0o600 });

  let refreshCount = 0;
  const auth = createMcpAuthManager({
    authPath: piAuthPath,
    env,
    refreshNativeCredential: async () => {
      refreshCount++;
      return { accessToken: `mem-access-${refreshCount}`, expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });
  t.after(() => auth.dispose());

  const cred1 = await auth.getValidCredential();
  assert.equal(cred1.access, 'mem-access-1');
  assert.equal(cred1.readOnlyExternal, true);
  const cred2 = await auth.getValidCredential();
  assert.equal(cred2.access, 'mem-access-1');
  assert.equal(refreshCount, 1);

  assert.deepEqual(JSON.parse(fs.readFileSync(piAuthPath, 'utf8')), originalPiAuth);
  assert.throws(() => auth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => auth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(piAuthPath, 'utf8')), originalPiAuth);

  // Also refuse unmanaged Pi auth.json WITHOUT gemini-app, corrupt JSON, and foreign oauth schemas (fail-closed ownership).
  for (const [filename, rawContent, checkJson] of [
    ['pi-other.json', JSON.stringify({ anthropic: { type: 'api', key: 'sk-keep' } }), true],
    ['corrupt.json', '{not valid json', false],
    ['foreign-oauth.json', JSON.stringify({ version: 1, type: 'oauth', refresh: 'foreign-r', foreignAppSecret: 'keep' }), true],
    ['foreign-owner.json', JSON.stringify({ owner: 'other-app', version: 1, type: 'oauth', refresh: 'foreign-r' }), true],
  ]) {
    const filePath = path.join(tmpDir, filename);
    fs.writeFileSync(filePath, rawContent, { mode: 0o600 });
    const ext = createMcpAuthManager({ authPath: filePath, env });
    t.after(() => ext.dispose());
    assert.throws(() => ext.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
    await assert.rejects(() => ext.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
    if (checkJson) assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), JSON.parse(rawContent));
    else assert.equal(fs.readFileSync(filePath, 'utf8'), rawContent);
  }

  // Logout during in-flight refresh on MCP-owned store must reject and never resurrect deleted file.
  const ownedPath = path.join(tmpDir, 'owned.json');
  writeStoredCredential(ownedPath, { refresh: 'owned-refresh-1', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  let releaseRefresh;
  const slowAuth = createMcpAuthManager({
    authPath: ownedPath,
    env,
    refreshNativeCredential: async () => {
      await new Promise((r) => { releaseRefresh = r; });
      return { accessToken: 'late-token', expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => slowAuth.dispose());
  const pendingRefresh = slowAuth.getValidCredential();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(slowAuth.logout(), true);
  assert.equal(fs.existsSync(ownedPath), false);
  releaseRefresh();
  await assert.rejects(() => pendingRefresh, { code: 'OAUTH_LOGGED_OUT' });
  assert.equal(fs.existsSync(ownedPath), false);

  // Concurrent new login (rename to a new inode, even with the SAME refresh token) during refresh must not be overwritten.
  writeStoredCredential(ownedPath, { refresh: 'same-refresh-1', access: 'stale-old', expires: 1, subscriptionTier: 'pro' });
  let releaseSameRefresh;
  const inodeAuth = createMcpAuthManager({
    authPath: ownedPath,
    env,
    refreshNativeCredential: async () => {
      await new Promise((r) => { releaseSameRefresh = r; });
      return { accessToken: 'old-refresh-token', expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => inodeAuth.dispose());
  const pendingInodeRefresh = inodeAuth.getValidCredential();
  await new Promise((r) => setTimeout(r, 15));
  writeStoredCredential(ownedPath, { refresh: 'same-refresh-1', access: 'brand-new-login-access', expires: Date.now() + 600_000, subscriptionTier: 'ultra' });
  releaseSameRefresh();
  await assert.rejects(() => pendingInodeRefresh, { code: 'OAUTH_ACCOUNT_CHANGED' });
  assert.equal(JSON.parse(fs.readFileSync(ownedPath, 'utf8')).access, 'brand-new-login-access');

  // External read-only Pi file on a read-only directory (0o500) still refreshes & keeps rotated refresh token without lockfile.
  const roDir = path.join(tmpDir, 'ro-mount');
  fs.mkdirSync(roDir, { mode: 0o700 });
  const rotPiPath = path.join(roDir, 'pi-rot.json');
  fs.writeFileSync(rotPiPath, JSON.stringify({
    anthropic: { key: 'keep' },
    'gemini-app': { type: 'oauth', refresh: 'pi-orig-refresh', access: 'stale', expires: Date.now() + 9_999_999 },
  }), { mode: 0o400 });
  fs.chmodSync(roDir, 0o500);
  try {
    const seenRefreshes = [];
    const rotAuth = createMcpAuthManager({
      authPath: rotPiPath,
      env,
      refreshNativeCredential: async (_cfg, r) => {
        seenRefreshes.push(r);
        return { refreshToken: 'pi-rotated-refresh', accessToken: `tok-${seenRefreshes.length}`, expiresInSeconds: 3600 };
      },
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
    });
    t.after(() => rotAuth.dispose());
    const r1 = await rotAuth.getValidCredential({ forceRefresh: true });
    assert.equal(r1.access, 'tok-1');
    const r2 = await rotAuth.getValidCredential();
    assert.equal(r2.access, 'tok-1');
    assert.equal(seenRefreshes.length, 1);
    const r3 = await rotAuth.getValidCredential({ forceRefresh: true });
    assert.equal(r3.access, 'tok-2');
    assert.deepEqual(seenRefreshes, ['pi-orig-refresh', 'pi-rotated-refresh']);
    assert.equal(fs.existsSync(`${rotPiPath}.lock`), false);
  } finally {
    fs.chmodSync(roDir, 0o700);
  }

  // Direct tool retry pins original account epoch: switching account after attempt 1 fails closed.
  const pinPath = path.join(tmpDir, 'pin-auth.json');
  writeStoredCredential(pinPath, { refresh: 'acct-A', access: 'tok-A', expires: Date.now() + 600_000, subscriptionTier: 'pro' });
  const pinAuth = createMcpAuthManager({
    authPath: pinPath,
    env,
    refreshNativeCredential: async (_cfg, r) => ({ accessToken: `fresh-${r}`, expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => pinAuth.dispose());
  let pinTurnCalls = 0;
  const pinTools = createIsolatedHandlers(t, tmpDir, {
    authManager: pinAuth,
    env,
    openTurn: () => {
      pinTurnCalls++;
      writeStoredCredential(pinPath, { refresh: 'acct-B', access: 'tok-B', expires: Date.now() + 600_000, subscriptionTier: 'pro' });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
        events: (async function* () {
          yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
        })(),
      };
    },
  });
  const pinRes = await pinTools.callTool('ask_gemini', { prompt: 'secret for A' });
  assert.equal(pinRes.isError, true);
  assert.match(pinRes.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(pinTurnCalls, 1, 'must never replay Account A prompt to Account B');
});

test('MCP gemini_quota retries GetUserStatus once on SUBSCRIPTION_AUTH_REJECTED and auth refresh drops un-provenanced legacy tier on outage', async (t) => {
  const dir = createTempDir(t, 'mcp-sub-test-');
  const env = isolatedEnvFor(dir);
  const authPath = path.join(dir, 'auth.json');

  // 1. Legacy auth.json with subscriptionTier: 'pro' (no subscriptionRpc) drops stale tier on refresh outage,
  //    while GetUserStatus-verified tier IS preserved.
  writeStoredCredential(authPath, { refresh: 'ref-leg', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  const outageAuth = createMcpAuthManager({
    authPath,
    env,
    refreshNativeCredential: async () => ({ accessToken: 'tok-fresh', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => { throw new Error('subscription down'); },
  });
  t.after(() => outageAuth.dispose());
  const afterLegacy = await outageAuth.getValidCredential();
  assert.equal(afterLegacy.subscriptionTier, 'unknown');
  assert.equal(afterLegacy.subscriptionRpc, undefined);

  writeStoredCredential(authPath, {
    refresh: 'ref-ver',
    access: 'stale',
    expires: 1,
    subscriptionTier: 'free',
    subscriptionRpc: 'GetUserStatus',
  });
  const afterVerified = await outageAuth.getValidCredential();
  assert.equal(afterVerified.subscriptionTier, 'free');
  assert.equal(afterVerified.subscriptionRpc, 'GetUserStatus');

  // 2. gemini_quota retries fetchGoogleSubscription once via forceRefresh when GetUsageInfo succeeds
  //    but GetUserStatus rejects auth, preserving usageInfo rows without re-fetching GetUsageInfo.
  let usageCalls = 0;
  let subCalls = 0;
  let forceRefreshCalls = 0;
  const quotaHandlers = createIsolatedHandlers(t, dir, {
    authManager: {
      getValidCredential: async ({ forceRefresh } = {}) => {
        if (forceRefresh) {
          forceRefreshCalls++;
          return { access: 'tok-refreshed', subscriptionTier: 'free', accountEpoch: 1 };
        }
        return { access: 'tok-initial', subscriptionTier: 'free', accountEpoch: 1 };
      },
    },
    env,
    fetchGoogleUsageInfo: async (tok) => {
      usageCalls++;
      assert.equal(tok, 'tok-initial');
      return { payload: Buffer.from('usage-ok') };
    },
    fetchGoogleSubscription: async (tok) => {
      subCalls++;
      if (tok === 'tok-initial') {
        throw Object.assign(new Error('auth rejected'), { code: 'SUBSCRIPTION_AUTH_REJECTED', status: 401 });
      }
      assert.equal(tok, 'tok-refreshed');
      return { payload: Buffer.from('sub-ok') };
    },
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Daily limit', providerPercent: 10, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: 'free' }),
  });

  const qRes = await quotaHandlers.callTool('gemini_quota', {});
  assert.equal(qRes.isError, undefined, qRes.content?.[0]?.text);
  assert.equal(usageCalls, 1);
  assert.equal(subCalls, 2);
  assert.equal(forceRefreshCalls, 1);
  assert.match(qRes.content[0].text, /Subscription: Free/);
  assert.match(qRes.content[0].text, /Daily limit/);
});

test('MCP OAuth non-blocking flow guards against mid-finalize cancel/logout, concurrent startup leaks, and shutdown', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-oauth-races-');
  const env = isolatedEnvFor(tmpDir);
  const authPath = path.join(tmpDir, 'auth.json');

  // 1. Mid-finalize cancel/logout must NEVER commit stale credential
  let releaseRefresh;
  let resolveDone;
  const auth1 = createMcpAuthManager({
    authPath,
    env,
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
      done: new Promise((resolve) => { resolveDone = resolve; }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    refreshNativeCredential: async (_cfg, _tok, { signal }) => {
      await new Promise((resolve, reject) => {
        releaseRefresh = resolve;
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'LOGIN_CANCELLED' })), { once: true });
      });
      return { accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresInSeconds: 3600 };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => auth1.dispose());

  const f1 = await auth1.beginLogin({ acceptTerms: false });
  assert.equal(f1.state, 'pending');
  resolveDone({ refreshToken: 'raw-refresh-1', expiresInSeconds: 3600 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(auth1.getLoginFlow(f1.flowId).state, 'finalizing');
  auth1.cancelLogin(f1.flowId);
  releaseRefresh?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(auth1.getLoginFlow(f1.flowId).state, 'cancelled');
  assert.equal(fs.existsSync(authPath), false, 'cancelled flow must never commit credentials');

  // 2. Concurrent beginLogin() + dispose() during startup closes superseded listeners immediately
  const closedReasons = [];
  const startupResolvers = [];
  const auth2 = createMcpAuthManager({
    authPath,
    env,
    startLoopbackLogin: () => new Promise((resolve) => {
      startupResolvers.push((idx) => resolve({
        authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=s${idx}`,
        done: new Promise(() => {}),
        completeCallbackUrl: async () => {},
        close(reason) { closedReasons.push({ idx, reason }); },
      }));
    }),
  });
  const pA = auth2.beginLogin();
  const pB = auth2.beginLogin();
  startupResolvers[0](1);
  startupResolvers[1](2);
  await assert.rejects(() => pA, { code: 'LOGIN_CANCELLED' });
  const flowB = await pB;
  assert.equal(flowB.state, 'pending');
  assert.ok(closedReasons.some((e) => e.idx === 1), 'superseded listener #1 must be closed immediately');
  auth2.dispose();
  assert.ok(closedReasons.some((e) => e.idx === 2), 'dispose() must close active listener #2');
  await assert.rejects(() => auth2.beginLogin(), { code: 'LOGIN_CANCELLED' });
});

test('MCP lazily backfills signed-in accountEmail for pre-existing owned and read-only external auth files without touching external disk', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-email-backfill-');
  const env = isolatedEnvFor(tmpDir);

  // 1. Owned auth.json without accountEmail: first gemini_account call backfills and persists once
  const ownedPath = path.join(tmpDir, 'owned-auth.json');
  writeStoredCredential(ownedPath, {
    refresh: 'ref-owned-1',
    access: 'tok-owned-valid',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
  });
  let ownedIdentifyCalls = 0;
  const ownedAuth = createMcpAuthManager({
    authPath: ownedPath,
    env,
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'plus' }),
    identifyGoogleAccount: async (tokens) => {
      ownedIdentifyCalls += 1;
      assert.equal(tokens.accessToken, 'tok-owned-valid');
      return { email: 'plus.user@example.com', subject: 'sub_plus' };
    },
  });
  t.after(() => ownedAuth.dispose());
  const ownedHandlers = createIsolatedHandlers(t, tmpDir, {
    authManager: ownedAuth,
    env,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'plus' }),
  });

  const first = await ownedHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(first.structuredContent.accountEmail, 'plus.user@example.com');
  assert.match(first.content[0].text, /plus\.user@example\.com/);
  assert.equal(ownedIdentifyCalls, 1);
  assert.equal(JSON.parse(fs.readFileSync(ownedPath, 'utf8')).accountEmail, 'plus.user@example.com');

  const second = await ownedHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(second.structuredContent.accountEmail, 'plus.user@example.com');
  assert.equal(ownedIdentifyCalls, 1, 'cached accountEmail must not re-fetch userinfo');

  // 2. External read-only Pi auth.json: backfills in memory ONLY without modifying file or creating .lock
  const extPath = path.join(tmpDir, 'pi-auth.json');
  const extOriginal = JSON.stringify({
    'gemini-app': {
      type: 'oauth',
      refresh: 'ref-ext-1',
      access: 'tok-ext-valid',
      expires: Date.now() + 600_000,
    },
    otherProvider: { apiKey: 'keep-me' },
  }, null, 2);
  fs.writeFileSync(extPath, extOriginal, { mode: 0o600 });
  let extIdentifyCalls = 0;
  const extAuth = createMcpAuthManager({
    authPath: extPath,
    env,
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => {
      extIdentifyCalls += 1;
      return { email: 'ext.user@example.com', subject: 'sub_ext' };
    },
  });
  t.after(() => extAuth.dispose());
  const extHandlers = createIsolatedHandlers(t, tmpDir, {
    authManager: extAuth,
    env,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  const extRes = await extHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(extRes.structuredContent.readOnlyExternal, true);
  assert.equal(extRes.structuredContent.accountEmail, 'ext.user@example.com');
  assert.equal(extIdentifyCalls, 1);
  assert.equal(fs.readFileSync(extPath, 'utf8'), extOriginal, 'external auth file must never be mutated');
  assert.equal(fs.existsSync(`${extPath}.lock`), false, 'external auth file must never create a .lock file');
});

test('Issue #52: OAuth loopback and MCP auth classify timeout/proxy/network vs rejection and extend callback RPC timeout', async (t) => {
  const TEST_PROFILE = {
    clientId: '1234567890-testclient.apps.googleusercontent.com',
    clientSecret: 'test-secret',
    scopes: ['https://www.googleapis.com/auth/flexible-api'],
    redirectHost: 'localhost',
    nativeLoopback: true,
  };

  // 1. Loopback HTTP callback classifies TimeoutError (504), proxy errors (502),
  //    network failures (502), invalid JSON (502), and real Google rejections (400).
  const cases = [
    {
      name: 'timeout',
      fetchImpl: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
      expectedStatus: 504,
      expectedCode: 'OAUTH_TIMEOUT',
      bodyMatch: /timed out/i,
    },
    {
      name: 'proxy',
      fetchImpl: async () => { throw new Error('PROXY_CONNECT_REJECTED_407'); },
      expectedStatus: 502,
      expectedCode: 'OAUTH_PROXY_ERROR',
      bodyMatch: /proxy/i,
    },
    {
      name: 'network',
      fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); },
      expectedStatus: 502,
      expectedCode: 'OAUTH_NETWORK_ERROR',
      bodyMatch: /Could not reach Google/i,
    },
    {
      name: 'invalid_json',
      fetchImpl: async () => new Response('not-json', { status: 502 }),
      expectedStatus: 502,
      expectedCode: 'OAUTH_INVALID_RESPONSE',
      bodyMatch: /invalid token response/i,
    },
    {
      name: 'json_null_shape',
      fetchImpl: async () => new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }),
      expectedStatus: 502,
      expectedCode: 'OAUTH_INVALID_RESPONSE',
      bodyMatch: /invalid token response/i,
    },
    {
      name: 'body_read_timeout',
      fetchImpl: async (_url, init) => ({
        ok: true,
        status: 200,
        text: () => new Promise((_resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(init.signal.reason || new DOMException('Aborted', 'TimeoutError'));
            return;
          }
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal.reason || new DOMException('Aborted', 'TimeoutError'));
          }, { once: true });
        }),
      }),
      deps: { timeoutMs: 25 },
      expectedStatus: 504,
      expectedCode: 'OAUTH_TIMEOUT',
      bodyMatch: /timed out/i,
    },
    {
      name: 'invalid_grant',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'secret-detail' }), { status: 400 }),
      expectedStatus: 400,
      expectedCode: 'invalid_grant',
      bodyMatch: /Token exchange was rejected/i,
    },
  ];

  for (const c of cases) {
    const session = await realStartLoopbackLogin(TEST_PROFILE, { ...(c.deps || {}), fetchImpl: c.fetchImpl });
    const stateParam = new URL(session.authorizationUrl).searchParams.get('state');
    const cbRes = await fetch(`${session.redirectUri}/?state=${encodeURIComponent(stateParam)}&code=test-code`);
    const cbText = await cbRes.text();
    assert.equal(cbRes.status, c.expectedStatus, `${c.name}: HTTP status`);
    assert.match(cbText, c.bodyMatch, `${c.name}: response body`);
    assert.ok(!cbText.includes('secret-detail'), `${c.name}: must never echo upstream body`);
    await assert.rejects(session.done, (err) => err?.code === c.expectedCode, `${c.name}: error code`);
  }

  // Caller abort during body read maps to LOGIN_ABORTED (not OAUTH_INVALID_RESPONSE or OAUTH_TIMEOUT).
  {
    const callerAc = new AbortController();
    await assert.rejects(
      realRefreshNativeCredential(TEST_PROFILE, 'refresh-tok', {
        signal: callerAc.signal,
        timeoutMs: 5000,
        fetchImpl: async (_url, init) => ({
          ok: true,
          status: 200,
          text: () => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
            }, { once: true });
            setTimeout(() => callerAc.abort(), 15);
          }),
        }),
      }),
      (err) => err?.code === 'LOGIN_ABORTED',
      'caller abort during body read',
    );
  }

  // 2. MCP authManager surfaces OAUTH_TIMEOUT on completeLoginCallback instead of mislabeling INVALID_CALLBACK_URL.
  const dir = createTempDir(t, 'mcp-issue52-');
  const authPath = path.join(dir, 'auth.json');
  const authManager = createMcpAuthManager({
    authPath,
    env: isolatedEnvFor(dir),
    defaultProfile: TEST_PROFILE,
    startLoopbackLogin: (cfg, opts) =>
      realStartLoopbackLogin(cfg, {
        ...opts,
        fetchImpl: async () => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        },
      }),
    refreshNativeCredential: async () => { throw new Error('unused'); },
  });
  t.after(() => authManager.dispose());
  const flow = await authManager.beginLogin();
  const stateParam = new URL(flow.authorizationUrl).searchParams.get('state');
  await assert.rejects(
    authManager.completeLoginCallback(flow.flowId, `${flow.redirectUri}/?state=${encodeURIComponent(stateParam)}&code=abc`),
    (err) => err?.code === 'OAUTH_TIMEOUT' && /HTTPS_PROXY|proxy/i.test(err.message),
  );

  // 3. MCP account-app uses 45s CALLBACK_RPC_TIMEOUT_MS and matches nativeLoopback root callback path in placeholder.
  const html = renderAccountAppHtml();
  assert.match(html, /CALLBACK_RPC_TIMEOUT_MS = 45000/);
  assert.match(html, /http:\/\/localhost:\.\.\.\/\?state=\.\.\.&code=\.\.\./);
});
