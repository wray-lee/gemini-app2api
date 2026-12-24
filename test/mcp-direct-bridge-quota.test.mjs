import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import { createDirectBridgeQuotaController } from '../extensions/mcp/direct-bridge-quota.js';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  makeMockAuthManager,
  makeMockOpenTurn,
  rawHttpRequest,
  successTurn,
} from './helpers/mcp-direct-bridge-helpers.mjs';

function buildDowngradeWithPassiveQuotaFrame(refillEpochSeconds) {
  const ts = Buffer.concat([v(1, refillEpochSeconds), v(2, 0)]);
  const clientGeneratePayload = Buffer.concat([
    v(31, 6), // downgradeReason = 6 (GXU_QUOTA_EXHAUSTED)
    v(41, 6), // resolvedModeCategory = Auto (downgraded from Neon mode 3)
    v(42, 1), // fallback = 1
    m(33, m(6, ts)), // passive quota refill timestamp at clientGenerateResponse.33.6
  ]);
  return m(1003, m(1, clientGeneratePayload));
}

test('direct-bridge-quota controller: two-phase provisional cooldown blocks concurrent bursts, decouples leader disconnect, and recovers after bounded auth-rejection cache', async () => {
  let clock = Date.parse('2026-12-23T00:00:00.000Z');
  const resetIso = '2026-12-23T03:00:00.000Z';
  let probeCalls = 0;
  let releaseProbe;
  let probeSignalAborted = false;
  let mode = 'pending'; // 'pending' | 'auth_rejected' | 'ok'

  const ctrl = createDirectBridgeQuotaController({
    now: () => clock,
    defaultQuotaCooldownMs: 30_000,
    maxQuotaCooldownMs: 15 * 60_000,
    quotaUsageProbeIntervalMs: 60_000,
    authRejectedCooldownMs: 120_000,
    fetchGoogleUsageInfo: async (_token, { signal }) => {
      probeCalls++;
      signal?.addEventListener('abort', () => { probeSignalAborted = true; }, { once: true });
      if (mode === 'pending') {
        await new Promise((resolve) => { releaseProbe = resolve; });
        if (signal?.aborted) throw new Error('aborted');
        return { payload: Buffer.from('ok') };
      }
      if (mode === 'auth_rejected') {
        throw Object.assign(new Error('401'), { code: 'QUOTA_AUTH_REJECTED', status: 401 });
      }
      return { payload: Buffer.from('ok') };
    },
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Current usage', providerPercent: 100, providerTimestamp: resetIso }],
    }),
  });

  // 1. Start leader A + waiter B while probe is pending
  const leaderAbort = new AbortController();
  const waiterAbort = new AbortController();
  const pA = ctrl.observeExhaustion({ accountId: 'epoch:1', accessToken: 'tok-1', model: 'gemini-neon', signal: leaderAbort.signal });

  // Provisional cooldown is ALREADY installed synchronously before probe finishes -> blocks 3rd caller!
  assert.throws(() => ctrl.assertAvailable('epoch:1', 'gemini-neon'), { code: 'NATIVE_QUOTA_EXHAUSTED' });

  const pB = ctrl.observeExhaustion({ accountId: 'epoch:1', accessToken: 'tok-1', model: 'gemini-neon', signal: waiterAbort.signal });
  assert.equal(probeCalls, 1, 'single-flight must share one GetUsageInfo call');

  // Leader A disconnects: must NOT abort shared probe for waiter B!
  leaderAbort.abort(new Error('client_disconnected'));
  const resA = await pA;
  assert.equal(probeSignalAborted, false);
  assert.equal(resA.retryAfterSeconds, 30);

  // Resolve shared probe -> waiter B gets verified reset time & refines cooldown to 900s (15m cap)
  releaseProbe();
  const resB = await pB;
  assert.equal(resB.resetAtIso, resetIso);
  assert.equal(resB.retryAfterSeconds, 900);

  // 2. Evicting account aborts any in-flight probe and clears cooldown
  mode = 'pending';
  probeSignalAborted = false;
  clock += 20 * 60_000;
  const pEvict = ctrl.observeExhaustion({ accountId: 'epoch:2', accessToken: 'tok-2', model: 'gemini-neon' });
  ctrl.evictAccount('epoch:2');
  assert.equal(probeSignalAborted, true);
  releaseProbe();
  await pEvict;
  assert.doesNotThrow(() => ctrl.assertAvailable('epoch:2', 'gemini-neon'));

  // 3. QUOTA_AUTH_REJECTED uses bounded negative cache and recovers after expiry
  mode = 'auth_rejected';
  const callsBeforeAuth = probeCalls;
  await ctrl.observeExhaustion({ accountId: 'epoch:3', accessToken: 'tok-3', model: 'gemini-neon' });
  assert.equal(probeCalls, callsBeforeAuth + 1);
  clock += 60_000; // still within 120s authRejectedCooldownMs
  await ctrl.observeExhaustion({ accountId: 'epoch:3', accessToken: 'tok-3', model: 'gemini-neon' });
  assert.equal(probeCalls, callsBeforeAuth + 1, 'throttled during bounded auth-rejection cache');
  clock += 70_000; // past 120s authRejectedCooldownMs
  mode = 'ok';
  const resRecovered = await ctrl.observeExhaustion({ accountId: 'epoch:3', accessToken: 'tok-3', model: 'gemini-neon' });
  assert.equal(probeCalls, callsBeforeAuth + 2, 'recovers after bounded negative cache expires');
  assert.equal(resRecovered.resetAtIso, resetIso);

  ctrl.close();
});

test('direct-bridge #65 P1/P2 regressions: SSE comments-only hard quota, same-frame passive quota (0 probes), and auth-refresh tier-change cooldown re-check', async (t) => {
  let clock = Date.parse('2026-12-23T00:00:00.000Z');
  const passiveRefillSeconds = Math.floor(Date.parse('2026-12-23T01:30:00.000Z') / 1000);
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const config = { version: 1, bridgeId: 'bridge-quota-p1', port: 0, apiKey: 'gab_test_quota_p1' };
  let usageProbeCalls = 0;
  let scenario = 'comments_only_exhausted';

  const openTurn = makeMockOpenTurn((_token, opts) => {
    if (scenario === 'comments_only_exhausted') {
      return {
        events: (async function* () {
          await new Promise((r) => setTimeout(r, 40)); // let 15ms keepalive flush HTTP 200 + SSE comment
          throw Object.assign(new Error('HTTP 429'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 });
        })(),
        getSafeStatus: () => ({ httpStatus: 429, grpcStatus: 8, ended: true, receivedBytes: 0 }),
        cancel() {},
      };
    }
    if (scenario === 'same_frame_passive') {
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: buildDowngradeWithPassiveQuotaFrame(passiveRefillSeconds) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 64 }),
        cancel() {},
      };
    }
    if (scenario === 'auth_401_to_free_auto') {
      if (opts.modeCategory === 3) {
        return {
          events: (async function* () {
            yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
          })(),
          getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true, receivedBytes: 0 }),
          cancel() {},
        };
      }
    }
    return successTurn({ text: 'ok', mode: opts.modeCategory || 3 });
  });

  const origGetValid = authManager.getValidCredential;
  authManager.getValidCredential = async (opts) => {
    if (opts?.forceRefresh && scenario === 'auth_401_to_free_auto') {
      authManager.state.tier = 'free';
    }
    return origGetValid(opts);
  };

  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    version: '1.20.0',
    openTurn,
    now: () => clock,
    keepaliveHeadersDelayMs: 15,
    defaultQuotaCooldownMs: 60_000,
    maxQuotaCooldownMs: 15 * 60_000,
    fetchGoogleUsageInfo: async () => {
      usageProbeCalls++;
      return { payload: Buffer.from('probe') };
    },
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Current usage', providerPercent: 100, providerTimestamp: '2026-12-23T02:00:00.000Z' }],
    }),
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());
  const headers = { Authorization: `Bearer ${config.apiKey}` };

  // 1. P1: SSE comments-only keepalive -> NATIVE_QUOTA_EXHAUSTED emits terminal retryable:false & installs cooldown
  const sseRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.text, /"code":"NATIVE_QUOTA_EXHAUSTED"/);
  assert.match(sseRes.text, /"retryable":false/);
  assert.match(sseRes.text, /usage limit reached for gemini-neon/i);
  assert.equal(openTurn.calls.length, 1);

  // Next same-mode request is blocked locally with 0 upstream calls!
  const blockedRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'retry' }] },
  });
  assert.equal(blockedRes.status, 429);
  assert.equal(blockedRes.headers['x-should-retry'], 'false');
  assert.equal(openTurn.calls.length, 1);

  // 2. P2-4: Same-frame downgrade + passive quota refillAt uses passive reset time with 0 GetUsageInfo calls
  authManager.state.accountEpoch = 2;
  usageProbeCalls = 0;
  scenario = 'same_frame_passive';
  const passiveRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'passive' }] },
  });
  assert.equal(passiveRes.status, 429);
  assert.equal(usageProbeCalls, 0, 'passive quota on downgrade frame must avoid extra GetUsageInfo probe');
  assert.match(passiveRes.json?.error?.message, /resets in 1h 30m/i);

  // 3. P2-6: Auth refresh mapping tier pro -> free (gemini-neon -> gemini-auto) re-checks gemini-auto cooldown
  authManager.state.accountEpoch = 3;
  scenario = 'comments_only_exhausted';
  // First put gemini-auto into cooldown on epoch 3
  const autoExh = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'exh auto' }] },
  });
  assert.equal(autoExh.status, 429);
  const callsBeforeRefresh = openTurn.calls.length;

  // Now request gemini-neon (tier is pro, passes initial check -> 401 -> refresh flips to free -> gemini-auto -> blocked by cooldown!)
  scenario = 'auth_401_to_free_auto';
  const refreshBlocked = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'flip tier' }] },
  });
  assert.equal(refreshBlocked.status, 429);
  assert.equal(refreshBlocked.headers['x-should-retry'], 'false');
  assert.equal(openTurn.calls.length, callsBeforeRefresh + 1, 'must NOT dispatch gemini-auto after refresh when in cooldown');
});
