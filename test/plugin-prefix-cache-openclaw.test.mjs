import test from 'node:test';
import assert from 'node:assert/strict';
import { ContinuationCache } from '../src/gateway/continuation-cache.mjs';
import { parseOptInBooleanEnv, resolveOptInBoolean } from '../src/gateway/continuation-turn.mjs';
import { resolveOpenCodePrefixCache } from '../extensions/opencode/auth.js';
import { resolvePiPrefixCache } from '../extensions/pi/stream.js';
import { PLUGIN_CONFIG_SCHEMA } from '../extensions/openclaw/index.js';
import { resolveOpenClawPrefixCache } from '../extensions/openclaw/stream.js';
import {
  LONG_SYSTEM_BRIEF,
  OPENCLAW_TEST_MODEL,
  contFrame,
  drainStream,
  makeTurn,
  okTurn,
  registerOpenClawProvider,
  responseFrame,
  supersededAuthError,
} from './helpers/plugin-prefix-cache-helpers.mjs';

test('default-ON prefixCache env & config opt-out precedence across OpenCode, Pi, and OpenClaw with zero cross-host leak', () => {
  assert.equal(parseOptInBooleanEnv(undefined), false);
  assert.equal(parseOptInBooleanEnv(''), false);
  assert.equal(parseOptInBooleanEnv('0'), false);
  assert.equal(parseOptInBooleanEnv('false'), false);
  assert.equal(parseOptInBooleanEnv('yes'), false);
  assert.equal(parseOptInBooleanEnv('1'), true);
  assert.equal(parseOptInBooleanEnv('TRUE'), true);

  assert.equal(resolveOptInBoolean(false, '1'), false);
  assert.equal(resolveOptInBoolean(true, '0'), true);
  assert.equal(resolveOptInBoolean('true', '0'), false);

  assert.equal(resolveOpenCodePrefixCache({}), true);
  assert.equal(resolveOpenCodePrefixCache({ GEMINI_OPENCODE_PREFIX_CACHE: '0' }), false);
  assert.equal(resolveOpenCodePrefixCache({ GEMINI_OPENCODE_PREFIX_CACHE: 'false' }), false);
  assert.equal(resolveOpenCodePrefixCache({ GEMINI_OPENCODE_PREFIX_CACHE: '1' }), true);
  assert.equal(resolveOpenCodePrefixCache({ GEMINI_PI_PREFIX_CACHE: '0' }), true);

  assert.equal(resolvePiPrefixCache({}), true);
  assert.equal(resolvePiPrefixCache({ GEMINI_PI_PREFIX_CACHE: '0' }), false);
  assert.equal(resolvePiPrefixCache({ GEMINI_PI_PREFIX_CACHE: 'false' }), false);
  assert.equal(resolvePiPrefixCache({ GEMINI_PI_PREFIX_CACHE: '1' }), true);
  assert.equal(resolvePiPrefixCache({ GEMINI_OPENCLAW_PREFIX_CACHE: '0' }), true);

  assert.equal(resolveOpenClawPrefixCache(null, {}), true);
  assert.equal(resolveOpenClawPrefixCache(null, { GEMINI_PI_PREFIX_CACHE: '0' }), true);
  assert.equal(resolveOpenClawPrefixCache(null, { GEMINI_OPENCLAW_PREFIX_CACHE: '0' }), false);
  assert.equal(resolveOpenClawPrefixCache(null, { GEMINI_OPENCLAW_PREFIX_CACHE: '1' }), true);
  assert.equal(resolveOpenClawPrefixCache({ prefixCache: false }, { GEMINI_OPENCLAW_PREFIX_CACHE: '1' }), false);
  assert.equal(resolveOpenClawPrefixCache({ prefixCache: true }, { GEMINI_OPENCLAW_PREFIX_CACHE: '0' }), true);
  assert.equal(PLUGIN_CONFIG_SCHEMA.properties.prefixCache.type, 'boolean');
  assert.equal(PLUGIN_CONFIG_SCHEMA.properties.prefixCache.default, true);
  assert.equal(PLUGIN_CONFIG_SCHEMA.additionalProperties, false);
});

test('OpenClaw: pluginConfig enables prefix cache without Pi env leak, survives recreated streamFn, resolves 1 snapshot per dispatch (no TOCTOU), and re-resolves assertCurrent on fallback', async () => {
  const seen = [];
  let resolveCount = 0;
  let activeToken = 'oclaw-token-A';
  let failAssertOnNext = false;
  let turnMode = 'normal';

  // 1. Verify GEMINI_OPENCLAW_PREFIX_CACHE=0 disables OpenClaw cache even when GEMINI_PI_PREFIX_CACHE=1 is set (no Pi env leak)
  const noLeakProvider = registerOpenClawProvider({
    env: { GEMINI_OPENCLAW_PREFIX_CACHE: '0', GEMINI_PI_PREFIX_CACHE: '1' },
    openTurn: (_tok, opts) => {
      seen.push(opts);
      return okTurn('No leak', { convId: 'c_noleak', token: 't1' });
    },
  });
  const noLeakFn = noLeakProvider.createStreamFn({
    provider: 'gemini-app',
    modelId: 'gemini-neon',
    requestAuth: { version: 1, resolve: async () => ({ apiKey: 'tok-nl', assertCurrent: () => {} }) },
  });
  await drainStream(noLeakFn(
    OPENCLAW_TEST_MODEL,
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'Hi' }] },
    {},
  ));
  await drainStream(noLeakFn(
    OPENCLAW_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'No leak' }] },
        { role: 'user', content: 'Hi 2' },
      ],
    },
    {},
  ));
  assert.equal(seen[1].continuation, undefined, 'GEMINI_PI_PREFIX_CACHE must not activate OpenClaw cache');

  // 2. Opt-in via pluginConfig: { prefixCache: true }
  seen.length = 0;
  const sharedCache = new ContinuationCache();
  const provider = registerOpenClawProvider({
    env: {},
    continuationCache: sharedCache,
    pluginConfig: { prefixCache: true },
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const currentMode = turnMode;
      return makeTurn(async function* () {
        if (currentMode === 'stale_fallback' && opts.continuation) {
          yield { type: 'frame', bytes: responseFrame('wrong', { convId: 'c_wrong_oclaw' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        const cid = opts.continuation ? 'c_oclaw_1' : `c_oclaw_${seen.length}`;
        yield { type: 'frame', bytes: contFrame(cid, `tok_oclaw_${seen.length}`) };
        yield { type: 'frame', bytes: responseFrame(`OC #${seen.length}`, { convId: cid }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      });
    },
  });

  const makeRequestAuth = () => ({
    version: 1,
    resolve: async () => {
      resolveCount++;
      const shouldFail = failAssertOnNext;
      failAssertOnNext = false;
      const snapToken = activeToken;
      return {
        apiKey: snapToken,
        assertCurrent: () => {
          if (shouldFail) throw supersededAuthError();
        },
      };
    },
  });

  // Turn 1 (fresh streamFn #1) -> seed, resolve() called ONCE
  const fn1 = provider.createStreamFn({ provider: 'gemini-app', modelId: 'gemini-neon', requestAuth: makeRequestAuth() });
  await drainStream(fn1(
    OPENCLAW_TEST_MODEL,
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'OC Turn 1' }] },
    {},
  ));
  assert.equal(resolveCount, 1, 'must resolve exactly 1 credential snapshot per physical dispatch (no TOCTOU)');

  // Turn 2 (fresh streamFn #2 from same provider factory!) -> HIT!
  const fn2 = provider.createStreamFn({ provider: 'gemini-app', modelId: 'gemini-neon', requestAuth: makeRequestAuth() });
  const m2 = await drainStream(fn2(
    OPENCLAW_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'OC Turn 1' },
        { role: 'assistant', content: [{ type: 'text', text: 'OC #1' }] },
        { role: 'user', content: 'OC Turn 2' },
      ],
    },
    {},
  ));
  assert.equal(resolveCount, 2, 'Turn 2 must resolve exactly 1 snapshot');
  assert.ok(Buffer.isBuffer(seen[1].opts.continuation), 'cache must survive across recreated OpenClaw streamFn');
  assert.ok(m2.usage.cacheRead > 300);
  assert.equal(m2.usage.totalTokens, m2.usage.input + m2.usage.output + m2.usage.cacheRead);

  // Turn 3: different account token -> isolated miss (never reuses Account A's cursor)
  activeToken = 'oclaw-token-B';
  const fnB = provider.createStreamFn({ provider: 'gemini-app', modelId: 'gemini-neon', requestAuth: makeRequestAuth() });
  await drainStream(fnB(
    OPENCLAW_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'OC Turn 1' },
        { role: 'assistant', content: [{ type: 'text', text: 'OC #1' }] },
        { role: 'user', content: 'OC Turn 2' },
        { role: 'assistant', content: [{ type: 'text', text: 'OC #2' }] },
        { role: 'user', content: 'OC Turn 3 on B' },
      ],
    },
    {},
  ));
  assert.equal(seen.at(-1).tok, 'oclaw-token-B');
  assert.equal(seen.at(-1).opts.continuation, undefined, 'different credential must never reuse another account handle');

  // Turn 4 on Account A: stale handle fallback MUST re-resolve and honor assertCurrent() rejection!
  activeToken = 'oclaw-token-A';
  turnMode = 'stale_fallback';
  const fnFbReject = provider.createStreamFn({
    provider: 'gemini-app',
    modelId: 'gemini-neon',
    requestAuth: {
      version: 1,
      resolve: async () => {
        resolveCount++;
        const isSecondCall = resolveCount === 5;
        return {
          apiKey: 'oclaw-token-A',
          assertCurrent: () => {
            if (isSecondCall) throw supersededAuthError('Superseded before fallback');
          },
        };
      },
    },
  });
  const mFbReject = await drainStream(fnFbReject(
    OPENCLAW_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'OC Turn 1' },
        { role: 'assistant', content: [{ type: 'text', text: 'OC #1' }] },
        { role: 'user', content: 'OC Turn 2' },
        { role: 'assistant', content: [{ type: 'text', text: 'OC #2' }] },
        { role: 'user', content: 'OC Turn 4 fallback reject' },
      ],
    },
    {},
  ));
  assert.equal(mFbReject.stopReason, 'error', 'assertCurrent() rejection during fallback must fail closed without stale bearer');
  assert.equal(resolveCount, 5, 'fallback must re-resolve requestAuth v1 fresh');
});

test('P1-1 & P2-2 regressions (OpenClaw): fallback refuses valid Account B credential (no cross-account replay) and mid-generation supersession blocks late commit', async () => {
  const seen = [];
  const cache = new ContinuationCache();
  let mode = 'normal';
  let currentToken = 'oclaw-acct-A';
  let isCurrentFlag = true;

  const provider = registerOpenClawProvider({
    env: {},
    continuationCache: cache,
    pluginConfig: { prefixCache: true },
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const callMode = mode;
      return makeTurn(async function* () {
        if (callMode === 'switch_during_stale' && opts.continuation) {
          currentToken = 'oclaw-acct-B';
          yield { type: 'frame', bytes: responseFrame('wrong', { convId: 'c_stale_other' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        if (callMode === 'supersede_mid_gen') {
          isCurrentFlag = false;
        }
        const cid = opts.continuation ? 'c_oc_p1_1' : `c_oc_p1_${seen.length}`;
        yield { type: 'frame', bytes: contFrame(cid, `tok_${seen.length}`) };
        yield { type: 'frame', bytes: responseFrame(`Reply ${seen.length}`, { convId: cid }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      });
    },
  });

  const makeCtx = () => ({
    provider: 'gemini-app',
    modelId: 'gemini-neon',
    requestAuth: {
      version: 1,
      resolve: async () => {
        const tok = currentToken;
        return {
          apiKey: tok,
          assertCurrent: () => {
            if (!isCurrentFlag) throw supersededAuthError('Superseded');
          },
        };
      },
    },
  });

  // 1. Seed Account A
  await drainStream(provider.createStreamFn(makeCtx())(
    OPENCLAW_TEST_MODEL,
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'P1-1 Seed' }] },
    {},
  ));
  assert.equal(cache.snapshot({ enabled: true }).entries, 1);

  // 2. Account A delta -> stale handle -> fallback resolves valid Account B -> MUST refuse cross-account replay!
  mode = 'switch_during_stale';
  const beforeCalls = seen.length;
  const m2 = await drainStream(provider.createStreamFn(makeCtx())(
    OPENCLAW_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'P1-1 Seed' },
        { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
        { role: 'user', content: 'P1-1 Follow-up' },
      ],
    },
    {},
  ));
  assert.equal(m2.stopReason, 'error', 'fallback must fail closed when credential identity changes to Account B');
  assert.equal(seen.length - beforeCalls, 1, 'Account B must NEVER receive Account A full replay');
  assert.equal(seen.at(-1).tok, 'oclaw-acct-A');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);
  assert.equal(cache.snapshot({ enabled: true }).entries, 0);

  // 3. P2-2: credential becomes superseded mid-generation -> skips late commit cleanly!
  mode = 'supersede_mid_gen';
  currentToken = 'oclaw-acct-C';
  isCurrentFlag = true;
  const m3 = await drainStream(provider.createStreamFn(makeCtx())(
    OPENCLAW_TEST_MODEL,
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'P2-2 Mid-gen supersede' }] },
    {},
  ));
  assert.equal(m3.stopReason, 'stop');
  assert.equal(cache.snapshot({ enabled: true }).entries, 0, 'superseded credential must not late-commit seed');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);
});
