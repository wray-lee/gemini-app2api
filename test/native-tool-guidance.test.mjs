import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatUnsupportedNativeToolGuidance,
  isNonRetryableGatewayHttpError,
  isTextChatUnsupportedNativeToolError,
  isUnsupportedNativeToolCode,
  normalizeNativeToolReportReason,
} from '../src/gateway/native-tool-guidance.mjs';
import { frameInfo } from '../src/gateway/native-frame.mjs';
import { checkMediaTools } from '../src/gateway/native-media-turn.mjs';
import { parse } from '../native-wire/protobuf.mjs';
import { createGatewayClient } from '../extensions/mcp/gateway-client.js';
import { errorPayload, errorResponseHeaders } from '../src/gateway/http-utils.mjs';
import { classifyInterruptEnding } from '../src/gateway/response-delivery.mjs';
import { AccountPool, planRetry } from '../src/gateway/pool.mjs';
import { formatOpenCodeErrorMessage, jsonErrorResponse } from '../extensions/opencode/fetch-http.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { formatFriendlyError } from '../extensions/pi/stream-support.js';
import { formatFriendlyMcpError } from '../extensions/mcp/tools-definitions.js';
import { emitCliError } from '../extensions/cli/cli-args.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import {
  makeMockAuthManager,
  makeMockOpenTurn,
  rawHttpRequest,
} from './helpers/mcp-direct-bridge-helpers.mjs';

const varint = (n) => {
  const out = [];
  let x = n;
  do {
    let b = x & 0x7f;
    x >>>= 7;
    if (x) b |= 0x80;
    out.push(b);
  } while (x);
  return Buffer.from(out);
};
const m = (field, body) => Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
const v = (field, value) => Buffer.concat([varint(field << 3), varint(value)]);

function makeDataAnalysisToolTurn() {
  // Real upstream Nano Banana 3 ordinary-chat frame: field 6 statusUpdate with toolId = "data_analysis_tool".
  const inner = m(6, m(2, Buffer.concat([m(1, Buffer.from('data_analysis_tool')), v(3, 1)])));
  const frame = m(1003, m(1, inner));
  return {
    events: {
      async *[Symbol.asyncIterator]() {
        yield { type: 'headers', httpStatus: 200 };
        yield { type: 'frame', bytes: frame };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  };
}

test('shared native-tool guidance formats surface-specific follow-ups and scopes dedicated tool turns', () => {
  assert.equal(isUnsupportedNativeToolCode('UNSUPPORTED_NATIVE_TOOL_REPORT'), true);
  assert.equal(isUnsupportedNativeToolCode('UNSUPPORTED_NATIVE_TOOL_EVENT'), true);
  assert.equal(isUnsupportedNativeToolCode('NATIVE_TURN_FAILED'), false);

  const gw = formatUnsupportedNativeToolGuidance('gateway');
  assert.match(gw, /\/v1\/images\/generations/);
  assert.match(gw, /\/v1\/music\/generations/);
  assert.match(gw, /\/v1\/videos\/generations/);
  assert.match(gw, /SVG|ASCII/i);

  const bridge = formatUnsupportedNativeToolGuidance('direct_bridge');
  assert.match(bridge, /gemini_generate_image/);
  assert.doesNotMatch(bridge, /\/v1\/images\/generations/);

  const mcp = formatUnsupportedNativeToolGuidance('mcp');
  assert.match(mcp, /gemini_generate_image/);
  assert.match(mcp, /gemini_generate_music/);
  assert.match(mcp, /gemini_generate_video/);

  const cli = formatUnsupportedNativeToolGuidance('cli');
  assert.match(cli, /gemini-app image "<prompt>"/);
  assert.match(cli, /gemini-app music "<prompt>"/);
  assert.match(cli, /gemini-app video "<prompt>"/);

  const oc = formatUnsupportedNativeToolGuidance('opencode');
  assert.match(oc, /mcp-gemini-app/);
  assert.match(oc, /gemini-app image/);

  const pi = formatUnsupportedNativeToolGuidance('pi');
  assert.match(pi, /mcp-gemini-app/);
  assert.match(pi, /gemini-app image/);

  const dedicated = formatUnsupportedNativeToolGuidance('gateway', { nativeToolTurn: true });
  assert.match(dedicated, /dedicated tool request/i);
  assert.doesNotMatch(dedicated, /\/v1\/images\/generations/);
  assert.doesNotMatch(dedicated, /text chat/i);
});

test('Gateway errorPayload, errorResponseHeaders, and SSE classifyInterruptEnding emit non-retryable terminal guidance', () => {
  const chatErr = Object.assign(new Error('rejected'), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT', status: 502 });
  assert.equal(isNonRetryableGatewayHttpError(chatErr, 502), true);
  assert.equal(isTextChatUnsupportedNativeToolError(chatErr), true);
  assert.deepEqual(errorResponseHeaders(chatErr, 502), { 'X-Should-Retry': 'false' });

  const payload = errorPayload(chatErr);
  assert.equal(payload.error.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(payload.error.terminal, true);
  assert.equal(payload.error.retryable, false);
  assert.equal(payload.error.client_action, 'stop_turn');
  assert.match(payload.error.message, /\/v1\/images\/generations/);

  const dedicatedErr = Object.assign(new Error('rejected'), {
    code: 'UNSUPPORTED_NATIVE_TOOL_REPORT',
    status: 502,
    nativeToolTurn: true,
  });
  assert.equal(isTextChatUnsupportedNativeToolError(dedicatedErr), false);
  assert.doesNotMatch(errorPayload(dedicatedErr).error.message, /\/v1\/images\/generations/);

  const sseGw = classifyInterruptEnding({
    route: 'chat',
    wirePhase: 'events_started',
    publishedBytes: 64,
    callCount: 0,
    content: 'partial',
    partialContent: 'partial',
    partialCalls: [],
    error: chatErr,
    errorSurface: 'gateway',
  });
  assert.equal(sseGw.detail.terminal, true);
  assert.equal(sseGw.detail.retryable, false);
  assert.equal(sseGw.detail.client_action, 'stop_turn');
  assert.match(sseGw.detail.message, /\/v1\/images\/generations/);

  const sseBridge = classifyInterruptEnding({
    route: 'chat',
    wirePhase: 'events_started',
    publishedBytes: 64,
    callCount: 0,
    content: 'partial',
    partialContent: 'partial',
    partialCalls: [],
    error: chatErr,
    errorSurface: 'direct_bridge',
  });
  assert.match(sseBridge.detail.message, /gemini_generate_image/);
  assert.doesNotMatch(sseBridge.detail.message, /\/v1\/images\/generations/);
});

test('AccountPool does not retry or poison sticky session affinity on text-chat UNSUPPORTED_NATIVE_TOOL_REPORT', async () => {
  const toolErr = Object.assign(new Error('rejected'), {
    code: 'UNSUPPORTED_NATIVE_TOOL_REPORT',
    status: 502,
    shortOutput: true,
  });
  const plan = planRetry(
    { error: toolErr, kind: 'other', rawAutomaticKind: null, verifiedEmpty: false, explicitQuota: false },
    { attempt: 0, maxAttempts: 3, quotaFailures: 0, emptyRecoveries: 0, shortOutputRecoveries: 0, toolProtocolRecoveries: 0, downgradeBackoffRetries: 0 },
    { allowFailover: true, allowQuotaFailover: true, allowEmptyResponseFailover: true, allowAutomaticRecovery: true },
    { hasAlternative: true },
  );
  assert.equal(plan.action, 'stop');

  const accounts = [
    { id: 'acc-1', enabled: true, status: 'ready', subscription: { tier: 'pro' } },
    { id: 'acc-2', enabled: true, status: 'ready', subscription: { tier: 'pro' } },
  ];
  const pool = new AccountPool(
    { list: () => accounts, get: (id) => accounts.find((a) => a.id === id) },
    { allowFailover: true, allowAutomaticRecovery: true },
  );

  const turn1Dispatches = [];
  await assert.rejects(
    () =>
      pool.run(
        { owner: 'client-a', sessionId: 'sess-cat', model: 'gemini-neon' },
        async (accountId) => {
          turn1Dispatches.push(accountId);
          throw Object.assign(new Error('rejected'), {
            code: 'UNSUPPORTED_NATIVE_TOOL_REPORT',
            status: 502,
          });
        },
      ),
    (err) => err?.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT',
  );
  assert.equal(turn1Dispatches.length, 1);
  const firstAccount = turn1Dispatches[0];

  const turn2Dispatches = [];
  await pool.run(
    { owner: 'client-a', sessionId: 'sess-cat', model: 'gemini-neon' },
    async (accountId) => {
      turn2Dispatches.push(accountId);
      return { ok: true };
    },
  );
  assert.deepEqual(turn2Dispatches, [firstAccount], 'Turn 2 must stay sticky on the same account');
});

test('Direct Bridge maps upstream data_analysis_tool rejection to 422 + X-Should-Retry: false + MCP tool guidance', async (t) => {
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const config = {
    version: 1,
    bridgeId: 'bridge-id-tool-guidance-0001',
    port: 0,
    apiKey: 'gab_test_secret_api_key_tool_0001',
  };
  let calls = 0;
  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    version: '1.19.1',
    openTurn: makeMockOpenTurn(() => {
      calls++;
      return makeDataAnalysisToolTurn();
    }),
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());

  const res = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [{ role: 'user', content: 'draw an image of an orange cat' }],
    }),
  });

  assert.equal(calls, 1);
  assert.equal(res.status, 422);
  assert.equal(res.headers['x-should-retry'], 'false');
  assert.equal(res.json?.error?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(res.json?.error?.terminal, true);
  assert.equal(res.json?.error?.retryable, false);
  assert.equal(res.json?.error?.client_action, 'stop_turn');
  assert.match(res.json?.error?.message, /gemini_generate_image/);
  assert.doesNotMatch(res.json?.error?.message, /\/v1\/images\/generations/);
});

test('MCP (including fromGateway), CLI, OpenCode, and Pi format surface-specific non-retryable guidance', async () => {
  const gwErr = Object.assign(new Error('raw gateway msg'), {
    code: 'UNSUPPORTED_NATIVE_TOOL_REPORT',
    fromGateway: true,
    upstreamMessage: 'sensitive-or-noisy-upstream-text',
  });

  const mcpText = formatFriendlyMcpError(gwErr);
  assert.match(mcpText, /gemini_generate_image/);
  assert.doesNotMatch(mcpText, /sensitive-or-noisy-upstream-text/);

  const mcpDedicated = formatFriendlyMcpError(gwErr, undefined, { surface: 'mcp', nativeToolTurn: true });
  assert.match(mcpDedicated, /dedicated tool request/i);
  assert.doesNotMatch(mcpDedicated, /gemini_generate_image/);

  const cliText = formatFriendlyMcpError(gwErr, 'npx gemini-app-cli login', { surface: 'cli' });
  assert.match(cliText, /gemini-app image "<prompt>"/);

  let cliJsonOut = '';
  emitCliError(
    { write: (chunk) => { cliJsonOut += chunk; } },
    gwErr,
    { json: true, formatError: (err) => formatFriendlyMcpError(err, 'npx gemini-app-cli login', { surface: 'cli' }) },
  );
  const parsedCli = JSON.parse(cliJsonOut);
  assert.equal(parsedCli.ok, false);
  assert.equal(parsedCli.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(parsedCli.retryable, false);
  assert.equal(parsedCli.generationCommitted, undefined);
  assert.match(parsedCli.error, /gemini-app image "<prompt>"/);

  const ocMsg = formatOpenCodeErrorMessage('UNSUPPORTED_NATIVE_TOOL_REPORT', gwErr, 'noisy-upstream');
  assert.match(ocMsg, /mcp-gemini-app/);
  assert.doesNotMatch(ocMsg, /noisy-upstream/);
  const ocRes = jsonErrorResponse(gwErr);
  assert.equal(ocRes.status, 422);
  assert.equal(ocRes.headers.get('x-should-retry'), 'false');

  const piMsg = formatFriendlyError(gwErr, false, 'gemini-neon');
  assert.match(piMsg, /mcp-gemini-app/);
  assert.match(piMsg, /UNSUPPORTED_NATIVE_TOOL_REPORT/);
});

test('frameInfo distinguishes established native tool invocations from unverified, over-limit, and invalid status reports (#82)', async () => {
  assert.equal(normalizeNativeToolReportReason('unverified_report'), 'unverified_report');
  assert.equal(normalizeNativeToolReportReason('unknown_reason'), null);

  const text = (s) => m(1, Buffer.from(s));
  const summaryFrame = (a, b) => m(1003, m(1, m(8, Buffer.concat([text(a), m(6, text(b))]))));

  // Control: matching thought summary with remaining budget is accepted.
  const control = frameInfo(summaryFrame('A', 'A'), { toolStatusRemaining: 1 });
  assert.equal(control.toolStatusCount, 1);

  // 1. Mismatched summary (no field-2 ToolInvocation, no field-4 mutation) -> unverified_report.
  let mismatchErr = null;
  try {
    frameInfo(summaryFrame('A', 'B'), { toolStatusRemaining: 1 });
  } catch (err) {
    mismatchErr = err;
  }
  assert.equal(mismatchErr?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(mismatchErr?.nativeToolReportReason, 'unverified_report');
  const mismatchRes = jsonErrorResponse(mismatchErr);
  assert.equal(mismatchRes.status, 422);
  assert.equal(mismatchRes.headers.get('x-should-retry'), 'false');
  const mismatchBody = await mismatchRes.json();
  assert.equal(mismatchBody.error.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(mismatchBody.error.native_tool_report_reason, 'unverified_report');
  assert.match(mismatchBody.error.message, /native status report could not be verified/i);
  assert.doesNotMatch(mismatchBody.error.message, /built-in native tool|mcp-gemini-app|gemini-app image/i);

  // Neutral wording propagates consistently across Gateway JSON, SSE, MCP, and Pi.
  const gwMismatch = errorPayload(mismatchErr);
  assert.equal(gwMismatch.error.native_tool_report_reason, 'unverified_report');
  assert.match(gwMismatch.error.message, /native status report could not be verified/i);
  assert.doesNotMatch(gwMismatch.error.message, /built-in native tool|\/v1\/images\/generations/i);
  const sseMismatch = classifyInterruptEnding({
    route: 'chat',
    wirePhase: 'events_started',
    publishedBytes: 64,
    callCount: 0,
    content: 'partial',
    partialContent: 'partial',
    partialCalls: [],
    error: mismatchErr,
    errorSurface: 'gateway',
  });
  assert.match(sseMismatch.detail.message, /native status report could not be verified/i);
  assert.doesNotMatch(sseMismatch.detail.message, /built-in native tool/i);
  assert.doesNotMatch(formatFriendlyMcpError(mismatchErr), /built-in native tool|gemini_generate_image/i);
  assert.doesNotMatch(formatFriendlyError(mismatchErr, false, 'gemini-neon'), /built-in native tool|mcp-gemini-app/i);

  // 2. Exhausted report budget -> report_limit.
  let limitErr = null;
  try {
    frameInfo(summaryFrame('A', 'A'), { toolStatusRemaining: 0 });
  } catch (err) {
    limitErr = err;
  }
  assert.equal(limitErr?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(limitErr?.nativeToolReportReason, 'report_limit');
  const limitRes = jsonErrorResponse(limitErr);
  assert.equal(limitRes.status, 422);
  assert.equal(limitRes.headers.get('x-should-retry'), 'false');
  const limitBody = await limitRes.json();
  assert.equal(limitBody.error.native_tool_report_reason, 'report_limit');
  assert.match(limitBody.error.message, /native status report limit was exceeded/i);
  assert.doesNotMatch(limitBody.error.message, /built-in native tool|mcp-gemini-app/i);

  // 3. Invalid report wire structure -> invalid_report.
  const invalidFrame = m(1003, m(1, v(8, 1)));
  let invalidErr = null;
  try {
    frameInfo(invalidFrame, { toolStatusRemaining: 1 });
  } catch (err) {
    invalidErr = err;
  }
  assert.equal(invalidErr?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(invalidErr?.nativeToolReportReason, 'invalid_report');
  assert.equal((await jsonErrorResponse(invalidErr).json()).error.native_tool_report_reason, 'invalid_report');
  assert.match(errorPayload(invalidErr).error.message, /native status report could not be verified/i);
  assert.doesNotMatch(errorPayload(invalidErr).error.message, /built-in native tool/i);

  // 4. Field-2 ToolInvocation without a valid toolId -> unverified_report.
  const emptyToolIdFrame = m(1003, m(1, m(8, m(2, Buffer.alloc(0)))));
  let emptyIdErr = null;
  try {
    frameInfo(emptyToolIdFrame, { toolStatusRemaining: 1 });
  } catch (err) {
    emptyIdErr = err;
  }
  assert.equal(emptyIdErr?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(emptyIdErr?.nativeToolReportReason, 'unverified_report');

  // 5. Real unexpected ToolInvocation and mutatingOpStarted=1 still report unexpected_tool with media guidance.
  const realToolFrame = m(1003, m(1, m(8, m(2, Buffer.concat([m(1, Buffer.from('image_generation')), v(3, 4)])))));
  let realToolErr = null;
  try {
    frameInfo(realToolFrame, { toolStatusRemaining: 1 });
  } catch (err) {
    realToolErr = err;
  }
  assert.equal(realToolErr?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(realToolErr?.nativeToolReportReason, 'unexpected_tool');
  const realToolBody = await jsonErrorResponse(realToolErr).json();
  assert.equal(realToolBody.error.native_tool_report_reason, 'unexpected_tool');
  assert.match(realToolBody.error.message, /built-in native tool/i);
  assert.match(errorPayload(realToolErr).error.message, /\/v1\/images\/generations/);

  const mutatingGoogleFrame = m(1003, m(1, m(6, Buffer.concat([v(4, 1), m(2, Buffer.concat([m(1, Buffer.from('google')), v(3, 1)]))]))));
  let mutatingErr = null;
  try {
    frameInfo(mutatingGoogleFrame, { toolStatusRemaining: 1 });
  } catch (err) {
    mutatingErr = err;
  }
  assert.equal(mutatingErr?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(mutatingErr?.nativeToolReportReason, 'unexpected_tool');

  // 6. Mixed frame (unverified summary + real unexpected ToolInvocation) resolves to unexpected_tool.
  const mixedFrame = m(1003, m(1, Buffer.concat([
    m(8, Buffer.concat([text('A'), m(6, text('B'))])),
    m(8, m(2, Buffer.concat([m(1, Buffer.from('image_generation')), v(3, 4)]))),
  ])));
  let mixedErr = null;
  try {
    frameInfo(mixedFrame, { toolStatusRemaining: 2 });
  } catch (err) {
    mixedErr = err;
  }
  assert.equal(mixedErr?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(mixedErr?.nativeToolReportReason, 'unexpected_tool');

  // 7. Dedicated tool turns (nativeToolTurn: true) also use neutral wording on unverified/over-limit reports.
  assert.match(
    formatUnsupportedNativeToolGuidance('gateway', { nativeToolTurn: true, reportReason: 'unverified_report' }),
    /native status report could not be verified/i,
  );
  assert.match(
    formatUnsupportedNativeToolGuidance('gateway', { nativeToolTurn: true, reportReason: 'unexpected_tool' }),
    /dedicated tool request/i,
  );
  assert.throws(
    () => checkMediaTools(parse(m(8, Buffer.concat([text('A'), m(6, text('B'))]))), 'image_generation', () => {}),
    (err) => err?.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' && err?.nativeToolReportReason === 'unverified_report',
  );

  // 8. Remote Gateway client preserves native_tool_report_reason into MCP friendly error formatting.
  const gwClient = createGatewayClient({
    fetchImpl: async () => new Response(JSON.stringify(gwMismatch), {
      status: 502,
      headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
    }),
  });
  await assert.rejects(
    () => gwClient.runChatCompletion({
      url: 'http://127.0.0.1:18989',
      apiKey: 'g2a_test_key',
      body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] },
    }),
    (err) => {
      assert.equal(err?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
      assert.equal(err?.nativeToolReportReason, 'unverified_report');
      const formatted = formatFriendlyMcpError(err);
      assert.match(formatted, /native status report could not be verified/i);
      assert.doesNotMatch(formatted, /built-in native tool|gemini_generate_image/i);
      return true;
    },
  );
});

test('OpenCode streaming preserves neutral wording, non-retryability, zero leaked tool calls, and no stop finish on unverified report (#82)', async () => {
  const text = (s) => m(1, Buffer.from(s));
  const mismatchReport = m(8, Buffer.concat([text('A'), m(6, text('B'))]));
  const makeResponseFrame = (bodyText, extra = []) =>
    m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([m(1, Buffer.from('resp-82')), m(2, m(1, Buffer.from(bodyText)))])),
      v(41, 3),
      v(42, 2),
      m(30, Buffer.from('Used 4 Neon High model')),
      ...extra,
    ])));

  // Pre-commit SSE rejection -> HTTP 422, x-should-retry: false, neutral wording, 1 attempt.
  let preCalls = 0;
  const preFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-82',
    openTurn: () => {
      preCalls++;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'headers', httpStatus: 200 };
          yield { type: 'frame', bytes: makeResponseFrame('Short preamble', [mismatchReport]) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const preRes = await preFetch('https://opencode.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(preCalls, 1);
  assert.equal(preRes.status, 422);
  assert.equal(preRes.headers.get('x-should-retry'), 'false');
  const preBody = await preRes.json();
  assert.equal(preBody.error.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(preBody.error.native_tool_report_reason, 'unverified_report');
  assert.match(preBody.error.message, /native status report could not be verified/i);
  assert.doesNotMatch(preBody.error.message, /built-in native tool/i);

  // Post-commit late SSE rejection after >2 KiB streamed text + staged tool_call -> zero leaked tool calls, no stop finish, neutral SSE error.
  let lateCalls = 0;
  const committedText = 'x'.repeat(2300) + '\n';
  const stagedToolCall = `${committedText}\`\`\`tool_call\n{"name":"read_file","arguments":{"path":"a.txt"}}\n\`\`\`\n`;
  const lateFetch = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-82',
    openTurn: () => {
      lateCalls++;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'headers', httpStatus: 200 };
          yield { type: 'frame', bytes: makeResponseFrame(committedText) };
          yield { type: 'frame', bytes: makeResponseFrame(stagedToolCall) };
          yield { type: 'frame', bytes: makeResponseFrame(stagedToolCall, [mismatchReport]) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const lateRes = await lateFetch('https://opencode.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
      messages: [{ role: 'user', content: 'read a.txt' }],
    }),
  });
  assert.equal(lateCalls, 1);
  assert.equal(lateRes.status, 200);
  const sseText = await lateRes.text();
  const dataLines = sseText
    .split('\n')
    .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
    .map((l) => JSON.parse(l.slice(6)));
  for (const chunk of dataLines) {
    assert.equal(chunk?.choices?.[0]?.delta?.tool_calls, undefined, 'must publish zero tool calls');
    assert.notEqual(chunk?.choices?.[0]?.finish_reason, 'stop', 'must not emit finish_reason stop');
    assert.notEqual(chunk?.choices?.[0]?.finish_reason, 'tool_calls', 'must not emit finish_reason tool_calls');
  }
  const errEvent = dataLines.find((c) => c?.error);
  assert.equal(errEvent?.error?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.equal(errEvent?.error?.native_tool_report_reason, 'unverified_report');
  assert.equal(errEvent?.incomplete, true);
  assert.match(errEvent?.error?.message || '', /native status report could not be verified/i);
  assert.doesNotMatch(errEvent?.error?.message || '', /built-in native tool|mcp-gemini-app/i);

  // #86: JSON & post-commit SSE omit unknown/missing reasons and UNSUPPORTED_NATIVE_TOOL_EVENT,
  // and propagate all 4 recognized reasons identically to Gateway errorPayload.
  for (const reason of ['unexpected_tool', 'unverified_report', 'report_limit', 'invalid_report']) {
    const err = Object.assign(new Error('report rejected'), {
      code: 'UNSUPPORTED_NATIVE_TOOL_REPORT',
      status: 502,
      nativeToolReportReason: reason,
    });
    const res = jsonErrorResponse(err);
    assert.equal(res.status, 422);
    assert.equal(res.headers.get('x-should-retry'), 'false');
    const body = await res.json();
    assert.equal(body.error.native_tool_report_reason, reason);
  }
  for (const err of [
    Object.assign(new Error('missing reason'), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT', status: 502 }),
    Object.assign(new Error('unknown sentinel'), {
      code: 'UNSUPPORTED_NATIVE_TOOL_REPORT',
      status: 502,
      nativeToolReportReason: 'unknown_sentinel',
    }),
    Object.assign(new Error('tool event'), {
      code: 'UNSUPPORTED_NATIVE_TOOL_EVENT',
      status: 502,
      nativeToolReportReason: 'unexpected_tool',
    }),
  ]) {
    const body = await jsonErrorResponse(err).json();
    assert.equal(Object.hasOwn(body.error, 'native_tool_report_reason'), false);
  }
  // Post-commit SSE with unknown reason or unexpected_tool: keep HTTP 200, incomplete: true, sanitize reason.
  for (const [wireReport, expectedReason] of [
    [m(8, m(2, Buffer.concat([m(1, Buffer.from('image_generation')), v(3, 4)]))), 'unexpected_tool'],
    [v(8, 1), 'invalid_report'],
  ]) {
    const sseRes = await createOpenCodeFetch({
      resolveAccessToken: async () => 'tok-86',
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'headers', httpStatus: 200 };
          yield { type: 'frame', bytes: makeResponseFrame(committedText) };
          yield { type: 'frame', bytes: makeResponseFrame(committedText, [wireReport]) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
    })('https://opencode.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(sseRes.status, 200);
    const events = (await sseRes.text())
      .split('\n')
      .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
      .map((l) => JSON.parse(l.slice(6)));
    const terminal = events.find((c) => c?.error);
    assert.equal(terminal?.incomplete, true);
    assert.equal(terminal?.error?.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
    assert.equal(terminal?.error?.native_tool_report_reason, expectedReason);
  }
});

test('document-scoped read-only data_analysis_tool allowance permits .xlsx progress without polluting implicitGoogleReports and fails closed on plain text / mutations (#93)', () => {
  const mkFrame = (extra) => m(1003, m(1, Buffer.concat([
    m(1, m(2, m(1, Buffer.from('Row total is 42.')))),
    v(9, 1), v(11, 0), m(30, Buffer.from('Used 4 Neon High model')), v(31, 0), v(41, 3), v(42, 2),
    ...extra,
  ])));
  const readOnlyReport = m(6, m(2, Buffer.concat([m(1, Buffer.from('data_analysis_tool')), v(3, 4)])));
  const mutatingReport = m(6, Buffer.concat([m(2, Buffer.concat([m(1, Buffer.from('data_analysis_tool')), v(3, 4)])), v(4, 1)]));
  const frameReadOnly = mkFrame([readOnlyReport]);
  const frameMutating = mkFrame([mutatingReport]);

  // Plain text (allowDataAnalysis: false) still fails closed with unexpected_tool
  assert.throws(
    () => frameInfo(frameReadOnly, { allowDataAnalysis: false }),
    (err) => err?.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' && err?.nativeToolReportReason === 'unexpected_tool',
  );
  // Document turn (allowDataAnalysis: true) accepts read-only data_analysis_tool without counting as implicitGoogleReports
  const ok = frameInfo(frameReadOnly, { allowDataAnalysis: true });
  assert.equal(ok.toolStatusCount, 1);
  assert.equal(ok.implicitGoogleReports, 0);
  // Mutating flag (mutatingOpStarted=1) STILL fails closed even when allowDataAnalysis: true
  assert.throws(
    () => frameInfo(frameMutating, { allowDataAnalysis: true }),
    (err) => err?.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' && err?.nativeToolReportReason === 'unexpected_tool',
  );
});
