import test from 'node:test';
import assert from 'node:assert/strict';

import { protocolError } from '../src/tool-protocol.mjs';
import { MODELS } from '../extensions/pi/provider.js';
import {
  buildNativeFrame,
  collectStream,
  geminiModel,
  installIsolatedPiHome,
  makeDirectProviderHandler,
  makeFramesHandler,
  makeTurn,
} from './helpers/pi-extension-helpers.mjs';

installIsolatedPiHome();

test('single automatic recovery retries transport/tool_protocol once and refuses retrying quota 429', async () => {
  const model = geminiModel();
  const context = { messages: [{ role: 'user', content: 'Hello', timestamp: 1 }] };

  let transportAttempts = 0;
  const handlerRecover = makeFramesHandler(() => {
    transportAttempts++;
    if (transportAttempts === 1) return makeTurn([{ type: 'end', httpStatus: 503, grpcStatus: 14 }]);
    return makeTurn([
      { type: 'frame', bytes: buildNativeFrame('Recovered on retry 1', { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const recovered = await handlerRecover.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(transportAttempts, 2);
  assert.equal(recovered.stopReason, 'stop');
  assert.equal(recovered.content[0].text, 'Recovered on retry 1');

  let quotaAttempts = 0;
  const handlerQuota = makeFramesHandler(() => {
    quotaAttempts++;
    return makeTurn([{ type: 'end', httpStatus: 429, grpcStatus: 8 }]);
  });
  const quotaResult = await handlerQuota.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(quotaAttempts, 1);
  assert.equal(quotaResult.stopReason, 'error');
  assert.match(quotaResult.errorMessage, /quota/i);

  let toolAttempts = 0;
  const toolContext = {
    messages: [{ role: 'user', content: 'Look up sample', timestamp: 1 }],
    tools: [{ name: 'lookup', description: 'Lookup key', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
  };
  const handlerToolRecover = makeFramesHandler(() => {
    toolAttempts++;
    const text = toolAttempts === 1
      ? '```tool_call\n{"name":"lookup","arguments":{"key":bad}}\n```\n'
      : '```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```\n';
    return makeTurn([
      { type: 'frame', bytes: buildNativeFrame(text, { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const toolRecovered = await handlerToolRecover.streamSimple(model, toolContext, { apiKey: 'fixture-token' }).result();
  assert.equal(toolAttempts, 2);
  assert.equal(toolRecovered.stopReason, 'toolUse');
  assert.equal(toolRecovered.content.find((c) => c.type === 'toolCall')?.name, 'lookup');
  assert.deepEqual(toolRecovered.content.find((c) => c.type === 'toolCall')?.arguments, { key: 'ok' });
});

test('formatFriendlyError surfaces ProtocolError codes and /login hint on auth errors', async () => {
  const model = geminiModel();
  const context = { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] };
  const makeErrHandler = (err) => makeDirectProviderHandler(async () => { throw err; });

  const authRes = await makeErrHandler(protocolError('NATIVE_PERMISSION_OR_AUTH', 403))
    .streamSimple(model, context, { apiKey: 'expired-token' })
    .result();
  assert.equal(authRes.stopReason, 'error');
  assert.match(authRes.errorMessage, /NATIVE_PERMISSION_OR_AUTH/);
  assert.match(authRes.errorMessage, /\/login gemini-app/);

  const protoRes = await makeErrHandler(protocolError('INVALID_TOOL_CALL', 400, 'tools'))
    .streamSimple(model, context, { apiKey: 'valid-token' })
    .result();
  assert.equal(protoRes.stopReason, 'error');
  assert.match(protoRes.errorMessage, /\[INVALID_TOOL_CALL\]/);
  assert.match(protoRes.errorMessage, /param: tools/);

  for (const overflowCode of ['PROMPT_TOO_LARGE', 'REQUEST_TOO_LARGE']) {
    const overflowRes = await makeErrHandler(protocolError(overflowCode, 413))
      .streamSimple(model, context, { apiKey: 'valid-token' })
      .result();
    assert.equal(overflowRes.stopReason, 'error');
    assert.equal(overflowRes.errorMessage, '413 request_too_large: Prompt exceeds the context window.');
    assert.match(overflowRes.errorMessage, /^413\b/);
    assert.match(overflowRes.errorMessage, /request_too_large/i);
    assert.match(overflowRes.errorMessage, /exceeds the context window/i);
  }
});

test('formatFriendlyError exposes upstreamMessage for NATIVE_PRECONDITION_REQUIRED and helpful hints on downgrade', async () => {
  const model = geminiModel();
  const context = { messages: [{ role: 'user', content: 'Hi', timestamp: 1 }] };
  const makeErrHandler = (err) => makeDirectProviderHandler(async () => { throw err; });

  const tosErr = Object.assign(protocolError('NATIVE_PRECONDITION_REQUIRED', 502), {
    nativeEvidence: { upstreamMessage: 'Before proceeding, please accept our terms of service.' },
  });
  const tosRes = await makeErrHandler(tosErr).streamSimple(model, context, { apiKey: 'tok' }).result();
  assert.match(tosRes.errorMessage, /Terms of Service not accepted/);
  assert.match(tosRes.errorMessage, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(tosRes.errorMessage, /Before proceeding, please accept our terms of service\./);

  const advErr = Object.assign(protocolError('NATIVE_PRECONDITION_REQUIRED', 502), {
    nativeEvidence: { upstreamMessage: 'REQUIRES_ADVANCED: Mode requires AI Pro' },
  });
  const advRes = await makeErrHandler(advErr).streamSimple(model, context, { apiKey: 'tok' }).result();
  assert.match(advRes.errorMessage, /requires a paid Google AI subscription/i);
  assert.match(advRes.errorMessage, /gemini-auto/);
  assert.match(advRes.errorMessage, /REQUIRES_ADVANCED/);

  const genericPrecondErr = Object.assign(protocolError('NATIVE_PRECONDITION_REQUIRED', 502), {
    nativeEvidence: { upstreamMessage: 'CUSTOM_PRECONDITION_DETAIL' },
  });
  const genRes = await makeErrHandler(genericPrecondErr).streamSimple(model, context, { apiKey: 'tok' }).result();
  assert.match(genRes.errorMessage, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(genRes.errorMessage, /CUSTOM_PRECONDITION_DETAIL/);
  assert.match(genRes.errorMessage, /gemini-auto/);

  const downgradeRes = await makeErrHandler(protocolError('MODEL_DOWNGRADE_REJECTED', 502))
    .streamSimple(model, context, { apiKey: 'tok' })
    .result();
  assert.match(downgradeRes.errorMessage, /MODEL_DOWNGRADE_REJECTED/);
  assert.match(downgradeRes.errorMessage, /myactivity\.google\.com\/product\/gemini/);
  assert.match(downgradeRes.errorMessage, /try gemini-helium/);
  assert.match(downgradeRes.errorMessage, /gemini-auto/);

  const heliumModel = MODELS.find((item) => item.id === 'gemini-helium');
  const heliumDowngradeRes = await makeErrHandler(protocolError('MODEL_DOWNGRADE_REJECTED', 502))
    .streamSimple(heliumModel, context, { apiKey: 'tok' })
    .result();
  assert.match(heliumDowngradeRes.errorMessage, /MODEL_DOWNGRADE_REJECTED/);
  assert.match(heliumDowngradeRes.errorMessage, /myactivity\.google\.com\/product\/gemini/);
  assert.doesNotMatch(heliumDowngradeRes.errorMessage, /try gemini-helium/);
  assert.match(heliumDowngradeRes.errorMessage, /gemini-auto/);
});

test('pi-gemini-app suppresses hallucinated [Caller tool result] after streamed tool calls on gemini-helium', async () => {
  const hydrogenModel = MODELS.find((item) => item.id === 'gemini-helium');
  assert.ok(hydrogenModel);
  const full = [
    '```tool_call', '{"name":"read","arguments":{"path":"a.txt"}}', '```',
    '```tool_call', '{"name":"read","arguments":{"path":"b.txt"}}', '```',
    '```tool_call', '{"name":"read","arguments":{"path":"c.txt"}}', '```',
    '[Caller tool result] {"tool_call_id":"call_1","content":"hallucinated"}[Caller tool result] {"tool_call_id":"call_2","content":"fake"}[Caller tool result]',
  ].join('\n');
  const cut1 = full.indexOf('[Caller tool result]') + 7;
  const handler = makeFramesHandler(() =>
    makeTurn([
      { type: 'frame', bytes: buildNativeFrame(full.slice(0, cut1), { mode: 1, attribution: 'Used 4 Hydrogen model', complete: false }) },
      { type: 'frame', bytes: buildNativeFrame(full, { mode: 1, attribution: 'Used 4 Hydrogen model', complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]),
  );
  const context = {
    messages: [{ role: 'user', content: 'Read a, b, c', timestamp: 1 }],
    tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
  };
  const { finalMsg: msg, text: textOut } = await collectStream(
    handler.streamSimple(hydrogenModel, context, { apiKey: 'fixture-token' }),
  );
  assert.equal(msg.stopReason, 'toolUse');
  assert.deepEqual(msg.content.filter((b) => b.type === 'toolCall').map((b) => b.arguments.path), ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(textOut.includes('[Caller tool result]'), false);
  assert.equal(textOut.includes('hallucinated'), false);
});

test('pi-gemini-app salvages valid Call #1 on Call #2 INVALID_TOOL_JSON and allows 2 uncommitted tool_protocol retries with targeted hints', async () => {
  const model = geminiModel();
  const toolContext = {
    messages: [{ role: 'user', content: 'Look up sample', timestamp: 1 }],
    tools: [{ name: 'lookup', description: 'Lookup key', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
  };
  const validCall = '```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```\n';
  const badCall = '```tool_call\n{"name":"lookup","arguments":{"key":"line1\nline2"}}\n```\n';

  let salvageAttempts = 0;
  const salvageHandler = makeFramesHandler(() => {
    salvageAttempts++;
    return makeTurn([
      { type: 'frame', bytes: buildNativeFrame(validCall, { complete: false }) },
      { type: 'frame', bytes: buildNativeFrame(validCall + badCall, { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const salvaged = await salvageHandler.streamSimple(model, toolContext, { apiKey: 'fixture-token' }).result();
  assert.equal(salvageAttempts, 1);
  assert.equal(salvaged.stopReason, 'toolUse');
  const calls = salvaged.content.filter((b) => b.type === 'toolCall');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].arguments, { key: 'ok' });

  let retryAttempts = 0;
  const seenPrompts = [];
  const retryHandler = makeFramesHandler((_tok, opts) => {
    retryAttempts++;
    seenPrompts.push(opts.messages.map((m) => m.content).join('\n'));
    const reply = retryAttempts < 3 ? badCall : validCall;
    return makeTurn([
      { type: 'frame', bytes: buildNativeFrame(reply, { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const recovered = await retryHandler.streamSimple(model, toolContext, { apiKey: 'fixture-token' }).result();
  assert.equal(retryAttempts, 3);
  assert.equal(recovered.stopReason, 'toolUse');
  assert.match(seenPrompts[1], /encode all newlines.*\\n/i);
  assert.deepEqual(recovered.content.find((b) => b.type === 'toolCall')?.arguments, { key: 'ok' });
});

test('pi-gemini-app automatically recovers when model leads with hallucinated [Caller tool result] wire block (seen === 0)', async () => {
  const model = geminiModel('gemini-neon');
  const toolContext = {
    messages: [{ role: 'user', content: 'Continue task', timestamp: 1 }],
    tools: [{ name: 'lookup', description: 'Lookup key', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
  };
  const fakeLead = '[Caller tool result] {"tool_call_id":"call_4428ef6e09544348b0a1a5f4","content":"fake output"}';
  const validCall = '```tool_call\n{"name":"lookup","arguments":{"key":"real"}}\n```\n';
  let attempts = 0;
  let cancelledFirst = false;
  const handler = makeFramesHandler(() => {
    if (++attempts === 1) {
      return {
        events: (async function* () {
          yield { type: 'frame', bytes: buildNativeFrame(fakeLead.slice(0, 14), { complete: false }) };
          yield { type: 'frame', bytes: buildNativeFrame(fakeLead, { complete: false }) };
          await new Promise(() => {});
        })(),
        cancel() { cancelledFirst = true; },
      };
    }
    return makeTurn([
      { type: 'frame', bytes: buildNativeFrame(validCall, { complete: true }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const { finalMsg: msg, text: textOut } = await collectStream(
    handler.streamSimple(model, toolContext, { apiKey: 'fixture-token' }),
  );
  assert.equal(attempts, 2);
  assert.equal(cancelledFirst, true, 'hallucinated leading caller tool result must early-stop upstream immediately');
  assert.equal(msg.stopReason, 'toolUse');
  assert.equal(textOut.includes('Caller tool result'), false);
  assert.deepEqual(msg.content.find((b) => b.type === 'toolCall')?.arguments, { key: 'real' });
});

test('pi-gemini-app defers tool calls and rebases same-id snapshot revisions without failing or leaking draft calls (#11)', async () => {
  const model = geminiModel('gemini-neon');
  const editTools = [{ name: 'edit', description: 'Edit file', parameters: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } }, required: ['path', 'text'] } }];
  const editContext = { messages: [{ role: 'user', content: 'Edit files', timestamp: 1 }], tools: editTools };
  const editCall = (path, text) => '```tool_call\n' + JSON.stringify({ name: 'edit', arguments: { path, text } }) + '\n```\n';
  const callsOf = (result) => result.content.filter((b) => b.type === 'toolCall').map((b) => b.arguments);
  const textOf = (result) => result.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const runFrames = async (frames) => {
    let attempts = 0;
    const handler = makeFramesHandler(() => {
      attempts++;
      return makeTurn([
        ...frames.map(([text, complete]) => ({ type: 'frame', bytes: buildNativeFrame(text, { complete }) })),
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    });
    const result = await handler.streamSimple(model, editContext, { apiKey: 'fixture-token' }).result();
    return { result, attempts };
  };

  const draftToFinal = await runFrames([
    [editCall('a.ts', 'draft'), false],
    [editCall('a.ts', 'draft') + '\n', false],
    [editCall('a.ts', 'final'), false],
    [editCall('a.ts', 'final'), true],
  ]);
  assert.equal(draftToFinal.result.stopReason, 'toolUse', draftToFinal.result.errorMessage);
  assert.equal(draftToFinal.attempts, 1);
  assert.deepEqual(callsOf(draftToFinal.result), [{ path: 'a.ts', text: 'final' }]);

  const three = editCall('a.ts', '1') + '\n' + editCall('b.ts', '2') + '\n' + editCall('c.ts', '3') + '\n';
  const tailRewrite = await runFrames([
    [three + 'STOPPING. Wait', false],
    [three + 'Done, waiting for results.', false],
    [three + 'Done, waiting for results.', true],
  ]);
  assert.equal(tailRewrite.result.stopReason, 'toolUse', tailRewrite.result.errorMessage);
  assert.deepEqual(callsOf(tailRewrite.result).map((c) => c.path), ['a.ts', 'b.ts', 'c.ts']);

  const prose = 'Lorem ipsum dolor sit amet.\n'.repeat(120);
  const longProseRebase = await runFrames([
    [prose + editCall('a.ts', 'draft'), false],
    [prose + editCall('a.ts', 'final') + 'trailing', false],
    [prose + editCall('a.ts', 'final'), true],
  ]);
  assert.equal(longProseRebase.result.stopReason, 'toolUse', longProseRebase.result.errorMessage);
  assert.deepEqual(callsOf(longProseRebase.result), [{ path: 'a.ts', text: 'final' }]);
  assert.ok(textOf(longProseRebase.result).startsWith(prose));

  const brokenDraft = await runFrames([
    [prose + '```tool_call\nnot valid json\n```\n', false],
    [prose + editCall('a.ts', 'repaired'), true],
  ]);
  assert.equal(brokenDraft.result.stopReason, 'toolUse', brokenDraft.result.errorMessage);
  assert.deepEqual(callsOf(brokenDraft.result), [{ path: 'a.ts', text: 'repaired' }]);

  let cancelled = false;
  const earlyStopHandler = makeFramesHandler(() => ({
    events: (async function* () {
      yield { type: 'frame', bytes: buildNativeFrame(prose + editCall('a.ts', 'draft'), { complete: false }) };
      yield { type: 'frame', bytes: buildNativeFrame(prose + editCall('a.ts', 'final') + '[Caller tool result] {"tool_call_id":"call_1"}\n', { complete: false }) };
      await new Promise(() => {});
    })(),
    cancel() { cancelled = true; },
  }));
  const earlyRes = await earlyStopHandler.streamSimple(model, editContext, { apiKey: 'fixture-token' }).result();
  assert.equal(cancelled, true);
  assert.equal(earlyRes.stopReason, 'toolUse');
  assert.deepEqual(callsOf(earlyRes), [{ path: 'a.ts', text: 'final' }]);

  const finalLine = '| **5** | [Card](https://app.basecamp.com/6079416/buckets/1/cards/2) |\n';
  const orderA = await runFrames([
    [prose + '| **5** | [Card](https://app.basecamp.com/6079416/', false],
    [prose + '| **5** | [Card]([https://app.basecamp.com/6079416/](https://app.basecamp.com/6079416/)', false],
    [prose + finalLine, true],
  ]);
  assert.equal(orderA.result.stopReason, 'stop', orderA.result.errorMessage);
  assert.equal(textOf(orderA.result), prose + finalLine);

  const orderB = await runFrames([
    [prose + '| **5** | [Card]([https://app.basecamp.com/6079416/](https://app.basecamp.com/6079416/)', false],
    [prose + finalLine, true],
  ]);
  assert.equal(orderB.result.stopReason, 'stop', orderB.result.errorMessage);
  assert.equal(textOf(orderB.result), prose + finalLine);

  const bareFinal = 'Visit [https://example.com/docs](https://example.com/docs) for details.\n';
  const bareRes = await runFrames([[prose + 'Visit https://example.com/docs ', false], [prose + bareFinal, true]]);
  assert.equal(bareRes.result.stopReason, 'stop', bareRes.result.errorMessage);
  assert.equal(textOf(bareRes.result), prose + bareFinal);

  const nonMono = await runFrames([[prose + 'tail\n', false], ['Completely different answer.\n' + prose, true]]);
  assert.equal(nonMono.result.stopReason, 'error');
  assert.match(nonMono.result.errorMessage, /NON_MONOTONIC_NATIVE_RESPONSE/);
});

test('F5: hard NATIVE_TURN_TIMEOUT after >2KB prose preserves partial text and reports error instead of silent done/stop', async () => {
  const model = geminiModel('gemini-neon');
  const context = { messages: [{ role: 'user', content: 'Write a long answer', timestamp: 1 }] };
  const prose = 'Long streamed paragraph content. '.repeat(90);

  const hardHandler = makeDirectProviderHandler(async (_sessionId, _body, onDelta) => {
    await onDelta({ content: prose, response: { id: 'resp_hard_to', thinkingLevel: 2 } });
    throw Object.assign(new Error('overall turn deadline'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 });
  });
  const { events: hardEvents, finalMsg: hardResult, text: preserved } = await collectStream(
    hardHandler.streamSimple(model, context, { apiKey: 'fixture-token' }),
  );
  assert.equal(hardResult.stopReason, 'error');
  assert.match(hardResult.errorMessage, /timed out|timeout|NATIVE_TURN_TIMEOUT/i);
  assert.equal(hardEvents.at(-1).type, 'error');
  assert.equal(preserved, prose);

  const stallHandler = makeDirectProviderHandler(async (_sessionId, _body, onDelta) => {
    await onDelta({ content: prose, response: { id: 'resp_stall_to', thinkingLevel: 2 } });
    throw Object.assign(new Error('idle stall'), { code: 'NATIVE_TURN_TIMEOUT', status: 504, postOutputIdleStall: true });
  });
  const { finalMsg: stallResult, text: stallText } = await collectStream(
    stallHandler.streamSimple(model, context, { apiKey: 'fixture-token' }),
  );
  assert.equal(stallResult.stopReason, 'stop');
  assert.equal(stallText, prose);
});

test('verified EMPTY_NATIVE_RESPONSE retries once through real classifier, stops after back-to-back empties, and does not retry unverified empty failures (#20)', async () => {
  const model = geminiModel('gemini-neon');
  const context = { messages: [{ role: 'user', content: 'Summarize status', timestamp: 1 }] };

  let recoverCalls = 0;
  const recoverHandler = makeFramesHandler(() => {
    recoverCalls++;
    return makeTurn([
      {
        type: 'frame',
        bytes: recoverCalls === 1
          ? buildNativeFrame('', { complete: true, responseId: 'resp_empty_1' })
          : buildNativeFrame('Recovered on attempt 2.', { complete: true, responseId: 'resp_ok_2' }),
      },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const { events: recoverEvents, finalMsg: recoverResult, text: recoverText } = await collectStream(
    recoverHandler.streamSimple(model, context, { apiKey: 'fixture-token' }),
  );
  assert.equal(recoverCalls, 2);
  assert.equal(recoverResult.stopReason, 'stop');
  assert.equal(recoverEvents.filter((e) => e.type === 'done').length, 1);
  assert.equal(recoverEvents.filter((e) => e.type === 'error').length, 0);
  assert.equal(recoverText, 'Recovered on attempt 2.');

  let doubleEmptyCalls = 0;
  const doubleEmptyHandler = makeFramesHandler(() => {
    doubleEmptyCalls++;
    return makeTurn([
      { type: 'frame', bytes: buildNativeFrame('', { complete: true, responseId: `resp_empty_${doubleEmptyCalls}` }) },
      { type: 'end', httpStatus: 200, grpcStatus: 0 },
    ]);
  });
  const { events: doubleEvents, finalMsg: doubleResult } = await collectStream(
    doubleEmptyHandler.streamSimple(model, context, { apiKey: 'fixture-token' }),
  );
  assert.equal(doubleEmptyCalls, 2);
  assert.equal(doubleResult.stopReason, 'error');
  assert.match(doubleResult.errorMessage, /EMPTY_NATIVE_RESPONSE/);
  assert.equal(doubleEvents.filter((e) => e.type === 'done').length, 0);
  assert.equal(doubleEvents.filter((e) => e.type === 'error').length, 1);

  let unverifiedCalls = 0;
  const unverifiedHandler = makeDirectProviderHandler(async () => {
    unverifiedCalls++;
    throw Object.assign(new Error('Native response failed verification'), {
      code: 'EMPTY_NATIVE_RESPONSE',
      status: 502,
      nativeEvidence: {
        phase: 'validate',
        upstreamHttpStatus: 200,
        grpcStatus: 0,
        wireEnded: true,
        modelCompleted: true,
        emptyResponseReason: 'post_parse_empty',
      },
    });
  });
  const unverifiedResult = await unverifiedHandler.streamSimple(model, context, { apiKey: 'fixture-token' }).result();
  assert.equal(unverifiedCalls, 1);
  assert.equal(unverifiedResult.stopReason, 'error');
  assert.match(unverifiedResult.errorMessage, /EMPTY_NATIVE_RESPONSE/);
});
