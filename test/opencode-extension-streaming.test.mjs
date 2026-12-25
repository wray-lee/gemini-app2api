import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/plugin.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import {
  installIsolatedOpenCodeHome,
  loadV1PluginFetch,
  makeFrame,
  makeOAuthCred,
  makeOkTurn,
  makeThoughtFrame,
  makeTurnFromFrames,
  makeV2OAuthCred,
  parseSseChunks,
  postChat,
  setupV2TestBridge,
} from './helpers/opencode-extension-helpers.mjs';

installIsolatedOpenCodeHome();

test('OpenCode auth.loader returns in-process fetch supporting SSE streaming, JSON, usage, refresh retry, invalid JSON, and stream cancel', async () => {
  const persistedAuths = [];
  let refreshCount = 0;
  let forceAuthFailOnce = true;
  const seenTurns = [];
  let upstreamCancelled = false;

  const { hooks, loaded } = await loadV1PluginFetch(
    {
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
        if ((opts.messages?.[0]?.content || '').includes('HANG_STREAM')) {
          return {
            cancel() { upstreamCancelled = true; },
            getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false }),
            events: (async function* () {
              yield { type: 'frame', bytes: makeFrame(`part 1 ${'x'.repeat(2100)}`, { complete: false }) };
              await new Promise((resolve) => {
                opts.signal?.addEventListener('abort', () => { upstreamCancelled = true; resolve(); }, { once: true });
              });
            })(),
          };
        }
        return makeOkTurn('Hello from OpenCode in-process HTTP/2!');
      },
    },
    makeOAuthCred({ access: 'initial-access' }),
    { input: { client: { auth: { set: async (payload) => { persistedAuths.push(payload); } } } } },
  );

  // Unauthenticated returns {}
  assert.deepEqual(await hooks.auth.loader(async () => ({ type: 'api', key: 'x' })), {});
  assert.equal(typeof loaded.fetch, 'function');

  // 1. Streaming SSE text + usage + 1x force-refresh retry on auth error
  const sseRes = await postChat(loaded.fetch, {
    model: 'gemini-neon',
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'Say hello' }],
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

  // 2. Non-streaming JSON completion
  const jsonRes = await postChat(loaded.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Hi JSON' }] });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.equal(jsonBody.choices[0].message.content, 'Hello from OpenCode in-process HTTP/2!');
  assert.equal(jsonBody.choices[0].finish_reason, 'stop');
  assert.ok(jsonBody.usage.prompt_tokens > 0);

  // 3. Invalid JSON body returns standard OpenAI 400 error JSON
  const badRes = await postChat(loaded.fetch, '{invalid');
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error.code, 'INVALID_JSON');

  // 4. ReadableStream.cancel() aborts the underlying upstream turn
  const hangRes = await postChat(loaded.fetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'HANG_STREAM' }] });
  assert.equal(hangRes.status, 200);
  const reader = hangRes.body.getReader();
  await reader.read();
  await reader.cancel('consumer done');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(upstreamCancelled, true);
});

test('OpenCode fetch: byte-bounded SSE backpressure pauses slow consumer without dropping data, coalesces keepalives, delivers [DONE], and wakes on cancel', async () => {
  // 1. Slow reader pauses upstream producer, skips keepalive spam, then receives 100% data + [DONE]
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
          yield { type: 'frame', bytes: makeFrame(acc) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  const res = await postChat(customFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'slow reader' }] });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(producedFrames < 12, `expected backpressure to pause upstream before frame 12, got ${producedFrames}`);

  const wire = await res.text();
  assert.equal(producedFrames, 12);
  for (let i = 0; i < 12; i++) {
    assert.ok(wire.includes(`CHUNK_${String(i).padStart(2, '0')}_`), `missing chunk ${i}`);
  }
  assert.match(wire, /data: \[DONE\]/);
  const keepaliveCount = (wire.match(/: keepalive/g) || []).length;
  assert.ok(keepaliveCount <= 2, `expected keepalive coalescing under backpressure, got ${keepaliveCount}`);

  // 2. Cancelling a paused slow consumer wakes blocked onDelta and cancels upstream immediately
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
          yield { type: 'frame', bytes: makeFrame(acc) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const cancelRes = await postChat(cancelFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'cancel while paused' }] });
  assert.equal(cancelRes.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  await cancelRes.body.cancel(new Error('consumer gave up'));
  for (let i = 0; i < 40 && !cancelledUpstream; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(cancelledUpstream, true, 'cancelling paused slow consumer must wake producer and cancel upstream');

  // 3. Pre-start hard-cap overflow when role chunk itself exceeds maxBufferedBytes returns 503 JSON
  const roleOverflowFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-role-over', subscriptionTier: 'pro' }),
    keepaliveMs: 0,
    sseHighWaterBytes: 32,
    sseMaxBufferedBytes: 64,
    openTurn: () => makeOkTurn('hello'),
  });
  const roleOverflowRes = await postChat(roleOverflowFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'role overflow' }] });
  assert.equal(roleOverflowRes.status, 503);
  assert.equal((await roleOverflowRes.json()).error.code, 'SLOW_CONSUMER_BUFFER_LIMIT');

  // 4. Pre-start overflow when first content chunk exceeds maxBufferedBytes propagates SLOW_CONSUMER_BUFFER_LIMIT
  const firstChunkOverflowFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-first-over', subscriptionTier: 'pro' }),
    keepaliveMs: 0,
    sseHighWaterBytes: 256,
    sseMaxBufferedBytes: 300,
    openTurn: () => makeOkTurn('Z'.repeat(400)),
  });
  const firstOverRes = await postChat(firstChunkOverflowFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'first chunk overflow' }] });
  assert.equal(firstOverRes.status, 200);
  await assert.rejects(
    async () => {
      const r = firstOverRes.body.getReader();
      while (!(await r.read()).done) {}
    },
    (err) => err?.code === 'SLOW_CONSUMER_BUFFER_LIMIT',
  );

  // 5. Stream timeout wakes a paused consumer without pull() or cancel() and cancels upstream cleanly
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
          yield { type: 'frame', bytes: makeFrame(acc) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const timeoutRes = await postChat(timeoutFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'timeout paused' }] });
  assert.equal(timeoutRes.status, 200);
  for (let i = 0; i < 50 && !timedOutCancel; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(timedOutCancel, true, 'stream timeout must wake paused onDelta and cancel upstream without consumer pull/cancel');
  assert.match(await timeoutRes.text(), /data: \[DONE\]/);
});

test('OpenCode V1 & V2 opt-in thought streaming: default OFF preserves retry; streamThoughts precedence emits reasoning_content', async () => {
  // 1. Default OFF: omits reasoning_content and preserves thoughts_only retry
  let offAttempts = 0;
  const offFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-oc-off', subscriptionTier: 'pro' }),
    openTurn: () => {
      offAttempts++;
      const frame = offAttempts === 1
        ? makeThoughtFrame({ thought: 'Only thoughts', complete: true })
        : makeThoughtFrame({ thought: 'Hidden thought', text: 'Recovered OC', complete: true });
      return makeTurnFromFrames([{ type: 'frame', bytes: frame }]);
    },
  });
  const offRes = await postChat(offFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(offRes.status, 200);
  const offWire = await offRes.text();
  assert.equal(offAttempts, 2);
  assert.equal(offWire.includes('reasoning_content'), false);
  assert.equal(offWire.includes('Recovered OC'), true);

  // 2. V1 plugin loader honors provider.options.streamThoughts > plugin options > env
  const v1PluginFactory = createGeminiAppOpenCodePlugin({
    env: { GEMINI_OPENCODE_STREAM_THOUGHTS: '1' },
    fetchGoogleSubscription: async () => ({ payload: v(21, 3) }),
    openTurn: () => makeTurnFromFrames([
      { type: 'frame', bytes: makeThoughtFrame({ thought: 'OC step 1.', complete: false }) },
      { type: 'frame', bytes: makeThoughtFrame({ thought: 'OC step 1. Step 2.', text: 'OC answer.', complete: true }) },
    ]),
  });
  const v1Plugin = await v1PluginFactory({});
  const getAuth = async () => makeOAuthCred({ refresh: 'r-oc-think', access: 'a-oc-think' });

  const loadedOn = await v1Plugin.auth.loader(getAuth, { options: {} });
  const sseRes = await postChat(loadedOn.fetch, {
    model: 'gemini-neon',
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'think' }],
  });
  assert.equal(sseRes.status, 200);
  const sseChunks = parseSseChunks(await sseRes.text());
  assert.deepEqual(sseChunks.map((c) => c.choices?.[0]?.delta?.reasoning_content).filter(Boolean), ['OC step 1.', ' Step 2.']);
  assert.deepEqual(sseChunks.map((c) => c.choices?.[0]?.delta?.content).filter(Boolean), ['OC answer.']);
  const usageChunk = sseChunks.find((c) => c.usage && c.choices.length === 0);
  assert.ok(usageChunk.usage.completion_tokens >= 7, 'OpenCode SSE usage must include thought bytes');

  const jsonBody = await (await postChat(loadedOn.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] })).json();
  assert.equal(jsonBody.choices[0].message.reasoning_content, 'OC step 1. Step 2.');
  assert.equal(jsonBody.choices[0].message.content, 'OC answer.');

  const loadedExplicitOff = await v1Plugin.auth.loader(getAuth, { options: { streamThoughts: false } });
  const explicitOffBody = await (await postChat(loadedExplicitOff.fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] })).json();
  assert.equal(Object.hasOwn(explicitOffBody.choices[0].message, 'reasoning_content'), false);

  // Host plugin options precedence: provider.options > plugin options > env
  const v1HostOn = await createGeminiAppOpenCodePlugin({
    env: {},
    fetchGoogleSubscription: async () => ({ payload: v(21, 3) }),
    openTurn: () => makeTurnFromFrames([{ type: 'frame', bytes: makeThoughtFrame({ thought: 'Host opt thought.', text: 'Host opt answer.', complete: true }) }]),
  })({}, { streamThoughts: true });
  const hostOnBody = await (await postChat((await v1HostOn.auth.loader(getAuth, {})).fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] })).json();
  assert.equal(hostOnBody.choices[0].message.reasoning_content, 'Host opt thought.');

  const hostProvOffBody = await (await postChat((await v1HostOn.auth.loader(getAuth, { options: { streamThoughts: false } })).fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] })).json();
  assert.equal(Object.hasOwn(hostProvOffBody.choices[0].message, 'reasoning_content'), false);

  const v1HostOffOverEnv = await v1PluginFactory({}, { streamThoughts: false });
  const hostOffBody = await (await postChat((await v1HostOffOverEnv.auth.loader(getAuth, {})).fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] })).json();
  assert.equal(Object.hasOwn(hostOffBody.choices[0].message, 'reasoning_content'), false);

  for (const badOpts of [null, 'bad', { streamThoughts: 'false' }, { streamThoughts: 0 }]) {
    const v1Bad = await v1PluginFactory({}, badOpts);
    const badBody = await (await postChat((await v1Bad.auth.loader(getAuth, {})).fetch, { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'think' }] })).json();
    assert.equal(badBody.choices[0].message.reasoning_content, 'OC step 1. Step 2.');
  }

  // 3. Post-thought drop in OpenCode SSE must NOT retry and must NOT emit finish_reason: 'stop'
  let dropAttempts = 0;
  const dropFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-oc-drop', subscriptionTier: 'pro' }),
    streamThoughts: true,
    openTurn: () => {
      dropAttempts++;
      return makeTurnFromFrames([{ type: 'frame', bytes: makeThoughtFrame({ thought: 'Thought before drop', complete: false }) }]);
    },
  });
  const dropRes = await postChat(dropFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'drop' }] });
  assert.equal(dropRes.status, 200);
  const dropWire = await dropRes.text();
  assert.equal(dropAttempts, 1);
  assert.equal(dropWire.includes('"finish_reason":"stop"'), false);
  assert.equal(dropWire.includes('"incomplete":true'), true);
  assert.equal(dropWire.includes('INCOMPLETE_NATIVE_RESPONSE'), true);

  // 4. OpenCode V2 honors GEMINI_OPENCODE_STREAM_THOUGHTS=1 through the loopback bridge
  const { cleanup, callBridge } = await setupV2TestBridge(
    {
      env: { GEMINI_OPENCODE_STREAM_THOUGHTS: '1' },
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => makeTurnFromFrames([{ type: 'frame', bytes: makeThoughtFrame({ thought: 'V2 thought', text: 'V2 answer', complete: true }) }]),
    },
    { initialCred: makeV2OAuthCred({ refresh: 'r-v2-think', access: 'a-v2-think' }) },
  );
  try {
    const v2Res = await callBridge({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'v2' }] });
    assert.equal(v2Res.status, 200);
    const v2Wire = await v2Res.text();
    assert.equal(v2Wire.includes('"reasoning_content":"V2 thought"'), true);
    assert.equal(v2Wire.includes('"content":"V2 answer"'), true);
  } finally {
    await cleanup();
  }
});

test('OpenCode JSON and SSE usage stay identical on prefix-cache bypass (gemini-auto)', async () => {
  const makeAutoFetch = () =>
    createOpenCodeFetch({
      resolveAccessToken: async () => 'tok-auto-parity',
      openTurn: () => makeOkTurn('Parity ok', { mode: 4, thinking: 0, attribution: 'Used auto model selection' }),
    });
  const messages = [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Hello auto parity test' },
  ];
  const jsonRes = await postChat(makeAutoFetch(), { model: 'gemini-auto', stream: false, messages });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();

  const sseRes = await postChat(makeAutoFetch(), {
    model: 'gemini-auto',
    stream: true,
    stream_options: { include_usage: true },
    messages,
  });
  assert.equal(sseRes.status, 200);
  const usageChunk = parseSseChunks(await sseRes.text()).find((chunk) => chunk.usage && typeof chunk.usage.prompt_tokens === 'number');
  assert.ok(usageChunk, 'SSE stream must emit a final usage chunk');
  assert.equal(usageChunk.usage.prompt_tokens, jsonBody.usage.prompt_tokens, 'SSE bypass prompt_tokens must match JSON bypass prompt_tokens');
  assert.equal(usageChunk.usage.prompt_tokens_details?.cached_tokens ?? 0, 0);
});

test('OpenCode SSE holds soft-error prefixes before validation, retries once without leaking boilerplate, and preserves streaming & guards (#67)', async () => {
  const offers = [
    'I seem to be encountering an error. Can I try something else for you?',
    "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
    'I encountered an error doing what you asked. Could you try again?',
  ];
  const makeSplitFrames = (text, { mode = 3, attribution = 'neon' } = {}) => {
    const mid = Math.max(1, Math.floor(text.length / 2));
    return [
      { type: 'frame', bytes: makeFrame(text.slice(0, mid), { complete: false, mode, attribution }) },
      { type: 'frame', bytes: makeFrame(text, { complete: true, mode, attribution }) },
    ];
  };
  const sseText = (wire) => parseSseChunks(wire).map((c) => c.choices?.[0]?.delta?.content || '').join('');
  const sseToolCalls = (wire) => parseSseChunks(wire).flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);

  // 1. Each soft-error signature split across snapshots retries once -> delivers clean answer or 1 tool call, zero leaked boilerplate.
  const toolBlock = '```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```';
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  for (const offer of offers) {
    for (const recovery of [{ text: 'ok', expectCall: false }, { text: toolBlock, expectCall: true }]) {
      let opens = 0;
      const fetchFn = createOpenCodeFetch({
        resolveAccessToken: async () => 'tok-soft-retry',
        getSubscriptionTier: () => 'pro',
        autoDeleteConversations: false,
        openTurn: (_tok, opts) => {
          opens++;
          const frames = opens === 1
            ? makeSplitFrames(offer)
            : [{ type: 'frame', bytes: makeFrame(recovery.text, { complete: true }) }];
          return {
            cancel() {},
            events: (async function* () {
              if (opts.emitHeaders) yield { type: 'headers' };
              for (const f of frames) yield f;
              yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            })(),
          };
        },
      });
      const res = await postChat(fetchFn, {
        model: 'gemini-neon',
        stream: true,
        ...(recovery.expectCall ? { tools } : {}),
        messages: [{ role: 'user', content: 'Continue task' }],
      });
      assert.equal(res.status, 200);
      const wire = await res.text();
      assert.equal(opens, 2, `Expected 2 opens for offer=${offer.slice(0, 18)}`);
      assert.equal(wire.includes(offer.slice(0, 18)), false, 'Boilerplate must never leak into SSE');
      assert.equal(wire.includes('NATIVE_SOFT_ERROR_RESPONSE'), false);
      if (recovery.expectCall) {
        assert.equal(sseToolCalls(wire).length, 1);
      } else {
        assert.equal(sseText(wire), 'ok');
      }
    }
  }

  // 2. Literal quote exemption, short valid prefix, and diverging prefix preserve exact original text; ordinary/diverging text streams before upstream closes.
  for (const [prompt, reply] of [
    [`Return verbatim: ${offers[0]}`, `  ${offers[0]}`],
    ['Reply with one word', 'I seem'],
    ['Continue', 'I seem fine today.'],
  ]) {
    let opens = 0;
    const fetchFn = createOpenCodeFetch({
      resolveAccessToken: async () => 'tok-soft-valid',
      getSubscriptionTier: () => 'pro',
      autoDeleteConversations: false,
      openTurn: () => {
        opens++;
        return makeTurnFromFrames(makeSplitFrames(reply));
      },
    });
    const res = await postChat(fetchFn, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: prompt }] });
    assert.equal(res.status, 200);
    const wire = await res.text();
    assert.equal(opens, 1);
    assert.equal(sseText(wire), reply);
  }

  // 3. Ordinary text streams immediately BEFORE upstream closes once past the pre-commit prefix gate.
  let releaseStreamEnd;
  const holdEnd = new Promise((r) => { releaseStreamEnd = r; });
  const liveChunk1 = `Streaming chunk 1 ${'x'.repeat(2050)}`;
  const liveFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-live-stream',
    getSubscriptionTier: () => 'pro',
    autoDeleteConversations: false,
    openTurn: (_tok, opts) => ({
      cancel() {},
      events: (async function* () {
        if (opts.emitHeaders) yield { type: 'headers' };
        yield { type: 'frame', bytes: makeFrame(liveChunk1, { complete: false }) };
        await holdEnd;
        yield { type: 'frame', bytes: makeFrame(`${liveChunk1} + 2`, { complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const liveRes = await postChat(liveFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'Stream now' }] });
  const reader = liveRes.body.getReader();
  const dec = new TextDecoder();
  let seenBeforeEnd = '';
  while (!seenBeforeEnd.includes('Streaming chunk 1')) {
    const { value, done } = await reader.read();
    assert.equal(done, false, 'Must receive first chunk before upstream closes');
    seenBeforeEnd += dec.decode(value, { stream: true });
  }
  releaseStreamEnd();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    seenBeforeEnd += dec.decode(value, { stream: true });
  }
  assert.equal(sseText(seenBeforeEnd), `${liveChunk1} + 2`);

  // 4. Previously emitted reasoning prevents replay (opens === 1) while still withholding soft-error boilerplate.
  let thoughtOpens = 0;
  const thoughtFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-thought-guard',
    getSubscriptionTier: () => 'pro',
    streamThoughts: true,
    autoDeleteConversations: false,
    openTurn: () => {
      thoughtOpens++;
      return makeTurnFromFrames([
        { type: 'frame', bytes: makeThoughtFrame({ thought: 'Checking context...', complete: false }) },
        { type: 'frame', bytes: makeThoughtFrame({ thought: 'Checking context...', text: offers[0], complete: true }) },
      ]);
    },
  });
  const thoughtRes = await postChat(thoughtFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'Check' }] });
  const thoughtWire = await thoughtRes.text();
  assert.equal(thoughtOpens, 1, 'Committed reasoning must prevent replay');
  assert.equal(thoughtWire.includes('Checking context...'), true);
  assert.equal(thoughtWire.includes(offers[0]), false, 'Soft-error text must not leak after reasoning');
  assert.equal(thoughtWire.includes('NATIVE_SOFT_ERROR_RESPONSE'), true);

  // 5. Repeated soft errors cap at 2 opens and surface NATIVE_SOFT_ERROR_RESPONSE with zero leaked boilerplate.
  let repeatOpens = 0;
  const repeatFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-soft-repeat',
    getSubscriptionTier: () => 'pro',
    autoDeleteConversations: false,
    openTurn: () => {
      repeatOpens++;
      return makeTurnFromFrames(makeSplitFrames(offers[0]));
    },
  });
  const repeatRes = await postChat(repeatFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'Try' }] });
  const repeatWire = await repeatRes.text();
  assert.equal(repeatOpens, 2);
  assert.equal(repeatWire.includes(offers[0]), false);
  assert.equal(repeatWire.includes('NATIVE_SOFT_ERROR_RESPONSE'), true);

  // 6. Refusal (422), quota (429), and model downgrade keep existing failure semantics and retry limits.
  for (const [label, frameBytes, expectedCode, expectedOpens] of [
    ['refusal', m(1003, m(1, Buffer.concat([m(1, Buffer.concat([m(1, Buffer.from('r1')), m(2, m(1, Buffer.from(offers[0])))])), m(13, Buffer.alloc(0)), v(9, 1), m(30, Buffer.from('neon')), v(41, 3)]))), 'NATIVE_RESPONSE_REFUSED', 1],
    ['downgrade', makeFrame(offers[0], { mode: 6, attribution: 'auto', complete: true }), 'MODEL_DOWNGRADE_REJECTED', 1],
  ]) {
    let negOpens = 0;
    const negFetch = createOpenCodeFetch({
      resolveAccessToken: async () => `tok-${label}`,
      getSubscriptionTier: () => 'pro',
      autoDeleteConversations: false,
      openTurn: () => {
        negOpens++;
        return makeTurnFromFrames([{ type: 'frame', bytes: frameBytes }]);
      },
    });
    const negRes = await postChat(negFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'Test' }] });
    const negWire = await negRes.text();
    assert.equal(negOpens, expectedOpens, `Unexpected open count for ${label}`);
    assert.equal(negWire.includes(expectedCode), true, `Expected ${expectedCode} for ${label}`);
    assert.equal(negWire.includes(offers[0]), false, `Must not leak text on ${label}`);
  }

  // 7. Single-line soft-error followed by transport reset/timeout never leaks pending splitter text on interrupted flush.
  for (const [label, errCode, complete] of [
    ['reset_after_complete', 'NATIVE_STREAM_RESET', true],
    ['timeout_before_complete', 'NATIVE_TURN_TIMEOUT', false],
  ]) {
    let opens = 0;
    const errFetch = createOpenCodeFetch({
      resolveAccessToken: async () => `tok-${label}`,
      getSubscriptionTier: () => 'pro',
      autoDeleteConversations: false,
      openTurn: (_tok, opts) => {
        opens++;
        return {
          cancel() {},
          events: (async function* () {
            if (opts.emitHeaders) yield { type: 'headers' };
            yield { type: 'frame', bytes: makeFrame(offers[0], { complete }) };
            throw Object.assign(new Error(label), { code: errCode });
          })(),
        };
      },
    });
    const res = await postChat(errFetch, { model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'Test' }] });
    const wire = await res.text();
    assert.equal(wire.includes(offers[0]), false, `Must not leak single-line offer on ${label}`);
    assert.equal(wire.includes(errCode), true, `Original transport error ${errCode} must remain authoritative`);
    assert.ok(opens >= 1);
  }

  // 8. Deferred draft tool call retracted on same-ID snapshot revision must not release soft-error hold early.
  let draftOpens = 0;
  const draftFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-draft-retract',
    getSubscriptionTier: () => 'pro',
    autoDeleteConversations: false,
    openTurn: (_tok, opts) => {
      draftOpens++;
      return {
        cancel() {},
        events: (async function* () {
          if (opts.emitHeaders) yield { type: 'headers' };
          if (draftOpens === 1) {
            yield { type: 'frame', bytes: makeFrame(`${offers[0]}\n${toolBlock}`, { complete: false }) };
            yield { type: 'frame', bytes: makeFrame(offers[0], { complete: true }) };
          } else {
            yield { type: 'frame', bytes: makeFrame('ok', { complete: true }) };
          }
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const draftRes = await postChat(draftFetch, { model: 'gemini-neon', stream: true, tools, messages: [{ role: 'user', content: 'Continue' }] });
  const draftWire = await draftRes.text();
  assert.equal(draftOpens, 2, 'Retracted draft tool call must not prevent soft-error retry');
  assert.equal(draftWire.includes(offers[0]), false, 'Retracted draft offer must not leak');
  assert.equal(sseText(draftWire), 'ok');
});
