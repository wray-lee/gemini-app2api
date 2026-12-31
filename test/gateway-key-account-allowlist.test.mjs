import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './gateway-fixture.mjs';

test('per-API-key allowedAccountIds: validation, canonical sort, scoped hash downgrade guard, and revoked-key fail-closed', async (t) => {
  const f = await fixture({ accountCount: 3 });
  t.after(f.close);

  // Rejects unknown IDs, duplicates, and empty PATCH payloads
  assert.equal((await f.admin('keys', { method: 'POST', body: { label: 'bad', allowedAccountIds: ['acc-999'] } })).status, 400);
  assert.equal((await f.admin('keys', { method: 'POST', body: { label: 'dup', allowedAccountIds: ['acc-0', 'acc-0'] } })).status, 400);

  // Create restricted key with unsorted IDs -> canonical sorted storage + scoped: hash prefix
  const createdRes = await f.admin('keys', {
    method: 'POST',
    body: { label: 'Scoped Client', allowedAccountIds: ['acc-2', 'acc-0'] },
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  assert.deepEqual(created.allowedAccountIds, ['acc-0', 'acc-2']);

  const storedRecord = f.store.data.keys.find((k) => k.id === created.id);
  assert.ok(storedRecord.hash.startsWith('scoped:'), 'restricted key must store scoped: hash prefix for fail-closed downgrade');
  assert.equal(storedRecord.hash.length, 7 + 64);
  assert.deepEqual(f.store.authenticate(created.key), { id: created.id });

  // Simulate legacy hash-only key (no plaintext key) switching restricted -> unrestricted -> restricted
  delete storedRecord.key;
  const openRes = await f.admin(`keys/${created.id}`, { method: 'PATCH', body: { allowedAccountIds: null } });
  assert.equal(openRes.status, 200);
  assert.equal((await openRes.json()).allowedAccountIds, null);
  const reopenedRecord = f.store.data.keys.find((k) => k.id === created.id);
  assert.equal(reopenedRecord.hash.startsWith('scoped:'), false, 'unrestricted key restores plain 64-char hash');
  assert.equal(reopenedRecord.hash.length, 64);
  assert.deepEqual(f.store.authenticate(created.key), { id: created.id });

  // Empty PATCH fails with 400
  assert.equal((await f.admin(`keys/${created.id}`, { method: 'PATCH', body: {} })).status, 400);

  // Revoked key fails closed in allowedAccountIdsForOwner even when allowedAccountIds was null
  const delRes = await f.admin(`keys/${created.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(f.store.allowedAccountIdsForOwner(created.id), [], 'revoked key must fail closed to []');
  assert.deepEqual(f.store.allowedAccountIdsForOwner('key_nonexistent'), [], 'unknown key_* owner must fail closed to []');
  assert.equal(f.store.authenticate(created.key), null);

  // _loadFromDisk normalizes a hand-edited restricted key's plain hash to scoped:
  const reloadKey = await (await f.admin('keys', { method: 'POST', body: { label: 'Reload Check', allowedAccountIds: ['acc-0'] } })).json();
  const reloadRec = f.store.data.keys.find((k) => k.id === reloadKey.id);
  reloadRec.hash = reloadRec.hash.slice('scoped:'.length);
  f.store.save();
  f.store.reload();
  const reloadedRec = f.store.data.keys.find((k) => k.id === reloadKey.id);
  assert.ok(reloadedRec.hash.startsWith('scoped:'), '_loadFromDisk must normalize restricted key hash to scoped:');
  assert.deepEqual(f.store.authenticate(reloadKey.key), { id: reloadKey.id });
});

test('per-API-key allowedAccountIds: hard filter across OpenAI/Responses/Anthropic/Gemini/MCP, AND with GATEWAY_ROUTING_ACCOUNT_IDS, and Free-plan check', async (t) => {
  const f = await fixture({
    accountCount: 3,
    routingAccountIds: ['acc-0', 'acc-1'],
    turns: ['ok1', 'ok2', 'ok3', 'ok4', 'ok5', 'ok6', 'ok7'],
  });
  t.after(f.close);
  f.store.data.settings.autoDeleteConversations = false;
  const nowIso = new Date().toISOString();
  f.store.data.accounts[0].subscription = { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, updatedAt: nowIso };
  f.store.data.accounts[1].subscription = { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 1, updatedAt: nowIso };
  f.store.data.accounts[2].subscription = { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, updatedAt: nowIso };
  f.store.save();

  // Key A: only acc-0 (Pro)
  const keyA = await (await f.admin('keys', { method: 'POST', body: { label: 'Key A', allowedAccountIds: ['acc-0'] } })).json();
  // Key B: only acc-1 (Free)
  const keyB = await (await f.admin('keys', { method: 'POST', body: { label: 'Key B', allowedAccountIds: ['acc-1'] } })).json();
  // Key C: acc-2 (excluded by deployment GATEWAY_ROUTING_ACCOUNT_IDS -> effective intersection is empty)
  const keyC = await (await f.admin('keys', { method: 'POST', body: { label: 'Key C', allowedAccountIds: ['acc-2'] } })).json();
  // Key D: [] (explicitly blocked)
  const keyD = await (await f.admin('keys', { method: 'POST', body: { label: 'Key D', allowedAccountIds: [] } })).json();

  const auth = (key) => ({ Authorization: `Bearer ${key.key}` });

  // OpenAI Chat, Responses, Anthropic, Gemini all route Key A strictly to acc-0 (never acc-1)
  const rChat = await f.request('/v1/chat/completions', { method: 'POST', headers: auth(keyA), body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(rChat.status, 200);
  const rResp = await f.request('/v1/responses', { method: 'POST', headers: auth(keyA), body: { model: 'gemini-auto', input: 'hi' } });
  assert.equal(rResp.status, 200);
  const rAnth = await f.request('/v1/messages', { method: 'POST', headers: { 'x-api-key': keyA.key }, body: { model: 'gemini-auto', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(rAnth.status, 200);
  const rGem = await f.request('/v1beta/models/gemini-auto:generateContent', { method: 'POST', headers: { 'x-goog-api-key': keyA.key }, body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } });
  assert.equal(rGem.status, 200);
  const keyAAccounts = f.app.overview().requests.slice(0, 4).map((r) => r.accountId);
  assert.deepEqual(keyAAccounts, ['acc-0', 'acc-0', 'acc-0', 'acc-0'], `Key A must only use acc-0, saw: ${keyAAccounts}`);

  // Key B (Free-only acc-1) gets 400 MODEL_REQUIRES_PAID_PLAN for gemini-neon, works on gemini-auto
  const rFreeNeon = await f.request('/v1/chat/completions', { method: 'POST', headers: auth(keyB), body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(rFreeNeon.status, 400);
  assert.equal((await rFreeNeon.json()).error.code, 'MODEL_REQUIRES_PAID_PLAN');
  const rFreeAuto = await f.request('/v1/chat/completions', { method: 'POST', headers: auth(keyB), body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(rFreeAuto.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1');

  // Key C (intersection with deployment routingAccountIds is empty) & Key D ([]) both fail closed with 503
  for (const blockedKey of [keyC, keyD]) {
    const r = await f.request('/v1/chat/completions', { method: 'POST', headers: auth(blockedKey), body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'NO_AVAILABLE_ACCOUNTS');
  }

  // /mcp gemini_quota scopes accounts & routableModels strictly to key's intersected accounts
  const mcpQuota = async (key) => {
    const res = await f.request('/mcp', {
      method: 'POST',
      headers: auth(key),
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gemini_quota', arguments: {} } },
    });
    assert.equal(res.status, 200);
    return (await res.json()).result.structuredContent;
  };
  const qA = await mcpQuota(keyA);
  assert.equal(qA.totalAccounts, 1);
  assert.ok(qA.routableModels.includes('gemini-neon'));
  const qB = await mcpQuota(keyB);
  assert.equal(qB.totalAccounts, 1);
  assert.deepEqual(qB.routableModels, ['gemini-auto']);
  const qC = await mcpQuota(keyC);
  assert.equal(qC.totalAccounts, 0, 'MCP gemini_quota must intersect GATEWAY_ROUTING_ACCOUNT_IDS');
  assert.deepEqual(qC.routableModels, []);
});

test('per-API-key allowedAccountIds: selective prefix-cache eviction, no bogus failover on narrowed session, queue wake/reject, and delete-account fail-closed', async (t) => {
  const f = await fixture({
    accountCount: 2,
    queueWaitMs: 5000,
    turns: ['turn1', 'turn2', 'turn3', 'turn4', 'turn5'],
  });
  t.after(f.close);
  f.store.data.settings.autoDeleteConversations = false;
  f.store.data.settings.prefixCacheEnabled = true;
  f.store.save();

  const key = await (await f.admin('keys', { method: 'POST', body: { label: 'Scoped', allowedAccountIds: ['acc-0'] } })).json();
  const headers = { Authorization: `Bearer ${key.key}`, 'X-Session-ID': 'sess-scoped-1' };

  // Turn 1 binds session + prefix-cache cursor to acc-0
  const r1 = await f.request('/v1/chat/completions', {
    method: 'POST',
    headers,
    body: { model: 'gemini-helium', messages: [{ role: 'user', content: 'hello' }] },
  });
  assert.equal(r1.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, 'acc-0');
  const entriesBeforeExpand = f.app.overview().prefixCache.entries;

  // Expanding ['acc-0'] -> ['acc-1', 'acc-0'] preserves acc-0's live prefix-cache cursor
  const expandRes = await f.admin(`keys/${key.id}`, { method: 'PATCH', body: { allowedAccountIds: ['acc-1', 'acc-0'] } });
  assert.equal(expandRes.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, entriesBeforeExpand, 'expanding allowlist must not evict retained account cursors');

  // Narrowing to ['acc-1'] evicts acc-0's cursor and clears sticky session affinity so Turn 2 records 0 bogus failovers
  const narrowRes = await f.admin(`keys/${key.id}`, { method: 'PATCH', body: { allowedAccountIds: ['acc-1'] } });
  assert.equal(narrowRes.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0, 'removing acc-0 must evict its prefix-cache cursor');

  const failoversBefore = f.app.pool.failovers.length;
  const r2 = await f.request('/v1/chat/completions', {
    method: 'POST',
    headers,
    body: {
      model: 'gemini-helium',
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'turn1' },
        { role: 'user', content: 'next' },
      ],
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1');
  assert.equal(f.app.pool.failovers.length, failoversBefore, 'narrowed key must not emit bogus account_unavailable failover');

  // Deleting acc-1 leaves key.allowedAccountIds === [] (blocked, never widened to all accounts)
  const delAccRes = await f.admin('accounts/acc-1', { method: 'DELETE' });
  assert.equal(delAccRes.status, 200);
  assert.deepEqual(f.store.allowedAccountIdsForOwner(key.id), []);
  const rBlocked = await f.request('/v1/chat/completions', {
    method: 'POST',
    headers,
    body: { model: 'gemini-helium', messages: [{ role: 'user', content: 'after delete' }] },
  });
  assert.equal(rBlocked.status, 503);
  assert.equal((await rBlocked.json()).error.code, 'NO_AVAILABLE_ACCOUNTS');
});

test('per-API-key allowedAccountIds: AdmissionQueue wakes queued waiter on PATCH widen and fails fast on PATCH empty', async (t) => {
  const f = await fixture({
    accountCount: 2,
    queueWaitMs: 5000,
    delay: 250,
    turns: ['r1a', 'r1b', 'r2-woken', 'r3a', 'r3b'],
  });
  t.after(f.close);
  f.store.data.settings.autoDeleteConversations = false;
  f.store.save();

  const key = await (await f.admin('keys', { method: 'POST', body: { label: 'Queued', allowedAccountIds: ['acc-0'] } })).json();
  const headers = { Authorization: `Bearer ${key.key}` };

  // Occupy both concurrency slots (inFlight < 2) on acc-0; req2 queues because key only allows acc-0
  const p1a = f.request('/v1/chat/completions', { method: 'POST', headers, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'req1a' }] } });
  const p1b = f.request('/v1/chat/completions', { method: 'POST', headers, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'req1b' }] } });
  await new Promise((r) => setTimeout(r, 40));
  const p2 = f.request('/v1/chat/completions', { method: 'POST', headers, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'req2' }] } });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(f.seen.length, 2, 'req2 must still be queued while acc-0 is saturated');

  // Widening key to include acc-1 calls admission.pump() and dispatches p2 on acc-1 immediately while p1a/p1b are still running
  const widenRes = await f.admin(`keys/${key.id}`, { method: 'PATCH', body: { allowedAccountIds: ['acc-0', 'acc-1'] } });
  assert.equal(widenRes.status, 200);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(f.seen.length, 3, 'req2 must dispatch on acc-1 before req1a/req1b finish');

  const [r1a, r1b, r2] = await Promise.all([p1a, p1b, p2]);
  assert.equal(r1a.status, 200);
  assert.equal(r1b.status, 200);
  assert.equal(r2.status, 200);
  const usedAccounts = f.app.overview().requests.slice(0, 3).map((r) => r.accountId).sort();
  assert.deepEqual(usedAccounts, ['acc-0', 'acc-0', 'acc-1']);

  // Narrowing to [] while another request is queued immediately rejects the waiter (503) instead of waiting 5000ms
  await f.admin(`keys/${key.id}`, { method: 'PATCH', body: { allowedAccountIds: ['acc-0'] } });
  const p3a = f.request('/v1/chat/completions', { method: 'POST', headers, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'req3a' }] } });
  const p3b = f.request('/v1/chat/completions', { method: 'POST', headers, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'req3b' }] } });
  await new Promise((r) => setTimeout(r, 40));
  const p4 = f.request('/v1/chat/completions', { method: 'POST', headers, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'req4' }] } });
  await new Promise((r) => setTimeout(r, 40));
  const started = Date.now();
  await f.admin(`keys/${key.id}`, { method: 'PATCH', body: { allowedAccountIds: [] } });
  const r4 = await p4;
  assert.equal(r4.status, 503);
  assert.equal((await r4.json()).error.code, 'NO_AVAILABLE_ACCOUNTS');
  assert.ok(Date.now() - started < 1500, 'queued waiter must fail fast when key allowlist becomes empty');
  assert.equal((await p3a).status, 200);
  assert.equal((await p3b).status, 200);

  // Mid-flight PATCH narrow: Turn 1 completing on acc-0 must NOT write disallowed acc-0 back to sticky session
  await f.admin(`keys/${key.id}`, { method: 'PATCH', body: { allowedAccountIds: ['acc-0'] } });
  const stickyHeaders = { Authorization: `Bearer ${key.key}`, 'X-Session-ID': 'sess-inflight-narrow' };
  const pSticky1 = f.request('/v1/chat/completions', { method: 'POST', headers: stickyHeaders, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'midflight1' }] } });
  await new Promise((r) => setTimeout(r, 40));
  await f.admin(`keys/${key.id}`, { method: 'PATCH', body: { allowedAccountIds: ['acc-1'] } });
  assert.equal((await pSticky1).status, 200);
  const failoversBefore = f.app.pool.failovers.length;
  const rSticky2 = await f.request('/v1/chat/completions', { method: 'POST', headers: stickyHeaders, body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'midflight2' }] } });
  assert.equal(rSticky2.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1');
  assert.equal(f.app.pool.failovers.length, failoversBefore, 'mid-flight narrow must not leave disallowed sticky session or emit bogus failover');
});
