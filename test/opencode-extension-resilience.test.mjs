import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/plugin.js';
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
  installIsolatedOpenCodeHome,
  makeFrame,
  makeOAuthCred,
  makeOkTurn,
  makeTurnFromFrames,
  makeV2OAuthCred,
  postChat,
  setupV2TestBridge,
} from './helpers/opencode-extension-helpers.mjs';

installIsolatedOpenCodeHome();

test('OpenCode surfaces sanitized upstream grpc-message on NATIVE_PRECONDITION_REQUIRED (JSON + pre-output stream + mid-stream SSE), returns 412 + x-should-retry: false, and never retries internally', async () => {
  const { extractSafeUpstreamMessage } = await import('../src/gateway/native-evidence.mjs');
  assert.equal(
    extractSafeUpstreamMessage(
      { nativeEvidence: { upstreamMessage: 'Before proceeding\r\naccept ToS for user@example.com https://gemini.google.com/tos ya29.secretToken\x7f\x9b31m' } },
      { singleLine: true },
    ),
    'Before proceeding accept ToS for [email redacted] [URL redacted] [credential redacted]31m',
  );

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
        return makeTurnFromFrames([], { httpStatus: 200, grpcStatus: 9, grpcMessage });
      },
    });
    const res = await postChat(fn, { model: 'gemini-helium', stream, messages: [{ role: 'user', content: 'Reply only with OK.' }] });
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

  // Mid-stream SSE error after initial output also surfaces sanitized nativeEvidence.upstreamMessage
  const midStreamFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-mid', subscriptionTier: 'pro' }),
    keepaliveMs: 0,
    openTurn: () =>
      makeTurnFromFrames(
        [{ type: 'frame', bytes: makeFrame('A'.repeat(2100), { id: 'resp-mid', complete: false, attribution: 'Used 4 Hydrogen model', mode: 1, thinking: 2 }) }],
        { httpStatus: 200, grpcStatus: 9, grpcMessage: 'Midstream precondition for alice@example.com' },
      ),
  });
  const midRes = await postChat(midStreamFetch, { model: 'gemini-helium', stream: true, messages: [{ role: 'user', content: 'Stream test' }] });
  assert.equal(midRes.status, 200);
  const sseText = await midRes.text();
  assert.match(sseText, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(sseText, /Midstream precondition for \[email redacted\]/);
  assert.doesNotMatch(sseText, /alice@example\.com/);
});

test('OpenCode fetch surfaces History-ON guidance on MODEL_DOWNGRADE_REJECTED', async () => {
  const ocFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-off',
    openTurn: () => makeOkTurn('downgraded to auto', { mode: 6, thinking: 0, attribution: 'Used auto model selection' }),
  });
  const res = await postChat(ocFetch, { model: 'gemini-helium', stream: false, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  const body = await res.json();
  assert.equal(body?.error?.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.match(body?.error?.message || '', /myactivity\.google\.com\/product\/gemini/);
  assert.match(body?.error?.message || '', /gemini-app\/gemini-auto/);
});

test('OpenCode fetch marks UNSUPPORTED_NATIVE_TOOL_REPORT and UNSUPPORTED_NATIVE_TOOL_EVENT non-retryable (422 + x-should-retry: false) with actionable guidance (#62)', async () => {
  const reportFrame = m(1003, m(1, Buffer.concat([
    m(1, m(2, m(1, Buffer.from('Drawing...')))),
    m(8, m(2, Buffer.concat([m(1, Buffer.from('image_generation')), v(3, 4)]))),
    v(41, 3),
    v(42, 2),
    v(9, 1),
    m(14, Buffer.from('Used 4 Neon High model')),
  ])));
  const eventFrame = m(1003, m(1, Buffer.concat([
    m(1, m(2, m(1, Buffer.from('Tool op')))),
    m(7, Buffer.alloc(0)),
    v(41, 3),
    v(42, 2),
    v(9, 1),
    m(14, Buffer.from('Used 4 Neon High model')),
  ])));

  for (const [label, frameBytes, expectedCode] of [
    ['report', reportFrame, 'UNSUPPORTED_NATIVE_TOOL_REPORT'],
    ['event', eventFrame, 'UNSUPPORTED_NATIVE_TOOL_EVENT'],
  ]) {
    for (const stream of [false, true]) {
      let openCalls = 0;
      const ocFetch = createOpenCodeFetch({
        resolveAccessToken: async () => 'tok-tool',
        openTurn: () => {
          openCalls++;
          return makeTurnFromFrames([{ type: 'frame', bytes: frameBytes }]);
        },
      });
      const res = await postChat(ocFetch, {
        model: 'gemini-neon',
        stream,
        messages: [{ role: 'user', content: 'Draw an apple' }],
      });
      assert.equal(res.status, 422, `${label} stream=${stream} should return 422`);
      assert.equal(res.headers.get('x-should-retry'), 'false', `${label} stream=${stream} must set x-should-retry: false`);
      assert.equal(openCalls, 1, `${label} stream=${stream} must not retry internally`);
      const body = await res.json();
      assert.equal(body?.error?.code, expectedCode);
      assert.match(body?.error?.message || '', /built-in native tool/i);
    }
  }
});

test('OpenCode REQUEST_DEADLINE: reports 504 phase diagnostic before output, during auth resolution, and on slow JSON turns', async () => {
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
  const preRes = await postChat(preTimeoutFetch, { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }], stream: true });
  assert.equal(preRes.status, 504);
  const { error } = await preRes.json();
  assert.equal(error.code, 'NATIVE_TURN_TIMEOUT');
  assert.match(error.message, /during read\./);

  // 2. REQUEST_DEADLINE during resolveAccessToken returns 504 NATIVE_TURN_TIMEOUT (not 401)
  const authDeadlineFetch = createOpenCodeFetch({
    timeoutMs: 35,
    resolveAccessToken: ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    openTurn: () => { throw new Error('must not reach openTurn'); },
  });
  const keepLoopAlive = setTimeout(() => {}, 500);
  let authDeadlineRes;
  try {
    authDeadlineRes = await postChat(authDeadlineFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'slow auth' }] });
  } finally {
    clearTimeout(keepLoopAlive);
  }
  assert.equal(authDeadlineRes.status, 504);
  assert.equal((await authDeadlineRes.json()).error.code, 'NATIVE_TURN_TIMEOUT');

  // 3. Non-streaming JSON enforces a request-wide deadline across slow credential resolution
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
  const slowJsonRes = await postChat(slowJsonFetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'slow json' }] });
  assert.equal(slowJsonRes.status, 504);
  assert.equal((await slowJsonRes.json()).error.code, 'NATIVE_TURN_TIMEOUT');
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
  const makeV1 = (env = {}, extra = {}) =>
    createGeminiAppOpenCodePlugin({
      env,
      ...extra,
      fetchGoogleSubscription: async () => ({ payload: v(21, 3) }),
      openTurn: (_tok, opts) => {
        observedTimeouts.push(opts.timeoutMs);
        return makeOkTurn('OK');
      },
    });
  const getAuth = async () => makeOAuthCred({ refresh: 'r-timeout', access: 'a-timeout' });
  const runTurn = async (loaded) => {
    const res = await postChat(loaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
  };

  await runTurn(await (await makeV1({})({})).auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 300_000);

  await runTurn(await (await makeV1({ [OPENCODE_TIMEOUT_MS_ENV]: '480000' })({})).auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 480_000);

  await runTurn(await (await makeV1({ [OPENCODE_TIMEOUT_MS_ENV]: '480000' })({}, { timeoutMs: '999999' })).auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 480_000);

  const hostHooks = await makeV1({ [OPENCODE_TIMEOUT_MS_ENV]: '480000' })({}, { timeoutMs: 540_000 });
  await runTurn(await hostHooks.auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 540_000);

  await runTurn(await hostHooks.auth.loader(getAuth, { options: { timeoutMs: 600_000 } }));
  assert.equal(observedTimeouts.at(-1), 600_000);
  await runTurn(await hostHooks.auth.loader(getAuth, { options: { timeoutMs: 500 } }));
  assert.equal(observedTimeouts.at(-1), 540_000);

  await runTurn(await (await makeV1({ [OPENCODE_TIMEOUT_MS_ENV]: '480000' }, { timeoutMs: 600_001 })({})).auth.loader(getAuth, {}));
  assert.equal(observedTimeouts.at(-1), 480_000);

  // V2 propagates GEMINI_OPENCODE_TIMEOUT_MS to both provider.settings.timeout and openTurn timeoutMs
  const v2Observed = [];
  const v2Bridge = await setupV2TestBridge(
    {
      env: { [OPENCODE_TIMEOUT_MS_ENV]: '600000' },
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_tok, opts) => { v2Observed.push(opts.timeoutMs); return makeOkTurn('V2 timeout ok'); },
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-v2-timeout', access: 'a-v2-timeout' }) },
  );
  try {
    assert.equal(v2Bridge.providerEntry.info.settings.timeout, 600_000);
    const v2Res = await v2Bridge.callBridge({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'v2 timeout' }] });
    assert.equal(v2Res.status, 200);
    assert.equal(v2Observed.at(-1), 600_000);
  } finally {
    await v2Bridge.cleanup();
  }

  const v2BadDep = await setupV2TestBridge(
    {
      env: { [OPENCODE_TIMEOUT_MS_ENV]: '480000' },
      timeoutMs: 600_001,
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_tok, opts) => { v2Observed.push(opts.timeoutMs); return makeOkTurn('OK'); },
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-v2-bad-dep', access: 'a-v2-bad-dep' }) },
  );
  try {
    assert.equal(v2BadDep.providerEntry.info.settings.timeout, 480_000);
  } finally {
    await v2BadDep.cleanup();
  }
});
