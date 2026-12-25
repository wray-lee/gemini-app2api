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
import {
  DEFAULT_SSE_PREFIX_BUFFER_BYTES,
  createOpenCodeFetch,
} from '../extensions/opencode/fetch.js';
import {
  installIsolatedOpenCodeHome,
  makeFrame,
  makeOAuthCred,
  makeOkTurn,
  makeTurnFromFrames,
  makeV2OAuthCred,
  parseSseChunks,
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

test('OpenCode SSE vs JSON parity (#68): holds <=2 KiB prefix and pending tool calls across 1a/1b/1c/1d retries and pre-commit errors', async () => {
  assert.equal(DEFAULT_SSE_PREFIX_BUFFER_BYTES, 2048);
  const paramSchema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false };
  const tools = [
    { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: paramSchema } },
    { type: 'function', function: { name: 'write_file', description: 'Write a file', parameters: paramSchema } },
  ];
  const callBlock = (name, p) => `\`\`\`tool_call\n${JSON.stringify({ name, arguments: { path: p } })}\n\`\`\``;
  const collectSse = async (res) => {
    const chunks = parseSseChunks(await res.text());
    return {
      text: chunks.map((c) => c.choices?.[0]?.delta?.content || '').join(''),
      calls: chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []),
      finishReason: chunks.map((c) => c.choices?.[0]?.finish_reason).find(Boolean) ?? null,
      hasIncomplete: chunks.some((c) => c.incomplete === true),
      hasError: chunks.some((c) => Boolean(c.error)),
    };
  };

  const fnOpts = (key, openTurn) => ({ resolveAccessToken: async () => `tok-68-${key}`, autoDeleteConversations: false, openTurn });

  // 1a (short preamble + truncated tool_call), 1b (valid call A + malformed call B), & 1c (tool_choice / parallel_tool_calls: false)
  for (const [label, extraReq, turn1, turn2, expectText, expectCalls] of [
    ['1a', {}, 'Checking file:\n```tool_call\n{"name":"read_file","arguments":{"path":"a.js"', `Verified:\n${callBlock('read_file', 'a.js')}`, 'Verified:\n', [['read_file', 'a.js']]],
    ['1b', {}, `${callBlock('read_file', 'a.js')}\n\`\`\`tool_call\n{"name":"read_file","arguments":{"path":"b\njs"}}\n\`\`\``, `${callBlock('read_file', 'a.js')}\n${callBlock('read_file', 'b.js')}`, '\n', [['read_file', 'a.js'], ['read_file', 'b.js']]],
    ['1c-required', { tool_choice: 'required' }, 'Checking a.js now.', callBlock('read_file', 'a.js'), '', [['read_file', 'a.js']]],
    ['1c-named', { tool_choice: { type: 'function', function: { name: 'write_file' } } }, `Read first.\n${callBlock('read_file', 'a.js')}`, callBlock('write_file', 'a.js'), '', [['write_file', 'a.js']]],
    ['1c-no-parallel', { parallel_tool_calls: false }, `${callBlock('read_file', 'a.js')}\n${callBlock('read_file', 'b.js')}`, callBlock('read_file', 'only.js'), '', [['read_file', 'only.js']]],
  ]) {
    for (const stream of [false, true]) {
      let attempts = 0;
      const fn = createOpenCodeFetch(fnOpts(label, () => makeOkTurn(++attempts === 1 ? turn1 : turn2)));
      const res = await postChat(fn, { model: 'gemini-neon', stream, tools, ...extraReq, messages: [{ role: 'user', content: label }] });
      assert.equal(res.status, 200, `${label} stream=${stream}`);
      assert.equal(attempts, 2, `${label} stream=${stream} must retry`);
      if (!stream) {
        const body = await res.json();
        assert.equal(body.choices[0].message.content, expectText || null);
        assert.deepEqual(body.choices[0].message.tool_calls.map((c) => [c.function.name, JSON.parse(c.function.arguments).path]), expectCalls);
        assert.equal(body.choices[0].finish_reason, 'tool_calls');
      } else {
        const sse = await collectSse(res);
        assert.equal(sse.text, expectText);
        assert.deepEqual(sse.calls.map((c) => [c.index, c.function.name, JSON.parse(c.function.arguments).path]), expectCalls.map(([n, p], i) => [i, n, p]));
        assert.equal(sse.finishReason, 'tool_calls');
        assert.equal(sse.hasIncomplete || sse.hasError, false);
      }
    }
  }

  // Unrecovered & interrupted parallel_tool_calls: false failures return HTTP 502 JSON error (never salvage Call A on retry exhaustion or timeout)
  for (const stream of [false, true]) {
    let attempts = 0;
    const fn = createOpenCodeFetch(fnOpts('par-fail', () => { attempts++; return makeOkTurn(`${callBlock('read_file', 'a.js')}\n${callBlock('read_file', 'b.js')}`); }));
    const res = await postChat(fn, { model: 'gemini-neon', stream, tools, parallel_tool_calls: false, messages: [{ role: 'user', content: 'two' }] });
    assert.equal(attempts, 3);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'PARALLEL_TOOL_CALLS_DISABLED');

    const stallFn = createOpenCodeFetch({
      ...fnOpts('par-stall', () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(`${callBlock('read_file', 'a.js')}\n${callBlock('read_file', 'b.js')}`, { complete: false }) };
          await new Promise(() => {});
        })(),
      })),
      timeoutMs: 60,
    });
    const stallRes = await postChat(stallFn, { model: 'gemini-neon', stream, tools, parallel_tool_calls: false, messages: [{ role: 'user', content: 'stall two' }] });
    assert.equal(stallRes.status, stream ? 502 : 504, `interrupted parallel_tool_calls:false stream=${stream} must not salvage Call A`);
    assert.equal((await stallRes.json()).error.code, stream ? 'PARALLEL_TOOL_CALLS_DISABLED' : 'NATIVE_TURN_TIMEOUT');
  }

  // 1d: short prefix (<2 KiB) followed by unrecovered upstream HTTP status (503 / 429) returns genuine HTTP error status JSON
  for (const [httpStatus, grpcStatus, expectedStatus, expectedCode, expectedAttempts] of [
    [503, 14, 503, 'NATIVE_UPSTREAM_UNAVAILABLE', 2],
    [429, 8, 429, 'NATIVE_RATE_LIMITED', 1],
  ]) {
    for (const stream of [false, true]) {
      let attempts = 0;
      const fn = createOpenCodeFetch(fnOpts('1d', () => {
        attempts++;
        return makeTurnFromFrames([{ type: 'frame', bytes: makeFrame('Working...', { complete: false }) }], { httpStatus, grpcStatus });
      }));
      const res = await postChat(fn, { model: 'gemini-neon', stream, messages: [{ role: 'user', content: 'status routing' }] });
      assert.equal(attempts, expectedAttempts);
      assert.equal(res.status, expectedStatus, `${expectedCode} stream=${stream}`);
      assert.match(res.headers.get('content-type') || '', /application\/json/);
      assert.equal((await res.json()).error.code, expectedCode);
    }
  }
});

test('OpenCode SSE prefix commit boundary (#68): >2 KiB live streaming disables retry, handles snapshot resets & fallback discard, and coexists with #67', async () => {
  const sseText = (wire) => parseSseChunks(wire).map((c) => c.choices?.[0]?.delta?.content || '').join('');
  let releaseUpstream;
  const holdUpstream = new Promise((r) => { releaseUpstream = r; });
  let liveAttempts = 0;
  const livePrefix = 'L'.repeat(2100);
  const liveFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-68-live',
    autoDeleteConversations: false,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        liveAttempts++;
        yield { type: 'frame', bytes: makeFrame(livePrefix, { id: 'resp-live', complete: false }) };
        await holdUpstream;
        yield { type: 'frame', bytes: makeFrame(`${livePrefix}\n\`\`\`tool_call\n{"name":"x"`, { id: 'resp-live', complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const liveRes = await postChat(liveFetch, {
    model: 'gemini-neon', stream: true,
    tools: [{ type: 'function', function: { name: 'x', parameters: { type: 'object', properties: {} } } }],
    messages: [{ role: 'user', content: 'stream >2k then fail' }],
  });
  assert.equal(liveRes.status, 200);
  const reader = liveRes.body.getReader();
  const dec = new TextDecoder();
  let wire = '';
  while (!wire.includes(livePrefix)) {
    const { value, done } = await reader.read();
    assert.equal(done, false, '>2 KiB prefix must flush before upstream finishes');
    wire += dec.decode(value, { stream: true });
  }
  releaseUpstream();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    wire += dec.decode(value, { stream: true });
  }
  assert.equal(liveAttempts, 1, 'committed >2 KiB stream must not retry');
  assert.match(wire, /TRUNCATED_TOOL_CALL[\s\S]*"incomplete":true/);

  // 2. Snapshot reset BEFORE 2 KiB commit discards draft cleanly; snapshot reset AFTER commit fails NON_MONOTONIC_NATIVE_RESPONSE
  const preResetFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-68-prereset', autoDeleteConversations: false,
    openTurn: () => makeTurnFromFrames([
      { type: 'frame', bytes: makeFrame('Draft prefix to discard.', { id: 'snap-pre', complete: false }) },
      { type: 'frame', bytes: makeFrame('Final revised answer.', { id: 'snap-pre', complete: true }) },
    ]),
  });
  const preResetRes = await postChat(preResetFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'revise' }] });
  assert.equal(preResetRes.status, 200);
  assert.equal(sseText(await preResetRes.text()), 'Final revised answer.');

  const postResetFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-68-postreset', ssePrefixBufferBytes: 64, autoDeleteConversations: false,
    openTurn: () => makeTurnFromFrames([
      { type: 'frame', bytes: makeFrame('Committed_'.repeat(10), { id: 'snap-post', complete: false }) },
      { type: 'frame', bytes: makeFrame('Rewritten incompatible snapshot', { id: 'snap-post', complete: true }) },
    ]),
  });
  const postResetRes = await postChat(postResetFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'rewrite' }] });
  assert.equal(postResetRes.status, 200);
  assert.match(await postResetRes.text(), /NON_MONOTONIC_NATIVE_RESPONSE/);

  // 3. Continuation delta fallback discards uncommitted <2 KiB delta fragment before Full Replay
  const contSeedFrame = m(1014, m(1, Buffer.concat([m(1, Buffer.from('c_68_seed')), m(2, Buffer.from('tok_68'))])));
  let fbCalls = 0;
  const fbFetch = createOpenCodeFetch({
    prefixCache: true, autoDeleteConversations: false,
    resolveAccessToken: async () => ({ accessToken: 'tok-68-fb', subscriptionTier: 'pro', accountEpoch: 0 }),
    openTurn: (_tok, opts) => ({
      cancel() {},
      events: (async function* () {
        if (++fbCalls > 0 && opts.continuation) {
          yield { type: 'frame', bytes: contSeedFrame };
          yield { type: 'frame', bytes: makeFrame('Stale delta fragment ', { complete: false }) };
          yield { type: 'end', httpStatus: 500, grpcStatus: 13 };
          return;
        }
        yield { type: 'frame', bytes: contSeedFrame };
        yield { type: 'frame', bytes: makeFrame(fbCalls === 1 ? 'Seeded OK' : 'Fresh replay OK', { complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  assert.equal((await postChat(fbFetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Seed' }] })).status, 200);
  const fbRes = await postChat(fbFetch, {
    model: 'gemini-neon', stream: true,
    messages: [{ role: 'user', content: 'Seed' }, { role: 'assistant', content: 'Seeded OK' }, { role: 'user', content: 'Next' }],
  });
  assert.equal(fbRes.status, 200);
  assert.equal(fbRes.headers.get('x-gemini-prefix-cache'), 'fallback');
  assert.equal(sseText(await fbRes.text()), 'Fresh replay OK');

  // 4. #67 soft-error prefix hold coexists with 2 KiB buffer: retries cleanly on recovery and returns HTTP 502 JSON on unrecovered soft-error
  const softOffer = 'I seem to be encountering an error. Can I try something else for you?';
  let softOpens = 0;
  const softRecoverFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-68-soft', autoDeleteConversations: false,
    openTurn: () => (++softOpens === 1
      ? makeTurnFromFrames([{ type: 'frame', bytes: makeFrame(softOffer.slice(0, 24), { complete: false }) }, { type: 'frame', bytes: makeFrame(softOffer, { complete: true }) }])
      : makeOkTurn('Clean answer after soft-error retry.')),
  });
  const softRecoverRes = await postChat(softRecoverFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'go' }] });
  assert.equal(softRecoverRes.status, 200);
  assert.equal(softOpens, 2);
  assert.equal(sseText(await softRecoverRes.text()), 'Clean answer after soft-error retry.');

  let softFailOpens = 0;
  const softFailFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-68-soft-fail', autoDeleteConversations: false,
    openTurn: () => { softFailOpens++; return makeOkTurn(softOffer); },
  });
  const softFailRes = await postChat(softFailFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'go' }] });
  assert.equal(softFailOpens, 2);
  assert.equal(softFailRes.status, 502);
  assert.equal((await softFailRes.json()).error.code, 'NATIVE_SOFT_ERROR_RESPONSE');

  // 5. External callerSignal abort during post-validation staged SSE flush stops immediately without emitting remaining calls or [DONE]
  const abortCtrl = new AbortController();
  const pausedFlushFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-68-abort-flush',
    autoDeleteConversations: false,
    keepaliveMs: 0,
    sseHighWaterBytes: 128,
    sseMaxBufferedBytes: 64 * 1024,
    openTurn: () => makeTurnFromFrames([
      { type: 'frame', bytes: makeFrame('B'.repeat(400), { complete: false }) },
      { type: 'frame', bytes: makeFrame(`${'B'.repeat(400)}\n${'C'.repeat(400)}\n\`\`\`tool_call\n{"name":"x","arguments":{}}\n\`\`\``, { complete: true }) },
    ]),
  });
  const pausedRes = await postChat(
    pausedFlushFetch,
    {
      model: 'gemini-neon', stream: true,
      tools: [{ type: 'function', function: { name: 'x', parameters: { type: 'object', properties: {} } } }],
      messages: [{ role: 'user', content: 'abort post-validation flush' }],
    },
    { signal: abortCtrl.signal },
  );
  assert.equal(pausedRes.status, 200);
  abortCtrl.abort(new Error('caller cancelled during staged flush'));
  const pausedReader = pausedRes.body.getReader();
  let leakedAfterAbort = '';
  const abortDec = new TextDecoder();
  await assert.rejects(async () => {
    for (;;) {
      const { value, done } = await pausedReader.read();
      if (done) break;
      leakedAfterAbort += abortDec.decode(value, { stream: true });
    }
  }, /caller cancelled during staged flush/);
  assert.doesNotMatch(leakedAfterAbort, /"tool_calls"|\[DONE\]/);

  // 6. Pre-aborted callerSignal returns HTTP 499 JSON immediately, and default openTurn wrapper dispatches defaultOpenDirectTurn offline
  const preAborted = new AbortController();
  preAborted.abort(new Error('pre-aborted'));
  const preAbortRes = await postChat(pausedFlushFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'abort' }] }, { signal: preAborted.signal });
  assert.equal(preAbortRes.status, 499);
  assert.equal((await preAbortRes.json()).error.code, 'NATIVE_TURN_ABORTED');

  const envDefaultTurnFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'invalid token with spaces',
    autoDeleteConversations: false,
    env: { OPENCODE_GEMINI_REQUEST_GZIP: '1' },
  });
  const envRes = await postChat(envDefaultTurnFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'offline default turn' }] });
  assert.equal(envRes.status, 503);
  assert.equal((await envRes.json()).error.code, 'NATIVE_CREDENTIAL_REQUIRED');
});
