import test from 'node:test';
import assert from 'node:assert/strict';
import { ContinuationCache } from '../src/gateway/continuation-cache.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/plugin.js';
import { createGeminiAppOpenCodeV2Plugin } from '../extensions/opencode/v2.js';
import {
  LONG_SYSTEM_BRIEF,
  contFrame,
  createMockOpenCodeV2Host,
  createOpenCodeLoaded,
  delay,
  gateControl,
  makeOAuthCred,
  makeTurn,
  okTurn,
  postOpenCodeChat,
  responseFrame,
} from './helpers/plugin-prefix-cache-helpers.mjs';

test('OpenCode V1: explicit opt-out never captures continuation; default/enabled seeds, hits with delta + full/cached usage, handles text-part arrays without collision, and supports Free/gemini-auto caching', async () => {
  const seenOff = [];
  const offFetch = createOpenCodeFetch({
    prefixCache: false,
    resolveAccessToken: async () => ({ accessToken: 'tok-off', subscriptionTier: 'pro', accountEpoch: 0 }),
    openTurn: (_tok, opts) => {
      seenOff.push(opts);
      return okTurn('Off reply', { convId: 'c_oc_off_1' });
    },
  });
  const offRes = await postOpenCodeChat(offFetch, [
    { role: 'system', content: LONG_SYSTEM_BRIEF },
    { role: 'user', content: 'Turn 1' },
  ]);
  assert.equal(offRes.status, 200);
  assert.equal(offRes.headers.get('x-gemini-prefix-cache'), null);
  assert.equal(seenOff[0].temporaryChat, false);
  assert.equal(seenOff[0].continuation, undefined);

  // Opt-in via provider.options.prefixCache: true in V1 loader
  const seen = [];
  let turnIdx = 0;
  const { loaded } = await createOpenCodeLoaded({
    getAuth: async () => makeOAuthCred('oc-1'),
    openTurn: (_tok, opts) => {
      const n = ++turnIdx;
      seen.push(opts);
      const cid = opts.continuation ? 'c_oc_live_1' : `c_oc_live_${n}`;
      return okTurn(`Reply #${n}`, { convId: cid, token: `tok_${n}` });
    },
  });

  // Turn 1 with OpenAI text-part array -> seed
  const r1 = await postOpenCodeChat(loaded.fetch, [
    { role: 'system', content: LONG_SYSTEM_BRIEF },
    { role: 'user', content: [{ type: 'text', text: 'Message A' }] },
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');
  const j1 = await r1.json();
  assert.equal(j1.choices[0].message.content, 'Reply #1');
  assert.equal(j1.usage.prompt_tokens_details, undefined);
  assert.equal(seen[0].temporaryChat, false);
  assert.equal(seen[0].continuation, undefined);

  // Turn 2 with different text-part array content 'Message B' (must NOT collide with 'Message A')
  const r2Miss = await postOpenCodeChat(loaded.fetch, [
    { role: 'system', content: LONG_SYSTEM_BRIEF },
    { role: 'user', content: [{ type: 'text', text: 'Message B' }] },
    { role: 'assistant', content: 'Reply #1' },
    { role: 'user', content: [{ type: 'text', text: 'Follow-up on B' }] },
  ]);
  assert.equal(r2Miss.status, 200);
  assert.equal(r2Miss.headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(seen[1].continuation, undefined);

  // Turn 3 matching Turn 1's exact text-part array prefix (SSE with include_usage) -> HIT!
  const r3Hit = await postOpenCodeChat(loaded.fetch, {
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: LONG_SYSTEM_BRIEF },
      { role: 'user', content: [{ type: 'text', text: 'Message A' }] },
      { role: 'assistant', content: 'Reply #1' },
      { role: 'user', content: [{ type: 'text', text: 'Delta question on A' }] },
    ],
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

  // Real Free-tier loader requesting gemini-neon -> routed to gemini-auto and seeds/hits prefix cache safely
  const freeSeen = [];
  const { loaded: freeLoaded } = await createOpenCodeLoaded({
    tier: 'free',
    getAuth: async () => makeOAuthCred('free-1'),
    openTurn: (_tok, opts) => {
      freeSeen.push(opts);
      const idx = freeSeen.length;
      return okTurn(`Free reply #${idx}`, {
        convId: 'c_free_1',
        token: `tok_free_${idx}`,
        mode: 6,
        attribution: null,
      });
    },
  });
  const rFree = await postOpenCodeChat(freeLoaded.fetch, [{ role: 'user', content: 'Free tier query' }]);
  assert.equal(rFree.status, 200);
  assert.equal(rFree.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(freeSeen[0].smartModelSelection, true);
  assert.equal(freeSeen[0].temporaryChat, true);
  assert.equal(freeSeen[0].continuation, undefined);

  const rFreeHit = await postOpenCodeChat(freeLoaded.fetch, [
    { role: 'user', content: 'Free tier query' },
    { role: 'assistant', content: 'Free reply #1' },
    { role: 'user', content: 'Free tier follow-up' },
  ]);
  assert.equal(rFreeHit.status, 200);
  assert.equal(rFreeHit.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(freeSeen[1].smartModelSelection, true);
  assert.equal(freeSeen[1].temporaryChat, true);
  assert.ok(Buffer.isBuffer(freeSeen[1].continuation));
});

test('OpenCode: account switch evicts cursors, late commit after logout blocked, stale handle falls back once, thought output blocks replay, 412 never retries, and concurrent fork misses cleanly', async () => {
  let authState = makeOAuthCred('acct-A');
  const seen = [];
  const inFlightGate = gateControl();
  let mode = 'normal';

  const { loaded } = await createOpenCodeLoaded({
    loaderOpts: { options: { prefixCache: true, streamThoughts: true } },
    getAuth: async () => authState,
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const callMode = mode;
      return makeTurn(async function* () {
        if (callMode === 'wait_for_logout') {
          await inFlightGate.promise;
          yield { type: 'frame', bytes: contFrame('c_late_A', 'tok_late') };
          yield { type: 'frame', bytes: responseFrame('Late A reply', { convId: 'c_late_A' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        if (callMode === 'stale_then_ok' && opts.continuation) {
          yield { type: 'frame', bytes: responseFrame('Wrong conv', { convId: 'c_different_conv' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        if (callMode === 'precondition_412') {
          yield { type: 'end', httpStatus: 200, grpcStatus: 9, grpcMessage: 'Terms precondition required' };
          return;
        }
        if (callMode === 'thought_then_fail' && opts.continuation) {
          yield { type: 'frame', bytes: responseFrame(null, { convId: 'c_thought_1', thought: 'Thinking carefully...', completed: false }) };
          throw Object.assign(new Error('transport dropped'), { code: 'NATIVE_TURN_FAILED' });
        }
        const cid = callMode === 'thought_seed' ? 'c_thought_1' : 'c_iso_1';
        yield { type: 'frame', bytes: contFrame(cid, 'tok_iso') };
        yield { type: 'frame', bytes: responseFrame('OK', { convId: cid }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      });
    },
  });

  // 1. Seed on Account A
  const hist = [
    { role: 'system', content: LONG_SYSTEM_BRIEF },
    { role: 'user', content: 'Hello A' },
  ];
  const s1 = await postOpenCodeChat(loaded.fetch, hist);
  assert.equal(s1.headers.get('x-gemini-prefix-cache'), 'seed');

  // 2. Switch to Account B -> Account A's handle MUST NOT be reused!
  authState = makeOAuthCred('acct-B');
  hist.push({ role: 'assistant', content: 'OK' }, { role: 'user', content: 'Follow-up on B' });
  const sB = await postOpenCodeChat(loaded.fetch, hist);
  assert.equal(sB.status, 200);
  assert.equal(sB.headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(seen.at(-1).tok, 'a-acct-B');
  assert.equal(seen.at(-1).opts.continuation, undefined);

  // 3. Stale handle on Account B's seeded prefix -> falls back once to Full Replay with cached_tokens cleared
  mode = 'stale_then_ok';
  const beforeFallbackCalls = seen.length;
  hist.push({ role: 'assistant', content: 'OK' }, { role: 'user', content: 'Trigger stale handle' });
  const sFb = await postOpenCodeChat(loaded.fetch, hist);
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
  hist.push({ role: 'assistant', content: 'OK' }, { role: 'user', content: 'Trigger 412' });
  const s412 = await postOpenCodeChat(loaded.fetch, hist);
  assert.equal(s412.status, 412);
  assert.equal(s412.headers.get('x-should-retry'), 'false');
  assert.equal(seen.length - before412Calls, 1, 'NATIVE_PRECONDITION_REQUIRED must never silently retry');

  // 5. Thought-only output blocks replay even when error is NATIVE_TURN_FAILED
  mode = 'thought_seed';
  await postOpenCodeChat(loaded.fetch, [{ role: 'user', content: 'Thought seed' }]);
  mode = 'thought_then_fail';
  const beforeThoughtFail = seen.length;
  const sThoughtFail = await postOpenCodeChat(loaded.fetch, {
    stream: true,
    messages: [
      { role: 'user', content: 'Thought seed' },
      { role: 'assistant', content: 'OK' },
      { role: 'user', content: 'Emit thought then fail' },
    ],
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
    openTurn: () => makeTurn(async function* () {
      await inFlightGate.promise;
      yield { type: 'frame', bytes: contFrame('c_late_guard', 'tok_lg') };
      yield { type: 'frame', bytes: responseFrame('Done late', { convId: 'c_late_guard' }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    }),
  });
  const pLate = postOpenCodeChat(directFetch, [{ role: 'user', content: 'Late seed' }]);
  await delay(15);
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
      return makeTurn(async function* () {
        if (isDelta) await forkGate.promise;
        const cid = isDelta ? 'c_fork_1' : `c_fork_${forkSeen.length}`;
        yield { type: 'frame', bytes: contFrame(cid, `tok_f_${forkSeen.length}`) };
        yield { type: 'frame', bytes: responseFrame('Fork OK', { convId: cid }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      });
    },
  });
  await postOpenCodeChat(forkFetch, [{ role: 'user', content: 'Fork root' }]);
  const baseHist = [
    { role: 'user', content: 'Fork root' },
    { role: 'assistant', content: 'Fork OK' },
  ];
  const pFork1 = postOpenCodeChat(forkFetch, [...baseHist, { role: 'user', content: 'Branch 1' }]);
  await delay(15);
  const rFork2 = await postOpenCodeChat(forkFetch, [...baseHist, { role: 'user', content: 'Branch 2' }]);
  assert.equal(rFork2.headers.get('x-gemini-prefix-cache'), 'miss', 'concurrent fork must miss immediately without blocking');
  forkGate.release();
  const rFork1 = await pFork1;
  assert.equal(rFork1.headers.get('x-gemini-prefix-cache'), 'hit');
});

test('OpenCode V2: GEMINI_OPENCODE_PREFIX_CACHE=1 hits across loopback bridge and clears cache on dispose', async () => {
  const seen = [];
  const plugin = createGeminiAppOpenCodeV2Plugin({
    env: { GEMINI_OPENCODE_PREFIX_CACHE: '1' },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok, opts) => {
      seen.push(opts);
      const cid = opts.continuation ? 'c_v2_1' : `c_v2_${seen.length}`;
      return okTurn(`V2 #${seen.length}`, { convId: cid, token: `tok_v2_${seen.length}` });
    },
  });

  const conn = { ...makeOAuthCred('v2-1'), metadata: { tier: 'pro', tierRpc: 'GetUserStatus' } };
  const { host, getProviderInfo } = createMockOpenCodeV2Host(conn);
  const cleanup = await plugin.setup(host);
  try {
    const { settings, headers } = getProviderInfo();
    const baseUrl = settings.baseURL;
    const r1 = await postOpenCodeChat(fetch, [
      { role: 'system', content: LONG_SYSTEM_BRIEF },
      { role: 'user', content: 'V2 Turn 1' },
    ], { baseUrl, headers });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');

    const r2 = await postOpenCodeChat(fetch, [
      { role: 'system', content: LONG_SYSTEM_BRIEF },
      { role: 'user', content: 'V2 Turn 1' },
      { role: 'assistant', content: 'V2 #1' },
      { role: 'user', content: 'V2 Turn 2' },
    ], { baseUrl, headers });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-gemini-prefix-cache'), 'hit');
    assert.equal(r2.headers.get('x-gemini-prefix-cache-reason'), null);
    assert.ok(Buffer.isBuffer(seen[1].continuation));

    // V2 bridge transparently forwards x-gemini-prefix-cache-reason on bypass.
    const rBypass = await postOpenCodeChat(fetch, [
      { role: 'user', content: 'V2 bypass user' },
      { role: 'assistant', content: 'V2 bypass trailing assistant' },
    ], { baseUrl, headers });
    assert.equal(rBypass.status, 200);
    assert.equal(rBypass.headers.get('x-gemini-prefix-cache'), 'bypass');
    assert.equal(rBypass.headers.get('x-gemini-prefix-cache-reason'), 'trailing_assistant');
  } finally {
    await cleanup?.();
  }
});

test('P1-2 & P2-5 regressions (OpenCode): fallback blocks logout/account-switch without re-dispatch, allows same-account token refresh, and SSE cancel releases lease', async () => {
  let authState = { type: 'oauth', refresh: 'r-p12-A', access: 'a-p12-A1', expires: Date.now() + 3600_000 };
  const seen = [];
  let mode = 'normal';

  const { loaded } = await createOpenCodeLoaded({
    getAuth: async () => authState,
    openTurn: (tok, opts) => {
      seen.push({ tok, opts });
      const callMode = mode;
      const staleWrong = (nextAuth, convId) => {
        authState = nextAuth;
        return makeTurn(async function* () {
          yield { type: 'frame', bytes: responseFrame('wrong', { convId }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        });
      };
      if (callMode === 'logout_before_stale' && opts.continuation) return staleWrong(null, 'c_wrong_1');
      if (callMode === 'switch_before_stale' && opts.continuation) {
        return staleWrong({ type: 'oauth', refresh: 'r-p12-B', access: 'a-p12-B1', expires: Date.now() + 3600_000 }, 'c_wrong_2');
      }
      if (callMode === 'refresh_before_stale' && opts.continuation) {
        return staleWrong({ type: 'oauth', refresh: 'r-p12-B', access: 'a-p12-B2-refreshed', expires: Date.now() + 7200_000 }, 'c_wrong_3');
      }
      const cid = opts.continuation ? 'c_p12_keep' : `c_p12_${seen.length}`;
      return okTurn(`OK ${seen.length}`, { convId: cid, token: `tok_${seen.length}` });
    },
  });

  // 1. Seed Account A -> delta in-flight -> logout -> stale -> MUST NOT issue second dispatch!
  await postOpenCodeChat(loaded.fetch, [{ role: 'user', content: 'Seed A' }]);
  mode = 'logout_before_stale';
  const callsBeforeLogout = seen.length;
  const rLogout = await postOpenCodeChat(loaded.fetch, [
    { role: 'user', content: 'Seed A' },
    { role: 'assistant', content: 'OK 1' },
    { role: 'user', content: 'Delta during logout' },
  ]);
  assert.equal(rLogout.status, 401);
  assert.equal((await rLogout.json()).error.code, 'OAUTH_LOGGED_OUT');
  assert.equal(seen.length - callsBeforeLogout, 1, 'logout before fallback must stop replay with zero extra dispatch');

  // 2. Sign back in as A2 -> seed -> switch to B during delta -> stale -> MUST NOT issue second dispatch!
  authState = makeOAuthCred('p12-A2');
  mode = 'normal';
  const rSeed2 = await postOpenCodeChat(loaded.fetch, [{ role: 'user', content: 'Seed A2' }]);
  const seed2Reply = (await rSeed2.json()).choices[0].message.content;
  mode = 'switch_before_stale';
  const callsBeforeSwitch = seen.length;
  const rSwitch = await postOpenCodeChat(loaded.fetch, [
    { role: 'user', content: 'Seed A2' },
    { role: 'assistant', content: seed2Reply },
    { role: 'user', content: 'Delta during switch' },
  ]);
  assert.equal(rSwitch.status, 401);
  assert.equal((await rSwitch.json()).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(seen.length - callsBeforeSwitch, 1, 'account switch before fallback must stop replay with zero extra dispatch');

  // 3. Seed Account B -> same-account token refresh during delta -> stale -> MUST allow fallback using fresh token!
  mode = 'normal';
  const rSeedB = await postOpenCodeChat(loaded.fetch, [{ role: 'user', content: 'Seed B' }]);
  const seedBReply = (await rSeedB.json()).choices[0].message.content;
  mode = 'refresh_before_stale';
  const callsBeforeRefresh = seen.length;
  const rRefreshFb = await postOpenCodeChat(loaded.fetch, [
    { role: 'user', content: 'Seed B' },
    { role: 'assistant', content: seedBReply },
    { role: 'user', content: 'Delta during refresh' },
  ]);
  assert.equal(rRefreshFb.status, 200);
  assert.equal(rRefreshFb.headers.get('x-gemini-prefix-cache'), 'fallback');
  assert.equal(seen.length - callsBeforeRefresh, 2);
  assert.equal(seen[callsBeforeRefresh].tok, 'a-p12-B1');
  assert.equal(seen[callsBeforeRefresh + 1].tok, 'a-p12-B2-refreshed', 'fallback must use refreshed same-account token');

  // 4. SSE consumer cancel releases lease cleanly without committing next cursor
  const cancelCache = new ContinuationCache();
  const holdTail = gateControl();
  const cancelPrefix = `First chunk ${'x'.repeat(2050)} `;
  const sseFetch = createOpenCodeFetch({
    prefixCache: true,
    continuationCache: cancelCache,
    resolveAccessToken: async () => ({ accessToken: 'tok-sse-cancel', subscriptionTier: 'pro', accountEpoch: 0 }),
    openTurn: (_tok, opts) => makeTurn(async function* () {
      const cid = 'c_sse_cancel_1';
      yield { type: 'frame', bytes: contFrame(cid, 't_sc_1') };
      yield { type: 'frame', bytes: responseFrame(cancelPrefix, { convId: cid, completed: false }) };
      if (opts.continuation) await holdTail.promise;
      yield { type: 'frame', bytes: responseFrame(`${cancelPrefix}done.`, { convId: cid, completed: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    }),
  });
  await postOpenCodeChat(sseFetch, [{ role: 'user', content: 'Cancel seed' }]);
  const sseRes = await postOpenCodeChat(sseFetch, {
    stream: true,
    messages: [
      { role: 'user', content: 'Cancel seed' },
      { role: 'assistant', content: `${cancelPrefix}done.` },
      { role: 'user', content: 'Cancel mid-stream' },
    ],
  });
  const reader = sseRes.body.getReader();
  await reader.read();
  await reader.cancel(new Error('consumer gone'));
  holdTail.release();
  await delay(25);
  assert.equal(cancelCache.snapshot({ enabled: true }).leased, 0, 'SSE cancel must release/invalidate lease');
  assert.equal(cancelCache.snapshot({ enabled: true }).entries, 0, 'cancelled delta turn must not commit next cursor');
});

test('store:false does not bypass the shared prefix-cache planner for standalone plugins (OpenCode V1 seed -> hit)', async () => {
  let turnIdx = 0;
  const seen = [];
  const { loaded } = await createOpenCodeLoaded({
    getAuth: async () => makeOAuthCred('oc-ns'),
    openTurn: (_tok, opts) => {
      const n = ++turnIdx;
      seen.push(opts);
      const cid = opts.continuation ? 'c_oc_nostore_1' : `c_oc_nostore_${n}`;
      return okTurn(`No-store reply #${n}`, { convId: cid, token: `tok_${n}` });
    },
  });

  const r1 = await postOpenCodeChat(loaded.fetch, {
    store: false,
    messages: [
      { role: 'system', content: LONG_SYSTEM_BRIEF },
      { role: 'user', content: 'Store:false turn 1' },
    ],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(seen[0].temporaryChat, false);

  const r2 = await postOpenCodeChat(loaded.fetch, {
    store: false,
    messages: [
      { role: 'system', content: LONG_SYSTEM_BRIEF },
      { role: 'user', content: 'Store:false turn 1' },
      { role: 'assistant', content: 'No-store reply #1' },
      { role: 'user', content: 'Store:false turn 2' },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(seen[1].temporaryChat, false);
  assert.ok(Buffer.isBuffer(seen[1].continuation), 'delta dispatch must carry the continuation handle');
  const j2 = await r2.json();
  assert.ok(j2.usage.prompt_tokens_details?.cached_tokens > 0);
});

test('OpenCode V1: host plugin options (2nd arg) enable/disable prefixCache while preserving provider.options precedence (#47)', async () => {
  const makeLoaded = async ({ env = {}, pluginOpts, loaderOpts = {} }) => {
    let idx = 0;
    const seen = [];
    const { hooks, loaded } = await createOpenCodeLoaded({
      env,
      pluginOpts,
      loaderOpts,
      getAuth: async () => makeOAuthCred('oc-opt'),
      openTurn: (_tok, opts) => {
        const n = ++idx;
        seen.push(opts);
        const cid = opts.continuation ? 'c_oc_hostopt_1' : `c_oc_hostopt_${n}`;
        const text = opts.messages?.[0]?.content?.includes('Return JSON') ? '{"ok":true}' : `HostOpt reply #${n}`;
        return okTurn(text, { convId: cid, token: `tok_${n}` });
      },
    });
    return { hooks, loaded, seen };
  };
  const getAuth = async () => makeOAuthCred('oc-opt');

  // 1) plugin({}, { prefixCache: true }) enables seed -> hit without provider.options.prefixCache.
  const f1 = await makeLoaded({ pluginOpts: { prefixCache: true } });
  const t1 = await postOpenCodeChat(f1.loaded.fetch, [
    { role: 'system', content: LONG_SYSTEM_BRIEF },
    { role: 'user', content: 'Host opt turn 1' },
  ]);
  assert.equal(t1.status, 200);
  assert.equal(t1.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(t1.headers.get('x-gemini-prefix-cache-reason'), null);
  const t2 = await postOpenCodeChat(f1.loaded.fetch, [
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
  for (const stream of [false, true]) {
    const resBypass = await postOpenCodeChat(f1.loaded.fetch, {
      stream,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: stream ? 'Return JSON SSE' : 'Return JSON' }],
    });
    assert.equal(resBypass.status, 200);
    assert.equal(resBypass.headers.get('x-gemini-prefix-cache'), 'bypass');
    assert.equal(resBypass.headers.get('x-gemini-prefix-cache-reason'), 'response_format');
    if (stream) await resBypass.text();
  }

  // 2) provider.options.prefixCache: false still overrides host plugin options { prefixCache: true }.
  const loadedProviderOff = await f1.hooks.auth.loader(getAuth, { options: { prefixCache: false } });
  const rProvOff = await postOpenCodeChat(loadedProviderOff.fetch, [{ role: 'user', content: 'Disabled by provider' }]);
  assert.equal(rProvOff.status, 200);
  assert.equal(rProvOff.headers.get('x-gemini-prefix-cache'), null);

  // 3) Host plugin options { prefixCache: false } overrides GEMINI_OPENCODE_PREFIX_CACHE=1 env default.
  const fEnv = await makeLoaded({ env: { GEMINI_OPENCODE_PREFIX_CACHE: '1' }, pluginOpts: { prefixCache: false } });
  const rEnvOff = await postOpenCodeChat(fEnv.loaded.fetch, [{ role: 'user', content: 'Disabled by plugin option' }]);
  assert.equal(rEnvOff.status, 200);
  assert.equal(rEnvOff.headers.get('x-gemini-prefix-cache'), null);

  // 4) Non-boolean or null host options are ignored (strict boolean override; preserve lower-precedence env/default).
  const checkIgnored = async (env, badList, expectedCache, prompt) => {
    for (const badOpts of badList) {
      const fBad = await makeLoaded({ env, pluginOpts: badOpts });
      const rBad = await postOpenCodeChat(fBad.loaded.fetch, [{ role: 'user', content: prompt }]);
      assert.equal(rBad.status, 200);
      assert.equal(rBad.headers.get('x-gemini-prefix-cache'), expectedCache);
    }
  };
  await checkIgnored({ GEMINI_OPENCODE_PREFIX_CACHE: '0' }, [null, 'bad', { prefixCache: 'true' }, { prefixCache: 1 }], null, 'Bad host option');
  await checkIgnored({}, [null, 'bad', { prefixCache: 'false' }, { prefixCache: 0 }], 'seed', 'Preserve default ON');
});

test('OpenCode: inline image delta with cached blob + gRPC 9 returns 412 once (no inner blob retry) and invalidates blob cache', async () => {
  const PNG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  let uploads = 0;
  let openCalls = 0;
  const ocFetch = createOpenCodeFetch({
    prefixCache: true,
    resolveAccessToken: async () => ({ accessToken: 'tok-oc-blob', subscriptionTier: 'pro', accountEpoch: 0 }),
    uploadImages: async (_tok, imgs) => {
      uploads++;
      return imgs.map((img, i) => ({ mimeType: img.mimeType, blobId: `oc_blob_${uploads}_${i}` }));
    },
    openTurn: (_tok, opts) => {
      openCalls++;
      if (Buffer.isBuffer(opts.continuation)) {
        return makeTurn(async function* () {
          yield { type: 'end', httpStatus: 200, grpcStatus: 9, grpcMessage: 'precondition required' };
        });
      }
      return okTurn('Seed OK', { convId: `c_oc_blob_${openCalls}`, token: `tok_${openCalls}` });
    },
  });

  // 1. Seed with inline image (caches blob_1_0).
  const rSeed = await postOpenCodeChat(ocFetch, [
    { role: 'user', content: [{ type: 'text', text: 'See img' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
  ]);
  assert.equal(rSeed.status, 200);
  assert.equal(rSeed.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(uploads, 1);

  // 2. Delta with same cached image hits continuation, receives HTTP 200/gRPC 9 -> MUST return 412 with ZERO retry.
  const r412 = await postOpenCodeChat(ocFetch, [
    { role: 'user', content: [{ type: 'text', text: 'See img' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
    { role: 'assistant', content: 'Seed OK' },
    { role: 'user', content: [{ type: 'text', text: 'Again' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
  ]);
  assert.equal(r412.status, 412);
  assert.equal(r412.headers.get('x-should-retry'), 'false');
  assert.equal(openCalls, 2, 'must dispatch continuation delta once with zero inner blob retry');
  assert.equal(uploads, 1, 'must reuse cached blob on delta and not re-upload on 412');

  // 3. Subsequent fresh turn re-uploads because stale blob key was invalidated on 412.
  const rFresh = await postOpenCodeChat(ocFetch, [
    { role: 'user', content: [{ type: 'text', text: 'Fresh img' }, { type: 'image_url', image_url: { url: PNG_DATA } }] },
  ]);
  assert.equal(rFresh.status, 200);
  assert.equal(uploads, 2, 'stale blob key must have been invalidated after continuation 412');
});

test('OpenCode Magpie OAuth refresh: rebuilding loader preserves same-account prefix cache and autoCleanup while isolating other accounts', async () => {
  let acctAAuth = makeOAuthCred('magpie-A1');
  const acctBAuth = makeOAuthCred('magpie-B');
  const seen = [], deleted = [];
  let seq = 0, forceStaleFallback = false;
  const hooks = await createGeminiAppOpenCodePlugin({
    refreshNativeCredential: async (_cfg, refresh) => ({ accessToken: `a-${refresh}-fresh`, refreshToken: 'r-magpie-A2', expiresInSeconds: 3600 }),
    fetchGoogleQuota: async () => ({ payload: Buffer.alloc(0) }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    autoDeleteConversations: true,
    deleteConversation: async (tok, convId) => { deleted.push({ tok, convId }); return { ok: true }; },
    openTurn: (tok, opts) => {
      seq++;
      seen.push({ tok, continuation: opts.continuation });
      if (forceStaleFallback && Buffer.isBuffer(opts.continuation)) {
        forceStaleFallback = false;
        return makeTurn(async function* () { throw Object.assign(new Error('stale handle'), { code: 'NATIVE_TURN_FAILED' }); });
      }
      const cid = Buffer.isBuffer(opts.continuation) ? 'c_magpie_1' : `c_magpie_${seq}`;
      return okTurn(`Reply ${seq}`, { convId: cid, token: `tok_${seq}` });
    },
  })({ client: { auth: { set: async (p) => { acctAAuth = { ...p.body }; } } } });

  const loaderA1 = await hooks.auth.loader(async () => acctAAuth, {});
  const histA = [{ role: 'system', content: LONG_SYSTEM_BRIEF }, { role: 'user', content: 'Turn 1 A' }];
  assert.equal((await postOpenCodeChat(loaderA1.fetch, histA)).headers.get('x-gemini-prefix-cache'), 'seed');

  // Refresh + rotate token (r-magpie-A1 -> r-magpie-A2) and simulate Magpie forgetAccount() rebuilding loaderA2
  acctAAuth = { ...acctAAuth, expires: 1 };
  assert.equal((await hooks.auth.usage(async () => acctAAuth)).signIn, 'renewed');
  assert.equal(acctAAuth.refresh, 'r-magpie-A2');

  const loaderA2 = await hooks.auth.loader(async () => acctAAuth, {});
  histA.push({ role: 'assistant', content: 'Reply 1' }, { role: 'user', content: 'Turn 2 A after refresh' });
  const r2 = await postOpenCodeChat(loaderA2.fetch, histA);
  assert.equal(r2.headers.get('x-gemini-prefix-cache'), 'hit', 'loader rebuild after refresh must keep prefix cache');
  assert.ok(Buffer.isBuffer(seen.at(-1).continuation));

  // Stale fallback on loaderA2 retires c_magpie_1 into shared autoCleanup and sweeps it with refreshed token
  forceStaleFallback = true;
  histA.push({ role: 'assistant', content: 'Reply 2' }, { role: 'user', content: 'Turn 3 retire old handle' });
  assert.equal((await postOpenCodeChat(loaderA2.fetch, histA)).headers.get('x-gemini-prefix-cache'), 'fallback');
  await delay(15);
  assert.ok(deleted.some((d) => d.convId === 'c_magpie_1' && d.tok === 'a-r-magpie-A1-fresh'));

  // Account B loader on the same plugin instance stays isolated from Account A's continuation cache
  const loaderB = await hooks.auth.loader(async () => acctBAuth, {});
  assert.equal((await postOpenCodeChat(loaderB.fetch, histA)).headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(seen.at(-1).continuation, undefined);
});
