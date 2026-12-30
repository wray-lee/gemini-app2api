import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, toolBlock, textFrame } from './gateway-fixture.mjs';
import { toolRecoveryInstruction } from '../src/gateway/automatic-recovery.mjs';
import {
  recoveryInput as input,
  recoveryHeaders as headers,
  recoveryOptions as options,
  badToolCall as badNoLf,
  badToolLine as badLine,
  delay,
  incompleteFrame,
  openGenTurn,
  parseStreamedToolCalls,
} from './helpers/gateway-recovery-helpers.mjs';

test('mid-stream liveToolError stops promptly on post-tool stall or hallucination and caps tool_protocol recovery to 1 retry', async t => {
  const fStall = await fixture({ ...options, accountCount: 2 }); t.after(fStall.close);
  fStall.app.provider.postToolIdleMs = 30;
  let stallAttempts = 0, stallCancelled = false;
  fStall.app.provider.openTurn = () => {
    if (++stallAttempts === 1) {
      return openGenTurn(async function* () {
        yield { type: 'frame', bytes: incompleteFrame(badLine) };
        await new Promise(() => {});
      }, { cancel: () => { stallCancelled = true; } });
    }
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: textFrame(toolBlock + '\n') };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    });
  };
  const stallRes = await fStall.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(stallRes.status, 200);
  assert.match(await stallRes.text(), /fixture_lookup/);
  assert.equal(stallAttempts, 2);
  assert.equal(stallCancelled, true);

  const fHalluc = await fixture({ ...options, accountCount: 2 }); t.after(fHalluc.close);
  let hallucAttempts = 0, hallucCancelled = false;
  fHalluc.app.provider.openTurn = () => {
    if (++hallucAttempts === 1) {
      return openGenTurn(async function* () {
        yield { type: 'frame', bytes: incompleteFrame(badLine) };
        yield { type: 'frame', bytes: incompleteFrame(badLine + '[Caller tool result]\n{"fake":true}') };
        await new Promise(() => {});
      }, { cancel: () => { hallucCancelled = true; } });
    }
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: textFrame(toolBlock + '\n') };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    });
  };
  const hallucRes = await fHalluc.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(hallucRes.status, 200);
  assert.match(await hallucRes.text(), /fixture_lookup/);
  assert.equal(hallucAttempts, 2);
  assert.equal(hallucCancelled, true);

  const fPersist = await fixture({ ...options, accountCount: 4, turns: [badLine, badLine, badLine, toolBlock] }); t.after(fPersist.close);
  const persistRes = await fPersist.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: false }, headers });
  assert.equal(persistRes.status, 502);
  assert.equal((await persistRes.json()).error.code, 'INVALID_TOOL_JSON');
  assert.equal(fPersist.seen.length, 3);
  assert.equal(fPersist.app.overview().requests[0].providerAttempts, 3);
});

test('same-frame Caller tool result (plain or followed by fenced block) cancels immediately without waiting for postToolIdleMs', async t => {
  for (const [label, postToolIdleMs, frameText] of [
    ['plain', 5000, badLine + '[Caller tool result]\n{"fake":true}'],
    ['fenced_tail', null, badLine + '[Caller tool result]\n```js\nconst x = 1;\n```\n'],
  ]) {
    const f = await fixture({ ...options, accountCount: 2 }); t.after(f.close);
    f.app.provider.postToolIdleMs = postToolIdleMs;
    let attempts = 0, cancelled = false;
    f.app.provider.openTurn = () => {
      if (++attempts === 1) {
        return openGenTurn(async function* () {
          yield { type: 'frame', bytes: incompleteFrame(frameText) };
          await new Promise(() => {});
        }, {
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 150 }),
          cancel: () => { cancelled = true; },
        });
      }
      return openGenTurn(async function* () {
        yield { type: 'frame', bytes: textFrame(toolBlock + '\n') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      });
    };
    const t0 = Date.now();
    const res = await f.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
    assert.equal(res.status, 200, label);
    assert.match(await res.text(), /fixture_lookup/, label);
    assert.equal(attempts, 2, label);
    assert.equal(cancelled, true, label);
    assert.ok(Date.now() - t0 < 2000, `${label}: same-frame hallucination must cancel immediately`);
  }
});

test('valid call #1 + bad call #2 (with or without trailing LF) + stall surfaces INVALID_TOOL_JSON with call #1 preserved', async t => {
  // 1. Streaming SSE with trailing LF on bad call #2
  const fMixed = await fixture({ ...options, accountCount: 2 }); t.after(fMixed.close);
  fMixed.app.provider.postToolIdleMs = 30;
  let mixedAttempts = 0;
  fMixed.app.provider.openTurn = () => {
    mixedAttempts++;
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: incompleteFrame(toolBlock + '\n') };
      yield { type: 'frame', bytes: incompleteFrame(toolBlock + '\n' + badLine) };
      await new Promise(() => {});
    }, { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 180 }) });
  };
  const mixedRes = await fMixed.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(mixedRes.status, 200);
  const mixedWire = await mixedRes.text();
  assert.match(mixedWire, /fixture_lookup/);
  assert.match(mixedWire, /INVALID_TOOL_JSON/);
  assert.doesNotMatch(mixedWire, /NATIVE_TURN_TIMEOUT/);
  assert.equal(mixedAttempts, 1);

  // 2. Non-streaming JSON with closed bad call #2 WITHOUT trailing LF (no END_STREAM)
  const fSecondBad = await fixture({ ...options, accountCount: 2 }); t.after(fSecondBad.close);
  fSecondBad.app.provider.postToolIdleMs = 30;
  let secondBadAttempts = 0;
  fSecondBad.app.provider.openTurn = () => {
    secondBadAttempts++;
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: incompleteFrame(toolBlock + '\n') };
      await delay(10);
      yield { type: 'frame', bytes: incompleteFrame(toolBlock + '\n```tool_call\n{"name":"fixture_lookup","arguments":bad}\n```') };
      await new Promise(() => {});
    }, { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 180 }) });
  };
  const secondBadRes = await fSecondBad.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: false }, headers });
  assert.equal(secondBadRes.status, 200);
  const secondBadBody = await secondBadRes.json();
  assert.equal(secondBadBody.status, 'incomplete');
  assert.equal(secondBadBody.incomplete_details?.code, 'INVALID_TOOL_JSON');
  assert.equal(secondBadBody.error?.code, 'INVALID_TOOL_JSON');
  assert.equal(secondBadBody.choices?.[0]?.message?.tool_calls?.[0]?.function?.name, 'fixture_lookup');
  assert.equal(secondBadAttempts, 1);
});

test('tool-error shortOutputRetry shares the 2-retry cap with tool_protocol in both orders', async t => {
  // Order A: Attempts 1-2 tool_protocol, Attempt 3 short prefix + missing grpc-status (shortOutputRetry blocked at cap).
  const fCap = await fixture({ ...options, accountCount: 4 }); t.after(fCap.close);
  let capAttempts = 0;
  fCap.app.provider.openTurn = () => {
    if (++capAttempts <= 2) {
      return openGenTurn(async function* () {
        yield { type: 'frame', bytes: textFrame(badLine) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      });
    }
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: incompleteFrame('Short prefix\n') };
      yield { type: 'frame', bytes: textFrame('Short prefix\n' + badLine) };
      yield { type: 'end', httpStatus: 200, grpcStatus: null };
    });
  };
  const capRes = await fCap.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(capRes.status, 200);
  assert.match(await capRes.text(), /INVALID_TOOL_JSON/);
  assert.equal(capAttempts, 3);
  assert.equal(fCap.app.overview().requests[0].providerAttempts, 3);

  // Order B: Attempt 1 shortOutputRetry, Attempts 2-3 full trailers + bad tool JSON -> stops at 3 attempts.
  const fRevCap = await fixture({ ...options, accountCount: 4 }); t.after(fRevCap.close);
  fRevCap.app.provider.postToolIdleMs = 30;
  let revCapAttempts = 0;
  fRevCap.app.provider.openTurn = () => {
    const n = ++revCapAttempts;
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: incompleteFrame('Short prefix\n') };
      yield { type: 'frame', bytes: textFrame('Short prefix\n' + badLine) };
      yield { type: 'end', httpStatus: 200, grpcStatus: n === 1 ? null : 0 };
    }, { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: n === 1 ? null : 0, ended: true, receivedBytes: 100 }) });
  };
  const revCapRes = await fRevCap.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(revCapRes.status, 200);
  assert.match(await revCapRes.text(), /INVALID_TOOL_JSON/);
  assert.equal(revCapAttempts, 3, 'shortOutputRetry on attempt 1 tool error must share the 2-retry cap with tool_protocol');
});

test('closed bad tool block without trailing LF recovers via post_tool_error while unclosed streaming tool calls survive > postToolIdleMs', async t => {
  // 1. Closed bad tool block without trailing LF recovers; unclosed valid tool call pausing > postToolIdleMs completes cleanly.
  const fNoLf = await fixture({ ...options, accountCount: 2 }); t.after(fNoLf.close);
  fNoLf.app.provider.postToolIdleMs = 25;
  let noLfAttempts = 0;
  fNoLf.app.provider.openTurn = () => {
    if (++noLfAttempts === 1) {
      return openGenTurn(async function* () {
        yield { type: 'frame', bytes: incompleteFrame(badNoLf) };
        await new Promise(() => {});
      }, { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 80 }) });
    }
    return openGenTurn(async function* () {
      const part1 = '```tool_call\n{"name":"fixture_lookup","arguments":';
      yield { type: 'frame', bytes: incompleteFrame(part1) };
      await delay(55); // > postToolIdleMs (25ms): must NOT be killed while still open
      yield { type: 'frame', bytes: textFrame(part1 + '{"key":"slow_ok"}}\n```\n') };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    });
  };
  const noLfRes = await fNoLf.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(noLfRes.status, 200);
  assert.match(await noLfRes.text(), /slow_ok/);
  assert.equal(noLfAttempts, 2);

  // 2. 1st valid tool call + 2nd still-streaming open tool block pausing > postToolIdleMs succeeds on attempt 1.
  const fSecondStreaming = await fixture({ ...options, accountCount: 2 }); t.after(fSecondStreaming.close);
  fSecondStreaming.app.provider.postToolIdleMs = 25;
  let secondStreamAttempts = 0, secondStreamEnded = false, secondStreamCancelledEarly = false;
  const secondToolBlock = '```tool_call\n{"name":"fixture_lookup","arguments":{"key":"second_sample"}}\n```';
  fSecondStreaming.app.provider.openTurn = () => {
    secondStreamAttempts++;
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: incompleteFrame(toolBlock + '\n```tool_call\n{"name":"fixture_lookup","arguments":{"key":"sec') };
      await delay(55);
      yield { type: 'frame', bytes: textFrame(toolBlock + '\n' + secondToolBlock + '\n') };
      secondStreamEnded = true;
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    }, { cancel: () => { if (!secondStreamEnded) secondStreamCancelledEarly = true; } });
  };
  const secondStreamRes = await fSecondStreaming.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(secondStreamRes.status, 200);
  assert.deepEqual(parseStreamedToolCalls(await secondStreamRes.text()), [
    { name: 'fixture_lookup', key: 'sample' },
    { name: 'fixture_lookup', key: 'second_sample' },
  ]);
  assert.equal(secondStreamAttempts, 1, 'slow 2nd streaming tool call must succeed on attempt 1');
  assert.equal(secondStreamCancelledEarly, false);
});

test('repeated no-op frames must not reset post_output idle timer, and required/named tool_choice preamble survives > postToolIdleMs', async t => {
  // 1. Repeated duplicate-text frames every 15ms (< 40ms postOutputIdleMs) must not extend post_output timer.
  const fNoop = await fixture({ ...options, accountCount: 2 }); t.after(fNoop.close);
  fNoop.app.provider.postOutputIdleMs = 40;
  let noopCancelled = false;
  fNoop.app.provider.openTurn = () => openGenTurn(async function* () {
    const doneText = 'Finished answer ready to deliver.';
    yield { type: 'frame', bytes: incompleteFrame(doneText) };
    for (let i = 0; i < 15 && !noopCancelled; i++) {
      await delay(15);
      if (noopCancelled) break;
      yield { type: 'frame', bytes: incompleteFrame(doneText) };
    }
  }, { cancel: () => { noopCancelled = true; } });
  const tNoop = Date.now();
  const noopRes = await fNoop.api('/v1/chat/completions', {
    method: 'POST', body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Answer cleanly' }], stream: true }, headers,
  });
  assert.equal(noopRes.status, 200);
  const noopWire = await noopRes.text();
  assert.match(noopWire, /Finished answer ready to deliver/);
  assert.match(noopWire, /data: \[DONE\]/);
  assert.equal(noopCancelled, true);
  assert.ok(Date.now() - tNoop < 350, `no-op frames must not extend 40ms postOutputIdleMs (took ${Date.now() - tNoop}ms)`);

  // 2. tool_choice: 'required' / named function with preamble pausing > postToolIdleMs before valid tool_call succeeds on attempt 1.
  for (const tc of ['required', { type: 'function', function: { name: 'fixture_lookup' } }]) {
    const fReq = await fixture({ ...options, accountCount: 2 }); t.after(fReq.close);
    fReq.app.provider.postToolIdleMs = 25;
    fReq.app.provider.postOutputIdleMs = 25;
    let reqAttempts = 0, reqEnded = false, reqCancelledEarly = false;
    fReq.app.provider.openTurn = () => {
      reqAttempts++;
      return openGenTurn(async function* () {
        const preamble = 'Let me check that for you first.\n';
        yield { type: 'frame', bytes: incompleteFrame(preamble) };
        await delay(55);
        yield { type: 'frame', bytes: textFrame(preamble + toolBlock + '\n') };
        reqEnded = true;
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      }, { cancel: () => { if (!reqEnded) reqCancelledEarly = true; } });
    };
    const reqRes = await fReq.api('/v1/chat/completions', { method: 'POST', body: { ...input, tool_choice: tc, stream: true }, headers });
    assert.equal(reqRes.status, 200);
    assert.match(await reqRes.text(), /fixture_lookup/);
    assert.equal(reqAttempts, 1, 'valid preamble before required tool_choice must succeed on attempt 1');
    assert.equal(reqCancelledEarly, false);
  }
});

test('pure refactored units: selectIdleDeadline, planRetry, wirePhase/attemptDisposition/classifyInterruptEnding, and targeted toolRecoveryInstruction', async () => {
  const { selectIdleDeadline } = await import('../src/native-provider.mjs');
  const { planRetry } = await import('../src/gateway/pool.mjs');
  const { createResponseDelivery, classifyInterruptEnding } = await import('../src/gateway/response-delivery.mjs');

  const now = 10_000;
  assert.deepEqual(selectIdleDeadline({ verified: false, cleanOutput: true, postOutputIdleMs: 100 }, now), { kind: null, ms: null });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: true, modelCompleteAt: 9_900,
    postCompleteGraceMs: null, hasText: true, hasLiveCalls: true, streamingTool: false, postToolIdleMs: 50,
    cleanOutput: true, postOutputIdleMs: 50, lastTextProgressAt: 9_900,
  }, now), { kind: 'post_complete', ms: null });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: false, modelCompleteAt: null,
    postCompleteGraceMs: 100, hasText: true, hasLiveCalls: true, streamingTool: true, postToolIdleMs: 50,
    cleanOutput: false, postOutputIdleMs: 100, lastTextProgressAt: 9_990,
  }, now), { kind: null, ms: null });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: true, hasClosedToolError: false, liveToolErrorDeadline: 10_400,
    modelComplete: true, modelCompleteAt: 9_950, postCompleteGraceMs: 100, postToolIdleMs: 500,
    hasText: true, hasLiveCalls: false, streamingTool: false, cleanOutput: false, postOutputIdleMs: 100, lastTextProgressAt: 9_900,
  }, now), { kind: 'post_tool_error', ms: 50 });

  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: false, hasText: true,
    hasLiveCalls: false, streamingTool: false, cleanOutput: true, awaitingOptionalTool: true,
    postOutputIdleMs: 15_000, postOutputToolIdleMs: 45_000, maxPostOutputThoughtHoldMs: 135_000,
    lastTextProgressAt: 0, lastGenerationProgressAt: 8_000,
  }, now), { kind: 'post_output', ms: 43_000 });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: false, hasText: true,
    hasLiveCalls: false, streamingTool: false, cleanOutput: true, awaitingOptionalTool: true,
    postOutputIdleMs: 15_000, postOutputToolIdleMs: 45_000, maxPostOutputThoughtHoldMs: 12_000,
    lastTextProgressAt: 0, lastGenerationProgressAt: 9_000,
  }, now), { kind: 'post_output', ms: 2_000 });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: false, hasText: true,
    hasLiveCalls: false, streamingTool: false, cleanOutput: true, awaitingOptionalTool: true,
    postOutputIdleMs: 15_000, postOutputToolIdleMs: null, lastTextProgressAt: 0, lastGenerationProgressAt: 9_000,
  }, now), { kind: 'post_output', ms: null });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: false, hasText: true,
    hasLiveCalls: false, streamingTool: false, cleanOutput: true, awaitingOptionalTool: false,
    postOutputIdleMs: 15_000, postOutputToolIdleMs: 45_000, lastTextProgressAt: 0, lastGenerationProgressAt: 9_500,
  }, now), { kind: 'post_output', ms: 5_000 });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: false, hasText: true,
    hasLiveCalls: true, streamingTool: false, postToolIdleMs: 6_000, cleanOutput: false, awaitingOptionalTool: false,
    lastTextProgressAt: 5_000, lastGenerationProgressAt: 9_900,
  }, now), { kind: 'post_tool', ms: 1_000 });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: true, modelCompleteAt: 8_500,
    postCompleteGraceMs: 2_000, hasText: true, hasLiveCalls: false, streamingTool: false, cleanOutput: true,
    awaitingOptionalTool: true, postOutputIdleMs: 15_000, postOutputToolIdleMs: 45_000, lastTextProgressAt: 5_000, lastGenerationProgressAt: 9_900,
  }, now), { kind: 'post_complete', ms: 500 });
  assert.deepEqual(selectIdleDeadline({
    verified: true, hasLiveToolError: false, hasClosedToolError: false, modelComplete: true, modelCompleteAt: 8_500,
    postCompleteGraceMs: 2_000, hasText: false, hasLiveCalls: false, streamingTool: false, cleanOutput: false,
    awaitingOptionalTool: true, postOutputIdleMs: 15_000, postOutputToolIdleMs: 45_000, lastTextProgressAt: null, lastGenerationProgressAt: null,
  }, now), { kind: null, ms: null });

  const shortOutAuth = { error: Object.assign(new Error('auth'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 403, shortOutput: true }), kind: 'auth', rawAutomaticKind: null, verifiedEmpty: false, explicitQuota: false };
  const shortOutQuota = { error: Object.assign(new Error('quota'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429, shortOutput: true }), kind: 'quota', rawAutomaticKind: null, verifiedEmpty: false, explicitQuota: true };
  const shortOutReset = { error: Object.assign(new Error('drop'), { code: 'NATIVE_STREAM_RESET', shortOutput: true }), kind: 'other', rawAutomaticKind: null, verifiedEmpty: false, explicitQuota: false };
  const freshLedger = { attempt: 0, maxAttempts: 4, quotaFailures: 0, emptyRecoveries: 0, shortOutputRecoveries: 0, toolProtocolRecoveries: 0, triedCount: 1, sameAccountRetries: 0 };
  const allOff = { allowFailover: false, allowQuotaFailover: false, allowEmptyResponseFailover: false, allowAutomaticRecovery: false, sameAccountRetryDelayMs: 0 };
  assert.equal(planRetry(shortOutAuth, freshLedger, { ...allOff, allowAutomaticRecovery: true }, { hasAlternative: true }).action, 'stop');
  assert.equal(planRetry(shortOutQuota, freshLedger, allOff, { hasAlternative: true }).action, 'stop');
  assert.equal(planRetry(shortOutReset, freshLedger, allOff, { hasAlternative: true }).action, 'try_alternative');
  assert.equal(planRetry(shortOutReset, { ...freshLedger, shortOutputRecoveries: 1 }, allOff, { hasAlternative: true }).action, 'stop');

  const toolFailure = {
    error: Object.assign(new Error('bad json'), { code: 'INVALID_TOOL_JSON', toolProtocolReason: 'raw_newline_in_string', shortOutput: true }),
    kind: 'other', rawAutomaticKind: 'tool_protocol', verifiedEmpty: false, explicitQuota: false,
  };
  const plannedTool = planRetry(toolFailure, freshLedger, { ...allOff, allowAutomaticRecovery: true }, { hasAlternative: true });
  assert.equal(plannedTool.action, 'try_alternative');
  assert.equal(plannedTool.budgetDelta.toolProtocolRecoveries, 1);
  assert.equal(plannedTool.budgetDelta.shortOutputRecoveries, 1);
  assert.equal(plannedTool.nextRecoveryCode, 'INVALID_TOOL_JSON');
  assert.equal(plannedTool.nextRecoveryReason, 'raw_newline_in_string');
  assert.equal(planRetry(toolFailure, { ...freshLedger, toolProtocolRecoveries: 2 }, { ...allOff, allowAutomaticRecovery: true }, { hasAlternative: true }).action, 'stop');

  const chunks = [];
  const fakeRes = {
    headersSent: false, destroyed: false, writableEnded: false, writableNeedDrain: false,
    writeHead() { this.headersSent = true; }, write(c) { chunks.push(c); return true; },
    end(c) { if (c) chunks.push(c); this.writableEnded = true; }, on() {}, once() {}, off() {},
  };
  const delivery = createResponseDelivery(fakeRes, {
    route: 'chat', stream: true, model: 'gemini-argon', thinkingLevel: 2, promptChars: 10, deferEmptyStart: true, keepaliveMs: 0, keepaliveHeadersDelayMs: 0,
  });
  assert.equal(delivery.wirePhase, 'pending');
  await delivery.accept({ content: 'tiny prefix' });
  assert.equal(delivery.wirePhase, 'pending');
  assert.deepEqual(delivery.attemptDisposition(new Error('drop')), { replayBlocked: false, shortOutput: true });
  delivery.discard();
  assert.equal(delivery.wirePhase, 'pending');
  await delivery.accept({ content: 'x'.repeat(2100) });
  assert.equal(delivery.wirePhase, 'events_started');
  assert.deepEqual(delivery.attemptDisposition(new Error('drop')), { replayBlocked: true, shortOutput: false });
  const interrupt = classifyInterruptEnding({
    route: 'chat', wirePhase: 'comments_only', publishedBytes: 0, callCount: 0, content: '', partialContent: '', partialCalls: [],
    error: Object.assign(new Error('down'), { code: 'SERVER_SHUTDOWN', status: 503 }),
  });
  assert.equal(interrupt.keepaliveZeroOutput, true);
  assert.equal(interrupt.detail.retryable, true);
  assert.equal(interrupt.needsStart, false);

  const genericHint = toolRecoveryInstruction('INVALID_TOOL_JSON');
  const newlineHint = toolRecoveryInstruction('INVALID_TOOL_JSON', 'raw_newline_in_string');
  const multiHint = toolRecoveryInstruction('INVALID_TOOL_JSON', 'multiple_root_values');
  assert.match(newlineHint, /encode all newlines.*\\n/i);
  assert.match(multiHint, /open a separate ```tool_call block for each call/i);
  assert.notEqual(newlineHint, genericHint);
  assert.equal(toolRecoveryInstruction('INVALID_TOOL_JSON', 'untrusted_reason'), genericHint);
});

test('AccountPool snapshotAccounts tracks authoritative successes across run, failure, and runTest', async t => {
  const f = await fixture({ accountCount: 1, turns: ['ok one', Object.assign(new Error('fail'), { code: 'NATIVE_PRECONDITION_REQUIRED', status: 502 }), 'ok test'] });
  t.after(f.close);
  f.store.data.settings.autoDeleteConversations = false;
  f.store.save();
  const res1 = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-helium', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(res1.status, 200);
  const res2 = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-helium', messages: [{ role: 'user', content: 'hi2' }] } });
  assert.equal(res2.status, 502);
  const res3 = await f.admin('accounts/acc-0/test', { method: 'POST', body: { model: 'gemini-helium' } });
  assert.equal(res3.status, 200);
  const snap = f.app.pool.snapshotAccounts().find(a => a.id === 'acc-0');
  assert.equal(snap.requests, 3);
  assert.equal(snap.successes, 2);
  assert.equal(snap.failures, 1);
  assert.equal(snap.inFlight, 0);
});
