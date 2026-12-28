import test from 'node:test';
import assert from 'node:assert/strict';

import { parse } from '../native-wire/protobuf.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { createToolCodec } from '../extensions/pi/transcript.js';
import { contentChars, promptPayloadChars } from '../extensions/pi/stream-support.js';
import { MODELS } from '../extensions/pi/provider.js';
import {
  buildNativeFrame,
  collectStream,
  geminiModel,
  installIsolatedPiHome,
  makeDirectProviderHandler,
  makeFramesHandler,
  makeStreamHandler,
  makeTurn,
  registerTestExtension,
} from './helpers/pi-extension-helpers.mjs';

installIsolatedPiHome();

test('stream maintains single mutable partial AssistantMessage across text and decoded tool calls', async () => {
  const longMcpName = 'mcp.tools.deeply_nested_filesystem_reader_with_very_long_name_exceeding_64';
  const codec = createToolCodec();
  const encodedName = codec.encodeToolName(longMcpName);
  const fence = '```tool_call\n' + JSON.stringify({ name: encodedName, arguments: { path: 'README.md' } }) + '\n```';
  const fullText = 'Checking file now.\n' + fence;

  const handler = makeFramesHandler(() =>
    makeTurn([
      { type: 'frame', bytes: buildNativeFrame(fullText, { mode: 1, thinking: 2, complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]),
  );

  const longUserPrompt = 'Read README ' + 'x'.repeat(3500);
  const context = {
    messages: [
      { role: 'system', content: 'Sys', toolsAdded: [{ name: longMcpName, description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }], timestamp: 1 },
      { role: 'user', content: longUserPrompt, timestamp: 2 },
    ],
  };

  const stream = handler.streamSimple(geminiModel('gemini-helium'), context, { apiKey: 'fixture-token', reasoning: 'high' });
  const { events, finalMsg } = await collectStream(stream);

  assert.deepEqual(events.map((e) => e.type), [
    'start',
    'text_start',
    'text_delta',
    'text_end',
    'toolcall_start',
    'toolcall_delta',
    'toolcall_end',
    'done',
  ]);
  assert.strictEqual(events[0].partial, finalMsg);
  assert.equal(finalMsg.stopReason, 'toolUse');
  assert.equal(finalMsg.providerThinkingLevel, '2');
  assert.equal(finalMsg.content[0].text, 'Checking file now.\n');
  assert.equal(finalMsg.content[1].type, 'toolCall');
  assert.equal(finalMsg.content[1].name, longMcpName);
  assert.deepEqual(finalMsg.content[1].arguments, { path: 'README.md' });
  assert.ok(finalMsg.usage.input >= 1000, `Expected input tokens >= 1000 for 3500+ char prompt, got ${finalMsg.usage.input}`);
  assert.ok(finalMsg.usage.output > 0);
  assert.equal(finalMsg.usage.totalTokens, finalMsg.usage.input + finalMsg.usage.output);
  assert.equal(finalMsg.usage.cost.total, 0);
});

test('strict defer start holds <2KB prefix silently on reset, and errors if reset occurs after start', async () => {
  const model = geminiModel();
  const context = { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] };

  const handlerA = makeFramesHandler(() =>
    makeTurn([
      { type: 'frame', bytes: buildNativeFrame('Draft prefix ', { complete: false }) },
      { type: 'frame', bytes: buildNativeFrame('Final clean answer', { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]),
  );
  const msgA = await handlerA.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(msgA.stopReason, 'stop');
  assert.equal(msgA.content[0].text, 'Final clean answer');

  const bigChunk = 'A'.repeat(2100);
  const handlerB = makeFramesHandler(() =>
    makeTurn([
      { type: 'frame', bytes: buildNativeFrame(bigChunk, { complete: false }) },
      { type: 'frame', bytes: buildNativeFrame('Rewritten after commit', { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]),
  );
  const msgB = await handlerB.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(msgB.stopReason, 'error');
});

test('UTF-8 surrogate pairs split across deltas are never emitted as unpaired surrogates', async () => {
  const rocket = '🚀';
  const prefix = 'x'.repeat(2048) + rocket[0];
  const second = rocket[1] + ' launch!';

  const handler = makeDirectProviderHandler(async (_sessionId, _body, onDelta) => {
    await onDelta({ content: prefix, response: { id: 'resp_utf8', thinkingLevel: 2 } });
    await onDelta({ content: second, response: { id: 'resp_utf8', thinkingLevel: 2 } });
    return { id: 'resp_utf8', thinkingLevel: 2 };
  });

  const { events } = await collectStream(
    handler.streamSimple(geminiModel(), { messages: [{ role: 'user', content: 'Go', timestamp: 1 }] }, { apiKey: 'fixture-token' }),
  );
  const deltas = events.filter((e) => e.type === 'text_delta').map((e) => e.delta);
  assert.equal(deltas.length, 2);
  for (const delta of deltas) {
    assert.equal(delta.isWellFormed(), true, 'Each text_delta must be well-formed Unicode');
  }
  assert.equal(deltas.join(''), prefix + second);
});

test('stream ending with an unpaired trailing high surrogate replaces it with U+FFFD so all deltas stay well-formed', async () => {
  const truncated = 'Hello ' + '\uD83D';
  const handler = makeDirectProviderHandler(async (_sessionId, _body, onDelta) => {
    await onDelta({ content: truncated, response: { id: 'resp_trunc', thinkingLevel: 2 } });
    return { id: 'resp_trunc', thinkingLevel: 2 };
  });

  const { events, finalMsg } = await collectStream(
    handler.streamSimple(geminiModel(), { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] }, { apiKey: 'fixture-token' }),
  );
  const deltas = events.filter((e) => e.type === 'text_delta').map((e) => e.delta);
  assert.equal(finalMsg.stopReason, 'stop');
  assert.ok(deltas.length >= 1);
  for (const delta of deltas) {
    assert.equal(delta.isWellFormed(), true, 'Trailing lone surrogate must be replaced with well-formed U+FFFD');
  }
  assert.equal(deltas.join(''), 'Hello \uFFFD');
});

test('mid-string unpaired surrogates and lone low surrogates are sanitized via toWellFormed()', async () => {
  const malformed = 'A\uDE80B\uD83DC';
  const handler = makeDirectProviderHandler(async (_sessionId, _body, onDelta) => {
    await onDelta({ content: malformed, response: { id: 'resp_malformed_utf16', thinkingLevel: 2 } });
    return { id: 'resp_malformed_utf16', thinkingLevel: 2 };
  });

  const { events, finalMsg } = await collectStream(
    handler.streamSimple(geminiModel(), { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] }, { apiKey: 'fixture-token' }),
  );
  const deltas = events.filter((e) => e.type === 'text_delta').map((e) => e.delta);
  assert.equal(finalMsg.stopReason, 'stop');
  for (const delta of deltas) assert.equal(delta.isWellFormed(), true);
  assert.equal(deltas.join(''), 'A\uFFFDB\uFFFDC');
});

test('onResponse hook error terminates stream with error before emitting start', async () => {
  const handler = makeFramesHandler(() =>
    makeTurn([
      { type: 'frame', bytes: buildNativeFrame('Short reply', { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]),
  );

  const { events } = await collectStream(
    handler.streamSimple(
      geminiModel(),
      { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] },
      {
        apiKey: 'fixture-token',
        onResponse: async () => {
          throw new Error('onResponse hook failed');
        },
      },
    ),
  );
  assert.deepEqual(events.map((e) => e.type), ['error']);
  assert.equal(events[0].error.stopReason, 'error');
  assert.match(events[0].error.errorMessage, /onResponse hook failed/);
});

test('stream() defaults to thinking_level 2 and AbortSignal produces aborted stopReason without retry', async () => {
  let observedBody;
  let runs = 0;
  const controller = new AbortController();
  const handler = makeFramesHandler((_token, config) => {
    runs++;
    observedBody = config;
    return {
      events: (async function* () {
        controller.abort();
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    };
  });

  const result = await handler
    .stream(geminiModel(), { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] }, { apiKey: 'fixture-token', signal: controller.signal })
    .result();
  assert.equal(runs, 1);
  assert.equal(observedBody.thinkingLevel, 2);
  assert.equal(result.stopReason, 'aborted');

  // reasoning: 'medium' and explicit thinking_level: 4 forward Robin Medium (4), while xhigh stays 2.
  for (const [opts, expected] of [
    [{ reasoning: 'medium' }, 4],
    [{ thinking_level: 4 }, 4],
    [{ reasoning: 'xhigh' }, 2],
  ]) {
    const c = new AbortController();
    const h = makeFramesHandler((_token, config) => {
      observedBody = config;
      return { events: (async function* () { c.abort(); yield { type: 'end', httpStatus: 200, grpcStatus: 0 }; })(), cancel() {} };
    });
    await h.stream(geminiModel(), { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] }, { apiKey: 'fixture-token', signal: c.signal, ...opts }).result();
    assert.equal(observedBody.thinkingLevel, expected);
  }
});

test('gemini-auto streams with smartModelSelection=true, omits mode/thinking wire tags, and accepts dynamic resolved modes', async () => {
  const autoInitial = buildConsumerToolInitial({
    userText: 'hello free tier',
    modeCategory: null,
    thinkingLevel: null,
    smartModelSelection: true,
    clientMetadata: { clientType: 21, clientVersion: 'fixture', clientInstanceId: 'fixture-id', triggerType: 1, uiSource: 1 },
  });
  const outer = parse(autoInitial).find((f) => f.number === 1000).payload;
  const templateBytes = parse(parse(outer).find((f) => f.number === 1001).payload).find((f) => f.number === 1).payload;
  const templateFields = parse(templateBytes);
  assert.equal(templateFields.some((f) => f.number === 47), false, 'requestedModeCategory must be omitted');
  assert.equal(templateFields.some((f) => f.number === 48), false, 'requestedThinkingLevel must be omitted');
  assert.equal(templateFields.find((f) => f.number === 56)?.payload[0], 1, 'isSmartModelSelectionEnabled must be 1');

  const autoModel = MODELS.find((item) => item.id === 'gemini-auto');
  assert.ok(autoModel);

  for (const resolvedMode of [6, 1, 0, null]) {
    const openCalls = [];
    const handler = makeFramesHandler((_token, config) => {
      openCalls.push(config);
      return makeTurn([
        { type: 'frame', bytes: buildNativeFrame(`Auto reply mode=${resolvedMode}`, { mode: resolvedMode, complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    });
    const msg = await handler
      .streamSimple(autoModel, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, { apiKey: 'fixture-token' })
      .result();
    assert.equal(msg.stopReason, 'stop');
    assert.equal(msg.content[0].text, `Auto reply mode=${resolvedMode}`);
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].smartModelSelection, true);
    assert.equal(openCalls[0].modeCategory, null);
    assert.equal(openCalls[0].thinkingLevel, null);
  }

  let attempts = 0;
  const recoverHandler = makeFramesHandler(() => {
    attempts++;
    if (attempts === 1) return makeTurn([{ type: 'end', httpStatus: 503, grpcStatus: 14 }]);
    return makeTurn([
      { type: 'frame', bytes: buildNativeFrame('Auto recovered', { mode: 6, complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const recovered = await recoverHandler
    .streamSimple(autoModel, { messages: [{ role: 'user', content: 'retry auto', timestamp: 1 }] }, { apiKey: 'fixture-token' })
    .result();
  assert.equal(attempts, 2);
  assert.equal(recovered.stopReason, 'stop');
  assert.equal(recovered.content[0].text, 'Auto recovered');
});

test('pi-gemini-app opt-in thought streaming: default OFF preserves retry, opt-in emits Pi thinking blocks, handles divergence, and supports /gemini-thoughts', async () => {
  const model = MODELS.find((item) => item.id === 'gemini-neon');
  const context = { messages: [{ role: 'user', content: 'Think then answer', timestamp: 1 }] };
  const thoughtFrame = (opts) => buildNativeFrame(opts.text ?? null, { responseId: 'resp_think_1', ...opts });

  // 1. Default OFF: no thinking blocks, thoughts_only still retries and recovers.
  let offAttempts = 0;
  const offHandler = makeFramesHandler(
    () => {
      offAttempts++;
      if (offAttempts === 1) {
        return makeTurn([
          { type: 'frame', bytes: thoughtFrame({ thought: 'Only thoughts', complete: true }) },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ]);
      }
      return makeTurn([
        { type: 'frame', bytes: thoughtFrame({ thought: 'Hidden', text: 'Recovered text', complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    },
    { env: {} },
  );
  const { events: offEvents, finalMsg: offResult } = await collectStream(
    offHandler.streamSimple(model, context, { apiKey: 'fixture-token' }),
  );
  assert.equal(offAttempts, 2);
  assert.equal(offResult.stopReason, 'stop');
  assert.equal(offEvents.some((e) => e.type.startsWith('thinking_')), false);
  assert.deepEqual(offResult.content, [{ type: 'text', text: 'Recovered text' }]);

  // 2. Opt-in via GEMINI_PI_STREAM_THOUGHTS=1: emits thinking_start/delta/end before text_start/delta/end.
  const emoji = '🧠';
  const onHandler = makeFramesHandler(
    () =>
      makeTurn([
        { type: 'frame', bytes: thoughtFrame({ thought: 'Step 1 ' + emoji, complete: false }) },
        { type: 'frame', bytes: thoughtFrame({ thought: 'Step 1 ' + emoji + ' -> Step 2', complete: false }) },
        { type: 'frame', bytes: thoughtFrame({ thought: 'Completely different rewrite', complete: false }) },
        { type: 'frame', bytes: thoughtFrame({ thought: 'Completely different rewrite', text: 'Final Pi reply', complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
    { env: { GEMINI_PI_STREAM_THOUGHTS: '1' } },
  );
  const { events: onEvents, finalMsg: onResult } = await collectStream(
    onHandler.streamSimple(model, context, { apiKey: 'fixture-token' }),
  );
  assert.equal(onResult.stopReason, 'stop');
  assert.deepEqual(
    onEvents.map((e) => e.type),
    ['start', 'thinking_start', 'thinking_delta', 'thinking_delta', 'thinking_end', 'text_start', 'text_delta', 'text_end', 'done'],
  );
  assert.deepEqual(onResult.content, [
    { type: 'thinking', thinking: 'Step 1 🧠 -> Step 2' },
    { type: 'text', text: 'Final Pi reply' },
  ]);
  assert.ok(onResult.usage.output >= 8, 'Pi usage.output must include thinking bytes');

  // 3. Thought-only drop after thinking_delta is NEVER promoted to stopReason='stop' and does NOT retry.
  let dropAttempts = 0;
  const dropHandler = makeFramesHandler(
    () => {
      dropAttempts++;
      return makeTurn([
        { type: 'frame', bytes: thoughtFrame({ thought: 'Thinking before abrupt drop', complete: false }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    },
    { streamThoughts: true },
  );
  const dropResult = await dropHandler.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(dropAttempts, 1);
  assert.equal(dropResult.stopReason, 'error');
  assert.equal(dropResult.content[0]?.type, 'thinking');

  // 4. /gemini-thoughts command toggles thought streaming dynamically within a Pi session.
  const notices = [];
  const { registeredByName, commands } = registerTestExtension({
    createProvider: undefined,
    env: {},
    openTurn: () =>
      makeTurn([
        { type: 'frame', bytes: thoughtFrame({ thought: 'Toggle thought', text: 'Toggle reply', complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
  });
  const registeredProvider = registeredByName[0].config;
  assert.ok(commands.has('gemini-thoughts'));
  const cmd = commands.get('gemini-thoughts');
  const uiCtx = { ui: { notify: (msg, level) => notices.push({ msg, level }) } };

  const firstMsg = await registeredProvider.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(firstMsg.content.some((b) => b.type === 'thinking'), false);

  await cmd.handler('on', uiCtx);
  const secondMsg = await registeredProvider.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.deepEqual(secondMsg.content, [
    { type: 'thinking', thinking: 'Toggle thought' },
    { type: 'text', text: 'Toggle reply' },
  ]);

  await cmd.handler('toggle', uiCtx);
  const thirdMsg = await registeredProvider.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(thirdMsg.content.some((b) => b.type === 'thinking'), false);
  assert.ok(notices.some((n) => /enabled/i.test(n.msg)));
  assert.ok(notices.some((n) => /disabled/i.test(n.msg)));

  // 5. options.onResponse preserves `options` receiver, defers lookup until output starts, and isolates getter throws.
  const optsWithReceiver = {
    apiKey: 'fixture-token',
    calls: 0,
    onResponse() {
      this.calls += 1;
    },
  };
  const receiverMsg = await registeredProvider.streamSimple(model, context, optsWithReceiver).result();
  assert.equal(receiverMsg.stopReason, 'stop');
  assert.equal(optsWithReceiver.calls, 1);

  const lateOpts = { apiKey: 'fixture-token', calls: 0 };
  const lateStream = registeredProvider.streamSimple(model, context, lateOpts);
  lateOpts.onResponse = function () { this.calls += 1; };
  assert.equal((await lateStream.result()).stopReason, 'stop');
  assert.equal(lateOpts.calls, 1);

  const removedOpts = { apiKey: 'fixture-token', onResponse() { throw new Error('should not run'); } };
  const removedStream = registeredProvider.streamSimple(model, context, removedOpts);
  delete removedOpts.onResponse;
  assert.equal((await removedStream.result()).stopReason, 'stop');

  const throwingGetterOpts = {
    apiKey: 'fixture-token',
    get onResponse() {
      throw new Error('getter boom');
    },
  };
  const getterErrMsg = await registeredProvider.streamSimple(model, context, throwingGetterOpts).result();
  assert.equal(getterErrMsg.stopReason, 'error');
  assert.match(getterErrMsg.errorMessage || '', /getter boom/);
});

test('Pi stream handler keeps clientInstanceId stable per account lineage and distinct across accounts', async () => {
  const seenInstanceIds = [];
  const { streamSimple } = makeStreamHandler({
    resolveCredentialIdentity: (tok) => (tok.startsWith('tok-a') ? 'lin-A' : 'lin-B'),
    openTurn: (_tok, opts) => {
      seenInstanceIds.push(opts.clientInstanceId);
      return makeTurn([buildNativeFrame({ text: 'ok' })]);
    },
  });
  const model = geminiModel();
  const ctx = { messages: [{ role: 'user', content: 'hi' }] };
  await streamSimple(model, ctx, { apiKey: 'tok-a1' }).result();
  await streamSimple(model, ctx, { apiKey: 'tok-a2' }).result();
  await streamSimple(model, ctx, { apiKey: 'tok-b1' }).result();
  assert.equal(seenInstanceIds.length, 3);
  assert.ok(seenInstanceIds[0]);
  assert.equal(seenInstanceIds[0], seenInstanceIds[1], 'same account lineage across refresh must keep clientInstanceId');
  assert.notEqual(seenInstanceIds[0], seenInstanceIds[2], 'different accounts must have distinct clientInstanceIds');
});

test('Pi usage estimation unifies UTF-8 bytes for CJK parity, preserves ASCII counts, and includes tool calls/schemas when prefix cache is off', async () => {
  const cjk = '中'.repeat(3500);
  const ascii = 'a'.repeat(3500);
  assert.equal(contentChars(cjk), 10500);
  assert.equal(contentChars([{ type: 'text', text: cjk }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]), 10500);
  assert.equal(contentChars(ascii), 3500);

  const runSingle = async (text) => {
    const handler = makeFramesHandler(
      () => makeTurn([
        { type: 'frame', bytes: buildNativeFrame(text, { mode: 1, thinking: 2, complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
      { prefixCache: false },
    );
    return handler.streamSimple(geminiModel('gemini-helium'), { messages: [{ role: 'user', content: text, timestamp: 1 }] }, { apiKey: 'fixture-token' }).result();
  };

  const cjkMsg = await runSingle(cjk);
  assert.equal(cjkMsg.usage.input, 3000);
  assert.equal(cjkMsg.usage.output, 3000);
  assert.equal(cjkMsg.usage.input, cjkMsg.usage.output);
  assert.equal(cjkMsg.usage.totalTokens, 6000);

  const asciiMsg = await runSingle(ascii);
  assert.equal(asciiMsg.usage.input, 1000);
  assert.equal(asciiMsg.usage.output, 1000);
  assert.equal(asciiMsg.usage.totalTokens, 2000);

  const toolArgs = JSON.stringify({ query: '測試查詢'.repeat(50) });
  const tools = [{ type: 'function', function: { name: 'search_docs', description: '搜尋文件', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
  const payloadBytes = promptPayloadChars({
    messages: [
      { role: 'user', content: '查一下' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_docs', arguments: toolArgs } }] },
    ],
    tools,
  });
  const expectedToolBytes = Buffer.byteLength('查一下', 'utf8') + Buffer.byteLength('search_docs', 'utf8') + Buffer.byteLength(toolArgs, 'utf8') + Buffer.byteLength(JSON.stringify(tools), 'utf8');
  assert.equal(payloadBytes, expectedToolBytes);
});
