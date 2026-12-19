import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { ContinuationCache } from '../src/gateway/continuation-cache.mjs';
import { parseOptInBooleanEnv, resolveOptInBoolean } from '../src/gateway/continuation-turn.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import {
  createGeminiAppOpenCodePlugin,
} from '../extensions/opencode/index.js';
import {
  resolveOpenCodePrefixCache,
} from '../extensions/opencode/auth.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { createGeminiAppOpenCodeV2Plugin } from '../extensions/opencode/v2.js';
import {
  createGeminiStreamHandler,
  resolvePiPrefixCache,
} from '../extensions/pi/stream.js';
import { registerGeminiAppExtension } from '../extensions/pi/provider.js';
import {
  createGeminiAppOpenClawPlugin,
  buildGeminiAppOpenClawProvider,
  PLUGIN_CONFIG_SCHEMA,
} from '../extensions/openclaw/index.js';
import { resolveOpenClawPrefixCache } from '../extensions/openclaw/stream.js';

const contFrame = (convId, token = 'tok_opaque_1') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

const thoughtBlock = (thought) =>
  m(12, m(1, Buffer.from(thought, 'utf8')));

const responseFrame = (
  text,
  {
    convId = null,
    mode = 3,
    thinking = 2,
    attribution = 'Used 4 Neon High model',
    completed = true,
    thought = null,
  } = {},
) =>
  m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from('rc_resp_1')),
      ...(text !== null ? [m(2, m(1, Buffer.from(text, 'utf8')))] : []),
      ...(thought ? [thoughtBlock(thought)] : []),
    ])),
    ...(convId ? [m(2, Buffer.concat([m(1, Buffer.from(convId, 'utf8')), m(2, Buffer.from('req_1'))]))] : []),
    ...(completed ? [v(9, 1)] : []),
    ...(attribution ? [m(30, Buffer.from(attribution, 'utf8'))] : []),
    v(41, mode),
    v(42, thinking),
  ])));

const LONG_SYSTEM_BRIEF = 'System architectural guidelines: ' + 'Keep responses crisp and verified. '.repeat(60);

function gateControl() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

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

test('OpenCode V1: explicit opt-out never captures continuation; default/enabled seeds, hits with delta + full/cached usage, handles text-part arrays without collision, and bypasses Free/gemini-auto', async () => {
  const seenOff = [];
  const offFetch = createOpenCodeFetch({
    prefixCache: false,
    resolveAccessToken: async () => ({ accessToken: 'tok-off', subscriptionTier: 'pro', accountEpoch: 0 }),
    openTurn: (_tok, opts) => {
      seenOff.push(opts);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: contFrame('c_oc_off_1') };
          yield { type: 'frame', bytes: responseFrame('Off reply', { convId: 'c_oc_off_1' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const offRes = await offFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: 'Turn 1' },
      ],
    }),
  });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.headers.get('x-gemini-prefix-cache'), null);
  assert.equal(seenOff[0].temporaryChat, false);
  assert.equal(seenOff[0].continuation, undefined);

  // Opt-in via provider.options.prefixCache: true in V1 loader
  const seen = [];
  let turnIdx = 0;
  let currentTier = 'pro';
  const plugin = createGeminiAppOpenCodePlugin({
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: currentTier }),
    openTurn: (_tok, opts) => {
      turnIdx++;
      const n = turnIdx;
      seen.push(opts);
      return {
        cancel() {},
        events: (async function* () {
          const cid = opts.continuation ? 'c_oc_live_1' : `c_oc_live_${n}`;
          yield { type: 'frame', bytes: contFrame(cid, `tok_${n}`) };
          yield { type: 'frame', bytes: responseFrame(`Reply #${n}`, { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(
    async () => ({ type: 'oauth', refresh: 'r-oc-1', access: 'a-oc-1', expires: Date.now() + 3600_000 }),
    { options: { prefixCache: true } },
  );

  // Turn 1 with OpenAI text-part array -> seed
  const r1 = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: [{ type: 'text', text: 'Message A' }] },
      ],
    }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');
  const j1 = await r1.json();
  assert.equal(j1.choices[0].message.content, 'Reply #1');
  assert.equal(j1.usage.prompt_tokens_details, undefined);
  assert.equal(seen[0].temporaryChat, false);
  assert.equal(seen[0].continuation, undefined);

  // Turn 2 with different text-part array content 'Message B' (must NOT collide with 'Message A')
  const r2Miss = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: [{ type: 'text', text: 'Message B' }] },
        { role: 'assistant', content: 'Reply #1' },
        { role: 'user', content: [{ type: 'text', text: 'Follow-up on B' }] },
      ],
    }),
  });
  assert.equal(r2Miss.status, 200);
  assert.equal(r2Miss.headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(seen[1].continuation, undefined);

  // Turn 3 matching Turn 1's exact text-part array prefix (SSE with include_usage) -> HIT!
  const r3Hit = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: [{ type: 'text', text: 'Message A' }] },
        { role: 'assistant', content: 'Reply #1' },
        { role: 'user', content: [{ type: 'text', text: 'Delta question on A' }] },
      ],
    }),
  });
  assert.equal(r3Hit.status, 200);
  assert.equal(r3Hit.headers.get('x-gemini-prefix-cache'), 'hit');
  const sseText = await r3Hit.text();
  assert.match(sseText, /Reply #3/);
  assert.match(sseText, /data: \[DONE\]/);
  const usageLine = sseText.split('\n').find((l) => l.includes('"prompt_tokens_details"'));
  assert.ok(usageLine, 'SSE include_usage must report prompt_tokens_details.cached_tokens on delta hit');
  const usageChunk = JSON.parse(usageLine.replace(/^data:\s*/, ''));
  assert.ok(usageChunk.usage.prompt_tokens > 400, 'prompt_tokens must reflect full prompt, not delta');
  assert.ok(usageChunk.usage.prompt_tokens_details.cached_tokens > 300, 'cached_tokens must credit reused prefix');
  assert.equal(usageChunk.usage.total_tokens, usageChunk.usage.prompt_tokens + usageChunk.usage.completion_tokens);

  // Wire verification: delta payload is much shorter than full prompt and carries continuation on persisted (non-temporary) chat
  assert.equal(seen[2].temporaryChat, false);
  assert.ok(Buffer.isBuffer(seen[2].continuation), 'Turn 3 hit must send Robin continuation bytes');
  const wire0 = seen[0].messages[0].content;
  const wire2 = seen[2].messages[0].content;
  assert.ok(wire2.includes('Delta question on A'), 'delta prompt must include normalized text-part content');
  assert.ok(!wire2.includes('System architectural guidelines:'), 'delta prompt must not replay cached system prefix');
  assert.ok(wire2.length < wire0.length / 3);

  // Real Free-tier loader requesting gemini-neon -> routed to gemini-auto and bypasses cache safely
  const freeSeen = [];
  const freePlugin = createGeminiAppOpenCodePlugin({
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'free' }),
    openTurn: (_tok, opts) => {
      freeSeen.push(opts);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: contFrame('c_free_1', 'tok_free') };
          yield { type: 'frame', bytes: responseFrame('Free reply', { convId: 'c_free_1', mode: 1, attribution: null }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const freeHooks = await freePlugin({});
  const freeLoaded = await freeHooks.auth.loader(
    async () => ({ type: 'oauth', refresh: 'r-free-1', access: 'a-free-1', expires: Date.now() + 3600_000 }),
    { options: { prefixCache: true } },
  );
  const rFree = await freeLoaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [{ role: 'user', content: 'Free tier query' }],
    }),
  });
  assert.equal(rFree.status, 200);
  assert.equal(rFree.headers.get('x-gemini-prefix-cache'), 'bypass');
  assert.equal(freeSeen[0].smartModelSelection, true);
  assert.equal(freeSeen[0].continuation, undefined);
});

test('OpenCode: account switch evicts cursors, late commit after logout blocked, stale handle falls back once, thought output blocks replay, 412 never retries, and concurrent fork misses cleanly', async () => {
  let authState = { type: 'oauth', refresh: 'r-acct-A', access: 'a-acct-A', expires: Date.now() + 3600_000 };
  const seen = [];
  const inFlightGate = gateControl();
  let mode = 'normal';

  const plugin = createGeminiAppOpenCodePlugin({
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const callMode = mode;
      return {
        cancel() {},
        events: (async function* () {
          if (callMode === 'wait_for_logout') {
            await inFlightGate.promise;
            yield { type: 'frame', bytes: contFrame('c_late_A', 'tok_late') };
            yield { type: 'frame', bytes: responseFrame('Late A reply', { convId: 'c_late_A' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (callMode === 'stale_then_ok' && opts.continuation) {
            // Return mismatched convId -> CONTINUATION_STALE_HANDLE before any output
            yield { type: 'frame', bytes: responseFrame('Wrong conv', { convId: 'c_different_conv' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (callMode === 'precondition_412') {
            yield {
              type: 'end',
              httpStatus: 200,
              grpcStatus: 9,
              grpcMessage: 'Terms precondition required',
            };
            return;
          }
          if (callMode === 'thought_then_fail' && opts.continuation) {
            // Emit verified thought (matching convId) then fail transport -> must NOT replay!
            yield {
              type: 'frame',
              bytes: responseFrame(null, {
                convId: 'c_thought_1',
                thought: 'Thinking carefully...',
                completed: false,
              }),
            };
            throw Object.assign(new Error('transport dropped'), { code: 'NATIVE_TURN_FAILED' });
          }
          if (callMode === 'concurrent_hold' && opts.continuation) {
            await inFlightGate.promise;
          }
          const cid = callMode === 'thought_seed' ? 'c_thought_1' : (opts.continuation ? 'c_iso_1' : 'c_iso_1');
          yield { type: 'frame', bytes: contFrame(cid, 'tok_iso') };
          yield { type: 'frame', bytes: responseFrame('OK', { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(async () => authState, {
    options: { prefixCache: true, streamThoughts: true },
  });

  // 1. Seed on Account A
  const s1 = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: 'Hello A' },
      ],
    }),
  });
  assert.equal(s1.headers.get('x-gemini-prefix-cache'), 'seed');

  // 2. Switch to Account B -> Account A's handle MUST NOT be reused!
  authState = { type: 'oauth', refresh: 'r-acct-B', access: 'a-acct-B', expires: Date.now() + 3600_000 };
  const sB = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: 'Hello A' },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Follow-up on B' },
      ],
    }),
  });
  assert.equal(sB.status, 200);
  assert.equal(sB.headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(seen.at(-1).tok, 'a-acct-B');
  assert.equal(seen.at(-1).opts.continuation, undefined);

  // 3. Stale handle on Account B's seeded prefix -> falls back once to Full Replay with cached_tokens cleared
  mode = 'stale_then_ok';
  const beforeFallbackCalls = seen.length;
  const sFb = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: 'Hello A' },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Follow-up on B' },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Trigger stale handle' },
      ],
    }),
  });
  assert.equal(sFb.status, 200);
  assert.equal(sFb.headers.get('x-gemini-prefix-cache'), 'fallback');
  const jFb = await sFb.json();
  assert.equal(jFb.usage.prompt_tokens_details, undefined, 'fallback must clear cached_tokens');
  assert.equal(seen.length - beforeFallbackCalls, 2, 'must attempt delta once then full replay once');
  assert.ok(Buffer.isBuffer(seen[beforeFallbackCalls].opts.continuation));
  assert.equal(seen[beforeFallbackCalls + 1].opts.continuation, undefined);

  // 4. NATIVE_PRECONDITION_REQUIRED on delta attempt -> MUST return 412 + x-should-retry:false with ZERO fallback retry
  mode = 'precondition_412';
  const before412Calls = seen.length;
  const s412 = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: 'Hello A' },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Follow-up on B' },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Trigger stale handle' },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Trigger 412' },
      ],
    }),
  });
  assert.equal(s412.status, 412);
  assert.equal(s412.headers.get('x-should-retry'), 'false');
  assert.equal(seen.length - before412Calls, 1, 'NATIVE_PRECONDITION_REQUIRED must never silently retry');

  // 5. Thought-only output blocks replay even when error is NATIVE_TURN_FAILED
  mode = 'thought_seed';
  await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [{ role: 'user', content: 'Thought seed' }],
    }),
  });
  mode = 'thought_then_fail';
  const beforeThoughtFail = seen.length;
  const sThoughtFail = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      messages: [
        { role: 'user', content: 'Thought seed' },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Emit thought then fail' },
      ],
    }),
  });
  assert.equal(sThoughtFail.status, 200);
  const thoughtSse = await sThoughtFail.text();
  assert.match(thoughtSse, /Thinking carefully\.\.\./);
  assert.match(thoughtSse, /NATIVE_TURN_FAILED/);
  assert.equal(seen.length - beforeThoughtFail, 1, 'must NOT replay after thought delta committed stream');

  // 6. Late commit after logout is ignored (cache stays clean)
  mode = 'wait_for_logout';
  const cache = new ContinuationCache();
  let epoch = 0;
  const directFetch = createOpenCodeFetch({
    prefixCache: true,
    continuationCache: cache,
    getAccountEpoch: () => epoch,
    resolveAccessToken: async () => ({ accessToken: 'tok-late', subscriptionTier: 'pro', accountEpoch: epoch }),
    openTurn: (_tok, opts) => ({
      cancel() {},
      events: (async function* () {
        await inFlightGate.promise;
        yield { type: 'frame', bytes: contFrame('c_late_guard', 'tok_lg') };
        yield { type: 'frame', bytes: responseFrame('Done late', { convId: 'c_late_guard' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  const pLate = directFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Late seed' }] }),
  });
  await new Promise((r) => setTimeout(r, 15));
  // Simulate logout/account switch while request is in-flight
  epoch++;
  cache.evictByOwner('oc:0');
  inFlightGate.release();
  const lateRes = await pLate;
  assert.equal(lateRes.status, 200);
  assert.equal(cache.snapshot({ enabled: true }).entries, 0, 'late commit after logout/epoch change must be dropped');

  // 7. Concurrent fork on same prefix: one hits, one misses & runs Full Replay without waiting
  const forkCache = new ContinuationCache();
  const forkGate = gateControl();
  const forkSeen = [];
  const forkFetch = createOpenCodeFetch({
    prefixCache: true,
    continuationCache: forkCache,
    resolveAccessToken: async () => ({ accessToken: 'tok-fork', subscriptionTier: 'pro', accountEpoch: 0 }),
    openTurn: (_tok, opts) => {
      forkSeen.push(opts);
      const isDelta = Boolean(opts.continuation);
      return {
        cancel() {},
        events: (async function* () {
          if (isDelta) await forkGate.promise;
          const cid = isDelta ? 'c_fork_1' : `c_fork_${forkSeen.length}`;
          yield { type: 'frame', bytes: contFrame(cid, `tok_f_${forkSeen.length}`) };
          yield { type: 'frame', bytes: responseFrame('Fork OK', { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  await forkFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Fork root' }] }),
  });
  const baseHist = [
    { role: 'user', content: 'Fork root' },
    { role: 'assistant', content: 'Fork OK' },
  ];
  const pFork1 = forkFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [...baseHist, { role: 'user', content: 'Branch 1' }] }),
  });
  await new Promise((r) => setTimeout(r, 15));
  const rFork2 = await forkFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [...baseHist, { role: 'user', content: 'Branch 2' }] }),
  });
  assert.equal(rFork2.headers.get('x-gemini-prefix-cache'), 'miss', 'concurrent fork must miss immediately without blocking');
  forkGate.release();
  const rFork1 = await pFork1;
  assert.equal(rFork1.headers.get('x-gemini-prefix-cache'), 'hit');
});

test('OpenCode V2: GEMINI_OPENCODE_PREFIX_CACHE=1 hits across loopback bridge and clears cache on dispose', async () => {
  const seen = [];
  let endpointUrl = null;
  let bridgeHeaders = null;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    env: { GEMINI_OPENCODE_PREFIX_CACHE: '1' },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok, opts) => {
      seen.push(opts);
      const cid = opts.continuation ? 'c_v2_1' : `c_v2_${seen.length}`;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: contFrame(cid, `tok_v2_${seen.length}`) };
          yield { type: 'frame', bytes: responseFrame(`V2 #${seen.length}`, { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const conn = {
    type: 'oauth',
    refresh: 'r-v2-1',
    access: 'a-v2-1',
    expires: Date.now() + 3600_000,
    metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
  };
  let providerInfo = null;
  const cleanup = await plugin.setup({
    integration: {
      transform: async (fn) => {
        fn({
          update: () => {},
          remove: () => {},
          method: { list: () => [], update: () => {}, remove: () => {} },
        });
        return { dispose: async () => {} };
      },
      reload: async () => {},
      connection: {
        active: async () => ({ type: 'credential', id: 'cred-v2-1' }),
        resolve: async () => structuredClone(conn),
      },
    },
    provider: {
      transform: async (fn) => {
        fn({
          add: (entry) => {
            providerInfo = structuredClone(entry.info);
          },
        });
        return { dispose: async () => {} };
      },
      reload: async () => {},
    },
    model: {
      transform: async () => ({ dispose: async () => {} }),
      reload: async () => {},
    },
    event: {
      subscribe: ({ signal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            await new Promise((r) => setTimeout(r, 10));
          }
        },
      }),
    },
  });
  try {
    endpointUrl = providerInfo.settings.baseURL;
    bridgeHeaders = providerInfo.headers;
    const r1 = await fetch(`${endpointUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bridgeHeaders },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [
          { role: 'system', content: LONG_SYSTEM_BRIEF },
          { role: 'user', content: 'V2 Turn 1' },
        ],
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');

    const r2 = await fetch(`${endpointUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bridgeHeaders },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [
          { role: 'system', content: LONG_SYSTEM_BRIEF },
          { role: 'user', content: 'V2 Turn 1' },
          { role: 'assistant', content: 'V2 #1' },
          { role: 'user', content: 'V2 Turn 2' },
        ],
      }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-gemini-prefix-cache'), 'hit');
    assert.equal(r2.headers.get('x-gemini-prefix-cache-reason'), null);
    assert.ok(Buffer.isBuffer(seen[1].continuation));

    // V2 bridge transparently forwards x-gemini-prefix-cache-reason on bypass.
    const rBypass = await fetch(`${endpointUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bridgeHeaders },
      body: JSON.stringify({
        model: 'gemini-auto',
        stream: false,
        messages: [{ role: 'user', content: 'V2 bypass model' }],
      }),
    });
    assert.equal(rBypass.status, 200);
    assert.equal(rBypass.headers.get('x-gemini-prefix-cache'), 'bypass');
    assert.equal(rBypass.headers.get('x-gemini-prefix-cache-reason'), 'unsupported_model');
  } finally {
    await cleanup?.();
  }
});

test('Pi: opt-in prefix cache hits across encoded tool calls, onPayload replacement, OAuth refresh lineage, accurate compaction usage, pre-output fallback, thought commit boundary, and cacheRetention:none opt-out', async () => {
  const seen = [];
  let mode = 'tool_call';
  let refreshCalls = 0;
  let lastPiConvId = 'c_pi_1';

  let registered = null;
  registerGeminiAppExtension(
    {
      registerProvider: (_id, cfg) => { registered = cfg; },
      registerCommand: () => {},
    },
    {
      env: { GEMINI_PI_PREFIX_CACHE: '1', GEMINI_PI_STREAM_THOUGHTS: '1' },
      auth: {
        name: 'Mock Pi OAuth',
        login: async () => ({ type: 'oauth', refresh: 'r-pi-1', access: 'a-pi-1', expires: Date.now() + 3600_000 }),
        refresh: async (cred) => {
          refreshCalls++;
          return {
            ...cred,
            refresh: 'r-pi-1-rotated',
            access: `a-pi-refreshed-${refreshCalls}`,
            expires: Date.now() + 3600_000,
          };
        },
        toAuth: async (cred) => ({ apiKey: cred.access }),
      },
      openTurn: (tok, opts) => {
        seen.push({ tok, opts });
        const callMode = mode;
        return {
          cancel() {},
          events: (async function* () {
            if (callMode === 'tool_call') {
              const wirePrompt = opts.messages?.[0]?.content || '';
              const encodedNameMatch = wirePrompt.match(/"name":"([^"]*read_file[^"]*)"/);
              const encodedName = encodedNameMatch ? encodedNameMatch[1] : 'mcp_server_read_file';
              const callBlock = [
                '```tool_call',
                JSON.stringify({ name: encodedName, arguments: { path: 'README.md' } }),
                '```',
              ].join('\n');
              yield { type: 'frame', bytes: contFrame('c_pi_1', 'tok_pi_1') };
              yield { type: 'frame', bytes: responseFrame(callBlock, { convId: 'c_pi_1' }) };
              yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
              return;
            }
            if (callMode === 'stale_buffered' && opts.continuation) {
              // Emit <2KB valid text with matching convId (populates textBuffer, started === false),
              // then fail pre-output -> must discard buffered draft and fall back cleanly!
              yield { type: 'frame', bytes: responseFrame('BUFFERED_DRAFT_MUST_BE_DISCARDED ', { convId: lastPiConvId, completed: false }) };
              throw Object.assign(new Error('pre-output drop after short buffer'), { code: 'NATIVE_TURN_FAILED' });
            }
            if (callMode === 'thought_then_fail' && opts.continuation) {
              yield {
                type: 'frame',
                bytes: responseFrame(null, { convId: lastPiConvId, thought: 'Pi thinking...', completed: false }),
              };
              throw Object.assign(new Error('stream dropped after thought'), { code: 'NATIVE_TURN_FAILED' });
            }
            const cid = opts.continuation ? lastPiConvId : `c_pi_${seen.length}`;
            if (!opts.continuation && tok !== 'unknown-direct-token') lastPiConvId = cid;
            yield { type: 'frame', bytes: contFrame(cid, `tok_pi_${seen.length}`) };
            yield { type: 'frame', bytes: responseFrame('Pi final answer.', { convId: cid }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    },
  );

  // Bind initial OAuth credential via getApiKey
  const cred1 = { type: 'oauth', refresh: 'r-pi-1', access: 'a-pi-1', expires: Date.now() + 3600_000 };
  const apiKey1 = registered.oauth.getApiKey(cred1);
  const model = { id: 'gemini-neon', provider: 'gemini-app', api: 'gemini-app-api' };
  const tools = [{
    name: 'mcp:server/read_file',
    description: 'Read file via MCP',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }];

  // Turn 1: tool call + mutating onPayload replacement -> hashes & sends mutated payload
  const s1 = registered.streamSimple(
    model,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [{ role: 'user', content: 'Inspect README.md' }],
    },
    {
      apiKey: apiKey1,
      sessionId: 'sess-pi-1',
      onPayload: (payload) => ({
        ...payload,
        messages: payload.messages.map((msg) =>
          msg.role === 'user' ? { ...msg, content: `${msg.content} [onPayload-mutated]` } : msg,
        ),
      }),
    },
  );
  for await (const _ of s1) {}
  const m1 = await s1.result();
  assert.equal(m1.stopReason, 'toolUse');
  assert.equal(m1.content[0].name, 'mcp:server/read_file');
  assert.equal(m1.usage.cacheRead, 0);
  assert.equal(seen[0].opts.continuation, undefined);
  assert.ok(seen[0].opts.messages[0].content.includes('[onPayload-mutated]'));

  // Refresh OAuth credential (even with rotated refresh token!) -> lineage preserved!
  const cred2 = await registered.oauth.refreshToken(cred1);
  const apiKey2 = registered.oauth.getApiKey(cred2);
  assert.equal(apiKey2, 'a-pi-refreshed-1');

  // Turn 2: replay matching mutated user turn + assistant toolCall + toolResult with refreshed token -> HIT!
  mode = 'answer';
  const s2 = registered.streamSimple(
    model,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        { role: 'user', content: 'Inspect README.md [onPayload-mutated]' },
        {
          role: 'assistant',
          content: [{
            type: 'toolCall',
            id: m1.content[0].id,
            name: 'mcp:server/read_file',
            arguments: { path: 'README.md' },
          }],
        },
        {
          role: 'toolResult',
          toolCallId: m1.content[0].id,
          toolName: 'mcp:server/read_file',
          content: [{ type: 'text', text: '# README content' }],
        },
      ],
    },
    {
      apiKey: apiKey2,
      sessionId: 'sess-pi-1',
    },
  );
  for await (const _ of s2) {}
  const m2 = await s2.result();
  assert.equal(m2.stopReason, 'stop');
  assert.equal(seen[1].tok, 'a-pi-refreshed-1');
  assert.ok(Buffer.isBuffer(seen[1].opts.continuation), 'refreshed Pi OAuth lineage must hit cached continuation');
  assert.ok(m2.usage.cacheRead > 300, 'Pi usage.cacheRead must credit cached prefix');
  assert.ok(m2.usage.input > 0 && m2.usage.input < m2.usage.cacheRead, 'Pi usage.input must be uncached delta only');
  assert.equal(m2.usage.cacheWrite, 0);
  assert.equal(m2.usage.totalTokens, m2.usage.input + m2.usage.output + m2.usage.cacheRead);

  // Unknown direct apiKey (different account) must NOT hit!
  const sUnknown = registered.streamSimple(
    model,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        { role: 'user', content: 'Inspect README.md' },
        {
          role: 'assistant',
          content: [{
            type: 'toolCall',
            id: m1.content[0].id,
            name: 'mcp:server/read_file',
            arguments: { path: 'README.md' },
          }],
        },
        {
          role: 'toolResult',
          toolCallId: m1.content[0].id,
          toolName: 'mcp:server/read_file',
          content: [{ type: 'text', text: '# README content' }],
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Different account follow-up' },
      ],
    },
    { apiKey: 'unknown-direct-token', sessionId: 'sess-pi-1' },
  );
  for await (const _ of sUnknown) {}
  assert.equal(seen.at(-1).opts.continuation, undefined, 'unknown direct token must miss safely');

  // Turn 3 with cacheRetention: 'none' -> per-request opt-out
  const sOptOut = registered.streamSimple(
    model,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        { role: 'user', content: 'Inspect README.md' },
        {
          role: 'assistant',
          content: [{
            type: 'toolCall',
            id: m1.content[0].id,
            name: 'mcp:server/read_file',
            arguments: { path: 'README.md' },
          }],
        },
        {
          role: 'toolResult',
          toolCallId: m1.content[0].id,
          toolName: 'mcp:server/read_file',
          content: [{ type: 'text', text: '# README content' }],
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Opt out turn' },
      ],
    },
    { apiKey: apiKey2, sessionId: 'sess-pi-1', cacheRetention: 'none' },
  );
  for await (const _ of sOptOut) {}
  assert.equal(seen.at(-1).opts.continuation, undefined, 'cacheRetention:none must bypass prefix cache');

  // Turn 3b: stale handle while buffered (<2KB) -> discards draft and falls back once to Full Replay with cacheRead === 0
  mode = 'stale_buffered';
  const beforeFb = seen.length;
  const sFb = registered.streamSimple(
    model,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        { role: 'user', content: 'Inspect README.md [onPayload-mutated]' },
        {
          role: 'assistant',
          content: [{
            type: 'toolCall',
            id: m1.content[0].id,
            name: 'mcp:server/read_file',
            arguments: { path: 'README.md' },
          }],
        },
        {
          role: 'toolResult',
          toolCallId: m1.content[0].id,
          toolName: 'mcp:server/read_file',
          content: [{ type: 'text', text: '# README content' }],
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Trigger stale buffered' },
      ],
    },
    { apiKey: apiKey2, sessionId: 'sess-pi-1' },
  );
  for await (const _ of sFb) {}
  const mFb = await sFb.result();
  assert.equal(mFb.stopReason, 'stop');
  assert.equal(mFb.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), 'Pi final answer.');
  assert.equal(mFb.usage.cacheRead, 0, 'fallback must reset cacheRead to 0');
  assert.equal(seen.length - beforeFb, 2);
  assert.ok(Buffer.isBuffer(seen[beforeFb].opts.continuation));
  assert.equal(seen[beforeFb + 1].opts.continuation, undefined);

  // Turn 4: thought emitted -> started === true -> NO replay on error!
  mode = 'thought_then_fail';
  const beforeThought = seen.length;
  const sTf = registered.streamSimple(
    model,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        { role: 'user', content: 'Inspect README.md [onPayload-mutated]' },
        {
          role: 'assistant',
          content: [{
            type: 'toolCall',
            id: m1.content[0].id,
            name: 'mcp:server/read_file',
            arguments: { path: 'README.md' },
          }],
        },
        {
          role: 'toolResult',
          toolCallId: m1.content[0].id,
          toolName: 'mcp:server/read_file',
          content: [{ type: 'text', text: '# README content' }],
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Trigger stale buffered' },
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Emit thought then drop' },
      ],
    },
    { apiKey: apiKey2, sessionId: 'sess-pi-1' },
  );
  for await (const _ of sTf) {}
  const mTf = await sTf.result();
  assert.equal(mTf.stopReason, 'error');
  assert.equal(seen.length - beforeThought, 1, 'must NOT replay after Pi thinking block started output');
});

test('OpenClaw: pluginConfig enables prefix cache without Pi env leak, survives recreated streamFn, resolves 1 snapshot per dispatch (no TOCTOU), and re-resolves assertCurrent on fallback', async () => {
  const seen = [];
  let resolveCount = 0;
  let activeToken = 'oclaw-token-A';
  let failAssertOnNext = false;
  let turnMode = 'normal';

  // 1. Verify GEMINI_OPENCLAW_PREFIX_CACHE=0 disables OpenClaw cache even when GEMINI_PI_PREFIX_CACHE=1 is set (no Pi env leak)
  const providersNoLeak = [];
  createGeminiAppOpenClawPlugin({
    env: { GEMINI_OPENCLAW_PREFIX_CACHE: '0', GEMINI_PI_PREFIX_CACHE: '1' },
    openTurn: (_tok, opts) => {
      seen.push(opts);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: contFrame('c_noleak', 't1') };
          yield { type: 'frame', bytes: responseFrame('No leak', { convId: 'c_noleak' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  }).register({
    registerProvider: (p) => providersNoLeak.push(p),
    registerCommand: () => {},
  });
  const noLeakFn = providersNoLeak[0].createStreamFn({
    provider: 'gemini-app',
    modelId: 'gemini-neon',
    requestAuth: { version: 1, resolve: async () => ({ apiKey: 'tok-nl', assertCurrent: () => {} }) },
  });
  const nl1 = noLeakFn(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'Hi' }] },
    {},
  );
  for await (const _ of nl1) {}
  const nl2 = noLeakFn(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'No leak' }] },
        { role: 'user', content: 'Hi 2' },
      ],
    },
    {},
  );
  for await (const _ of nl2) {}
  assert.equal(seen[1].continuation, undefined, 'GEMINI_PI_PREFIX_CACHE must not activate OpenClaw cache');

  // 2. Opt-in via pluginConfig: { prefixCache: true }
  seen.length = 0;
  const providers = [];
  const sharedCache = new ContinuationCache();
  createGeminiAppOpenClawPlugin({
    env: {},
    continuationCache: sharedCache,
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const currentMode = turnMode;
      return {
        cancel() {},
        events: (async function* () {
          if (currentMode === 'stale_fallback' && opts.continuation) {
            yield { type: 'frame', bytes: responseFrame('wrong', { convId: 'c_wrong_oclaw' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          const cid = opts.continuation ? 'c_oclaw_1' : `c_oclaw_${seen.length}`;
          yield { type: 'frame', bytes: contFrame(cid, `tok_oclaw_${seen.length}`) };
          yield { type: 'frame', bytes: responseFrame(`OC #${seen.length}`, { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  }).register({
    pluginConfig: { prefixCache: true },
    registerProvider: (p) => providers.push(p),
    registerCommand: () => {},
  });
  const provider = providers[0];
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
          if (shouldFail) {
            throw Object.assign(new Error('Credential superseded'), { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 });
          }
        },
      };
    },
  });

  // Turn 1 (fresh streamFn #1) -> seed, resolve() called ONCE
  const fn1 = provider.createStreamFn({ provider: 'gemini-app', modelId: 'gemini-neon', requestAuth: makeRequestAuth() });
  const s1 = fn1(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'OC Turn 1' }] },
    {},
  );
  for await (const _ of s1) {}
  assert.equal(resolveCount, 1, 'must resolve exactly 1 credential snapshot per physical dispatch (no TOCTOU)');

  // Turn 2 (fresh streamFn #2 from same provider factory!) -> HIT!
  const fn2 = provider.createStreamFn({ provider: 'gemini-app', modelId: 'gemini-neon', requestAuth: makeRequestAuth() });
  const s2 = fn2(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'OC Turn 1' },
        { role: 'assistant', content: [{ type: 'text', text: 'OC #1' }] },
        { role: 'user', content: 'OC Turn 2' },
      ],
    },
    {},
  );
  for await (const _ of s2) {}
  const m2 = await s2.result();
  assert.equal(resolveCount, 2, 'Turn 2 must resolve exactly 1 snapshot');
  assert.ok(Buffer.isBuffer(seen[1].opts.continuation), 'cache must survive across recreated OpenClaw streamFn');
  assert.ok(m2.usage.cacheRead > 300);
  assert.equal(m2.usage.totalTokens, m2.usage.input + m2.usage.output + m2.usage.cacheRead);

  // Turn 3: different account token -> isolated miss (never reuses Account A's cursor)
  activeToken = 'oclaw-token-B';
  const fnB = provider.createStreamFn({ provider: 'gemini-app', modelId: 'gemini-neon', requestAuth: makeRequestAuth() });
  const sB = fnB(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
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
  );
  for await (const _ of sB) {}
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
            if (isSecondCall) {
              throw Object.assign(new Error('Superseded before fallback'), { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 });
            }
          },
        };
      },
    },
  });
  const sFbReject = fnFbReject(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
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
  );
  for await (const _ of sFbReject) {}
  const mFbReject = await sFbReject.result();
  assert.equal(mFbReject.stopReason, 'error', 'assertCurrent() rejection during fallback must fail closed without stale bearer');
  assert.equal(resolveCount, 5, 'fallback must re-resolve requestAuth v1 fresh');
});

test('P1-1 & P2-2 regressions (OpenClaw): fallback refuses valid Account B credential (no cross-account replay) and mid-generation supersession blocks late commit', async () => {
  const seen = [];
  const cache = new ContinuationCache();
  let mode = 'normal';
  let currentToken = 'oclaw-acct-A';
  let isCurrentFlag = true;

  const providers = [];
  createGeminiAppOpenClawPlugin({
    env: {},
    continuationCache: cache,
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const callMode = mode;
      return {
        cancel() {},
        events: (async function* () {
          if (callMode === 'switch_during_stale' && opts.continuation) {
            // Simulate Account B becoming active BEFORE stale handle rejection triggers fallback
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
        })(),
      };
    },
  }).register({
    pluginConfig: { prefixCache: true },
    registerProvider: (p) => providers.push(p),
    registerCommand: () => {},
  });

  const provider = providers[0];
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
            if (!isCurrentFlag) {
              throw Object.assign(new Error('Superseded'), { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 });
            }
          },
        };
      },
    },
  });

  // 1. Seed Account A
  const s1 = provider.createStreamFn(makeCtx())(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'P1-1 Seed' }] },
    {},
  );
  for await (const _ of s1) {}
  assert.equal(cache.snapshot({ enabled: true }).entries, 1);

  // 2. Account A delta -> stale handle -> fallback resolves valid Account B -> MUST refuse cross-account replay!
  mode = 'switch_during_stale';
  const beforeCalls = seen.length;
  const s2 = provider.createStreamFn(makeCtx())(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      messages: [
        { role: 'user', content: 'P1-1 Seed' },
        { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
        { role: 'user', content: 'P1-1 Follow-up' },
      ],
    },
    {},
  );
  for await (const _ of s2) {}
  const m2 = await s2.result();
  assert.equal(m2.stopReason, 'error', 'fallback must fail closed when credential identity changes to Account B');
  assert.equal(seen.length - beforeCalls, 1, 'Account B must NEVER receive Account A full replay');
  assert.equal(seen.at(-1).tok, 'oclaw-acct-A');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);
  assert.equal(cache.snapshot({ enabled: true }).entries, 0);

  // 3. P2-2: credential becomes superseded mid-generation -> skips late commit cleanly!
  mode = 'supersede_mid_gen';
  currentToken = 'oclaw-acct-C';
  isCurrentFlag = true;
  const s3 = provider.createStreamFn(makeCtx())(
    { id: 'gemini-neon', provider: 'gemini-app', api: 'openai-completions' },
    { systemPrompt: LONG_SYSTEM_BRIEF, messages: [{ role: 'user', content: 'P2-2 Mid-gen supersede' }] },
    {},
  );
  for await (const _ of s3) {}
  const m3 = await s3.result();
  assert.equal(m3.stopReason, 'stop');
  assert.equal(cache.snapshot({ enabled: true }).entries, 0, 'superseded credential must not late-commit seed');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);
});

test('P1-2 & P2-5 regressions (OpenCode): fallback blocks logout/account-switch without re-dispatch, allows same-account token refresh, and SSE cancel releases lease', async () => {
  let authState = { type: 'oauth', refresh: 'r-p12-A', access: 'a-p12-A1', expires: Date.now() + 3600_000 };
  const seen = [];
  let mode = 'normal';

  const plugin = createGeminiAppOpenCodePlugin({
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const callMode = mode;
      return {
        cancel() {},
        events: (async function* () {
          if (callMode === 'logout_before_stale' && opts.continuation) {
            authState = null;
            yield { type: 'frame', bytes: responseFrame('wrong', { convId: 'c_wrong_1' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (callMode === 'switch_before_stale' && opts.continuation) {
            authState = { type: 'oauth', refresh: 'r-p12-B', access: 'a-p12-B1', expires: Date.now() + 3600_000 };
            yield { type: 'frame', bytes: responseFrame('wrong', { convId: 'c_wrong_2' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (callMode === 'refresh_before_stale' && opts.continuation) {
            // Same refresh identity, newer access token!
            authState = { type: 'oauth', refresh: 'r-p12-B', access: 'a-p12-B2-refreshed', expires: Date.now() + 7200_000 };
            yield { type: 'frame', bytes: responseFrame('wrong', { convId: 'c_wrong_3' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          const cid = opts.continuation ? 'c_p12_keep' : `c_p12_${seen.length}`;
          yield { type: 'frame', bytes: contFrame(cid, `tok_${seen.length}`) };
          yield { type: 'frame', bytes: responseFrame(`OK ${seen.length}`, { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(async () => authState, { options: { prefixCache: true } });

  // 1. Seed Account A -> delta in-flight -> logout -> stale -> MUST NOT issue second dispatch!
  await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Seed A' }] }),
  });
  mode = 'logout_before_stale';
  const callsBeforeLogout = seen.length;
  const rLogout = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'user', content: 'Seed A' },
        { role: 'assistant', content: 'OK 1' },
        { role: 'user', content: 'Delta during logout' },
      ],
    }),
  });
  assert.equal(rLogout.status, 401);
  assert.equal((await rLogout.json()).error.code, 'OAUTH_LOGGED_OUT');
  assert.equal(seen.length - callsBeforeLogout, 1, 'logout before fallback must stop replay with zero extra dispatch');

  // 2. Sign back in as A2 -> seed -> switch to B during delta -> stale -> MUST NOT issue second dispatch!
  authState = { type: 'oauth', refresh: 'r-p12-A2', access: 'a-p12-A2', expires: Date.now() + 3600_000 };
  mode = 'normal';
  const rSeed2 = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Seed A2' }] }),
  });
  const seed2Reply = (await rSeed2.json()).choices[0].message.content;
  mode = 'switch_before_stale';
  const callsBeforeSwitch = seen.length;
  const rSwitch = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'user', content: 'Seed A2' },
        { role: 'assistant', content: seed2Reply },
        { role: 'user', content: 'Delta during switch' },
      ],
    }),
  });
  assert.equal(rSwitch.status, 401);
  assert.equal((await rSwitch.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(seen.length - callsBeforeSwitch, 1, 'account switch before fallback must stop replay with zero extra dispatch');

  // 3. Seed Account B -> same-account token refresh during delta -> stale -> MUST allow fallback using fresh token!
  mode = 'normal';
  const rSeedB = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Seed B' }] }),
  });
  const seedBReply = (await rSeedB.json()).choices[0].message.content;
  mode = 'refresh_before_stale';
  const callsBeforeRefresh = seen.length;
  const rRefreshFb = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [
        { role: 'user', content: 'Seed B' },
        { role: 'assistant', content: seedBReply },
        { role: 'user', content: 'Delta during refresh' },
      ],
    }),
  });
  assert.equal(rRefreshFb.status, 200);
  assert.equal(rRefreshFb.headers.get('x-gemini-prefix-cache'), 'fallback');
  assert.equal(seen.length - callsBeforeRefresh, 2);
  assert.equal(seen[callsBeforeRefresh].tok, 'a-p12-B1');
  assert.equal(seen[callsBeforeRefresh + 1].tok, 'a-p12-B2-refreshed', 'fallback must use refreshed same-account token');

  // 4. SSE consumer cancel releases lease cleanly without committing next cursor
  const cancelCache = new ContinuationCache();
  const holdTail = gateControl();
  const sseFetch = createOpenCodeFetch({
    prefixCache: true,
    continuationCache: cancelCache,
    resolveAccessToken: async () => ({ accessToken: 'tok-sse-cancel', subscriptionTier: 'pro', accountEpoch: 0 }),
    openTurn: (_tok, opts) => ({
      cancel() {},
      events: (async function* () {
        const cid = opts.continuation ? 'c_sse_cancel_1' : 'c_sse_cancel_1';
        yield { type: 'frame', bytes: contFrame(cid, 't_sc_1') };
        yield { type: 'frame', bytes: responseFrame('First chunk ', { convId: cid, completed: false }) };
        if (opts.continuation) {
          await holdTail.promise;
        }
        yield { type: 'frame', bytes: responseFrame('First chunk done.', { convId: cid, completed: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });
  await sseFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Cancel seed' }] }),
  });
  const sseRes = await sseFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      messages: [
        { role: 'user', content: 'Cancel seed' },
        { role: 'assistant', content: 'First chunk done.' },
        { role: 'user', content: 'Cancel mid-stream' },
      ],
    }),
  });
  const reader = sseRes.body.getReader();
  await reader.read();
  await reader.cancel(new Error('consumer gone'));
  holdTail.release();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cancelCache.snapshot({ enabled: true }).leased, 0, 'SSE cancel must release/invalidate lease');
  assert.equal(cancelCache.snapshot({ enabled: true }).entries, 0, 'cancelled delta turn must not commit next cursor');
});

test('P2-4 regression (Pi): local onProviderStreamEvent and onResponse callback failures never trigger continuation fallback replay', async () => {
  const cache = new ContinuationCache();
  let dispatches = 0;
  let lastCbConvId = 'c_cb_1';
  const handler = createGeminiStreamHandler({
    prefixCache: true,
    streamThoughts: true,
    continuationCache: cache,
    openTurn: (_tok, opts) => {
      dispatches++;
      const cid = opts.continuation ? lastCbConvId : `c_cb_${dispatches}`;
      if (!opts.continuation) lastCbConvId = cid;
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: contFrame(cid, `tok_${dispatches}`) };
          yield { type: 'frame', bytes: responseFrame('OK', { convId: cid, thought: 'Thought before callback' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const model = { id: 'gemini-neon', provider: 'gemini-app', api: 'gemini-app-api' };

  // Seed Turn 1
  const s1 = handler.streamSimple(model, { messages: [{ role: 'user', content: 'CB seed' }] }, { apiKey: 'tok-cb' });
  for await (const _ of s1) {}
  assert.equal(cache.snapshot({ enabled: true }).entries, 1);

  // Case A: onProviderStreamEvent throws during cache hit -> 1 dispatch only, zero replay, lease cleared
  const beforeA = dispatches;
  const sA = handler.streamSimple(
    model,
    {
      messages: [
        { role: 'user', content: 'CB seed' },
        { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
        { role: 'user', content: 'Trigger event callback error' },
      ],
    },
    {
      apiKey: 'tok-cb',
      onProviderStreamEvent: () => {
        throw new Error('local host event hook boom');
      },
    },
  );
  for await (const _ of sA) {}
  assert.equal((await sA.result()).stopReason, 'error');
  assert.equal(dispatches - beforeA, 1, 'onProviderStreamEvent failure must NOT trigger continuation fallback replay');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);

  // Re-seed and test Case B: onResponse throws on first thinking block during cache hit -> 1 dispatch only
  const sSeed2 = handler.streamSimple(model, { messages: [{ role: 'user', content: 'CB seed 2' }] }, { apiKey: 'tok-cb' });
  for await (const _ of sSeed2) {}
  const beforeB = dispatches;
  const sB = handler.streamSimple(
    model,
    {
      messages: [
        { role: 'user', content: 'CB seed 2' },
        { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
        { role: 'user', content: 'Trigger onResponse callback error' },
      ],
    },
    {
      apiKey: 'tok-cb',
      onResponse: () => {
        throw new Error('local host onResponse boom');
      },
    },
  );
  for await (const _ of sB) {}
  assert.equal((await sB.result()).stopReason, 'error');
  assert.equal(dispatches - beforeB, 1, 'onResponse failure on first thinking block must NOT trigger continuation fallback replay');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);
});

test('store:false does not bypass the shared prefix-cache planner for standalone plugins (OpenCode V1 seed -> hit)', async () => {
  let turnIdx = 0;
  const seen = [];
  const plugin = createGeminiAppOpenCodePlugin({
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok, opts) => {
      turnIdx++;
      const n = turnIdx;
      seen.push(opts);
      return {
        cancel() {},
        events: (async function* () {
          const cid = opts.continuation ? 'c_oc_nostore_1' : `c_oc_nostore_${n}`;
          yield { type: 'frame', bytes: contFrame(cid, `tok_${n}`) };
          yield { type: 'frame', bytes: responseFrame(`No-store reply #${n}`, { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(
    async () => ({ type: 'oauth', refresh: 'r-oc-ns', access: 'a-oc-ns', expires: Date.now() + 3600_000 }),
    { options: { prefixCache: true } },
  );

  const r1 = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      store: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: 'Store:false turn 1' },
      ],
    }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(seen[0].temporaryChat, false);

  const r2 = await loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      store: false,
      messages: [
        { role: 'system', content: LONG_SYSTEM_BRIEF },
        { role: 'user', content: 'Store:false turn 1' },
        { role: 'assistant', content: 'No-store reply #1' },
        { role: 'user', content: 'Store:false turn 2' },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(seen[1].temporaryChat, false);
  assert.ok(Buffer.isBuffer(seen[1].continuation), 'delta dispatch must carry the continuation handle');
  const j2 = await r2.json();
  assert.ok(j2.usage.prompt_tokens_details?.cached_tokens > 0);
});

test('OpenCode V1: host plugin options (2nd arg) enable/disable prefixCache while preserving provider.options precedence (#47)', async () => {
  const makeFactory = (env = {}) => {
    let idx = 0;
    const seen = [];
    const plugin = createGeminiAppOpenCodePlugin({
      env,
      fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_tok, opts) => {
        idx++;
        const n = idx;
        seen.push(opts);
        return {
          cancel() {},
          events: (async function* () {
            const cid = opts.continuation ? 'c_oc_hostopt_1' : `c_oc_hostopt_${n}`;
            yield { type: 'frame', bytes: contFrame(cid, `tok_${n}`) };
            const text = opts.messages?.[0]?.content?.includes('Return JSON')
              ? '{"ok":true}'
              : `HostOpt reply #${n}`;
            yield { type: 'frame', bytes: responseFrame(text, { convId: cid }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });
    return { plugin, seen };
  };
  const getAuth = async () => ({ type: 'oauth', refresh: 'r-oc-opt', access: 'a-oc-opt', expires: Date.now() + 3600_000 });
  const postChat = (loaded, messages) =>
    loaded.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages }),
    });

  // 1) plugin({}, { prefixCache: true }) enables seed -> hit without provider.options.prefixCache.
  const f1 = makeFactory({});
  const hooks1 = await f1.plugin({}, { prefixCache: true });
  const loaded1 = await hooks1.auth.loader(getAuth, {});
  const t1 = await postChat(loaded1, [{ role: 'system', content: LONG_SYSTEM_BRIEF }, { role: 'user', content: 'Host opt turn 1' }]);
  assert.equal(t1.status, 200);
  assert.equal(t1.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(t1.headers.get('x-gemini-prefix-cache-reason'), null);
  const t2 = await postChat(loaded1, [
    { role: 'system', content: LONG_SYSTEM_BRIEF },
    { role: 'user', content: 'Host opt turn 1' },
    { role: 'assistant', content: 'HostOpt reply #1' },
    { role: 'user', content: 'Host opt turn 2' },
  ]);
  assert.equal(t2.status, 200);
  assert.equal(t2.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(t2.headers.get('x-gemini-prefix-cache-reason'), null);
  assert.ok(Buffer.isBuffer(f1.seen[1].continuation));

  // OpenCode V1 exposes X-Gemini-Prefix-Cache-Reason on bypass (both JSON and SSE).
  const jsonBypass = await loaded1.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'Return JSON' }] }),
  });
  assert.equal(jsonBypass.status, 200);
  assert.equal(jsonBypass.headers.get('x-gemini-prefix-cache'), 'bypass');
  assert.equal(jsonBypass.headers.get('x-gemini-prefix-cache-reason'), 'response_format');
  const sseBypass = await loaded1.fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'Return JSON SSE' }] }),
  });
  assert.equal(sseBypass.status, 200);
  assert.equal(sseBypass.headers.get('x-gemini-prefix-cache'), 'bypass');
  assert.equal(sseBypass.headers.get('x-gemini-prefix-cache-reason'), 'response_format');
  await sseBypass.text();

  // 2) provider.options.prefixCache: false still overrides host plugin options { prefixCache: true }.
  const loadedProviderOff = await hooks1.auth.loader(getAuth, { options: { prefixCache: false } });
  const rProvOff = await postChat(loadedProviderOff, [{ role: 'user', content: 'Disabled by provider' }]);
  assert.equal(rProvOff.status, 200);
  assert.equal(rProvOff.headers.get('x-gemini-prefix-cache'), null);

  // 3) Host plugin options { prefixCache: false } overrides GEMINI_OPENCODE_PREFIX_CACHE=1 env default.
  const fEnv = makeFactory({ GEMINI_OPENCODE_PREFIX_CACHE: '1' });
  const hooksEnvOff = await fEnv.plugin({}, { prefixCache: false });
  const loadedEnvOff = await hooksEnvOff.auth.loader(getAuth, {});
  const rEnvOff = await postChat(loadedEnvOff, [{ role: 'user', content: 'Disabled by plugin option' }]);
  assert.equal(rEnvOff.status, 200);
  assert.equal(rEnvOff.headers.get('x-gemini-prefix-cache'), null);

  // 4) Non-boolean or null host options are ignored (strict boolean override; preserve lower-precedence env/default).
  for (const badOpts of [null, 'bad', { prefixCache: 'true' }, { prefixCache: 1 }]) {
    const fBad = makeFactory({ GEMINI_OPENCODE_PREFIX_CACHE: '0' });
    const hooksBad = await fBad.plugin({}, badOpts);
    const loadedBad = await hooksBad.auth.loader(getAuth, {});
    const rBad = await postChat(loadedBad, [{ role: 'user', content: 'Bad host option' }]);
    assert.equal(rBad.status, 200);
    assert.equal(rBad.headers.get('x-gemini-prefix-cache'), null);
  }
  for (const badOpts of [null, 'bad', { prefixCache: 'false' }, { prefixCache: 0 }]) {
    const fBadEnvOn = makeFactory({});
    const hooksBadEnvOn = await fBadEnvOn.plugin({}, badOpts);
    const loadedBadEnvOn = await hooksBadEnvOn.auth.loader(getAuth, {});
    const rBadEnvOn = await postChat(loadedBadEnvOn, [{ role: 'user', content: 'Preserve default ON' }]);
    assert.equal(rBadEnvOn.status, 200);
    assert.equal(rBadEnvOn.headers.get('x-gemini-prefix-cache'), 'seed');
  }
});
