import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOpenCodeFetch,
  parseOpenCodeSsePrefixBufferBytes,
  resolveOpenCodeSsePrefixBufferBytes,
} from '../extensions/opencode/fetch.js';
import { formatOpenCodeErrorMessage, measurePromptChars } from '../extensions/opencode/fetch-http.js';
import {
  installIsolatedOpenCodeHome,
  loadV1PluginFetch,
  makeFrame,
  makeOAuthCred,
  makeOkTurn,
  makeThoughtFrame,
  makeTurnFromFrames,
  parseSseChunks,
  postChat,
} from './helpers/opencode-extension-helpers.mjs';

installIsolatedOpenCodeHome();

const READ_FILE_TOOL = [{
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  },
}];

const LOOKUP_TOOL = [{
  type: 'function',
  function: {
    name: 'lookup',
    description: 'Lookup key',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
}];

test('OpenCode auth.loader emits streaming SSE tool_calls cleanly', async () => {
  const { loaded } = await loadV1PluginFetch({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () =>
      makeOkTurn('Checking file.\n```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```'),
  });

  const toolRes = await postChat(loaded.fetch, {
    model: 'gemini-neon',
    stream: true,
    tools: READ_FILE_TOOL,
    messages: [{ role: 'user', content: 'Use read_file on README.md' }],
  });
  assert.equal(toolRes.status, 200);
  const toolSse = await toolRes.text();
  assert.match(toolSse, /"tool_calls":\[/);
  assert.match(toolSse, /"name":"read_file"/);
  assert.match(toolSse, /"finish_reason":"tool_calls"/);
});

test('OpenCode fetch: post_tool stall delivers validated tool_calls cleanly, rejects partial multi-call INVALID_TOOL_JSON atomically (#81), and caps uncommitted tool_protocol recovery at 2 retries', async () => {
  const validCall = '```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```\n';
  const badCall = '```tool_call\n{"name":"lookup","arguments":{"key":"line1\nline2"}}\n```\n';
  const validAuth = makeOAuthCred({ refresh: 'r-tool', access: 'a-tool' });

  // 1. post_tool stall MUST finish cleanly with finish_reason: 'tool_calls'
  const { loaded: stallLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(validCall) };
          throw Object.assign(new Error('post_tool timeout'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 });
        })(),
      }),
    },
    validAuth,
  );
  const stallRes = await postChat(stallLoaded.fetch, {
    model: 'gemini-neon',
    stream: true,
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: 'Run lookup' }],
  });
  assert.equal(stallRes.status, 200);
  const stallWire = await stallRes.text();
  assert.match(stallWire, /"name":"lookup"/);
  assert.match(stallWire, /"finish_reason":"tool_calls"/);
  assert.doesNotMatch(stallWire, /NATIVE_TURN_TIMEOUT/);

  // 2. Multi-call batch atomicity (#81): Frame 1 valid Call #1 + Frame 2 broken Call #2 (INVALID_TOOL_JSON)
  // fails all 3 attempts -> 502 INVALID_TOOL_JSON with 0 published calls in both JSON and SSE; recovery on attempt 2 -> 200 (1 call).
  for (const stream of [false, true]) {
    let failAttempts = 0;
    const { loaded: failLoaded } = await loadV1PluginFetch(
      {
        refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
        fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
        decodeSubscription: () => ({ tier: 'pro' }),
        openTurn: () => {
          failAttempts++;
          return makeTurnFromFrames([
            { type: 'frame', bytes: makeFrame(validCall) },
            { type: 'frame', bytes: makeFrame(validCall + badCall) },
          ]);
        },
      },
      validAuth,
    );
    const failRes = await postChat(failLoaded.fetch, {
      model: 'gemini-neon',
      stream,
      tools: LOOKUP_TOOL,
      messages: [{ role: 'user', content: 'Run two lookups' }],
    });
    assert.equal(failAttempts, 3, `stream=${stream}: must exhaust 2 retries (3 attempts)`);
    assert.equal(failRes.status, 502, `stream=${stream}: broken multi-call batch must return 502`);
    assert.equal(failRes.headers.get('x-should-retry'), 'false');
    assert.equal(failRes.headers.get('x-gemini-provider-attempts'), '3');
    const failBody = await failRes.json();
    assert.equal(failBody.error.code, 'INVALID_TOOL_JSON');
    assert.equal(failBody.choices, undefined);

    let recoverAttempt = 0;
    const { loaded: retryLoaded } = await loadV1PluginFetch(
      {
        refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
        fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
        decodeSubscription: () => ({ tier: 'pro' }),
        openTurn: () => {
          recoverAttempt++;
          return recoverAttempt === 1
            ? makeTurnFromFrames([
                { type: 'frame', bytes: makeFrame(validCall) },
                { type: 'frame', bytes: makeFrame(validCall + badCall) },
              ])
            : makeOkTurn(validCall);
        },
      },
      validAuth,
    );
    const okRes = await postChat(retryLoaded.fetch, {
      model: 'gemini-neon',
      stream,
      tools: LOOKUP_TOOL,
      messages: [{ role: 'user', content: 'Run two lookups' }],
    });
    assert.equal(recoverAttempt, 2, `stream=${stream}: should recover on attempt 2`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('x-gemini-provider-attempts'), '2');
    if (!stream) {
      const json = await okRes.json();
      assert.equal(json.choices[0].message.tool_calls.length, 1);
      assert.equal(json.choices[0].message.tool_calls[0].function.name, 'lookup');
    } else {
      const chunks = parseSseChunks(await okRes.text());
      const calls = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, 'lookup');
    }
  }

  // 3. Uncommitted INVALID_TOOL_JSON retries up to 2 times (3 attempts total) and injects targeted reason hint
  let attempts = 0;
  const seenPrompts = [];
  const { loaded: recoverLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_tok, opts) => {
        attempts++;
        seenPrompts.push(opts.messages.map((msg) => msg.content).join('\n'));
        return makeOkTurn(attempts < 3 ? badCall : validCall);
      },
    },
    validAuth,
  );
  const recoverRes = await postChat(recoverLoaded.fetch, {
    model: 'gemini-neon',
    stream: false,
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: 'Run lookup' }],
  });
  assert.equal(recoverRes.status, 200);
  assert.equal(attempts, 3);
  assert.match(seenPrompts[1], /encode all newlines.*\\n/i);
  assert.equal((await recoverRes.json()).choices[0].message.tool_calls[0].function.name, 'lookup');
});

test('OpenCode REQUEST_DEADLINE: post-deferred-tool-call timeout releases valid tool_calls without trailing error event', async () => {
  const toolJson = '```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```\n';
  const salvageFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-salvage', subscriptionTier: 'pro' }),
    timeoutMs: 80,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame(toolJson, { complete: false }) };
        await new Promise(() => {});
      })(),
    }),
  });
  const salvageRes = await postChat(salvageFetch, {
    model: 'gemini-neon',
    stream: true,
    tools: READ_FILE_TOOL,
    messages: [{ role: 'user', content: 'Use read_file on README.md' }],
  });
  assert.equal(salvageRes.status, 200);
  const sseText = await salvageRes.text();
  assert.match(sseText, /"tool_calls":\[/);
  assert.match(sseText, /"name":"read_file"/);
  assert.match(sseText, /"finish_reason":"tool_calls"/);
  assert.match(sseText, /"incomplete":true/);
  assert.doesNotMatch(sseText, /"error":\{/, 'salvaged tool_calls on REQUEST_DEADLINE must not emit a trailing error event');
  assert.match(sseText, /data: \[DONE\]/);
});

test('OpenCode media normalization: uploads 5-modality mixed attachments in order, reuses blob cache, and preserves strict validation', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const wav = 'UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAAAAAAA';
  const mp4 = 'AAAAFGZ0eXBpc29tAAAAAAAAAAA=';
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n').toString('base64');
  const audio = `data:audio/wav;base64,${wav}`;
  const video = `data:video/mp4;base64,${mp4}`;
  const image = (url) => ({ type: 'image_url', image_url: { url } });
  const file = (file_data, filename = 'sample') => ({ type: 'file', file: { file_data, filename } });
  const uploads = [];
  const turns = [];
  const customFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-media', subscriptionTier: 'pro' }),
    uploadImages: async (_token, items) => {
      uploads.push(items.map((i) => i.data.toString('base64')));
      return items.map(({ mimeType }, i) => ({ mimeType, blobId: `blob-${i}` }));
    },
    openTurn: (_tok, options) => {
      turns.push(options);
      return makeOkTurn('OK');
    },
  });
  const send = (content) =>
    postChat(customFetch, { model: 'gemini-neon', messages: [{ role: 'user', content }], stream: false });

  for (const [a, vPart] of [
    [{ type: 'input_audio', input_audio: { data: wav, format: 'wav' } }, { type: 'video_url', video_url: { url: video } }],
    [{ type: 'audio_url', audio_url: { url: audio } }, image(video)],
    [file(audio), file(video)],
    [image(audio), { type: 'video_url', video_url: video }],
  ]) {
    const res = await send([
      { type: 'text', text: 'hi' },
      image(`data:image/png;base64,${png}`),
      a,
      vPart,
      file(`data:application/pdf;base64,${pdf}`, 'report.pdf'),
    ]);
    const json = await res.json();
    assert.equal(res.status, 200, `${a.type}/${vPart.type}: ${json.error?.code}`);
    assert.equal(res.headers.get('x-gemini-prefix-cache'), 'seed');
    assert.ok(
      json.usage.prompt_tokens > 258 && json.usage.prompt_tokens < 516,
      `estimated image tokens should count images only (got ${json.usage.prompt_tokens})`,
    );
    assert.deepEqual(uploads, [[png, wav, mp4, pdf]]);
    assert.deepEqual(
      turns.at(-1).images,
      ['image/png', 'audio/wav', 'video/mp4', 'application/pdf'].map((mimeType, i) => ({ mimeType, blobId: `blob-${i}` })),
    );
    assert.match(turns.at(-1).messages[0].content, /audio-2\.wav[\s\S]*video-3\.mp4/);
  }

  const pdfDataUrl = `data:application/pdf;base64,${pdf}`;
  for (const detail of ['high', 'low']) {
    const wrappedRes = await send([{ type: 'image_url', image_url: { url: pdfDataUrl, detail } }]);
    assert.equal(wrappedRes.status, 200, `image_url PDF wrapper with detail=${detail} must succeed`);
  }
  assert.equal((await send([{ type: 'image_url', image_url: { url: pdfDataUrl, detail: 'original' } }])).status, 400);

  for (const bad of [
    { type: 'audio_url', audio_url: { url: 'https://example.invalid/audio.wav' } },
    file(`data:audio/wav;base64,${mp4}`),
    image(`data:video/mp4;base64,${wav}`),
    { type: 'file', file: { file_data: audio, file_id: 'unexpected' } },
    { type: 'file', file: { file_data: audio, filename: 'bad\u0000name.wav' } },
    { type: 'file', file: { file_data: audio, filename: '   ' } },
    { type: 'input_audio', input_audio: { data: audio } },
    { type: 'input_audio', input_audio: { data: audio, format: 'toString' } },
    { type: 'input_audio', input_audio: { data: audio, format: '  wav  ' } },
  ]) {
    const res = await send([bad]);
    assert.equal(res.status, 400, `expected 400 for invalid media part: ${JSON.stringify(bad)}`);
  }
  assert.equal(turns.length, 6);
  assert.equal(uploads.length, 1);
});

test('OpenCode tool batch atomicity (#81): [valid deliver, undeclared missing] never salvages deliver across pre-commit JSON/SSE and post-commit streamThoughts / >2 KiB prose', async () => {
  const deliverTools = [{
    type: 'function',
    function: {
      name: 'deliver',
      description: 'Deliver payload',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    },
  }];
  const batch =
    '```tool_call\n{"name":"deliver","arguments":{"id":"1"}}\n```\n' +
    '```tool_call\n{"name":"missing","arguments":{}}\n```\n';

  // 1. Pre-commit JSON & SSE: 3 failed attempts -> 502 UNDECLARED_TOOL, x-should-retry: false, 0 published calls
  for (const stream of [false, true]) {
    let attempts = 0;
    const fn = createOpenCodeFetch({
      resolveAccessToken: async () => 'tok-81-pre',
      autoDeleteConversations: false,
      openTurn: () => {
        attempts++;
        return makeOkTurn(batch);
      },
    });
    const res = await postChat(fn, {
      model: 'gemini-neon',
      stream,
      tools: deliverTools,
      messages: [{ role: 'user', content: 'Deliver item 1' }],
    });
    assert.equal(attempts, 3, `stream=${stream}: must exhaust 3 attempts`);
    assert.equal(res.status, 502, `stream=${stream}: must return 502`);
    assert.equal(res.headers.get('x-should-retry'), 'false');
    assert.equal(res.headers.get('x-gemini-provider-attempts'), '3');
    const body = await res.json();
    assert.equal(body.error.code, 'UNDECLARED_TOOL');
  }

  // 2. Post-commit SSE with streamThoughts: true -> 0 published calls, trailing UNDECLARED_TOOL error
  let thoughtAttempts = 0;
  const thoughtFn = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-81-thought',
    streamThoughts: true,
    autoDeleteConversations: false,
    openTurn: () => {
      thoughtAttempts++;
      return makeTurnFromFrames([
        { type: 'frame', bytes: makeThoughtFrame({ thought: 'Planning delivery...', complete: false }) },
        { type: 'frame', bytes: makeThoughtFrame({ thought: 'Planning delivery...', text: batch, complete: true }) },
      ]);
    },
  });
  const thoughtRes = await postChat(thoughtFn, {
    model: 'gemini-neon',
    stream: true,
    tools: deliverTools,
    messages: [{ role: 'user', content: 'Think then deliver' }],
  });
  assert.equal(thoughtRes.status, 200);
  assert.equal(thoughtRes.headers.get('x-gemini-provider-attempts'), '1');
  const thoughtWire = await thoughtRes.text();
  assert.equal(thoughtAttempts, 1);
  assert.doesNotMatch(thoughtWire, /"tool_calls"/, 'streamThoughts post-commit must not salvage deliver');
  assert.match(thoughtWire, /"code":"UNDECLARED_TOOL"[\s\S]*"incomplete":true/);

  // 3. Post-commit SSE with >2048 bytes prose already flushed -> 0 published calls, trailing UNDECLARED_TOOL error
  const longProse = `${'P'.repeat(2100)}\n`;
  let proseAttempts = 0;
  const proseFn = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-81-prose',
    autoDeleteConversations: false,
    openTurn: () => {
      proseAttempts++;
      return makeTurnFromFrames([
        { type: 'frame', bytes: makeFrame(longProse, { id: 'r-81-prose', complete: false }) },
        { type: 'frame', bytes: makeFrame(longProse + batch, { id: 'r-81-prose', complete: true }) },
      ]);
    },
  });
  const proseRes = await postChat(proseFn, {
    model: 'gemini-neon',
    stream: true,
    tools: deliverTools,
    messages: [{ role: 'user', content: 'Explain then deliver' }],
  });
  assert.equal(proseRes.status, 200);
  assert.equal(proseRes.headers.get('x-gemini-provider-attempts'), '1');
  const proseWire = await proseRes.text();
  assert.equal(proseAttempts, 1);
  assert.doesNotMatch(proseWire, /"tool_calls"/, '>2 KiB prose post-commit must not salvage deliver');
  assert.match(proseWire, /"code":"UNDECLARED_TOOL"[\s\S]*"incomplete":true/);
});

test('OpenCode usage sizing (#72): UTF-8 byte parity on prompts and exact JSON vs SSE tool_call completion_tokens', async () => {
  const utf8Text = '你好🚀'; // 4 UTF-16 code units, 10 UTF-8 bytes
  assert.equal(utf8Text.length, 4);
  assert.equal(Buffer.byteLength(utf8Text, 'utf8'), 10);
  assert.equal(
    measurePromptChars({
      messages: [
        { role: 'user', content: utf8Text },
        { role: 'user', content: [{ type: 'text', text: utf8Text }] },
        { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: `{"key":"${utf8Text}"}` } }] },
      ],
      tools: LOOKUP_TOOL,
    }),
    10 +
      10 +
      Buffer.byteLength(JSON.stringify([{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: `{"key":"${utf8Text}"}` } }]), 'utf8') +
      Buffer.byteLength(JSON.stringify(LOOKUP_TOOL), 'utf8'),
  );

  // Use a 132-byte single tool call where JSON.stringify(calls) (+2 bytes for []) previously caused 34 vs 33 token drift
  const callReply = '```tool_call\n{"name":"lookup","arguments":{"key":"1234567890123456789012345678901234567890123456789012345"}}\n```';
  const reqBody = {
    model: 'gemini-auto',
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: '你好世界🚀'.repeat(40) }],
  };
  const fn = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-72',
    prefixCache: false,
    autoDeleteConversations: false,
    openTurn: () => makeOkTurn(callReply, { mode: 6, thinking: 0, attribution: 'Used auto model selection' }),
  });

  const jsonRes = await postChat(fn, { ...reqBody, stream: false });
  assert.equal(jsonRes.status, 200);
  const jsonUsage = (await jsonRes.json()).usage;

  const sseRes = await postChat(fn, { ...reqBody, stream: true, stream_options: { include_usage: true } });
  assert.equal(sseRes.status, 200);
  const sseUsage = parseSseChunks(await sseRes.text()).find((c) => c.usage)?.usage;

  assert.deepEqual(jsonUsage, sseUsage, 'JSON and SSE usage must match identically for UTF-8 prompts and tool_calls');
  assert.ok(jsonUsage.prompt_tokens > Math.ceil(('你好世界🚀'.repeat(40).length) / 4), 'prompt_tokens must reflect UTF-8 bytes, not UTF-16 .length');
});

test('OpenCode #91-3 & #91-2: clear protocol error copy and opt-in SSE prefix buffer (default 2 KiB, env/option up to 64 KiB)', async () => {
  // 1. formatOpenCodeErrorMessage surfaces actionable explanations + allowlisted reason + attempts
  const toolErr = Object.assign(new Error('Native response failed verification'), {
    code: 'INVALID_TOOL_JSON',
    toolProtocolReason: 'raw_newline_in_string',
    providerAttempts: 3,
  });
  const toolMsg = formatOpenCodeErrorMessage('INVALID_TOOL_JSON', toolErr);
  assert.match(toolMsg, /^\[INVALID_TOOL_JSON\]/);
  assert.match(toolMsg, /raw_newline_in_string/);
  assert.match(toolMsg, /after 3 attempts/);
  assert.doesNotMatch(toolMsg, /Native response failed verification/);

  // Untrusted reason strings are dropped (allowlist only)
  const untrustedToolMsg = formatOpenCodeErrorMessage('INVALID_TOOL_JSON', {
    code: 'INVALID_TOOL_JSON',
    toolProtocolReason: 'raw model secret output',
  });
  assert.doesNotMatch(untrustedToolMsg, /raw model secret output/);

  assert.match(formatOpenCodeErrorMessage('NATIVE_QUOTA_INSUFFICIENT', {}), /\[NATIVE_QUOTA_INSUFFICIENT\].*lower-tier model/);
  assert.doesNotMatch(formatOpenCodeErrorMessage('NATIVE_QUOTA_INSUFFICIENT', {}), /5-hour/i);
  assert.match(formatOpenCodeErrorMessage('NATIVE_QUOTA_EXHAUSTED', {}), /\[NATIVE_QUOTA_EXHAUSTED\].*usage limit reached/);
  assert.match(formatOpenCodeErrorMessage('NATIVE_RATE_LIMITED', {}), /\[NATIVE_RATE_LIMITED\].*rate-limiting/);
  assert.match(formatOpenCodeErrorMessage('NATIVE_RESPONSE_REFUSED', {}), /\[NATIVE_RESPONSE_REFUSED\].*native refusal signal/);
  assert.doesNotMatch(formatOpenCodeErrorMessage('NATIVE_RESPONSE_REFUSED', {}), /files changed/i);
  assert.match(formatOpenCodeErrorMessage('EMPTY_NATIVE_RESPONSE', { providerAttempts: 2 }), /\[EMPTY_NATIVE_RESPONSE\].*empty response after 2 attempts/);
  assert.equal(formatOpenCodeErrorMessage('CUSTOM_ERR', { message: 'Native response failed verification' }), '[CUSTOM_ERR]');

  // 2. parseOpenCodeSsePrefixBufferBytes & env resolution
  assert.equal(parseOpenCodeSsePrefixBufferBytes(0), 0);
  assert.equal(parseOpenCodeSsePrefixBufferBytes(16384), 16384);
  assert.equal(parseOpenCodeSsePrefixBufferBytes('65536'), 65536);
  assert.equal(parseOpenCodeSsePrefixBufferBytes(-1), undefined);
  assert.equal(parseOpenCodeSsePrefixBufferBytes(65537), undefined);
  assert.equal(parseOpenCodeSsePrefixBufferBytes('16kb'), undefined);
  assert.equal(resolveOpenCodeSsePrefixBufferBytes({}), 2048);
  assert.equal(resolveOpenCodeSsePrefixBufferBytes({ GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES: '16384' }), 16384);
  assert.equal(resolveOpenCodeSsePrefixBufferBytes({ GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES: '16384' }, 8192), 8192);

  // 3. End-to-end SSE: a 3,000-byte preamble + malformed tool call recovers silently when buffer >= 4096 via env/option
  const preamble = 'P'.repeat(3000) + '\n';
  const badReply = preamble + '```tool_call\n{"name":"lookup","arguments":{"key":}\n```';
  const goodReply = 'Recovered cleanly\n```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```';
  let attempts = 0;
  const fn = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-91',
    prefixCache: false,
    autoDeleteConversations: false,
    env: { GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES: '8192' },
    openTurn: () => makeOkTurn(++attempts === 1 ? badReply : goodReply, { mode: 6, thinking: 0, attribution: 'Used auto model selection' }),
  });
  const res = await postChat(fn, {
    model: 'gemini-auto',
    stream: true,
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: 'run lookup' }],
  });
  assert.equal(res.status, 200);
  const sseText = await res.text();
  assert.equal(attempts, 2, 'higher opt-in prefix buffer must allow silent pre-commit retry after 3 KiB preamble');
  assert.ok(sseText.includes('Recovered cleanly'));
  assert.ok(!sseText.includes('INVALID_TOOL_JSON'));

  // 4. V1 loader provider.options.ssePrefixBufferBytes overrides plugin option and env
  let v1Attempts = 0;
  const { loaded: v1Loaded } = await loadV1PluginFetch(
    {
      env: { GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES: '512' },
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      autoDeleteConversations: false,
      prefixCache: false,
      openTurn: () => makeOkTurn(++v1Attempts === 1 ? badReply : goodReply, { mode: 6, thinking: 0, attribution: 'Used auto model selection' }),
    },
    makeOAuthCred(),
    {
      options: { ssePrefixBufferBytes: 1024 },
      provider: { options: { ssePrefixBufferBytes: 8192 } },
    },
  );
  const v1Res = await postChat(v1Loaded.fetch, {
    model: 'gemini-auto',
    stream: true,
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: 'run lookup v1' }],
  });
  assert.equal(v1Res.status, 200);
  assert.ok((await v1Res.text()).includes('Recovered cleanly'));
  assert.equal(v1Attempts, 2, 'V1 provider.options.ssePrefixBufferBytes must override lower precedence');
});
