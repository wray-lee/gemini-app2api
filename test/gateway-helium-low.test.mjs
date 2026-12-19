// gemini-helium-low: the FAST (mode 1) wire request pinned to thinking level 1.
// It has no caller-facing thinking control (caller thinking inputs are ignored, never rejected),
// shares Helium's per-account verification record, and is a Free-tier selectable model.
// Provider fixtures are synthetic; this is not live entitlement evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FREE_TIER_DEFAULT_MODEL,
  FREE_TIER_MODELS,
  MODEL_MODES,
  MODEL_SPECS,
  NATIVE_MODELS,
  freeTierEffectiveModel,
  fixedThinkingLevelFor,
  ignoresThinkingInput,
  normalizeChatRequest,
  normalizeResponsesRequest,
  providerStateKey,
} from '../src/openai-contract.mjs';
import { modelStates, verifiedState } from '../src/gateway/provider-state.mjs';
import { fixture } from './gateway-fixture.mjs';

const LOW = 'gemini-helium-low';
const HELIUM = 'gemini-helium';
const message = { role: 'user', content: 'Synthetic Helium Low request' };
const chat = body => ({ messages: [message], ...body });
const responses = body => ({ input: 'Synthetic Helium Low request', ...body });

test('gemini-helium-low is published as one extra NATIVE_MODEL on the Helium FAST wire mode with fixed level 1 and no thinking control', () => {
  assert.deepEqual(NATIVE_MODELS, ['gemini-neon', 'gemini-carbon', HELIUM, LOW, 'gemini-flash-lite']);
  assert.equal(MODEL_MODES[LOW], MODEL_MODES[HELIUM]);
  assert.equal(MODEL_MODES[LOW], 1);
  const spec = MODEL_SPECS[LOW];
  assert.equal(spec.reasoning, false, 'no thinking control is advertised to clients');
  assert.equal(spec.contextWindow, 128000);
  assert.equal(spec.maxTokens, 16384);
  assert.equal(spec.advertiseContextWindow, true);
  assert.equal(spec.fixedThinkingLevel, 1);
  assert.equal(fixedThinkingLevelFor(LOW), 1);
  assert.equal(fixedThinkingLevelFor(HELIUM), null, 'ordinary Helium keeps the caller thinking control');
  // Same published name in the shared metadata table; every extension builds its list from it.
  assert.equal(spec.name, 'Gemini Helium Low');

  // The only thinking-control-free models are Helium Low and Auto smart selection.
  assert.equal(ignoresThinkingInput(LOW), true);
  assert.equal(ignoresThinkingInput('gemini-auto'), true);
  assert.equal(ignoresThinkingInput(HELIUM), false);
  assert.equal(ignoresThinkingInput('gemini-neon'), false);
  // Native tool modes always transmit a level, so they stay strict.
  assert.equal(ignoresThinkingInput('gemini-auto', { nativeTool: true }), false);
  assert.equal(ignoresThinkingInput(LOW, { nativeTool: true }), true);

  // One verification record per wire identity: Helium Low shares Helium's providerStates entry.
  assert.equal(providerStateKey(LOW), HELIUM);
  assert.equal(providerStateKey(HELIUM), HELIUM);
  assert.equal(providerStateKey('gemini-neon'), 'gemini-neon');

  assert.deepEqual([...FREE_TIER_MODELS], ['gemini-auto', LOW]);
  assert.equal(FREE_TIER_DEFAULT_MODEL, 'gemini-auto');
  assert.equal(freeTierEffectiveModel(LOW), LOW);
  assert.equal(freeTierEffectiveModel('gemini-auto'), 'gemini-auto');
  assert.equal(freeTierEffectiveModel('gemini-neon'), 'gemini-auto');
  assert.equal(freeTierEffectiveModel('gemini-helium'), 'gemini-auto');
});

test('gemini-helium-low always sends thinking level 1 and ignores every caller thinking hint instead of rejecting it', () => {
  for (const api of ['chat', 'responses']) {
    const normalize = (body) => api === 'chat' ? normalizeChatRequest(chat(body)) : normalizeResponsesRequest(responses(body)).body;
    // Default, all numeric levels (including the 3 that 422s elsewhere and out-of-range 4),
    // conflicting and non-Pi effort names, and invalid effort names are all ignored.
    const bodies = [
      { model: LOW },
      { model: LOW, thinking_level: 0 },
      { model: LOW, thinking_level: 1 },
      { model: LOW, thinking_level: 2 },
      { model: LOW, thinking_level: 3 },
      { model: LOW, thinking_level: 4 },
      { model: LOW, reasoning_effort: 'low' },
      { model: LOW, reasoning_effort: 'high' },
      { model: LOW, reasoning_effort: 'none', thinking_level: 2 },
      { model: LOW, reasoning_effort: 'bogus' },
      { model: LOW, ...(api === 'chat' ? { reasoning: { effort: 'high', summary: 'none' } } : { reasoning: { effort: 'high', summary: 'auto' } }) },
    ];
    for (const body of bodies) {
      const canonical = normalize(body);
      assert.equal(canonical.model, LOW);
      assert.equal(canonical.thinking_level, 1, `${api} ${JSON.stringify(body)} must pin level 1`);
      // No ignored hint is echoed back in the canonical body or the response metadata.
      assert.equal(Object.hasOwn(canonical, 'reasoning_effort'), false);
      assert.equal(canonical.reasoning?.effort, undefined);
    }
    // Invalid non-thinking parameters are still rejected: ignoring is scoped to thinking hints.
    assert.throws(() => {
      if (api === 'chat') normalizeChatRequest({ ...chat({ model: LOW }), stream: 'yes' });
      else normalizeResponsesRequest({ ...responses({ model: LOW }), stream: 'yes' });
    }, { code: 'INVALID_STREAM' });
    // Reasoning summary is still validated even when the effort is ignored.
    assert.throws(() => {
      if (api === 'chat') normalizeChatRequest({ ...chat({ model: LOW }), reasoning: { summary: 'auto' } });
      else normalizeResponsesRequest({ ...responses({ model: LOW }), reasoning: { summary: 'verbose' } });
    }, { code: 'UNSUPPORTED_REASONING' });
  }
});

test('Auto ignores thinking hints only for smart selection, never for native_search which transmits a level', () => {
  // AllowAutoModel (extensions/CLI direct path): Auto smart selection sends no thinking level.
  assert.equal(normalizeChatRequest(chat({ model: 'gemini-auto', thinking_level: 3 }), { allowAutoModel: true }).thinking_level, 2);
  assert.equal(normalizeChatRequest(chat({ model: 'gemini-auto', reasoning_effort: 'high' }), { allowAutoModel: true }).reasoning_effort, undefined);
  // native_search keeps strict validation: level 3 is still Deep Think (422) and levels stay meaningful.
  assert.throws(() => normalizeChatRequest(chat({ model: 'gemini-auto', native_search: true, thinking_level: 3 })), { code: 'NATIVE_DEEP_THINK_UNSUPPORTED', status: 422 });
  assert.equal(normalizeChatRequest(chat({ model: 'gemini-auto', native_search: true, reasoning_effort: 'low' })).thinking_level, 1);
  assert.equal(normalizeResponsesRequest({ model: 'gemini-auto', input: 'Synthetic', native_search: true, reasoning: { effort: 'low' } }).body.thinking_level, 1);
  // Helium Low stays strict for native tool modes too (it is not in the allowed tool-mode table).
  assert.throws(() => normalizeChatRequest(chat({ model: LOW, native_search: true })), { code: 'UNSUPPORTED_NATIVE_SEARCH_MODE' });
  assert.throws(() => normalizeChatRequest(chat({ model: LOW, native_youtube: true })), { code: 'UNSUPPORTED_NATIVE_YOUTUBE_MODE' });
});

test('gemini-helium-low forwards FAST mode 1 with level 1, requires Helium attribution, and shares the Helium verification state', async t => {
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: [{ text: 'low ok', mode: 1, attribution: 'Used Helium High model', thinking: 1 }] });
  t.after(f.close);
  const r = await f.api('/v1/chat/completions', { method: 'POST', body: { model: LOW, messages: [message], reasoning_effort: 'high' } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).model, LOW);
  assert.equal(f.seen.at(-1).modeCategory, 1);
  assert.equal(f.seen.at(-1).thinkingLevel, 1, 'the caller high effort must not reach the wire');
  assert.equal(f.seen.at(-1).temporaryChat, false, 'explicit mode 1 persists (same as Helium)');
  assert.equal(r.headers.get('x-requested-thinking-level'), '1');
  assert.equal(r.headers.get('x-reasoning-effort'), null, 'ignored effort is never echoed');

  // Verification is recorded once under the shared Helium key and visible for both IDs.
  const account = (await (await f.admin('accounts')).json()).accounts[0];
  assert.equal(account.modelStates[HELIUM].state, 'verified');
  assert.equal(account.modelStates[LOW].state, 'verified');
  assert.equal(account.modelStates[LOW].mode, 1);
  // A legacy Hydrogen snapshot still backs both IDs.
  const legacy = { providerStates: { 'gemini-hydrogen': { state: 'verified', mode: 1, attributionVerified: true, checkedAt: Date.now() } } };
  for (const model of [HELIUM, LOW]) assert.equal(modelStates(legacy)[model].state, 'verified', model);
});

test('a downgraded gemini-helium-low turn invalidates the shared Helium verification record and vice versa', async t => {
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: [
    { text: 'first ok', mode: 1, attribution: 'Used Helium High model' },
    { text: 'downgraded', mode: 3, attribution: 'Used 4 Neon High model' },
  ] });
  t.after(f.close);
  assert.equal((await f.api('/v1/chat/completions', { method: 'POST', body: { model: HELIUM, messages: [message] } })).status, 200);
  assert.equal(f.app.pool.snapshotAccounts()[0].modelStates[HELIUM].state, 'verified');
  const bad = await f.api('/v1/chat/completions', { method: 'POST', body: { model: LOW, messages: [message] } });
  assert.equal(bad.status, 502);
  assert.equal((await bad.json()).error.code, 'MODEL_DOWNGRADE_REJECTED');
  const account = (await (await f.admin('accounts')).json()).accounts[0];
  assert.equal(account.modelStates[HELIUM].state, 'unverified', 'shared record is invalidated for Helium too');
  assert.equal(account.modelStates[LOW].state, 'unverified');
});

test('verifiedState only accepts the resolved mode 1 plus Helium attribution for either published ID', () => {
  const ok = { model: LOW, resolvedModeCategory: 1, attribution: 'Used 4 Hydrogen High model' };
  assert.equal(verifiedState(LOW, ok).mode, 1);
  assert.equal(verifiedState(LOW, ok).attributionVerified, true);
  assert.equal(verifiedState(LOW, { ...ok, resolvedModeCategory: 3 }), null);
  assert.equal(verifiedState(LOW, { ...ok, attribution: 'Used 4 Neon High model' }), null);
  assert.equal(verifiedState(LOW, { ...ok, attribution: null }), null);
  assert.equal(verifiedState(LOW, { ...ok, model: HELIUM }), null, 'evidence must name the requested ID');
  assert.equal(verifiedState('gemini-flash-lite', { model: 'gemini-flash-lite', resolvedModeCategory: 6 }).mode, 6);
});