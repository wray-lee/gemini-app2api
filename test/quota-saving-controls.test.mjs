import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_THINKING_LEVEL,
  normalizeChatRequest,
  normalizeResponsesRequest,
  resolveDefaultThinkingLevel,
  resolveDefaultThinkingLevelEnv,
} from '../src/openai-contract.mjs';
import { StateStore, validateSettings } from '../src/gateway/state.mjs';
import { createGateway } from '../src/gateway/app.mjs';
import { fixture } from './gateway-fixture.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  maxAutomaticRecoveryRetries,
  parseMaxRecoveryRetries,
  resolveMaxRecoveryRetriesEnv,
} from '../src/gateway/automatic-recovery.mjs';
import { classifyFailure, planRetry } from '../src/gateway/pool.mjs';
import { normalizeAnthropicMessagesRequest } from '../src/anthropic-contract.mjs';
import { normalizeGeminiGenerateContentRequest } from '../src/gemini-api-contract.mjs';
import { PLUGIN_CONFIG_SCHEMA, buildGeminiAppOpenClawProvider } from '../extensions/openclaw/index.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { resolveThinkingLevel } from '../extensions/pi/transcript.js';
import { createGeminiStreamHandler } from '../extensions/pi/stream.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import {
  buildTextFrame,
  makeMockAuthManager,
  makeMockOpenTurn,
  rawHttpRequest,
  successTurn,
} from './helpers/mcp-direct-bridge-helpers.mjs';

test('default thinking level resolver maps valid efforts, rejects Deep Think, and preserves native_youtube safety', () => {
  assert.equal(DEFAULT_THINKING_LEVEL, 2);
  assert.equal(resolveDefaultThinkingLevel(undefined), 2);
  assert.equal(resolveDefaultThinkingLevel(''), 2);
  assert.equal(resolveDefaultThinkingLevel('none'), 0);
  assert.equal(resolveDefaultThinkingLevel('minimal'), 0);
  assert.equal(resolveDefaultThinkingLevel('OFF'), 0);
  assert.equal(resolveDefaultThinkingLevel('low'), 1);
  assert.equal(resolveDefaultThinkingLevel('medium'), 4);
  assert.equal(resolveDefaultThinkingLevel('high'), 2);
  assert.equal(resolveDefaultThinkingLevel('xhigh'), 2);
  // Invalid values or Deep Think (3) fall back safely to 2.
  assert.equal(resolveDefaultThinkingLevel('3'), 2);
  assert.equal(resolveDefaultThinkingLevel('deep_think'), 2);
  assert.equal(resolveDefaultThinkingLevelEnv({ GEMINI_DEFAULT_REASONING_EFFORT: 'low' }), 1);
  assert.equal(resolveDefaultThinkingLevelEnv({ GEMINI_DEFAULT_REASONING_EFFORT: 'low' }, 'medium'), 4);
  assert.equal(resolveDefaultThinkingLevelEnv({ GEMINI_DEFAULT_REASONING_EFFORT: 'low' }, 3), 1);

  // Chat & Responses honor defaultThinkingLevel when request omits effort/thinking_level.
  const chatLow = normalizeChatRequest(
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] },
    { defaultThinkingLevel: 1 },
  );
  assert.equal(chatLow.thinking_level, 1);

  const chatExplicit = normalizeChatRequest(
    { model: 'gemini-neon', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] },
    { defaultThinkingLevel: 0 },
  );
  assert.equal(chatExplicit.thinking_level, 2);

  const respMedium = normalizeResponsesRequest(
    { model: 'gemini-neon', input: 'hi' },
    { defaultThinkingLevel: 4, includePrompts: false },
  ).body;
  assert.equal(respMedium.thinking_level, 4);

  // native_youtube stays on safe default (2) so GEMINI_DEFAULT_REASONING_EFFORT=low|medium never breaks it.
  const yt = normalizeChatRequest(
    {
      model: 'gemini-neon',
      native_youtube: true,
      messages: [{ role: 'user', content: 'Summarize https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
    },
    { defaultThinkingLevel: 1 },
  );
  assert.equal(yt.thinking_level, 2);

  // gemini-auto keeps null thinking level on ordinary turns.
  const autoTurn = normalizeChatRequest(
    { model: 'gemini-auto', messages: [{ role: 'user', content: 'hi' }] },
    { allowAutoModel: true, defaultThinkingLevel: 1 },
  );
  assert.equal(autoTurn.thinking_level, null);

  // Anthropic & Gemini native API contracts forward defaultThinkingLevel when thinking is omitted.
  const anthropicLow = normalizeAnthropicMessagesRequest(
    { model: 'claude-sonnet-4-6', max_tokens: 128, messages: [{ role: 'user', content: 'hi' }] },
    { defaultThinkingLevel: 1 },
  );
  assert.equal(anthropicLow.thinking_level, 1);

  const geminiMed = normalizeGeminiGenerateContentRequest(
    { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    { pathModel: 'gemini-2.5-pro', defaultThinkingLevel: 4 },
  );
  assert.equal(geminiMed.thinking_level, 4);

  // OpenClaw config schema declares maxRecoveryRetries (0..2) and envVars includes GEMINI_MAX_RECOVERY_RETRIES.
  assert.equal(PLUGIN_CONFIG_SCHEMA.properties.maxRecoveryRetries.type, 'integer');
  assert.equal(PLUGIN_CONFIG_SCHEMA.properties.maxRecoveryRetries.minimum, 0);
  assert.equal(PLUGIN_CONFIG_SCHEMA.properties.maxRecoveryRetries.maximum, 2);
  assert.ok(buildGeminiAppOpenClawProvider({}).envVars.includes('GEMINI_MAX_RECOVERY_RETRIES'));
});

test('OpenCode and Pi honor GEMINI_DEFAULT_REASONING_EFFORT across prefixCache on/off without mutating process.env', async () => {
  for (const prefixCache of [true, false]) {
    const seenThinking = [];
    const fetchImpl = createOpenCodeFetch({
      resolveAccessToken: async () => 'tok-effort',
      prefixCache,
      env: { GEMINI_DEFAULT_REASONING_EFFORT: 'low' },
      openTurn: (_token, opts) => {
        seenThinking.push(opts.thinkingLevel);
        return successTurn({ text: 'ok', thinking: opts.thinkingLevel ?? 2 });
      },
    });
    const res = await fetchImpl('https://opencode.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seenThinking, [1]);
  }

  // Pi resolveThinkingLevel & createGeminiStreamHandler
  assert.equal(resolveThinkingLevel({}, { simple: false, defaultThinkingLevel: 4 }), 4);
  assert.equal(resolveThinkingLevel({}, { simple: true, defaultThinkingLevel: 4 }), 0);
  assert.equal(resolveThinkingLevel({ reasoning: 'low' }, { simple: false, defaultThinkingLevel: 4 }), 1);

  const piThinking = [];
  const { stream } = createGeminiStreamHandler({
    resolveAccessToken: async () => 'tok-pi-effort',
    prefixCache: false,
    env: { GEMINI_DEFAULT_REASONING_EFFORT: 'medium' },
    openTurn: (_token, opts) => {
      piThinking.push(opts.thinkingLevel);
      return successTurn({ text: 'pi ok', thinking: opts.thinkingLevel ?? 2 });
    },
  });
  const s = stream(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { messages: [{ role: 'user', content: 'hello pi' }] },
    {},
  );
  for await (const _ev of s) {
    // drain
  }
  assert.deepEqual(piThinking, [4]);
});

test('GEMINI_MAX_RECOVERY_RETRIES caps non-transport retries in OpenCode, Pi, and Gateway while preserving transport retries', async () => {
  assert.equal(parseMaxRecoveryRetries(undefined), null);
  assert.equal(parseMaxRecoveryRetries(''), null);
  assert.equal(parseMaxRecoveryRetries('0'), 0);
  assert.equal(parseMaxRecoveryRetries('1'), 1);
  assert.equal(parseMaxRecoveryRetries('2'), 2);
  assert.equal(parseMaxRecoveryRetries('3'), null);
  assert.equal(parseMaxRecoveryRetries('-1'), null);
  assert.equal(resolveMaxRecoveryRetriesEnv({ GEMINI_MAX_RECOVERY_RETRIES: '1' }), 1);
  assert.equal(resolveMaxRecoveryRetriesEnv({ GEMINI_MAX_RECOVERY_RETRIES: '1' }, 0), 0);

  assert.equal(maxAutomaticRecoveryRetries('tool_protocol', null), 2);
  assert.equal(maxAutomaticRecoveryRetries('tool_protocol', 1), 1);
  assert.equal(maxAutomaticRecoveryRetries('tool_protocol', 0), 0);
  assert.equal(maxAutomaticRecoveryRetries('empty_response', 0), 0);
  assert.equal(maxAutomaticRecoveryRetries('empty_response', 2), 1);
  assert.equal(maxAutomaticRecoveryRetries('transport', 0), 1);

  const badToolText = '```tool_call\n{"name":"undeclared_tool","arguments":{}}\n```';
  const reqBody = JSON.stringify({
    model: 'gemini-neon',
    stream: false,
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }],
    messages: [{ role: 'user', content: 'call read_file' }],
  });

  // OpenCode with GEMINI_MAX_RECOVERY_RETRIES=0 -> stops after 1 upstream call with x-should-retry: false.
  let callsCap0 = 0;
  const fetchCap0 = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-cap0',
    prefixCache: false,
    env: { GEMINI_MAX_RECOVERY_RETRIES: '0' },
    openTurn: () => {
      callsCap0++;
      return successTurn({ text: badToolText });
    },
  });
  const resCap0 = await fetchCap0('https://opencode.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: reqBody,
  });
  assert.equal(callsCap0, 1);
  assert.equal(resCap0.status, 502);
  assert.equal(resCap0.headers.get('x-should-retry'), 'false');
  assert.equal(resCap0.headers.get('x-gemini-provider-attempts'), '1');

  // OpenCode with maxRecoveryRetries=1 -> stops after 2 upstream calls (1 initial + 1 retry) instead of 3.
  let callsCap1 = 0;
  const fetchCap1 = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-cap1',
    prefixCache: false,
    maxRecoveryRetries: 1,
    openTurn: () => {
      callsCap1++;
      return successTurn({ text: badToolText });
    },
  });
  const resCap1 = await fetchCap1('https://opencode.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: reqBody,
  });
  assert.equal(callsCap1, 2);
  assert.equal(resCap1.status, 502);
  assert.equal(resCap1.headers.get('x-gemini-provider-attempts'), '2');

  // OpenCode with maxRecoveryRetries=0 STILL allows 1 transport retry.
  let transportCalls = 0;
  const fetchTransport = createOpenCodeFetch({
    resolveAccessToken: async () => 'tok-tr',
    prefixCache: false,
    maxRecoveryRetries: 0,
    openTurn: () => {
      transportCalls++;
      return {
        cancel() {},
        events: (async function* () {
          if (transportCalls === 1) {
            throw Object.assign(new Error('stream reset'), {
              code: 'NATIVE_STREAM_RESET',
              status: 502,
              nativeEvidence: { phase: 'read', upstreamHttpStatus: 200, grpcStatus: 0 },
            });
          }
          yield { type: 'frame', bytes: buildTextFrame('recovered transport') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const resTr = await fetchTransport('https://opencode.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(resTr.status, 200);
  assert.equal(transportCalls, 2);

  // Gateway planRetry: maxRecoveryRetries=0 blocks tool_protocol and empty_response but preserves transport & quota.
  const baseLedger = {
    attempt: 0,
    maxAttempts: 4,
    quotaFailures: 0,
    emptyRecoveries: 0,
    shortOutputRecoveries: 0,
    toolProtocolRecoveries: 0,
    nonTransportRecoveries: 0,
    sameAccountRetries: 0,
    downgradeBackoffRetries: 0,
    triedCount: 1,
  };
  const basePolicy = {
    allowFailover: false,
    allowQuotaFailover: true,
    allowEmptyResponseFailover: true,
    allowAutomaticRecovery: true,
    maxRecoveryRetries: 0,
    sameAccountRetryDelayMs: 0,
  };
  const toolErr = { code: 'UNDECLARED_TOOL', status: 502 };
  assert.equal(
    planRetry(
      { error: toolErr, kind: classifyFailure(toolErr), rawAutomaticKind: 'tool_protocol', verifiedEmpty: false, explicitQuota: false },
      baseLedger,
      basePolicy,
      { hasAlternative: false },
    ).action,
    'stop',
  );
  const emptyErr = { code: 'EMPTY_NATIVE_RESPONSE', status: 502 };
  assert.equal(
    planRetry(
      { error: emptyErr, kind: classifyFailure(emptyErr), rawAutomaticKind: 'empty_response', verifiedEmpty: true, explicitQuota: false },
      baseLedger,
      basePolicy,
      { hasAlternative: true },
    ).action,
    'stop',
  );
  const resetErr = { code: 'NATIVE_STREAM_RESET', status: 502 };
  assert.equal(
    planRetry(
      { error: resetErr, kind: classifyFailure(resetErr), rawAutomaticKind: 'transport', verifiedEmpty: false, explicitQuota: false },
      baseLedger,
      basePolicy,
      { hasAlternative: false },
    ).action,
    'retry_same',
  );
  // Short-output transport reset stays retryable under cap=0 and does not consume nonTransportRecoveries under cap=1.
  const shortResetErr = { code: 'NATIVE_STREAM_RESET', status: 502, shortOutput: true };
  assert.equal(
    planRetry(
      { error: shortResetErr, kind: classifyFailure(shortResetErr), rawAutomaticKind: null, verifiedEmpty: false, explicitQuota: false },
      baseLedger,
      { ...basePolicy, allowAutomaticRecovery: false, maxRecoveryRetries: 0 },
      { hasAlternative: true },
    ).action,
    'try_alternative',
  );
  const shortResetDecision = planRetry(
    { error: shortResetErr, kind: classifyFailure(shortResetErr), rawAutomaticKind: 'transport', verifiedEmpty: false, explicitQuota: false },
    baseLedger,
    { ...basePolicy, maxRecoveryRetries: 1 },
    { hasAlternative: false },
  );
  assert.equal(shortResetDecision.action, 'retry_same');
  assert.equal(shortResetDecision.budgetDelta.nonTransportRecoveries, 0);

  // Mixed non-transport failures under cap=2 still permit the 2nd retry (1 tool_protocol + 1 empty_response).
  assert.equal(
    planRetry(
      { error: emptyErr, kind: classifyFailure(emptyErr), rawAutomaticKind: 'empty_response', verifiedEmpty: true, explicitQuota: false },
      { ...baseLedger, attempt: 1, toolProtocolRecoveries: 1, nonTransportRecoveries: 1 },
      { ...basePolicy, maxRecoveryRetries: 2 },
      { hasAlternative: true },
    ).action,
    'try_alternative',
  );
  assert.equal(
    planRetry(
      { error: emptyErr, kind: classifyFailure(emptyErr), rawAutomaticKind: 'empty_response', verifiedEmpty: true, explicitQuota: false },
      { ...baseLedger, attempt: 2, toolProtocolRecoveries: 2, nonTransportRecoveries: 2 },
      { ...basePolicy, maxRecoveryRetries: 2 },
      { hasAlternative: true },
    ).action,
    'stop',
  );

  const quotaErr = { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 };
  assert.equal(
    planRetry(
      { error: quotaErr, kind: classifyFailure(quotaErr), rawAutomaticKind: 'quota', verifiedEmpty: false, explicitQuota: true },
      baseLedger,
      basePolicy,
      { hasAlternative: true },
    ).action,
    'try_alternative',
  );
});

test('Direct Bridge emits X-Gemini-Prefix-Cache / X-Gemini-Prefix-Cache-Reason headers, clears on error, and honors GEMINI_DEFAULT_REASONING_EFFORT', async (t) => {
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const config = {
    version: 1,
    bridgeId: 'bridge-prefix-hdr-test-0001',
    port: 0,
    apiKey: 'gab_prefix_hdr_key_0001',
  };
  const seenThinking = [];
  let failNext = false;
  const bridge = createDirectOpenAiBridge({
    authManager,
    config,
    env: { GEMINI_DEFAULT_REASONING_EFFORT: 'low', GEMINI_AUTO_DELETE_CONVERSATIONS: '0' },
    openTurn: makeMockOpenTurn((_token, opts) => {
      seenThinking.push(opts.thinkingLevel);
      if (failNext) {
        failNext = false;
        const err = new Error('upstream refused');
        err.code = 'NATIVE_RESPONSE_REFUSED';
        err.status = 502;
        throw err;
      }
      const promptText = Array.isArray(opts.messages)
        ? opts.messages.map((m) => (typeof m?.content === 'string' ? m.content : '')).join('\n')
        : String(opts.prompt || '');
      const reply = promptText.includes('return json') ? '{"ok":true}' : 'hello back';
      return successTurn({
        text: reply,
        thinking: opts.thinkingLevel ?? 2,
        conversationId: 'c_bridge_hdr_1',
        includeContinuation: true,
      });
    }),
  });
  const { port } = await bridge.start();
  t.after(() => bridge.stop());

  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
    'x-session-id': 'sess-bridge-1',
  };

  // 1. Initial seed turn -> x-gemini-prefix-cache: seed, no reason, default thinking level = 1 (low).
  const seedRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: 'You are a concise coding assistant with a reusable system prompt.' },
        { role: 'user', content: 'first question' },
      ],
    },
  });
  assert.equal(seedRes.status, 200);
  assert.equal(seedRes.headers['x-gemini-prefix-cache'], 'seed');
  assert.equal(seedRes.headers['x-gemini-prefix-cache-reason'], undefined);
  assert.equal(seenThinking[0], 1);

  // 2. Matching follow-up turn -> x-gemini-prefix-cache: hit, no reason.
  const hitRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: 'You are a concise coding assistant with a reusable system prompt.' },
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'hello back' },
        { role: 'user', content: 'second question' },
      ],
    },
  });
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.headers['x-gemini-prefix-cache'], 'hit');
  assert.equal(hitRes.headers['x-gemini-prefix-cache-reason'], undefined);

  // 3. Structured output turn -> x-gemini-prefix-cache: bypass + x-gemini-prefix-cache-reason: structured_output.
  const bypassRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      stream: false,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: 'return json' }],
    },
  });
  assert.equal(bypassRes.status, 200);
  assert.equal(bypassRes.headers['x-gemini-prefix-cache'], 'bypass');
  assert.equal(bypassRes.headers['x-gemini-prefix-cache-reason'], 'response_format');

  // 4. Pre-commit error clears prefix-cache headers.
  failNext = true;
  const errRes = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/chat/completions',
    headers,
    body: {
      model: 'gemini-neon',
      stream: false,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: 'trigger error' }],
    },
  });
  assert.equal(errRes.status, 502);
  assert.equal(errRes.headers['x-gemini-prefix-cache'], undefined);
  assert.equal(errRes.headers['x-gemini-prefix-cache-reason'], undefined);
});

test('Gateway Admin Panel hot-swappable runtime settings: validation, live PATCH, /health, /diagnostics, liveValidation lock, and runtimeFacts', async (t) => {
  // 1. Schema validation & StateStore env-default inheritance
  assert.throws(() => validateSettings({ defaultReasoningEffort: '3' }, { partial: true }), { code: 'INVALID_SETTINGS' });
  assert.throws(() => validateSettings({ defaultReasoningEffort: 'deep_think' }, { partial: true }), { code: 'INVALID_SETTINGS' });
  assert.throws(() => validateSettings({ maxRecoveryRetries: 3 }, { partial: true }), { code: 'INVALID_SETTINGS' });
  assert.throws(() => validateSettings({ maxRecoveryRetries: '1' }, { partial: true }), { code: 'INVALID_SETTINGS' });
  assert.throws(() => validateSettings({ chatStreamThoughts: '1' }, { partial: true }), { code: 'INVALID_SETTINGS' });
  assert.throws(() => validateSettings({ quotaFailoverEnabled: 1 }, { partial: true }), { code: 'INVALID_SETTINGS' });

  const seenTurns = [];
  const f = await fixture({ accountCount: 1, allowFailover: true });
  t.after(() => f.close());
  f.app.provider.openTurn = (_token, opts) => {
    seenTurns.push({ thinkingLevel: opts.thinkingLevel });
    const thoughtFrame = m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([
            m(2, m(1, Buffer.from('answer text'))),
            m(12, m(1, Buffer.from('step-by-step thought'))),
          ])),
          m(2, m(1, Buffer.from('c_hot_1'))),
          v(9, 1),
          v(11, 0),
          m(30, Buffer.from('Used 4 Neon High model')),
          v(31, 0),
          v(41, 3),
          v(42, opts.thinkingLevel ?? 2),
        ]),
      ),
    );
    return {
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: thoughtFrame };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };

  // Initial GET /admin/api/settings includes new fields + sanitized runtimeFacts
  const initSettings = await (await f.admin('settings')).json();
  assert.equal(initSettings.defaultReasoningEffort, '');
  assert.equal(initSettings.maxRecoveryRetries, null);
  assert.equal(initSettings.chatStreamThoughts, false);
  assert.equal(initSettings.quotaFailoverEnabled, false);
  assert.equal(initSettings.liveValidationLocked, false);
  assert.equal(initSettings.runtimeFacts.maxTools, 256);
  assert.equal(initSettings.runtimeFacts.routingPolicyMode, 'all_eligible_accounts');

  // Hot-update all 6 settings via PATCH /admin/api/settings
  const patchRes = await f.admin('settings', {
    method: 'PATCH',
    body: {
      defaultReasoningEffort: 'LOW',
      maxRecoveryRetries: 0,
      chatStreamThoughts: true,
      quotaFailoverEnabled: true,
      emptyResponseFailoverEnabled: true,
      automaticRecoveryEnabled: true,
    },
  });
  assert.equal(patchRes.status, 200);
  const updated = await patchRes.json();
  assert.equal(updated.defaultReasoningEffort, 'low');
  assert.equal(updated.effectiveDefaultReasoningEffort, 'low');
  assert.equal(updated.maxRecoveryRetries, 0);
  assert.equal(updated.effectiveMaxRecoveryRetries, 0);
  assert.equal(updated.chatStreamThoughts, true);
  assert.equal(updated.quotaFailoverEnabled, true);
  assert.equal(updated.emptyResponseFailoverEnabled, true);
  assert.equal(updated.automaticRecoveryEnabled, true);

  // /health & /admin/api/diagnostics reflect live changes immediately
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.quotaFailoverEnabled, true);
  assert.equal(health.emptyResponseFailoverEnabled, true);
  assert.equal(health.automaticRecoveryEnabled, true);

  const diag = await (await f.admin('diagnostics')).json();
  assert.equal(diag.settings.defaultReasoningEffort, 'low');
  assert.equal(diag.settings.effectiveDefaultReasoningEffort, 'low');
  assert.equal(diag.settings.maxRecoveryRetries, 0);
  assert.equal(diag.settings.chatStreamThoughts, true);
  assert.equal(diag.settings.quotaFailoverEnabled, true);

  // Next /v1/chat/completions turn immediately picks up thinkingLevel=1 (low) and streams reasoning_content
  const chatRes = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(chatRes.status, 200);
  const chatJson = await chatRes.json();
  assert.equal(seenTurns[0].thinkingLevel, 1);
  assert.equal(chatJson.choices[0].message.reasoning_content, 'step-by-step thought');

  // Resetting to inherit ('', null) succeeds cleanly
  const resetRes = await f.admin('settings', {
    method: 'PATCH',
    body: { defaultReasoningEffort: '', maxRecoveryRetries: null },
  });
  assert.equal(resetRes.status, 200);
  const resetJson = await resetRes.json();
  assert.equal(resetJson.defaultReasoningEffort, '');
  assert.equal(resetJson.maxRecoveryRetries, null);

  // Live-validation mode locks failover/recovery switches ON with 409 LIVE_VALIDATION_LOCKED
  const dir2 = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gateway-liveval-lock-'));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const lockedStore = new StateStore({ directory: dir2, adminPassword: 'test-admin-password-1234' });
  const lockedApp = createGateway({ store: lockedStore, allowFailover: false });
  const lockedOrigin = await lockedApp.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => lockedApp.close());
  const lockedLogin = await fetch(`${lockedOrigin}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: lockedOrigin },
    body: JSON.stringify({ password: 'test-admin-password-1234' }),
  });
  const lockedCookie = lockedLogin.headers.get('set-cookie').split(';')[0];
  const { csrf: lockedCsrf } = await lockedLogin.json();
  const lockedHeaders = { cookie: lockedCookie, 'x-csrf-token': lockedCsrf, origin: lockedOrigin, 'content-type': 'application/json' };
  const blockedRes = await fetch(`${lockedOrigin}/admin/api/settings`, {
    method: 'PATCH',
    headers: lockedHeaders,
    body: JSON.stringify({ quotaFailoverEnabled: true }),
  });
  assert.equal(blockedRes.status, 409);
  assert.equal((await blockedRes.json()).error.code, 'LIVE_VALIDATION_LOCKED');

  const allowedRes = await fetch(`${lockedOrigin}/admin/api/settings`, {
    method: 'PATCH',
    headers: lockedHeaders,
    body: JSON.stringify({ defaultReasoningEffort: 'medium' }),
  });
  assert.equal(allowedRes.status, 200);
  assert.equal((await allowedRes.json()).effectiveDefaultReasoningEffort, 'medium');

  // StateStore startup failover defaults unlock liveValidationLocked even when createGateway omits allowQuotaFailover
  const dir3 = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gateway-store-default-unlock-'));
  t.after(() => fs.rmSync(dir3, { recursive: true, force: true }));
  const unlockedStore = new StateStore({
    directory: dir3,
    adminPassword: 'test-admin-password-1234',
    quotaFailoverDefault: true,
  });
  const unlockedApp = createGateway({ store: unlockedStore, allowFailover: false, defaultReasoningEffort: 'minimal' });
  const unlockedOrigin = await unlockedApp.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => unlockedApp.close());
  const unlockedHealth = await (await fetch(`${unlockedOrigin}/health`)).json();
  assert.equal(unlockedHealth.quotaFailoverEnabled, true);
  assert.equal(unlockedHealth.liveValidation, false);
  const unlockedLogin = await fetch(`${unlockedOrigin}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: unlockedOrigin },
    body: JSON.stringify({ password: 'test-admin-password-1234' }),
  });
  const unlockedCookie = unlockedLogin.headers.get('set-cookie').split(';')[0];
  const unlockedSettings = await (await fetch(`${unlockedOrigin}/admin/api/settings`, { headers: { cookie: unlockedCookie } })).json();
  assert.equal(unlockedSettings.liveValidationLocked, false);
  assert.equal(unlockedSettings.effectiveDefaultReasoningEffort, 'minimal');
});
