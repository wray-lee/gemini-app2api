import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../native-wire/protobuf.mjs';
import {
  DELETE_CONVERSATION_RPC,
  LIST_CONVERSATIONS_RPC,
  listNativeConversationsPage,
  listAllNativeConversations,
  clearAllNativeConversations,
} from '../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../src/gateway/conversation-auto-cleanup.mjs';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { ContinuationCache } from '../src/gateway/continuation-cache.mjs';
import { StateStore, parseAutoDeleteConversationsEnv } from '../src/gateway/state.mjs';
import {
  tmpDir,
  fakeH2Connect,
  encodeListResp,
  makeFrame1014,
  makeFrame1003,
  createGatewayCleanupHarness,
} from './helpers/conversation-cleanup-helpers.mjs';

test('listNativeConversationsPage and listAllNativeConversations paginate, guard loops, and never extract titles', async () => {
  const connect = fakeH2Connect(({ path: rpcPath, body }) => {
    assert.equal(rpcPath, LIST_CONVERSATIONS_RPC);
    const reqFields = parse(body.subarray(5));
    const metaField = reqFields.find((f) => f.number === 4 && f.wire === 2);
    assert.ok(metaField, 'ListConversationsRequest must include ROBINRequestMetadata in field 4');
    const metaFields = parse(metaField.payload);
    const clientTypeField = metaFields.find((f) => f.number === 4 && f.wire === 0);
    assert.deepEqual(clientTypeField?.payload, Buffer.from([21]));
    const hasTok = reqFields.some((f) => f.number === 2 && f.wire === 2 && f.payload.equals(Buffer.from('page-2')));
    return hasTok
      ? { frame: encodeListResp([{ id: 'conv-2', ts: 1700000002 }, { id: 'conv-3', ts: 1700000003, secretTitle: 'TOP_SECRET_TITLE_B' }]) }
      : { frame: encodeListResp([{ id: 'conv-1', ts: 1700000001, secretTitle: 'TOP_SECRET_TITLE_A' }, { id: 'conv-2', ts: 1700000002 }], 'page-2') };
  });
  const p1 = await listNativeConversationsPage('tok_ok', { connect });
  assert.equal(p1.ok, true);
  assert.equal(p1.conversations.length, 2);
  const all = await listAllNativeConversations('tok_ok', { connect });
  assert.equal(all.ok, true);
  assert.equal(all.truncated, false);
  assert.equal(all.pages, 2);
  assert.deepEqual(all.conversations, [
    { conversationId: 'conv-1', updatedAtMs: 1700000001000 },
    { conversationId: 'conv-2', updatedAtMs: 1700000002000 },
    { conversationId: 'conv-3', updatedAtMs: 1700000003000 },
  ]);
  assert.doesNotMatch(JSON.stringify(all), /TOP_SECRET_TITLE|Secret snippet/);

  const loopConnect = fakeH2Connect(() => ({ frame: encodeListResp([{ id: 'conv-loop' }], 'same-tok') }));
  const looped = await listAllNativeConversations('tok_ok', { connect: loopConnect, maxPages: 10 });
  assert.equal(looped.ok, true);
  assert.equal(looped.truncated, true);
  assert.equal(looped.pages, 2);
});

test('clearAllNativeConversations enforces bounded concurrency, transient retry, excludeIds, and reconciliation', async () => {
  let listCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let c3Attempts = 0;
  let remainingAfter = ['c2'];
  const deletedOrder = [];
  const connect = fakeH2Connect(async ({ path: rpcPath, body }) => {
    if (rpcPath === LIST_CONVERSATIONS_RPC) {
      listCalls += 1;
      const ids = listCalls === 1 ? ['c1', 'c2', 'c3', 'c4', 'c5'] : remainingAfter;
      return { frame: encodeListResp(ids.map((id) => ({ id }))) };
    }
    assert.equal(rpcPath, DELETE_CONVERSATION_RPC);
    const id = body.subarray(7).toString('utf8');
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    if (id === 'c3' && c3Attempts++ === 0) return { closeEarly: true };
    deletedOrder.push(id);
    return { httpStatus: 200, grpcStatus: 0 };
  });

  const okRes = await clearAllNativeConversations({
    getAccessToken: async () => 'tok_ok',
    excludeIds: ['c2'],
    concurrency: 2,
    delayMs: 5,
    connect,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.discovered, 5);
  assert.equal(okRes.skippedActive, 1);
  assert.equal(okRes.attempted, 4);
  assert.equal(okRes.deleted, 4);
  assert.equal(okRes.failed, 0);
  assert.equal(okRes.remaining, 0);
  assert.equal(okRes.verified, true);
  assert.equal(maxInFlight <= 2, true);
  assert.equal(c3Attempts, 2);
  assert.equal(deletedOrder.includes('c2'), false);

  listCalls = 0;
  remainingAfter = ['c2', 'c5'];
  const remRes = await clearAllNativeConversations({
    getAccessToken: async () => 'tok_ok',
    excludeIds: new Set(['c2']),
    concurrency: 2,
    delayMs: 0,
    connect,
  });
  assert.equal(remRes.ok, false);
  assert.equal(remRes.verified, true);
  assert.equal(remRes.remaining, 1);
  assert.equal(remRes.code, 'CLEANUP_REMAINING');
});

test('createConversationAutoCleanup single-flight sweep, dedup, cap, flush, and ContinuationCache onRetire', async () => {
  const deleted = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const cleanup = createConversationAutoCleanup({
    maxQueueSize: 3,
    maxPerTrigger: 2,
    delayMs: 0,
    isActiveConvId: (_acc, id) => id === 'conv-active',
    deleteConversation: async (_tok, id) => {
      if (id === 'conv-2') await firstGate;
      deleted.push(id);
      return { ok: true };
    },
  });
  assert.equal(cleanup.enqueue('a1', 'conv-1'), true);
  assert.equal(cleanup.enqueue('a1', 'conv-1'), false);
  assert.equal(cleanup.enqueue('a1', 'conv-2'), true);
  assert.equal(cleanup.enqueue('a1', 'conv-active'), true);
  assert.equal(cleanup.enqueue('a1', 'conv-4'), true); // drops oldest conv-1
  assert.equal(cleanup.snapshot().dropped, 1);
  assert.equal(cleanup.snapshot().pending, 3);

  const sweep1 = cleanup.triggerSweep({ getAccessToken: async () => 'tok_1' });
  const sweep2 = cleanup.triggerSweep({ getAccessToken: async () => 'tok_1' });
  releaseFirst();
  await Promise.all([sweep1, sweep2]);
  assert.deepEqual(deleted, ['conv-2']);
  assert.equal(cleanup.snapshot().skippedActive, 1);
  assert.equal(cleanup.snapshot().pending, 1);

  const flushed = await cleanup.flush({ getAccessToken: async () => 'tok_1', timeoutMs: 1000 });
  assert.equal(flushed.pending, 0);
  assert.equal(flushed.deleted, 2);
  assert.deepEqual(deleted, ['conv-2', 'conv-4']);

  let now = 1000;
  const retired = [];
  const cache = new ContinuationCache({
    maxEntries: 2,
    maxEntriesPerOwner: 2,
    idleTtlMs: 50,
    now: () => now,
    onRetire: (ev) => retired.push(ev),
  });
  const guard = cache.captureGuard('o1', 'a1');
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h1', contBytes: Buffer.from('1'), convId: 'c1', guard }), true);
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h1b', contBytes: Buffer.from('1b'), convId: 'c1', guard }), true);
  assert.equal(retired.length, 0, 'same-convId re-seed must suppress onRetire');
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h2', contBytes: Buffer.from('2'), convId: 'c2', guard }), true);
  now += 30;
  assert.equal(cache.commitSeed({ owner: 'o1', accountId: 'a1', nextPrefixHash: 'h3', contBytes: Buffer.from('3'), convId: 'c3', guard }), true);
  assert.deepEqual(retired, [{ accountId: 'a1', conversationId: 'c1', reason: 'evicted' }]);
  now += 30;
  cache.acquireLease({ owner: 'o1', prefixHash: 'h2' });
  assert.equal(retired.some((r) => r.conversationId === 'c2' && r.reason === 'expired'), true);
  cache.clear();
  assert.equal(retired.some((r) => r.conversationId === 'c3' && r.reason === 'clear'), true);
});

test('Gateway Admin /conversations/count, /clear-all, prefix cache eviction, and autoDeleteConversations setting', async (t) => {
  assert.equal(parseAutoDeleteConversationsEnv(undefined), undefined);
  assert.equal(parseAutoDeleteConversationsEnv('0'), false);
  assert.equal(parseAutoDeleteConversationsEnv('1'), true);
  assert.throws(() => parseAutoDeleteConversationsEnv('maybe'), { code: 'INVALID_AUTO_DELETE_CONVERSATIONS' });

  const dir0 = tmpDir(t, 'gw-autodel-env-');
  const envOffStore = new StateStore({ directory: dir0, adminPassword: 'synthetic-admin-password-only', autoDeleteConversationsDefault: false });
  assert.equal(envOffStore.settings().autoDeleteConversations, false);

  let clearCalls = 0;
  const { admin, chat } = await createGatewayCleanupHarness(t, {
    openTurn: () => ({
      events: (async function* () {
        yield makeFrame1003('Hi', 'conv-gw-1');
        yield makeFrame1014('conv-gw-1');
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    }),
    listAllConversations: async () => ({ ok: true, conversations: [{ conversationId: 'conv-1' }, { conversationId: 'conv-2' }, { conversationId: 'conv-3' }], truncated: false, pages: 1, code: null }),
    clearAllConversations: async () => {
      clearCalls += 1;
      return { ok: true, discovered: 3, attempted: 3, deleted: 3, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });

  const chatRes = await chat();
  assert.equal(chatRes.status, 200);
  await chatRes.json();

  const s0 = await (await admin('settings')).json();
  assert.equal(s0.autoDeleteConversations, true);
  assert.equal((await admin('settings', 'PATCH', { autoDeleteConversations: 'yes' })).status, 400);
  assert.equal((await admin('settings', 'PATCH', { autoDeleteConversations: false })).status, 200);
  assert.equal((await (await admin('settings')).json()).autoDeleteConversations, false);

  assert.equal((await (await admin('prefix-cache')).json()).entries, 1);
  assert.equal((await admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true }, false)).status, 403);
  const countRes = await admin('accounts/acc-0/conversations/count', 'POST', {});
  assert.equal(countRes.status, 200);
  assert.deepEqual(await countRes.json(), { ok: true, count: 3, truncated: false, code: null });

  const unconfirmed = await admin('accounts/acc-0/conversations/clear-all', 'POST', {});
  assert.equal(unconfirmed.status, 400);
  assert.equal((await unconfirmed.json()).error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(clearCalls, 0);

  const cleared = await admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).deleted, 3);
  assert.equal(clearCalls, 1);
  assert.equal((await (await admin('prefix-cache')).json()).entries, 0);
});

test('Regression: auto-cleanup flush respects disabled flag and hard timeout budget', async () => {
  let enabled = true;
  const deleted = [];
  const cleanupDisabled = createConversationAutoCleanup({
    isEnabled: () => enabled,
    delayMs: 0,
    deleteConversation: async (_tok, id) => {
      deleted.push(id);
      return { ok: true };
    },
  });
  assert.equal(cleanupDisabled.enqueue('a1', 'conv-1'), true);
  assert.equal(cleanupDisabled.enqueue('a1', 'conv-2'), true);
  enabled = false;
  const disabledSnap = await cleanupDisabled.flush({ getAccessToken: async () => 'tok', timeoutMs: 500 });
  assert.deepEqual(deleted, []);
  assert.equal(disabledSnap.pending, 2);
  assert.equal(disabledSnap.deleted, 0);

  const seenCalls = [];
  const cleanupBudget = createConversationAutoCleanup({
    delayMs: 50,
    deleteConversation: async (_tok, id, opts) => {
      seenCalls.push({ id, timeoutMs: opts.timeoutMs });
      await new Promise((r) => setTimeout(r, 70));
      return { ok: false, code: 'CLEANUP_STREAM_FAILED' }; // transient failure; retry must be skipped when budget < 150ms
    },
  });
  assert.equal(cleanupBudget.enqueue('a1', 'b1'), true);
  assert.equal(cleanupBudget.enqueue('a1', 'b2'), true);
  const tightSnap = await cleanupBudget.flush({ getAccessToken: async () => 'tok', timeoutMs: 140 });
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].id, 'b1');
  assert.equal(seenCalls[0].timeoutMs <= 140 && seenCalls[0].timeoutMs >= 1, true);
  assert.equal(tightSnap.pending, 1);
  assert.equal(tightSnap.failed, 1);
});

test('Regression: native-provider fails closed (no conversationId) on expectedConvId mismatch', async () => {
  const authMock = { getValidAccessToken: async () => 'tok_ok' };

  // 1014 matches expectedConvId, then 1003 mismatches -> must fail closed with conversationId === undefined
  const p1 = new NativeDirectProvider(authMock, {
    openTurn: () => ({
      events: (async function* () {
        yield makeFrame1014('conv-expected');
        yield makeFrame1003('Hi', 'conv-wrong');
      })(),
      cancel() {},
    }),
  });
  await assert.rejects(
    () => p1.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }, () => {}, {
      continuation: { expectedConvId: 'conv-expected', bytes: Buffer.from('seed') },
    }),
    (err) => err?.code === 'CONTINUATION_STALE_HANDLE' && err?.conversationId === undefined,
  );

  // 1014 directly mismatches expectedConvId -> must fail closed with conversationId === undefined
  const p2 = new NativeDirectProvider(authMock, {
    openTurn: () => ({
      events: (async function* () {
        yield makeFrame1014('conv-wrong');
      })(),
      cancel() {},
    }),
  });
  await assert.rejects(
    () => p2.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }, () => {}, {
      continuation: { expectedConvId: 'conv-expected', bytes: Buffer.from('seed') },
    }),
    (err) => err?.code === 'CONTINUATION_STALE_HANDLE' && err?.conversationId === undefined,
  );
});
