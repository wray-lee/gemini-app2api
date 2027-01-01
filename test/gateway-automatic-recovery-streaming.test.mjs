import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { fixture, tools, responseTools, toolBlock, textFrame } from './gateway-fixture.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  recoveryInput as input,
  recoveryHeaders as headers,
  recoveryOptions as options,
  badToolLine as badLine,
  resetError as reset,
  delay,
  incompleteFrame,
  snapshotFrame,
  openGenTurn,
  createH2TestServer,
  parseSseJsonEvents,
} from './helpers/gateway-recovery-helpers.mjs';

for (const route of ['chat/completions', 'responses']) for (const kind of ['text', 'tool']) {
  test(`${route}: committed ${kind} survives reset without regeneration or account switching`, async t => {
    const f = await fixture(options); t.after(f.close); let attempts = 0;
    const prefix = 'Accepted partial reply. ' + 'x'.repeat(2200);
    f.app.provider.openTurn = () => {
      attempts++;
      return openGenTurn(async function* () {
        yield { type: 'frame', bytes: textFrame(kind === 'tool' ? toolBlock : prefix) };
        throw reset();
      });
    };
    const body = route === 'responses' ? { model: input.model, input: 'Continue.', tools: responseTools, stream: true } : { ...input, stream: true };
    const r = await f.api('/v1/' + route, { method: 'POST', body, headers }); assert.equal(r.status, 200);
    const wire = await r.text(), events = parseSseJsonEvents(wire);
    if (route === 'responses') {
      const terminal = events.find(e => e.type === 'response.completed');
      assert.equal(terminal.incomplete, true); assert.equal(terminal.response.incomplete, true);
      assert.equal(terminal.response.status, 'completed'); assert.equal(terminal.response.error, null);
      assert.equal(terminal.response.incomplete_details.code, 'NATIVE_STREAM_RESET');
      assert.ok(events.some(e => e.type === (kind === 'tool' ? 'response.function_call_arguments.done' : 'response.output_text.done')));
      assert.ok(!events.some(e => e.type === 'response.failed' || e.type === 'response.incomplete'));
    } else {
      const terminal = events.find(e => e.incomplete); assert.equal(terminal.choices[0].finish_reason, kind === 'tool' ? 'tool_calls' : 'stop');
      assert.equal(terminal.incomplete_details.code, 'NATIVE_STREAM_RESET'); assert.match(wire, /\[DONE\]/);
    }
    assert.match(wire, kind === 'tool' ? /fixture_lookup/ : /Accepted partial reply/);
    assert.equal(attempts, 1); const row = f.app.overview().requests[0];
    assert.equal(row.providerAttempts, 1); assert.equal(row.outputIncomplete, true); assert.equal(row.errorCode, 'NATIVE_STREAM_RESET');
    assert.equal(f.app.pool.failovers.length, 0); assert.ok(f.app.pool.listSessions().every(s => !s.inFlight));
  });
}

test('mid-stream tool_protocol errors with trailing newline/multi-frame defer to validate so automatic recovery succeeds across Chat/Responses and JSON/SSE', async t => {
  const badWithPrefix = 'Checking file...\n```tool_call\n{"name":"fixture_lookup","arguments":{"key":bad}}\n```\n';
  for (const route of ['chat/completions', 'responses']) {
    for (const stream of [false, true]) {
      const f = await fixture({ ...options, accountCount: 3, turns: [badWithPrefix, toolBlock + '\n'] }); t.after(f.close);
      const body = route === 'responses'
        ? { model: input.model, input: 'Continue the synthetic lookup task.', tools: responseTools, stream }
        : { ...input, stream };
      const res = await f.api('/v1/' + route, { method: 'POST', body, headers });
      assert.equal(res.status, 200, `${route} stream=${stream}`);
      const wire = await res.text();
      assert.match(wire, /fixture_lookup/);
      assert.doesNotMatch(wire, /Checking file\.\.\./);
      const row = f.app.overview().requests[0];
      assert.equal(row.providerAttempts, 2, `${route} stream=${stream}`);
      assert.equal(row.providerFailures.length, 1);
      assert.equal(row.providerFailures[0].code, 'INVALID_TOOL_JSON');
      assert.equal(row.providerFailures[0].nativeEvidence.phase, 'validate');
      assert.equal(row.providerFailures[0].nativeEvidence.wireEnded, true);
      assert.equal(row.providerFailures[0].nativeEvidence.grpcStatus, 0);
      assert.ok(f.seen[1].messages[0].content.includes('[Gateway automatic recovery:'));
    }
  }
});

test('mid-stream bad tool JSON still honors committed-output no-retry, same-ID snapshot revision, and real upstream downgrade precedence', async t => {
  const fCommitted = await fixture({ ...options, accountCount: 3 }); t.after(fCommitted.close);
  let committedAttempts = 0;
  fCommitted.app.provider.openTurn = () => {
    committedAttempts++;
    const prefix = 'Committed prose prefix. ' + 'x'.repeat(2100) + '\n';
    return openGenTurn(async function* () {
      yield { type: 'frame', bytes: textFrame(prefix) };
      yield { type: 'frame', bytes: textFrame(prefix + badLine) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    });
  };
  const committedRes = await fCommitted.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(committedRes.status, 200);
  const committedWire = await committedRes.text();
  assert.match(committedWire, /Committed prose prefix/);
  assert.match(committedWire, /INVALID_TOOL_JSON/);
  assert.equal(committedAttempts, 1);

  const fRevised = await fixture({ ...options, accountCount: 2 }); t.after(fRevised.close);
  let revisedAttempts = 0;
  fRevised.app.provider.openTurn = () => {
    revisedAttempts++;
    return openGenTurn(async function* () {
      yield snapshotFrame(badLine, { complete: false });
      yield snapshotFrame(toolBlock + '\n', { complete: true });
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    });
  };
  const revisedRes = await fRevised.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(revisedRes.status, 200);
  assert.match(await revisedRes.text(), /fixture_lookup/);
  assert.equal(revisedAttempts, 1);

  const fDowngrade = await fixture({ ...options, accountCount: 2 }); t.after(fDowngrade.close);
  let downgradeAttempts = 0;
  fDowngrade.app.provider.openTurn = () => {
    downgradeAttempts++;
    return openGenTurn(async function* () {
      yield snapshotFrame(badLine, { complete: false, mode: 3 });
      yield snapshotFrame(badLine + 'done', { complete: true, mode: 6 });
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    });
  };
  const downgradeRes = await fDowngrade.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: false }, headers });
  assert.equal(downgradeRes.status, 502);
  assert.equal((await downgradeRes.json()).error.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.equal(downgradeAttempts, 1);
});

test('deferred comment-only SSE keepalive headers prevent client header-timeout on slow buffered tool calls and preserve uncommitted retry safety', async t => {
  const bigToolBlock = '```tool_call\n' + JSON.stringify({ name: 'fixture_lookup', arguments: { key: 'x'.repeat(30000) } }) + '\n```\n';

  // 1. Chat SSE: slow 160ms 30KB tool call > 90ms OpenAI SDK timeout succeeds cleanly via comment-only keepalive headers.
  const fSlow = await fixture({ ...options, accountCount: 2, keepaliveHeadersDelayMs: 15 }); t.after(fSlow.close);
  fSlow.app.provider.openTurn = () => openGenTurn(async function* () {
    await delay(160);
    yield { type: 'frame', bytes: textFrame(bigToolBlock) };
    yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
  });
  const slowClient = new OpenAI({ apiKey: fSlow.key.key, baseURL: fSlow.base + '/v1', timeout: 90, maxRetries: 0 });
  const slowStream = await slowClient.chat.completions.create({
    model: 'gemini-argon', messages: [{ role: 'user', content: 'Generate large edit' }], tools, stream: true,
  });
  let slowArgs = '', slowFinish = null;
  for await (const chunk of slowStream) {
    const tc = chunk.choices?.[0]?.delta?.tool_calls?.[0];
    if (tc?.function?.arguments) slowArgs += tc.function.arguments;
    if (chunk.choices?.[0]?.finish_reason) slowFinish = chunk.choices[0].finish_reason;
  }
  assert.equal(slowFinish, 'tool_calls');
  assert.equal(JSON.parse(slowArgs).key.length, 30000);

  // 2. Chat SSE: retry after comment-only keepalive headers still recovers cleanly across 2 attempts > 90ms SDK timeout.
  const fRetry = await fixture({ ...options, accountCount: 3, keepaliveHeadersDelayMs: 15 }); t.after(fRetry.close);
  let retryAttempt = 0;
  fRetry.app.provider.openTurn = () => {
    const n = ++retryAttempt;
    return openGenTurn(async function* () {
      await delay(n === 1 ? 60 : 80);
      yield { type: 'frame', bytes: textFrame(n === 1 ? badLine : bigToolBlock) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    });
  };
  const retryClient = new OpenAI({ apiKey: fRetry.key.key, baseURL: fRetry.base + '/v1', timeout: 90, maxRetries: 0 });
  const retryStream = await retryClient.chat.completions.create({
    model: 'gemini-argon', messages: [{ role: 'user', content: 'Generate large edit with recovery' }], tools, stream: true,
  });
  let retryArgs = '';
  for await (const chunk of retryStream) {
    const tc = chunk.choices?.[0]?.delta?.tool_calls?.[0];
    if (tc?.function?.arguments) retryArgs += tc.function.arguments;
  }
  assert.equal(JSON.parse(retryArgs).key.length, 30000);
  assert.equal(retryAttempt, 2);

  // 3. Chat SSE terminal zero-output errors after keepalive headers include request-known headers & stop_turn; Responses keeps HTTP 400.
  const fTerm = await fixture({ ...options, accountCount: 3, keepaliveHeadersDelayMs: 15 }); t.after(fTerm.close);
  let termMode = 'invalid_tool';
  fTerm.app.provider.openTurn = () => openGenTurn(async function* () {
    await delay(35);
    if (termMode === 'timeout') {
      throw Object.assign(new Error('Synthetic transport timeout'), { code: 'NATIVE_TRANSPORT_TIMEOUT', status: 504 });
    }
    yield { type: 'frame', bytes: textFrame(badLine) };
    yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
  });
  const termClient = new OpenAI({ apiKey: fTerm.key.key, baseURL: fTerm.base + '/v1', timeout: 300, maxRetries: 0 });
  await assert.rejects(async () => {
    const s = await termClient.chat.completions.create({
      model: 'gemini-argon', messages: [{ role: 'user', content: 'Always invalid tool JSON' }], tools, stream: true,
    });
    for await (const _chunk of s) {}
  }, err => /INVALID_TOOL_JSON/.test(err.message));

  termMode = 'timeout';
  const rawTimeoutRes = await fTerm.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Timeout after keepalive' }], max_tokens: 128, reasoning_effort: 'high', stream: true },
  });
  assert.equal(rawTimeoutRes.status, 200);
  assert.equal(rawTimeoutRes.headers.get('x-gemini-keepalive-headers'), '1');
  assert.equal(rawTimeoutRes.headers.get('x-gemini-provider-attempts'), null);
  assert.equal(rawTimeoutRes.headers.get('x-gemini-failover-count'), null);
  assert.equal(rawTimeoutRes.headers.get('x-gemini-token-limit'), 'not-enforced');
  assert.equal(rawTimeoutRes.headers.get('x-gemini-ignored-parameters'), 'max_tokens');
  assert.equal(rawTimeoutRes.headers.get('x-reasoning-effort'), 'high');
  const rawTimeoutWire = await rawTimeoutRes.text();
  // Chat keepalive is an empty data chunk (a real non-ping SSE event for proxies) rather than a comment.
  assert.match(rawTimeoutWire, /"delta":\{\}/);
  const errPayload = parseSseJsonEvents(rawTimeoutWire).find(e => e.error)?.error;
  assert.equal(errPayload.code, 'GENERATION_FAILED');
  assert.equal(errPayload.terminal, true);
  assert.equal(errPayload.retryable, false);
  assert.equal(errPayload.client_action, 'stop_turn');
  assert.equal(errPayload.upstream_code, 'NATIVE_TURN_TIMEOUT');

  const respRes = await fTerm.api('/v1/responses', {
    method: 'POST',
    body: { model: 'gemini-argon', input: 'Timeout on responses', tools: responseTools, stream: true },
  });
  assert.equal(respRes.status, 400);
  assert.equal(respRes.headers.get('x-should-retry'), 'false');
  const respBody = await respRes.json();
  assert.equal(respBody.error.code, 'GENERATION_FAILED');
  assert.equal(respBody.error.client_action, 'stop_turn');
});

test('keepalive headers preserve retryable: true on SERVER_SHUTDOWN (zero-output or held prefix) and NATIVE_QUOTA_INSUFFICIENT', async t => {
  // 1. SERVER_SHUTDOWN after keepalive headers preserves retryable: true (never marked stop_turn).
  const fShut = await fixture({ ...options, accountCount: 2, keepaliveHeadersDelayMs: 15 });
  let releaseShut, shutClosing;
  fShut.app.provider.openTurn = (_token, opts) => ({
    events: (async function* () {
      await new Promise((resolve, reject) => {
        releaseShut = resolve;
        const onAbort = () => reject(Object.assign(new Error('fixture'), { code: 'REQUEST_CANCELLED', status: 499 }));
        if (opts?.signal?.aborted) return onAbort();
        opts?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    })(),
    cancel() { releaseShut?.(); },
  });
  try {
    const shutRes = await fShut.api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Shutdown during keepalive' }], stream: true },
    });
    assert.equal(shutRes.status, 200);
    shutClosing = fShut.close();
    const shutWire = await shutRes.text();
    fShut.app.server.closeIdleConnections();
    assert.match(shutWire, /"delta":\{\}/);
    const shutErr = parseSseJsonEvents(shutWire).find(e => e.error)?.error;
    assert.equal(shutErr.code, 'SERVER_SHUTDOWN');
    assert.equal(shutErr.retryable, true);
    assert.equal(shutErr.terminal, undefined);
    assert.equal(shutErr.client_action, undefined);
    assert.match(shutErr.message, /SERVER_SHUTDOWN/);
  } finally {
    releaseShut?.();
    await (shutClosing ?? fShut.close());
  }

  // 2. Keepalive + NATIVE_QUOTA_INSUFFICIENT emits retryable: true.
  const fQuotaInsuff = await fixture({ ...options, accountCount: 1, keepaliveHeadersDelayMs: 15 }); t.after(fQuotaInsuff.close);
  const quotaDowngradeFrame = m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from('Do not release')))), v(9, 1), v(11, 1), v(31, 8), v(41, 6), v(42, 1)])));
  fQuotaInsuff.app.provider.openTurn = () => openGenTurn(async function* () {
    await delay(35);
    yield { type: 'frame', bytes: quotaDowngradeFrame };
  });
  const qInsuffRes = await fQuotaInsuff.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Quota insufficient after keepalive' }], stream: true },
  });
  assert.equal(qInsuffRes.status, 200);
  const qInsuffErr = parseSseJsonEvents(await qInsuffRes.text()).find(e => e.error)?.error;
  assert.equal(qInsuffErr.code, 'NATIVE_QUOTA_INSUFFICIENT');
  assert.equal(qInsuffErr.retryable, true);
  assert.equal(qInsuffErr.terminal, undefined);

  // 3. Keepalive + short unreleased prefix + SERVER_SHUTDOWN emits retryable: true.
  const fShutPrefix = await fixture({ ...options, accountCount: 2, keepaliveHeadersDelayMs: 15 });
  let releaseShutPrefix, markPrefixYielded, shutPrefixClosing;
  const prefixYielded = new Promise(r => { markPrefixYielded = r; });
  fShutPrefix.app.provider.openTurn = (_token, opts) => ({
    events: (async function* () {
      await delay(30);
      yield { type: 'frame', bytes: incompleteFrame('Tiny held prefix') };
      await new Promise(r => setImmediate(r));
      markPrefixYielded();
      await new Promise((resolve, reject) => {
        releaseShutPrefix = resolve;
        const onAbort = () => reject(Object.assign(new Error('fixture'), { code: 'REQUEST_CANCELLED', status: 499 }));
        if (opts?.signal?.aborted) return onAbort();
        opts?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    })(),
    cancel() { releaseShutPrefix?.(); },
  });
  try {
    const spRes = await fShutPrefix.api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Shutdown with held prefix' }], stream: true },
    });
    assert.equal(spRes.status, 200);
    await prefixYielded;
    shutPrefixClosing = fShutPrefix.close();
    const spWire = await spRes.text();
    fShutPrefix.app.server.closeIdleConnections();
    assert.match(spWire, /Tiny held prefix/, 'SSE must include the held prefix to prove non-zero-output branch');
    const spErr = parseSseJsonEvents(spWire).find(e => e.error?.code === 'SERVER_SHUTDOWN')?.error;
    assert.ok(spErr);
    assert.equal(spErr.code, 'SERVER_SHUTDOWN');
    assert.equal(spErr.retryable, true);
    assert.equal(spErr.terminal, undefined);
  } finally {
    releaseShutPrefix?.();
    await (shutPrefixClosing ?? fShutPrefix.close());
  }
});

test('real local HTTP/2 transport verifies early-stop tool_protocol retry for incomplete and completed=true streams with wireEnded=false', async t => {
  for (const [label, frameBytes, graceMs] of [
    ['incomplete', incompleteFrame(badLine), undefined],
    ['completed', textFrame(badLine), 25],
  ]) {
    let h2Attempt = 0;
    const h2 = await createH2TestServer(t, (stream, { openStreams, frameGrpcMessage }) => {
      const n = ++h2Attempt;
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      if (n === 1) {
        openStreams.push(stream);
        stream.write(frameGrpcMessage(frameBytes));
        return;
      }
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end(frameGrpcMessage(textFrame(toolBlock + '\n')));
    });
    const f = await fixture({ ...options, accountCount: 2 }); t.after(f.close);
    if (graceMs !== undefined) f.app.provider.postCompleteGraceMs = graceMs;
    f.app.provider.postToolIdleMs = 30;
    f.app.provider.openTurn = (token, opts) => openDirectTurn(token, opts, { connect: h2.connect });
    const res = await f.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
    assert.equal(res.status, 200, label);
    assert.match(await res.text(), /fixture_lookup/, label);
    assert.equal(h2Attempt, 2, label);
    const fail = f.app.overview().requests[0].providerFailures[0];
    assert.equal(fail.code, 'INVALID_TOOL_JSON', label);
    assert.equal(fail.nativeEvidence.wireEnded, false, label);
    assert.equal(fail.nativeEvidence.toolErrorEarlyStop, true, label);
    if (graceMs !== undefined) assert.equal(fail.nativeEvidence.modelCompleted, true);
  }
});

test('postToolIdleMs: null falls back to postCompleteGraceMs on completed=true bad tool call without END_STREAM', async t => {
  const f = await fixture({ ...options, accountCount: 2 }); t.after(f.close);
  f.app.provider.postToolIdleMs = null;
  f.app.provider.postCompleteGraceMs = 30;
  let attempts = 0;
  f.app.provider.openTurn = () => {
    const n = ++attempts;
    return openGenTurn(async function* () {
      if (n === 1) {
        yield { type: 'frame', bytes: textFrame(badLine) };
        await new Promise(() => {});
      }
      yield { type: 'frame', bytes: textFrame(toolBlock + '\n') };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    }, { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 120 }) });
  };
  const t0 = Date.now();
  const res = await f.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /fixture_lookup/);
  assert.equal(attempts, 2);
  assert.ok(Date.now() - t0 < 1000);
});
