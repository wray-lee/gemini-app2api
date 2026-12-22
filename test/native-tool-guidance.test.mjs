import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatUnsupportedNativeToolGuidance,
  isNonRetryableGatewayHttpError,
  isTextChatUnsupportedNativeToolError,
  isUnsupportedNativeToolCode,
} from '../src/gateway/native-tool-guidance.mjs';
import { errorPayload, errorResponseHeaders } from '../src/gateway/http-utils.mjs';
import { classifyInterruptEnding } from '../src/gateway/response-delivery.mjs';
import { AccountPool, planRetry } from '../src/gateway/pool.mjs';
import { formatOpenCodeErrorMessage, jsonErrorResponse } from '../extensions/opencode/fetch-http.js';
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
