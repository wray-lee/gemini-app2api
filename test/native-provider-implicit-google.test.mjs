import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { NativeDiagnostic } from '../src/gateway/native-diagnostic.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { MAX_NATIVE_TOOL_STATUS_REPORTS } from '../native-wire/robin-current.mjs';

const request = (extra = {}) => ({ messages: [{ role: 'user', content: 'What is the latest SQLite 3.x release?' }], ...extra });
const event = bytes => ({ type: 'frame', bytes });
const end = (grpcStatus = 0, httpStatus = 200) => ({ type: 'end', grpcStatus, httpStatus });

const toolReport = (fieldNum, toolId, { state = 4, mutating } = {}) =>
  m(fieldNum, Buffer.concat([
    ...(mutating === undefined ? [] : [v(4, mutating)]),
    m(2, Buffer.concat([m(1, Buffer.from(toolId)), v(3, state)])),
  ]));

const thoughtSummaryStatus = (fieldNum, text = 'Checking facts') =>
  m(fieldNum, Buffer.concat([m(1, Buffer.from(text)), m(6, m(1, Buffer.from(text)))]));

const frame = (text = 'SQLite is public domain.', {
  mode = 3, complete = true, thinking = 2,
  attribution = 'Used 4 Neon High model',
  extraFields = [],
  hasField7 = false,
} = {}) => m(1003, m(1, Buffer.concat([
  ...(text === null ? [] : [m(1, m(2, m(1, Buffer.from(text))))]),
  ...extraFields,
  ...(hasField7 ? [m(7, Buffer.alloc(0))] : []),
  ...(mode === null ? [] : [v(41, mode)]),
  ...(thinking === null ? [] : [v(42, thinking)]),
  v(9, Number(complete)),
  ...(attribution === null ? [] : [m(30, Buffer.from(attribution))]),
])));

function makeProvider(events, options = {}) {
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => 'fixture-token' },
    {
      timeoutMs: 500,
      openTurn: () => ({
        events: { async *[Symbol.asyncIterator]() { for (const e of events) yield e; } },
        cancel() {},
      }),
      ...options,
    },
  );
  return provider;
}

test('ordinary turn accepts typed read-only google reports and records bounded evidence + diagnostic telemetry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'implicit-google-diag-'));
  try {
    const diag = new NativeDiagnostic(dir);
    const trace = diag.trace('req_diag_1', path.join(dir, 'out.json'));
    const attempt = trace.attempt();
    const events = [
      event(frame(null, { complete: false, extraFields: [toolReport(6, 'google', { state: 1 })] })),
      event(frame(null, { complete: false, extraFields: [thoughtSummaryStatus(6, 'Analyzing version')] })),
      event(frame('SQLite 3.x is public domain.', {
        complete: true,
        extraFields: [toolReport(6, 'google', { state: 4 }), toolReport(8, 'google', { state: 4 })],
      })),
      end(),
    ];
    const result = await makeProvider(events).runTurn('acc-1', request(), () => {}, { nativeDiagnostic: attempt });
    assert.equal(result.content, 'SQLite 3.x is public domain.');
    // Only actual matched google invocations (3) count; thought summary does not inflate the count.
    assert.equal(result.nativeEvidence.implicitGoogleReports, 3);
    const successEvent = attempt;
    assert.ok(successEvent);
    trace.finish({ status: 200, providerAttempts: 1 });
    await new Promise(r => setTimeout(r, 380));
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8'));
    const okEv = report.attempts[0].events.find(e => e.name === 'provider_success');
    assert.equal(okEv?.implicitGoogleReports, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('benign Neon thought summaries do not trigger false-positive implicitGoogleReports telemetry', async () => {
  const events = [
    event(frame('Plain answer.', {
      complete: true,
      extraFields: [thoughtSummaryStatus(6, 'Thinking'), thoughtSummaryStatus(8, 'Done')],
    })),
    end(),
  ];
  const result = await makeProvider(events).runTurn('acc-1', request());
  assert.equal(result.content, 'Plain answer.');
  assert.equal(result.nativeEvidence.implicitGoogleReports, undefined);
});

test('caller-tool turns (including a caller tool named google) and structured output respect contracts alongside implicit google', async () => {
  const callerTools = [{
    type: 'function',
    function: {
      name: 'google',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    },
  }];
  // 1. tool_choice: auto + implicit google + valid caller tool call -> succeeds
  const callFence = '```tool_call\n{"name":"google","arguments":{"q":"sqlite"}}\n```';
  const okWithCall = await makeProvider([
    event(frame(null, { complete: false, extraFields: [toolReport(6, 'google', { state: 1 })] })),
    event(frame(callFence, { complete: true, extraFields: [toolReport(8, 'google', { state: 4 })] })),
    end(),
  ]).runTurn('acc-1', request({ tools: callerTools, tool_choice: 'auto' }));
  assert.equal(okWithCall.calls.length, 1);
  assert.equal(okWithCall.calls[0].function.name, 'google');
  assert.equal(okWithCall.nativeEvidence.implicitGoogleReports, 2);

  // 2. tool_choice: required + implicit google with plain text only -> still fails caller contract
  await assert.rejects(
    makeProvider([
      event(frame('Plain text answer without caller tool.', { complete: true, extraFields: [toolReport(8, 'google', { state: 4 })] })),
      end(),
    ]).runTurn('acc-1', request({ tools: callerTools, tool_choice: 'required' })),
    err => err.code === 'TOOL_CHOICE_NOT_SATISFIED' && err.status === 502,
  );

  // 3. Structured output + implicit google -> enforces JSON schema
  const jsonOk = await makeProvider([
    event(frame('{"license":"public domain"}', { complete: true, extraFields: [toolReport(8, 'google', { state: 4 })] })),
    end(),
  ]).runTurn('acc-1', request({ response_format: { type: 'json_object' } }));
  assert.equal(jsonOk.content, '{"license":"public domain"}');
  assert.equal(jsonOk.nativeEvidence.implicitGoogleReports, 1);
});

test('non-google tools, mutatingOpStarted, and field 7 still fail closed without partial salvage or held-call release', async () => {
  const callerTools = [{
    type: 'function',
    function: {
      name: 'lookup',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    },
  }];
  const heldCallFence = '```tool_call\n{"name":"lookup","arguments":{"q":"test"}}\n```';

  const badCases = [
    { name: 'gmail after google', extra: toolReport(8, 'gmail'), code: 'UNSUPPORTED_NATIVE_TOOL_REPORT' },
    { name: 'youtube_tool', extra: toolReport(6, 'youtube_tool'), code: 'UNSUPPORTED_NATIVE_TOOL_REPORT' },
    { name: 'mutating google', extra: toolReport(6, 'google', { mutating: 1 }), code: 'UNSUPPORTED_NATIVE_TOOL_REPORT' },
    { name: 'field 7 with google', extra: toolReport(6, 'google'), hasField7: true, code: 'UNSUPPORTED_NATIVE_TOOL_EVENT' },
  ];

  for (const tc of badCases) {
    const deltas = [];
    const events = [
      event(frame(heldCallFence, { complete: false, extraFields: [toolReport(6, 'google', { state: 1 })] })),
      event(frame(heldCallFence, { complete: true, extraFields: [tc.extra], hasField7: Boolean(tc.hasField7) })),
      end(),
    ];
    await assert.rejects(
      makeProvider(events).runTurn('acc-1', request({ tools: callerTools }), d => deltas.push(d), {
        incrementalOutput: true,
        deferToolCalls: true,
      }),
      err => err.code === tc.code && err.unverifiedOutput === true && !err.partialResult,
      tc.name,
    );
    assert.deepEqual(deltas.filter(d => d.call), [], `no held call released for ${tc.name}`);
  }
});

test('turn-level 256 tool-status budget accepts 256 reports across frames and rejects the 257th without salvage', async () => {
  const mkBatch = count => Array.from({ length: count }, () => toolReport(8, 'google', { state: 4 }));

  // Exactly 256 across 2 frames -> passes
  const passEvents = [
    event(frame('half ', { complete: false, extraFields: mkBatch(128) })),
    event(frame('half done', { complete: true, extraFields: mkBatch(MAX_NATIVE_TOOL_STATUS_REPORTS - 128) })),
    end(),
  ];
  const ok = await makeProvider(passEvents).runTurn('acc-1', request());
  assert.equal(ok.content, 'half done');
  assert.equal(ok.nativeEvidence.implicitGoogleReports, MAX_NATIVE_TOOL_STATUS_REPORTS);

  // 257th report across frames -> fails closed with UNSUPPORTED_NATIVE_TOOL_REPORT and no salvage
  const failEvents = [
    event(frame('partial ', { complete: false, extraFields: mkBatch(200) })),
    event(frame('partial overflow', { complete: true, extraFields: mkBatch(MAX_NATIVE_TOOL_STATUS_REPORTS - 200 + 1) })),
    end(),
  ];
  await assert.rejects(
    makeProvider(failEvents).runTurn('acc-1', request(), () => {}, { incrementalOutput: true }),
    err => err.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' && err.unverifiedOutput === true && !err.partialResult,
  );
});
