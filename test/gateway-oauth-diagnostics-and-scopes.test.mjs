import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { StateStore } from '../src/gateway/state.mjs';
import { Accounts } from '../src/gateway/accounts.mjs';
import { startLoopbackLogin, refreshNativeCredential } from '../native-wire/oauth-loopback.mjs';
import { runLiveLogin } from '../src/gateway/cli-login.mjs';
import { FLEXIBLE_API_SCOPE } from '../src/gateway/oauth-login-policy.mjs';

const PROFILE_SCOPES = [
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
];

const TEST_PROFILE = {
  clientId: '1234567890-fixture.apps.googleusercontent.com',
  clientSecret: 'fixture-secret-only',
  scopes: PROFILE_SCOPES,
};

const tick = () => new Promise(r => setImmediate(r));

function makeStore() {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), 'oauth-diag-scopes-'));
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-password-only' });
  store.data.profile = structuredClone(TEST_PROFILE);
  store.save();
  return { dir, store, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('OAuth login classifies 403 access_denied, 401 invalid_client, #52 network/timeout/invalid responses consistently across loopback and manual callback', async () => {
  const { store, cleanup } = makeStore();
  let fetchHandler;
  const accounts = new Accounts(store, {
    callbackPort: 0,
    login: (cfg) => startLoopbackLogin(cfg, { fetchImpl: (...args) => fetchHandler(...args) }),
    identify: async () => ({ email: 'user@example.invalid', subject: 'sub-oauth-diag' }),
  });

  try {
    const cases = [
      {
        name: '403 access_denied (manual callback)',
        manual: true,
        handler: async () => Response.json({ error: 'access_denied', error_description: 'Account Restricted SECRET_BODY' }, { status: 403 }),
        code: 'OAUTH_ACCESS_DENIED',
        status: 502,
        upstreamHttpStatus: 403,
      },
      {
        name: '403 access_denied (automatic loopback)',
        manual: false,
        handler: async () => Response.json({ error: 'access_denied', error_description: 'Account Restricted SECRET_BODY' }, { status: 403 }),
        code: 'OAUTH_ACCESS_DENIED',
        status: 502,
        upstreamHttpStatus: 403,
      },
      {
        name: '401 invalid_client never returns Admin API 401',
        manual: true,
        handler: async () => Response.json({ error: 'invalid_client', error_description: 'SECRET_CLIENT' }, { status: 401 }),
        code: 'OAUTH_INVALID_CLIENT',
        status: 502,
        upstreamHttpStatus: 401,
      },
      {
        name: 'HTML 503 proxy response -> OAUTH_INVALID_RESPONSE with upstream 503',
        manual: true,
        handler: async () => new Response('<html>503 Blocked</html>', { status: 503 }),
        code: 'OAUTH_INVALID_RESPONSE',
        status: 502,
        upstreamHttpStatus: 503,
      },
      {
        name: 'timeout -> OAUTH_TIMEOUT 504',
        manual: true,
        handler: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); },
        code: 'OAUTH_TIMEOUT',
        status: 504,
        upstreamHttpStatus: undefined,
      },
      {
        name: 'proxy error -> OAUTH_PROXY_ERROR 502',
        manual: true,
        handler: async () => { throw new Error('PROXY_CONNECT_REFUSED'); },
        code: 'OAUTH_PROXY_ERROR',
        status: 502,
        upstreamHttpStatus: undefined,
      },
      {
        name: 'network error -> OAUTH_NETWORK_ERROR 502',
        manual: true,
        handler: async () => { throw new TypeError('fetch failed'); },
        code: 'OAUTH_NETWORK_ERROR',
        status: 502,
        upstreamHttpStatus: undefined,
      },
    ];

    for (const tc of cases) {
      fetchHandler = tc.handler;
      const started = await accounts.beginLogin();
      const authUrl = new URL(started.authorizationUrl);
      const state = authUrl.searchParams.get('state');
      const redirectUri = authUrl.searchParams.get('redirect_uri');

      if (tc.manual) {
        await assert.rejects(
          accounts.completeLogin(started.flowId, `${redirectUri}/?state=${state}&code=fixture-code`),
          err => err.code === tc.code && err.status === tc.status && !String(err.message).includes('SECRET') &&
            (tc.upstreamHttpStatus === undefined ? err.upstreamHttpStatus === undefined : err.upstreamHttpStatus === tc.upstreamHttpStatus),
          tc.name,
        );
      } else {
        const cb = new URL(redirectUri);
        cb.hostname = '127.0.0.1';
        cb.search = new URLSearchParams({ state, code: 'fixture-code' }).toString();
        const res = await fetch(cb);
        assert.equal(res.status, 400);
        const body = await res.text();
        assert.equal(body.includes('SECRET_BODY'), false);
      }
      await tick();
      const flow = accounts.flow(started.flowId);
      assert.equal(flow.status, 'failed', tc.name);
      assert.equal(flow.errorCode, tc.code, tc.name);
      assert.equal(flow.upstreamHttpStatus, tc.upstreamHttpStatus, tc.name);
    }

    // LOGIN_TIMEOUT maps to OAUTH_EXPIRED (never OAUTH_LOGIN_FAILED)
    const timedOutAccounts = new Accounts(store, {
      callbackPort: 0,
      login: (cfg) => startLoopbackLogin({ ...cfg, loginTimeoutMs: 15 }),
      identify: async () => ({ email: 'user@example.invalid', subject: 'sub-timeout' }),
    });
    try {
      const tFlow = await timedOutAccounts.beginLogin();
      await new Promise(r => setTimeout(r, 40));
      assert.equal(timedOutAccounts.flow(tFlow.flowId).status, 'failed');
      assert.equal(timedOutAccounts.flow(tFlow.flowId).errorCode, 'OAUTH_EXPIRED');
    } finally {
      await timedOutAccounts.close();
    }
  } finally {
    await accounts.close();
    cleanup();
  }
});

test('CLI login preserves OAUTH_TIMEOUT status 504 and upstreamHttpStatus from polled flow', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  await assert.rejects(
    runLiveLogin({
      origin: 'http://127.0.0.1:49688',
      input,
      output,
      pollIntervalMs: 5,
      fetchImpl: async (url) => {
        if (url.endsWith('/admin/api/session')) {
          return new Response(JSON.stringify({ authenticated: true, csrf: 'csrf-1' }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'set-cookie': 'gateway_admin=abc; Path=/; HttpOnly' },
          });
        }
        if (url.endsWith('/admin/api/accounts/login')) {
          return Response.json({
            flowId: 'flow-timeout-1',
            authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=s1',
            expiresAt: Date.now() + 60_000,
          });
        }
        if (url.endsWith('/admin/api/accounts/login/flow-timeout-1')) {
          return Response.json({ flowId: 'flow-timeout-1', status: 'failed', errorCode: 'OAUTH_TIMEOUT', upstreamHttpStatus: 504 });
        }
        return Response.json({ ok: true });
      },
    }),
    err => err.code === 'OAUTH_TIMEOUT' && err.status === 504 && err.upstreamHttpStatus === 504,
  );
});

test('three-state grantedScopes persists across StateStore reload, clears on re-login, and fails closed on disjoint grants', async () => {
  const { dir, store, cleanup } = makeStore();
  let loginScope = null;
  let refreshCalls = [];
  let refreshHandler;

  const makeAccounts = (s) => new Accounts(s, {
    callbackPort: 0,
    refreshRetryDelayMs: 0,
    login: (cfg) => startLoopbackLogin(cfg, {
      fetchImpl: async () => Response.json({
        access_token: 'tok-login',
        refresh_token: 'ref-1',
        expires_in: 3600,
        ...(loginScope !== undefined ? { scope: loginScope } : {}),
      }),
    }),
    refresh: (cfg, refreshToken, deps) => {
      refreshCalls.push({ refreshScopes: cfg.refreshScopes, refreshToken });
      return refreshNativeCredential(cfg, refreshToken, {
        ...deps,
        fetchImpl: (...args) => refreshHandler(...args),
      });
    },
    identify: async () => ({ email: 'scoped@example.invalid', subject: 'sub-scoped-1' }),
  });

  const completeFlow = async (accounts) => {
    const started = await accounts.beginLogin();
    const state = new URL(started.authorizationUrl).searchParams.get('state');
    await accounts.completeLogin(started.flowId, `?state=${state}&code=ok-code`);
    for (let i = 0; i < 20 && accounts.flow(started.flowId).status === 'pending'; i++) await tick();
    assert.equal(accounts.flow(started.flowId).status, 'completed');
    return accounts.list()[0].id;
  };

  let accounts = makeAccounts(store);
  try {
    // 1. Partial overlap (2 of 3 profile scopes + 1 extra unrelated scope) -> stores exact intersection only
    loginScope = `${PROFILE_SCOPES[0]} ${PROFILE_SCOPES[2]} https://www.googleapis.com/auth/unrelated`;
    const accId = await completeFlow(accounts);
    assert.equal('grantedScopes' in accounts.list()[0], false, 'grantedScopes never exposed in accounts.list()');

    // Reload from disk to verify StateStore persistence
    await accounts.close();
    const reloadedStore = new StateStore({ directory: dir, adminPassword: 'synthetic-password-only' });
    reloadedStore.reload();
    accounts = makeAccounts(reloadedStore);

    refreshCalls = [];
    refreshHandler = async () => Response.json({ access_token: 'tok-refreshed', expires_in: 3600 });
    const token = await accounts.getValidAccessToken(accId, { forceRefresh: true });
    assert.equal(token, 'tok-refreshed');
    assert.deepEqual(refreshCalls[0].refreshScopes, [PROFILE_SCOPES[0], PROFILE_SCOPES[2]]);

    // 2. Re-login with unexpanded flexible-api -> clears stale grantedScopes, refreshes with full profile scopes
    loginScope = FLEXIBLE_API_SCOPE;
    await completeFlow(accounts);
    refreshCalls = [];
    await accounts.getValidAccessToken(accId, { forceRefresh: true });
    assert.deepEqual(refreshCalls[0].refreshScopes, PROFILE_SCOPES);

    // 3. Re-login with concrete disjoint scopes (zero overlap with profile) -> fails closed without calling upstream
    loginScope = 'openid https://www.googleapis.com/auth/drive.readonly';
    await completeFlow(accounts);
    refreshCalls = [];
    await assert.rejects(
      accounts.getValidAccessToken(accId, { forceRefresh: true }),
      err => err.code === 'OAUTH_INVALID_SCOPE' && err.status === 502,
    );
    assert.equal(refreshCalls.length, 0, 'disjoint grant must fail closed before requesting ungranted profile scopes');

    // 4. Re-login with omitted scope -> clears disjoint marker, restores legacy full profile scopes
    loginScope = undefined;
    await completeFlow(accounts);
    refreshCalls = [];
    await accounts.getValidAccessToken(accId, { forceRefresh: true });
    assert.deepEqual(refreshCalls[0].refreshScopes, PROFILE_SCOPES);

    // 5. Refresh returning invalid_scope is non-retryable and does not mark auth_error
    refreshCalls = [];
    refreshHandler = async () => Response.json({ error: 'invalid_scope' }, { status: 400 });
    await assert.rejects(
      accounts.getValidAccessToken(accId, { forceRefresh: true }),
      err => err.code === 'OAUTH_REFRESH_FAILED' && err.status === 502,
    );
    assert.equal(refreshCalls.length, 1);
    assert.equal(accounts.list()[0].status, 'ready');

    // 6. Refresh returning invalid_grant still transitions account to auth_error
    refreshHandler = async () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await assert.rejects(
      accounts.getValidAccessToken(accId, { forceRefresh: true }),
      err => err.code === 'NATIVE_PERMISSION_OR_AUTH' && err.status === 401,
    );
    assert.equal(accounts.list()[0].status, 'auth_error');
  } finally {
    await accounts.close();
    cleanup();
  }
});
