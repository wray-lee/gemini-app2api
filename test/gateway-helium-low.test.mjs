// gemini-helium-low is retired from published catalogs and aliased to gemini-auto.
// gemini-auto is a first-class Gateway /v1/* model: smartModelSelection with no explicit
// modeCategory or thinkingLevel on the wire, temporaryChat: true, no thinking control,
// and Free-tier selectable.
// Provider fixtures are synthetic; this is not live entitlement evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FREE_TIER_DEFAULT_MODEL,
  FREE_TIER_MODELS,
  MODEL_ALIASES,
  MODEL_ATTRIBUTION,
  MODEL_MODES,
  MODEL_SPECS,
  NATIVE_MODELS,
  canonicalModel,
  freeTierEffectiveModel,
  fixedThinkingLevelFor,
  ignoresThinkingInput,
  normalizeChatRequest,
  normalizeResponsesRequest,
  providerStateKey,
} from '../src/openai-contract.mjs';
import { modelStates, verifiedState } from '../src/gateway/provider-state.mjs';
import { isVerifiedEmptyResponse } from '../src/gateway/output-recovery.mjs';
import { automaticRecoveryKind } from '../src/gateway/automatic-recovery.mjs';
import { fixture } from './gateway-fixture.mjs';

const LOW = 'gemini-helium-low';
const AUTO = 'gemini-auto';
const HELIUM = 'gemini-helium';
const message = { role: 'user', content: 'Synthetic Auto / Helium Low alias request' };
const chat = body => ({ messages: [message], ...body });
const responses = body => ({ input: 'Synthetic Auto / Helium Low alias request', ...body });

test('gemini-helium-low and gemini-flash-lite are retired from published lists and aliased to first-class gemini-auto', () => {
  assert.deepEqual(NATIVE_MODELS, ['gemini-neon', 'gemini-carbon', HELIUM, AUTO]);
  assert.equal(MODEL_ALIASES[LOW], AUTO);
  assert.equal(MODEL_ALIASES['gemini-flash-lite'], AUTO);
  assert.equal(canonicalModel(LOW), AUTO);
  assert.equal(canonicalModel('models/' + LOW), AUTO);
  assert.equal(canonicalModel('gemini-flash-lite'), AUTO);
  assert.equal(canonicalModel('models/gemini-flash-lite'), AUTO);
  assert.equal(Object.hasOwn(MODEL_SPECS, LOW), false);
  assert.equal(Object.hasOwn(MODEL_SPECS, 'gemini-flash-lite'), false);
  assert.equal(Object.hasOwn(MODEL_MODES, LOW), false);
  assert.equal(Object.hasOwn(MODEL_MODES, 'gemini-flash-lite'), false);
  assert.equal(Object.hasOwn(MODEL_MODES, AUTO), false);
  assert.equal(Object.hasOwn(MODEL_ATTRIBUTION, LOW), false);
  assert.equal(Object.hasOwn(MODEL_ATTRIBUTION, 'gemini-flash-lite'), false);
  assert.equal(Object.hasOwn(MODEL_ATTRIBUTION, AUTO), false);

  const spec = MODEL_SPECS[AUTO];
  assert.equal(spec.name, 'Gemini Auto');
  assert.equal(spec.reasoning, false, 'no thinking control is advertised to clients');
  assert.equal(spec.contextWindow, 128000);
  assert.equal(spec.maxTokens, 8192);
  assert.equal(spec.advertiseContextWindow, false);
  assert.equal(fixedThinkingLevelFor(AUTO), null);
  assert.equal(fixedThinkingLevelFor(HELIUM), null);

  assert.equal(ignoresThinkingInput(AUTO), true);
  assert.equal(ignoresThinkingInput(HELIUM), false);
  assert.equal(ignoresThinkingInput('gemini-neon'), false);
  // Native tool modes keep strict thinking validation.
  assert.equal(ignoresThinkingInput(AUTO, { nativeTool: true }), false);

  assert.equal(providerStateKey(AUTO), AUTO);
  assert.equal(providerStateKey(HELIUM), HELIUM);
  assert.equal(providerStateKey('gemini-neon'), 'gemini-neon');

  assert.deepEqual([...FREE_TIER_MODELS], [AUTO]);
  assert.equal(FREE_TIER_DEFAULT_MODEL, AUTO);
  assert.equal(freeTierEffectiveModel(AUTO), AUTO);
  assert.equal(freeTierEffectiveModel('gemini-neon'), AUTO);
  assert.equal(freeTierEffectiveModel('gemini-helium'), AUTO);
});

test('gemini-helium-low and gemini-auto normalize to gemini-auto with null thinking_level and ignore caller thinking hints', () => {
  for (const api of ['chat', 'responses']) {
    const normalize = (body) => api === 'chat' ? normalizeChatRequest(chat(body)) : normalizeResponsesRequest(responses(body)).body;
    for (const reqModel of [LOW, 'models/' + LOW, 'gemini-flash-lite', 'models/gemini-flash-lite', AUTO, 'models/' + AUTO]) {
      const bodies = [
        { model: reqModel },
        { model: reqModel, thinking_level: 0 },
        { model: reqModel, thinking_level: 1 },
        { model: reqModel, thinking_level: 2 },
        { model: reqModel, thinking_level: 3 },
        { model: reqModel, thinking_level: 4 },
        { model: reqModel, reasoning_effort: 'low' },
        { model: reqModel, reasoning_effort: 'high' },
        { model: reqModel, reasoning_effort: 'none', thinking_level: 2 },
        { model: reqModel, reasoning_effort: 'bogus' },
        { model: reqModel, ...(api === 'chat' ? { reasoning: { effort: 'high', summary: 'none' } } : { reasoning: { effort: 'high', summary: 'auto' } }) },
      ];
      for (const body of bodies) {
        const canonical = normalize(body);
        assert.equal(canonical.model, AUTO);
        assert.equal(canonical.thinking_level, null, `${api} ${JSON.stringify(body)} must omit explicit thinking_level`);
        assert.equal(Object.hasOwn(canonical, 'reasoning_effort'), false);
        assert.equal(canonical.reasoning?.effort, undefined);
      }
    }
    assert.throws(() => {
      if (api === 'chat') normalizeChatRequest({ ...chat({ model: LOW }), stream: 'yes' });
      else normalizeResponsesRequest({ ...responses({ model: LOW }), stream: 'yes' });
    }, { code: 'INVALID_STREAM' });
    assert.throws(() => {
      if (api === 'chat') normalizeChatRequest({ ...chat({ model: LOW }), reasoning: { summary: 'auto' } });
      else normalizeResponsesRequest({ ...responses({ model: LOW }), reasoning: { summary: 'verbose' } });
    }, { code: 'UNSUPPORTED_REASONING' });
  }
});

test('Auto ignores thinking hints only for smart selection, never for native_search which validates a level', () => {
  assert.equal(normalizeChatRequest(chat({ model: AUTO, thinking_level: 3 })).thinking_level, null);
  assert.equal(normalizeChatRequest(chat({ model: AUTO, reasoning_effort: 'high' })).reasoning_effort, undefined);
  assert.throws(() => normalizeChatRequest(chat({ model: AUTO, native_search: true, thinking_level: 3 })), { code: 'NATIVE_DEEP_THINK_UNSUPPORTED', status: 422 });
  assert.equal(normalizeChatRequest(chat({ model: AUTO, native_search: true, reasoning_effort: 'low' })).thinking_level, 1);
  assert.equal(normalizeResponsesRequest({ model: AUTO, input: 'Synthetic', native_search: true, reasoning: { effort: 'low' } }).body.thinking_level, 1);
  assert.equal(normalizeChatRequest(chat({ model: LOW, native_search: true, reasoning_effort: 'low' })).model, AUTO);
  assert.throws(() => normalizeChatRequest(chat({ model: AUTO, native_youtube: true })), { code: 'UNSUPPORTED_NATIVE_YOUTUBE_MODE' });
  assert.throws(() => normalizeChatRequest(chat({ model: LOW, native_youtube: true })), { code: 'UNSUPPORTED_NATIVE_YOUTUBE_MODE' });
});

test('gemini-helium-low forwards gemini-auto smart selection over HTTP Chat and Responses without attribution rejection', async t => {
  const f = await fixture({
    accountCount: 1,
    allowFailover: false,
    turns: [
      { text: 'auto mode 6 ok', mode: 6, attribution: null, thinking: 1 },
      { text: 'auto mode 1 ok', mode: 1, attribution: 'Used Helium High model', thinking: 2 },
    ],
  });
  t.after(f.close);

  const r1 = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: LOW, messages: [message], reasoning_effort: 'high' },
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.model, AUTO);
  assert.equal(j1.choices[0].message.content, 'auto mode 6 ok');
  assert.equal(f.seen[0].modeCategory, null);
  assert.equal(f.seen[0].thinkingLevel, null);
  assert.equal(f.seen[0].smartModelSelection, true);
  assert.equal(f.seen[0].temporaryChat, true);
  assert.equal(r1.headers.get('x-requested-thinking-level'), null);
  assert.equal(r1.headers.get('x-reasoning-effort'), null);

  const r2 = await f.api('/v1/responses', {
    method: 'POST',
    body: { model: LOW, input: 'Synthetic follow-up' },
  });
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.model, AUTO);
  assert.equal(f.seen[1].modeCategory, null);
  assert.equal(f.seen[1].thinkingLevel, null);
  assert.equal(f.seen[1].smartModelSelection, true);
  assert.equal(f.seen[1].temporaryChat, true);
});

test('gemini-auto and aliased gemini-helium-low recognize verified empty responses and automatic recovery without allowAutoModel opt-in', () => {
  const emptyErr = Object.assign(new Error('empty'), {
    status: 502,
    code: 'EMPTY_NATIVE_RESPONSE',
    nativeEvidence: {
      phase: 'validate',
      upstreamHttpStatus: 200,
      grpcStatus: 0,
      wireEnded: true,
      modelCompleted: true,
      observedMode: 6,
      emptyResponseReason: 'no_text',
      nativeTextBytes: 0,
      nativeThoughtsPresent: false,
      nativeShareableTextBytes: 0,
      nativeStructuredOutputPresent: false,
      nativeRefusalPresent: false,
    },
  });
  assert.equal(isVerifiedEmptyResponse(emptyErr, AUTO), true);
  assert.equal(isVerifiedEmptyResponse(emptyErr, LOW), true);
  assert.equal(automaticRecoveryKind(emptyErr, AUTO), 'empty_response');
  assert.equal(automaticRecoveryKind(emptyErr, LOW), 'empty_response');

  const toolErr = Object.assign(new Error('tool'), {
    status: 502,
    code: 'MALFORMED_TOOL_CALL',
    nativeEvidence: {
      phase: 'validate',
      upstreamHttpStatus: 200,
      grpcStatus: 0,
      wireEnded: true,
      modelCompleted: true,
      observedMode: 1,
      nativeRefusalPresent: false,
    },
  });
  assert.equal(automaticRecoveryKind(toolErr, AUTO), 'tool_protocol');
  assert.equal(automaticRecoveryKind(toolErr, LOW), 'tool_protocol');
});

test('verifiedState continues to require mode 1 plus Helium attribution for gemini-helium and accepts mode 6 without attribution for gemini-auto', () => {
  const ok = { model: HELIUM, resolvedModeCategory: 1, attribution: 'Used 4 Hydrogen High model' };
  assert.equal(verifiedState(HELIUM, ok).mode, 1);
  assert.equal(verifiedState(HELIUM, ok).attributionVerified, true);
  assert.equal(verifiedState(HELIUM, { ...ok, resolvedModeCategory: 3 }), null);
  assert.equal(verifiedState(HELIUM, { ...ok, attribution: 'Used 4 Neon High model' }), null);
  assert.equal(verifiedState(HELIUM, { ...ok, attribution: null }), null);
  assert.equal(verifiedState(AUTO, { model: AUTO, resolvedModeCategory: 6 }).mode, 6);
  assert.equal(verifiedState('gemini-flash-lite', { model: 'gemini-flash-lite', resolvedModeCategory: 6 }), null);
  const legacy = { providerStates: { 'gemini-hydrogen': { state: 'verified', mode: 1, attributionVerified: true, checkedAt: Date.now() } } };
  assert.equal(modelStates(legacy)[HELIUM].state, 'verified');
});
