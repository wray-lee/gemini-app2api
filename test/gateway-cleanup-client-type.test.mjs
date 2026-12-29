import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../native-wire/protobuf.mjs';
import {
  LIST_CONVERSATIONS_RPC,
  listNativeConversationsPage,
  listAllNativeConversations,
  clearAllNativeConversations,
} from '../src/gateway/native-conversation-cleanup.mjs';
import {
  fakeH2Connect,
  encodeListResp,
  createGatewayCleanupHarness,
} from './helpers/conversation-cleanup-helpers.mjs';

const metaClientType = (body) => {
  const reqFields = parse(body.subarray(5));
  const metaField = reqFields.find((f) => f.number === 4 && f.wire === 2);
  assert.ok(metaField, 'ListConversationsRequest must include ROBINRequestMetadata in field 4');
  const metaFields = parse(metaField.payload);
  const clientTypeField = metaFields.find((f) => f.number === 4 && f.wire === 0);
  return clientTypeField?.payload?.[0];
};

test('listNativeConversationsPage sends ROBINRequestMetadata clientType 21 by default and honors explicit clientType', async () => {
  const seen = [];
  const connect = fakeH2Connect(({ path: rpcPath, body }) => {
    assert.equal(rpcPath, LIST_CONVERSATIONS_RPC);
    seen.push(metaClientType(body));
    return { frame: encodeListResp([{ id: 'conv-1' }]) };
  });
  const def = await listNativeConversationsPage('tok_ok', { connect });
  assert.equal(def.ok, true);
  assert.deepEqual(seen, [21]);

  seen.length = 0;
  const desktop = await listNativeConversationsPage('tok_ok', { connect, clientType: 1 });
  assert.equal(desktop.ok, true);
  assert.deepEqual(seen, [1]);

  seen.length = 0;
  const allDesktop = await listAllNativeConversations('tok_ok', { connect, clientType: 1 });
  assert.equal(allDesktop.ok, true);
  assert.deepEqual(seen, [1]);

  // Invalid clientType values fall back to the mobile default rather than emitting junk metadata.
  seen.length = 0;
  const invalid = await listNativeConversationsPage('tok_ok', { connect, clientType: 999 });
  assert.equal(invalid.ok, true);
  assert.deepEqual(seen, [21]);
});

test('clearAllNativeConversations forwards clientType to both the initial listing and the reconciliation recheck', async () => {
  let listCalls = 0;
  const seen = [];
  const connect = fakeH2Connect(async ({ path: rpcPath, body }) => {
    if (rpcPath === LIST_CONVERSATIONS_RPC) {
      listCalls += 1;
      seen.push(metaClientType(body));
      return { frame: encodeListResp(listCalls === 1 ? [{ id: 'c1' }] : []) };
    }
    return { httpStatus: 200, grpcStatus: 0 };
  });
  const res = await clearAllNativeConversations({
    getAccessToken: async () => 'tok_ok',
    clientType: 1,
    concurrency: 1,
    delayMs: 0,
    connect,
  });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(listCalls, 2);
  assert.deepEqual(seen, [1, 1]);
});

test('Admin conversation count and clear-all forward the account clientType from accounts.clientTypeFor', async (t) => {
  const listCalls = [];
  const clearCalls = [];
  const { admin, store } = await createGatewayCleanupHarness(t, {
    accountIds: ['acc-mobile', 'acc-desktop'],
    listAllConversations: async (_token, opts) => {
      listCalls.push(opts?.clientType);
      return { ok: true, conversations: [{ conversationId: 'conv-1' }], truncated: false, pages: 1, code: null };
    },
    clearAllConversations: async (opts) => {
      clearCalls.push(opts?.clientType);
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  // Bind acc-desktop to a custom desktop OAuth client (clientType 1); acc-mobile stays on the mobile default (21).
  const desktopAccount = store.data.accounts.find((a) => a.id === 'acc-desktop');
  desktopAccount.oauthClient = { clientId: 'desktop-client-id' };
  desktopAccount.clientType = 1;
  store.save();

  const countMobile = await admin('accounts/acc-mobile/conversations/count', 'POST', {});
  assert.equal(countMobile.status, 200);
  assert.equal(listCalls.at(-1), 21);

  const countDesktop = await admin('accounts/acc-desktop/conversations/count', 'POST', {});
  assert.equal(countDesktop.status, 200);
  assert.equal(listCalls.at(-1), 1);

  const clearedDesktop = await admin('accounts/acc-desktop/conversations/clear-all', 'POST', { confirmed: true });
  assert.equal(clearedDesktop.status, 200);
  assert.equal(clearCalls.at(-1), 1);

  const clearedMobile = await admin('accounts/acc-mobile/conversations/clear-all', 'POST', { confirmed: true });
  assert.equal(clearedMobile.status, 200);
  assert.equal(clearCalls.at(-1), 21);
});
