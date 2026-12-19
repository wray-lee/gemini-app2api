import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { parse, lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { decodeSubscription, safeSubscription, buildSubscriptionRequest, SUBSCRIPTION_CAPABILITY_USER_TIER } from '../src/gateway/subscription.mjs';
import { fetchGoogleHistory, updateGoogleHistory, fetchGoogleMemory, updateGoogleMemory, fetchGoogleSubscription, SUBSCRIPTION_ORIGIN, SUBSCRIPTION_RPC } from '../src/gateway/subscription-transport.mjs';
import { hasCarbonAttribution, isConfirmedNeonExcludedSubscription, isConfirmedCarbonExcludedSubscription, modelRoutingAllowed, publishedModelRoutingAllowed, modelState, verifiedState } from '../src/gateway/provider-state.mjs';
import { fixture } from './gateway-fixture.mjs';
const snapshot = (tier = 2) => v(21, tier);
const observedAt = '2026-10-28T12:00:00.000Z';
const query = (f, id = 'acc-0') => f.admin(`accounts/${id}/subscription`, { method: 'POST', body: {} });

test('subscription wire fields and enum values preserve native provenance without quota/model inference', () => {
  for (const [nativeTier, tier, name] of [[1, 'free', 'BASIC_USER'], [2, 'pro', 'TIER1'], [3, 'ultra', 'TIER2'], [4, 'plus', 'LITE_USER'], [5, 'ultra_neon', 'TIER_NEON']]) {
    const result = decodeSubscription(snapshot(nativeTier));
    assert.equal(result.tier, tier); assert.equal(result.nativeTierName, name); assert.equal(result.status, 'ok');
    assert.equal(result.membershipStatus, 'unknown'); assert.equal(result.isForced, null); assert.equal(result.rpc, 'GetUserStatus');
  }
  for (const tier of [0, 99]) { const result = decodeSubscription(snapshot(tier)); assert.equal(result.tier, 'unknown'); assert.equal(result.status, 'missing'); }
  assert.equal(decodeSubscription(Buffer.alloc(0)).tier, 'unknown');
  // Legacy GetUsageInfo field 2 must NOT be decoded as subscription tier.
  assert.equal(decodeSubscription(v(2, 2)).tier, 'unknown');
  assert.equal(decodeSubscription(v(2, 2)).status, 'missing');
  // GetUserStatus field 29 decodes is_subscription_tier_forced (0/1), while field 7 stays unmapped.
  const withForced = decodeSubscription(Buffer.concat([snapshot(1), v(7, 4), v(29, 1)]));
  assert.equal(withForced.tier, 'free');
  assert.equal(withForced.membershipStatus, 'unknown');
  assert.equal(withForced.isForced, true);
  assert.equal(decodeSubscription(Buffer.concat([snapshot(2), v(29, 0)])).isForced, false);
});

test('field 33 alone identifies promotions; missing, forced, and unrecognized data never imply Jio', () => {
  for (const [value, expected] of [[0, null], [1, 'student'], [2, 'jio'], [99, null]]) {
    const sub = decodeSubscription(Buffer.concat([snapshot(), v(33, value)]));
    assert.equal(sub.promo, expected);
    assert.equal(sub.tier, 'pro');
    assert.deepEqual(safeSubscription(sub), sub);
  }
  const noPromo = decodeSubscription(Buffer.concat([snapshot(), v(29, 1)]));
  assert.equal(noPromo.promo, null);
  assert.equal(safeSubscription({ ...noPromo, promo: 'jio' }).promo, null);
  assert.equal(safeSubscription({ nativeTier: 2, nativePromo: 2, status: 'ok' }).promo, null);
  for (const malformed of [m(33, Buffer.from('jio')), Buffer.concat([v(33, 2), v(33, 1)]), v(33, 0xffffffff)]) {
    assert.throws(() => decodeSubscription(Buffer.concat([snapshot(), malformed])), { code: 'INVALID_SUBSCRIPTION_METADATA' });
  }
});

test('Jio Pro remains Neon eligible but cannot take Carbon via stale verification, affinity or a reserved slot', async t => {
  let promo = 2;
  const f = await fixture({ accountCount: 2, subscriptionFetch: async () => ({
    payload: promo === null ? snapshot() : Buffer.concat([snapshot(), v(33, promo)]), observedAt,
  }) });
  t.after(f.close);
  const [jio, regular] = f.store.data.accounts;
  const pool = f.app.pool, model = 'gemini-carbon';
  regular.subscription = decodeSubscription(snapshot());
  jio.providerStates = { [model]: { state: 'verified', checkedAt: Date.now(), mode: 8, attributionVerified: true } };
  const reserved = pool.reserveSlot(model, jio.id);
  assert.equal(reserved.accountId, jio.id);
  assert.equal((await (await query(f)).json()).subscription.promo, 'jio');
  const selected = await pool.run({ owner: 'synthetic', model, reservation: reserved, preferredAccountId: jio.id }, async () => ({}));
  assert.equal(selected.accountId, regular.id);
  assert.equal(pool.stats(jio.id).inFlight, 0);
  const a = pool.snapshotAccounts().find(a => a.id === jio.id);
  assert.deepEqual(a.planExcludedModels, [model]);
  assert.equal(a.routingEligibilityByModel['gemini-neon'], true);
  assert.equal(a.routingEligibilityByModel['gemini-helium'], true);
  assert.equal(a.routingEligibilityByModel[model], false);
  regular.enabled = false;
  assert.equal(pool.hasEligibleAccount(model), false);
  assert.equal(pool.reserveSlot(model, jio.id), null);
  assert.equal(pool.hasEligibleAccount('gemini-helium', {requireConfirmedHighResImageTier:true}), false);
  for (const next of [1, 0, 999, null]) {
    promo = next;
    f.app.accounts.subscriptionAttempts.clear();
    assert.equal((await query(f)).status, 200);
    assert.equal(pool.hasEligibleAccount(model), true);
    assert.equal(pool.hasEligibleAccount('gemini-helium', {requireConfirmedHighResImageTier:true}), true);
  }
  for (const status of ['error', 'missing', 'unqueried']) {
    assert.equal(modelRoutingAllowed({subscription: {...regular.subscription, status, nativePromo:2}}, model), true);
  }
});

test('subscription decoder rejects ambiguous malformed fields; safe snapshots cannot retain account data or stale GetUsageInfo tier', () => {
  for (const bytes of [
    Buffer.concat([v(21, 2), v(21, 3)]),
    m(21, Buffer.from('PRIVATE')),
    v(21, 0xffffffff),
    v(29, 2),
    Buffer.concat([v(29, 0), v(29, 1)]),
    m(29, Buffer.from('x')),
    Buffer.from([0x80]),
    Buffer.alloc(512 * 1024 + 1),
  ]) assert.throws(() => decodeSubscription(bytes), { code: 'INVALID_SUBSCRIPTION_METADATA' });
  const decoded = decodeSubscription(Buffer.concat([snapshot(), m(36, Buffer.from('PRIVATE_GOOGLE_IDENTIFIER'))]));
  const clean = safeSubscription({ ...decoded, token: 'PRIVATE_TOKEN', email: 'PRIVATE_EMAIL', updatedAt: observedAt });
  assert.doesNotMatch(JSON.stringify(clean), /PRIVATE|token|email/);
  assert.deepEqual(safeSubscription(clean), clean);
  assert.equal(safeSubscription({ tier: 'pro', nativeTier: 2, status: 'ok' }).tier, 'unknown');
  // Legacy persisted GetUsageInfo snapshots must be invalidated so stale bogus 'pro' tiers never persist.
  const legacy = safeSubscription({ source: 'official', provider: 'google-robin', rpc: 'GetUsageInfo', status: 'ok', tier: 'pro', nativeTier: 2, updatedAt: observedAt });
  assert.equal(legacy.tier, 'unknown');
  assert.equal(legacy.status, 'missing');
  assert.equal(legacy.rpc, null);
  assert.equal(safeSubscription({ ...decoded, updatedAt: 'not a date' }).updatedAt, null);
});

test('subscription request uses GetUserStatus with RequestMetadata advertising ENABLE_USER_SUBSCRIPTION_TIER (529)', () => {
  const req = buildSubscriptionRequest();
  assert.equal(SUBSCRIPTION_RPC, '/assistant.mobile.robin.RobinService/GetUserStatus');
  const root = parse(req);
  assert.equal(root.length, 1);
  assert.equal(root[0].number, 1);
  assert.equal(root[0].wire, 2);
  const meta = parse(root[0].payload);
  const capField = meta.find(f => f.number === 6 && f.wire === 2);
  assert.ok(capField, 'RequestMetadata must include field 6 (clientCapabilities)');
  const capList = parse(capField.payload).find(f => f.number === 2 && f.wire === 2);
  assert.ok(capList, 'ClientCapabilities must include packed field 2 (capabilities)');
  // Varint decode packed field 2 and assert 529 (ENABLE_USER_SUBSCRIPTION_TIER) is present.
  let val = 0, shift = 0;
  for (const byte of capList.payload) { val |= (byte & 127) << shift; shift += 7; if (!(byte & 128)) break; }
  assert.equal(val, SUBSCRIPTION_CAPABILITY_USER_TIER);
  assert.equal(val, 529);
});

test('History reads are read-only and scoped only to bard_activity_enabled, including explicit false', async () => {
  const sent = [];
  const reply = payload => ({ connect: () => {
    const client = new EventEmitter(); client.destroy = () => {};
    client.request = headers => {
      const request = new EventEmitter();
      request.end = frame => {
        sent.push({ path: headers[':path'], fields: parse(frame.subarray(5)) });
        request.emit('response', { ':status': 200 }); request.emit('data', frameGrpcMessage(payload));
        request.emit('trailers', { 'grpc-status': '0' }); request.emit('end');
      };
      return request;
    };
    return client;
  }});
  for (const enabled of [false, true]) {
    const prefs = Buffer.concat([v(5, Number(enabled)), v(200, Number(!enabled))]);
    assert.equal(await fetchGoogleHistory('synthetic', reply(m(1, prefs))), enabled);
    const read = sent.pop();
    assert.equal(read.path, '/assistant.mobile.robin.RobinService/ReadUserPreferences');
    assert.deepEqual(read.fields.map(f => f.number), [1, 2]);
    assert.deepEqual(read.fields[0].payload, m(1, Buffer.from('bard_activity_enabled')));
  }
  assert.equal(await fetchGoogleHistory('synthetic',reply(m(1,v(200,1)))),null);
  for (const bytes of [v(1,0),m(1,v(5,2)),m(1,Buffer.concat([v(5,1),v(5,0)]))]) {
    await assert.rejects(fetchGoogleHistory('synthetic',reply(bytes)),{code:'INVALID_HISTORY_PREFERENCE'});
  }
});

test('History write transport is scoped strictly to field 5 (bard_activity_enabled) and experimental controls stay unexposed', async t => {
  const seen = [];
  const reply = (bytes, rpcExpected) => ({
    connect: () => {
      const client = new EventEmitter(); client.destroy = () => {}; client.close = () => client.emit('close');
      client.request = headers => {
        if (rpcExpected) assert.equal(headers[':path'], rpcExpected);
        const req = new EventEmitter(); req.rstCode = 0; req.close = () => {};
        req.end = payload => {
          seen.push(parse(payload.subarray(5)));
          queueMicrotask(() => {
            req.emit('response', { ':status': 200 });
            req.emit('data', frameGrpcMessage(bytes));
            req.emit('trailers', { 'grpc-status': '0' });
            req.emit('end');
          });
        };
        return req;
      };
      return client;
    },
  });
  for (const enabled of [true, false]) {
    await updateGoogleHistory('synthetic', enabled, reply(v(1, 1), '/assistant.mobile.robin.RobinService/UpdateUserPreferences'));
    const writeMsg = parse(seen.at(-1)[0].payload);
    assert.deepEqual(writeMsg.map(f => [f.number, f.payload[0]]), [[5, Number(enabled)]]);
  }
  await assert.rejects(updateGoogleHistory('synthetic', true, reply(v(1, 2))), { code: 'HISTORY_UPDATE_UNCONFIRMED' });

  let reads = 0;
  let writes = [];
  let currentHistory = false;
  const f = await fixture({
    historyFetch: async () => { reads++; return currentHistory; },
    historyUpdate: async (_id, enabled) => { writes.push(enabled); currentHistory = enabled; },
  });
  t.after(f.close);
  const root = 'accounts/acc-0/';
  const patch = body => ({ method: 'PATCH', body });
  const valid = { enabled: true, confirmed: true };
  for (const sender of [f.request, f.api]) assert.ok((await sender('/admin/api/' + root + 'history', patch(valid))).status >= 400);
  assert.equal((await f.admin(root + 'history', patch({ enabled: true }))).status, 400);
  assert.equal((await f.admin(root + 'history', patch({ enabled: 'yes', confirmed: true }))).status, 400);
  for (const kind of ['personal-context', 'gemini-context']) {
    assert.ok((await f.admin(root + kind, patch(valid))).status >= 400);
    assert.ok((await f.admin(root + kind, { method: 'POST', body: {} })).status >= 400);
  }
  assert.equal(reads, 0);
  assert.deepEqual(writes, []);

  // Seed prefix cache for acc-0 via a real completion and verify confirmed History toggle verifies read-back and evicts cache.
  const fCache = await fixture({
    accountCount: 1,
    historyFetch: async () => { reads++; return currentHistory; },
    historyUpdate: async (_id, enabled) => { writes.push(enabled); currentHistory = enabled; },
  });
  t.after(fCache.close);
  const chatRes = await fCache.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'seed history eviction' }] },
  });
  assert.equal(chatRes.status, 200);
  assert.equal((await (await fCache.admin('prefix-cache')).json()).entries, 1);

  const onRes = await fCache.admin(root + 'history', patch({ enabled: true, confirmed: true }));
  assert.equal(onRes.status, 200);
  assert.equal((await onRes.json()).history.enabled, true);
  assert.deepEqual(writes, [true]);
  assert.equal(reads, 1);
  assert.equal((await (await fCache.admin('prefix-cache')).json()).entries, 0);
  assert.ok(fCache.store.data.accounts.every(a => !Object.hasOwn(a, 'history')));

  const offRes = await fCache.admin(root + 'history', patch({ enabled: false, confirmed: true }));
  assert.equal(offRes.status, 200);
  assert.equal((await offRes.json()).history.enabled, false);
  assert.deepEqual(writes, [true, false]);
  assert.equal(reads, 2);

  // Read-back mismatch fails closed with HISTORY_UPDATE_UNCONFIRMED.
  fCache.app.accounts.historyUpdate = async () => {};
  const badRes = await fCache.admin(root + 'history', patch({ enabled: true, confirmed: true }));
  assert.equal(badRes.status, 502);
  assert.equal((await badRes.json()).error?.code, 'HISTORY_UPDATE_UNCONFIRMED');
});

test('Memory read/write transport is scoped strictly to field 78 (enable_personal_context_gemini)', async () => {
  const seen = [];
  const reply = (bytes, rpcExpected) => ({
    connect: () => {
      const client = new EventEmitter(); client.destroy = () => {}; client.close = () => client.emit('close');
      client.request = headers => {
        if (rpcExpected) assert.equal(headers[':path'], rpcExpected);
        const req = new EventEmitter(); req.rstCode = 0; req.close = () => {};
        req.end = payload => {
          seen.push(parse(payload.subarray(5)));
          queueMicrotask(() => {
            req.emit('response', { ':status': 200 });
            req.emit('data', frameGrpcMessage(bytes));
            req.emit('trailers', { 'grpc-status': '0' });
            req.emit('end');
          });
        };
        return req;
      };
      return client;
    },
  });
  assert.equal(await fetchGoogleMemory('synthetic', reply(m(1, Buffer.concat([v(5, 1), v(78, 0), v(200, 1)])))), false);
  assert.equal(await fetchGoogleMemory('synthetic', reply(m(1, v(78, 1)))), true);
  for (const bytes of [v(1, 0), m(1, v(78, 2)), m(1, Buffer.concat([v(78, 1), v(78, 0)]))]) {
    await assert.rejects(fetchGoogleMemory('synthetic', reply(bytes)), { code: 'INVALID_MEMORY_PREFERENCE' });
  }
  await updateGoogleMemory('synthetic', false, reply(v(1, 1)));
  const writeMsg = parse(seen.at(-1)[0].payload);
  assert.deepEqual(writeMsg.map(f => [f.number, f.payload[0]]), [[78, 0]]);
  await assert.rejects(updateGoogleMemory('synthetic', false, reply(v(1, 2))), { code: 'MEMORY_UPDATE_UNCONFIRMED' });
});

test('Memory check and confirmed update enforce CSRF, confirmation, and read-back verification', async t => {
  let currentMemory = true;
  let reads = 0;
  let writes = [];
  const f = await fixture({
    memoryFetch: async () => { reads++; return currentMemory; },
    memoryUpdate: async (_id, enabled) => { writes.push(enabled); currentMemory = enabled; },
  });
  t.after(f.close);
  const path = 'accounts/acc-0/memory';
  assert.ok((await f.api('/admin/api/' + path, { method: 'POST', body: {} })).status >= 400);
  assert.ok((await f.request('/admin/api/' + path, { method: 'PATCH', body: { enabled: false, confirmed: true } })).status >= 400);
  assert.equal((await f.admin(path, { method: 'PATCH', body: { enabled: false } })).status, 400);
  assert.equal((await f.admin(path, { method: 'PATCH', body: { enabled: 'no', confirmed: true } })).status, 400);
  assert.equal(writes.length, 0);

  const checkRes = await f.admin(path, { method: 'POST', body: {} });
  assert.equal(checkRes.status, 200);
  assert.equal((await checkRes.json()).memory.enabled, true);
  assert.equal((await f.admin(path, { method: 'POST', body: {} })).status, 429);
  assert.equal(reads, 1);

  const updateRes = await f.admin(path, { method: 'PATCH', body: { enabled: false, confirmed: true } });
  assert.equal(updateRes.status, 200);
  assert.equal((await updateRes.json()).memory.enabled, false);
  assert.deepEqual(writes, [false]);
  assert.equal(reads, 2);
  assert.ok(f.store.data.accounts.every(a => !Object.hasOwn(a, 'memory')));

  // Read-back mismatch fails closed with MEMORY_UPDATE_UNCONFIRMED.
  f.app.accounts.memoryUpdate = async () => {};
  const badRes = await f.admin(path, { method: 'PATCH', body: { enabled: true, confirmed: true } });
  assert.equal(badRes.status, 502);
  assert.equal((await badRes.json()).error?.code, 'MEMORY_UPDATE_UNCONFIRMED');
});

test('History check is explicit, scoped, throttled, CSRF protected, and not persisted', async t => {
  let calls = 0;
  const f = await fixture({ historyFetch: async () => { calls++; return false; } }); t.after(f.close);
  const path = 'accounts/acc-0/history';
  const post = { method: 'POST', body: {} };
  await f.admin('overview'); await f.admin('accounts');
  assert.ok((await f.api('/admin/api/' + path, post)).status >= 400);
  assert.ok((await f.request('/admin/api/' + path, post)).status >= 400);
  assert.equal((await f.admin(path, { ...post, body: { enabled: true } })).status, 400);
  assert.equal(calls, 0);
  const res = await f.admin(path, post);
  assert.equal(res.status, 200);
  const { history } = await res.json();
  assert.deepEqual(history, { enabled: false, checkedAt: history.checkedAt });
  assert.ok(Number.isFinite(Date.parse(history.checkedAt)));
  assert.equal((await f.admin(path, post)).status, 429);
  assert.equal(calls, 1);
  assert.equal((await f.admin('accounts/acc-1/history', post)).status, 200);
  assert.equal(calls, 2);
  assert.ok(f.store.data.accounts.every(a => !Object.hasOwn(a, 'history')));
  assert.ok(f.app.accounts.list().every(a => !Object.hasOwn(a, 'history')));
});

test('History check never passes upstream errors through or reports a cancelled lookup as off', async t => {
  const f = await fixture({ historyFetch: async () => { throw Error('PRIVATE_UPSTREAM'); } }); t.after(f.close);
  const res = await f.admin('accounts/acc-0/history', { method: 'POST', body: {} });
  assert.equal(res.status, 502);
  assert.doesNotMatch(await res.text(), /PRIVATE_UPSTREAM/);
  const abort = new AbortController();
  f.app.accounts.historyFetch = async () => { abort.abort(); return false; };
  await assert.rejects(f.app.accounts.checkHistory('acc-1', { signal: abort.signal }), { code: 'HISTORY_CHECK_CANCELLED' });
});

function transport(emit, expectedUa = 'node') {
  const state = { connects: 0, requests: 0, cancelled: 0 };
  const request = new EventEmitter(); request.rstCode = 0; request.close = () => state.cancelled++;
  request.end = bytes => { assert.deepEqual(bytes, frameGrpcMessage(buildSubscriptionRequest())); queueMicrotask(() => emit(request)); };
  const client = new EventEmitter(); client.destroy = () => {}; client.close = () => client.emit('close');
  client.request = headers => { state.requests++; assert.equal(headers[':method'], 'POST'); assert.equal(headers[':path'], SUBSCRIPTION_RPC); assert.equal(headers.authorization, 'Bearer synthetic-token'); assert.equal(headers['user-agent'], expectedUa); return request; };
  return { state, connect: origin => { state.connects++; assert.equal(origin, SUBSCRIPTION_ORIGIN); return client; } };
}

test('read-only status transport requires one complete HTTP200/gRPC0 unary payload', async (ctx) => {
  const prevUa = process.env.GEMINI_USER_AGENT;
  delete process.env.GEMINI_USER_AGENT;
  ctx.after(() => { if (prevUa === undefined) delete process.env.GEMINI_USER_AGENT; else process.env.GEMINI_USER_AGENT = prevUa; });
  const t = transport(r => { r.emit('response', { ':status': 200 }); r.emit('data', frameGrpcMessage(snapshot())); r.emit('trailers', { 'grpc-status': '0' }); r.emit('end'); });
  const result = await fetchGoogleSubscription('synthetic-token', { connect: t.connect });
  assert.equal(decodeSubscription(result.payload).tier, 'pro'); assert.equal(t.state.requests, 1);
  for (const invalid of ['missing_status', 'reset', 'multiple']) {
    const t = transport(r => { r.emit('response', { ':status': 200 }); r.emit('data', frameGrpcMessage(snapshot())); if (invalid === 'multiple') r.emit('data', frameGrpcMessage(snapshot())); if (invalid !== 'missing_status') r.emit('trailers', { 'grpc-status': '0' }); if (invalid === 'reset') r.rstCode = 8; r.emit('end'); });
    await assert.rejects(fetchGoogleSubscription('synthetic-token', { connect: t.connect }), e => /^SUBSCRIPTION_/.test(e.code)); assert.equal(t.state.requests, 1);
  }
});

test('status transport does not retry rejection, timeout or cancellation, or echo upstream bodies', async () => {
  for (const [headers, code] of [[{ ':status': 403 }, 'SUBSCRIPTION_AUTH_REJECTED'], [{ ':status': 429 }, 'SUBSCRIPTION_RATE_LIMITED'], [{ ':status': 200, 'grpc-status': '9' }, 'SUBSCRIPTION_PRECONDITION_REQUIRED']]) {
    const t = transport(r => r.emit('response', headers)); await assert.rejects(fetchGoogleSubscription('synthetic-token', { connect: t.connect }), { code }); assert.equal(t.state.requests, 1);
  }
  const t = transport(() => {}); await assert.rejects(fetchGoogleSubscription('synthetic-token', { connect: t.connect, timeoutMs: 10 }), { code: 'SUBSCRIPTION_TIMEOUT' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetchGoogleSubscription('synthetic-token', { connect: t.connect, signal: controller.signal }), { code: 'SUBSCRIPTION_CANCELLED' });
  assert.equal(t.state.requests, 1);
});

test('manual subscription lookup is account scoped, passive on overview, and preserves unrelated state', async t => {
  let calls = 0, quota = 0, terms = 0;
  const f = await fixture({ subscriptionFetch: async () => { calls++; return { payload: snapshot(), observedAt }; }, quotaFetch: async () => { quota++; throw Error('No quota query'); }, termsAccept: async () => { terms++; throw Error('No terms acceptance'); } }); t.after(f.close);
  const withoutSubscriptions = () => JSON.parse(JSON.stringify(f.store.data, (key, value) => key === 'subscription' ? undefined : value));
  const before = withoutSubscriptions();
  await f.admin('overview'); await f.admin('accounts'); assert.equal(calls, 0);
  const response = await query(f); assert.equal(response.status, 200); const result = (await response.json()).subscription;
  assert.equal(result.tier, 'pro'); assert.equal(result.updatedAt, observedAt);
  assert.deepEqual(withoutSubscriptions(), before); assert.equal(f.store.data.accounts[1].subscription, undefined);
  assert.equal(JSON.parse(fs.readFileSync(f.store.file)).accounts[0].subscription.nativeTier, 2);
  assert.equal(f.seen.length, 0); assert.equal(quota, 0); assert.equal(terms, 0); assert.equal(calls, 1);
  const listed = (await (await f.admin('accounts')).json()).accounts;
  assert.equal(listed[0].subscription.tier, 'pro'); assert.equal(listed[1].subscription.status, 'unqueried');
  assert.equal((await query(f)).status, 429); assert.equal(calls, 1);
});

test('subscription route retains admin/CSRF, body and account checks without a generation busy lock', async t => {
  let calls = 0; const f = await fixture({ subscriptionFetch: async () => { calls++; return { payload: snapshot() }; } }); t.after(f.close);
  assert.ok((await f.api('/admin/api/accounts/acc-0/subscription', { method: 'POST', body: {} })).status >= 400);
  assert.ok((await f.request('/admin/api/accounts/acc-0/subscription', { method: 'POST', body: {} })).status >= 400);
  assert.equal((await f.admin('accounts/acc-0/subscription', { method: 'POST', body: { tier: 'pro' } })).status, 400);
  f.store.data.accounts[0].enabled = false; assert.equal((await query(f)).status, 409);
  f.store.data.accounts[0].enabled = true; f.app.pool.stats('acc-0').inFlight = 1;
  const response = await query(f); assert.equal(response.status, 200);
  assert.equal((await response.json()).subscription.tier, 'pro');
  assert.equal(f.app.pool.stats('acc-0').inFlight, 1); assert.equal(calls, 1);
  f.app.pool.stats('acc-0').inFlight = 0;
});

test('coalesced lookups make one request and failed refresh retains a clearly errored prior snapshot', async t => {
  let release, calls = 0; const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture({ subscriptionFetch: async () => { calls++; await gate; return { payload: snapshot(), observedAt }; } }); t.after(f.close);
  const a = f.app.accounts.refreshSubscription('acc-0'), b = f.app.accounts.refreshSubscription('acc-0'); release();
  assert.deepEqual(await a, await b); assert.equal(calls, 1);
  f.app.accounts.subscriptionAttempts.clear();
  f.app.accounts.subscriptionFetch = async () => { throw Object.assign(Error('PRIVATE_UPSTREAM_BODY'), { code: 'SUBSCRIPTION_TIMEOUT', status: 504 }); };
  const response = await query(f); assert.equal(response.status, 504); assert.doesNotMatch(await response.text(), /PRIVATE/);
  const state = f.app.accounts.list()[0].subscription; assert.equal(state.status, 'error'); assert.equal(state.updatedAt, observedAt); assert.equal(state.errorCode, 'SUBSCRIPTION_TIMEOUT');
});

test('cancellation stops subscription lookup and shutdown prevents late snapshot writes', async t => {
  let entered, release; const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const f = await fixture({ subscriptionFetch: async () => { entered(); await gate; return { payload: snapshot() }; } }); t.after(f.close);
  const controller = new AbortController(), pending = f.app.accounts.refreshSubscription('acc-0', { signal: controller.signal });
  await ready; f.app.accounts.close(); controller.abort();
  await assert.rejects(pending, { code: 'SUBSCRIPTION_CANCELLED' }); release();
  assert.equal(f.store.data.accounts[0].subscription, undefined); assert.equal(f.app.accounts.subscriptionPending.size, 0);
});

test('coalesced single-flight ref-counts caller aborts and single-caller cancel never overwrites valid subscription with error', async t => {
  let subEntered, subRelease, subUpstreamSignal;
  const subReady = new Promise(r => { subEntered = r; }), subGate = new Promise(r => { subRelease = r; });
  let quotaEntered, quotaRelease, quotaUpstreamSignal;
  const quotaReady = new Promise(r => { quotaEntered = r; }), quotaGate = new Promise(r => { quotaRelease = r; });
  let termsEntered, termsRelease, termsUpstreamSignal;
  const termsReady = new Promise(r => { termsEntered = r; }), termsGate = new Promise(r => { termsRelease = r; });

  const f = await fixture({
    subscriptionFetch: async (_token, { signal }) => {
      subUpstreamSignal = signal;
      subEntered();
      await subGate;
      return { payload: snapshot(2), observedAt };
    },
    quotaFetch: async (_token, { signal }) => {
      quotaUpstreamSignal = signal;
      quotaEntered();
      await quotaGate;
      return { payload: Buffer.alloc(0), observedAt };
    },
    termsAccept: async (_token, { signal }) => {
      termsUpstreamSignal = signal;
      termsEntered();
      await termsGate;
      return { status: 'accepted', version: 1, legacyVersion: null, acceptedAt: observedAt };
    },
  });
  t.after(f.close);
  f.store.data.accounts[0].googleSubject = 'sub-acc-0';

  // 1. Coalesced subscription refresh: caller 1 aborts, caller 2 succeeds, upstream is NOT aborted.
  const subC1 = new AbortController(), subC2 = new AbortController();
  const pSub1 = f.app.accounts.refreshSubscription('acc-0', { signal: subC1.signal });
  const pSub2 = f.app.accounts.refreshSubscription('acc-0', { signal: subC2.signal });
  await subReady;
  subC1.abort();
  await assert.rejects(pSub1, { code: 'SUBSCRIPTION_CANCELLED', status: 499 });
  assert.equal(subUpstreamSignal.aborted, false, 'shared upstream signal must remain active for remaining waiter');
  subRelease();
  const subRes = await pSub2;
  assert.equal(subRes.status, 'ok');
  assert.equal(subRes.tier, 'pro');

  // 2. Coalesced quota refresh: caller 1 aborts, caller 2 succeeds.
  const qC1 = new AbortController(), qC2 = new AbortController();
  const pQ1 = f.app.accounts.refreshQuota('acc-0', { signal: qC1.signal });
  const pQ2 = f.app.accounts.refreshQuota('acc-0', { signal: qC2.signal });
  await quotaReady;
  qC1.abort();
  await assert.rejects(pQ1, { code: 'QUOTA_CANCELLED', status: 499 });
  assert.equal(quotaUpstreamSignal.aborted, false);
  quotaRelease();
  await pQ2;

  // 3. Coalesced terms acceptance: caller 1 aborts, caller 2 succeeds.
  const tC1 = new AbortController(), tC2 = new AbortController();
  const pT1 = f.app.accounts.acceptTerms('acc-0', { confirmed: true, signal: tC1.signal });
  const pT2 = f.app.accounts.acceptTerms('acc-0', { confirmed: true, signal: tC2.signal });
  await termsReady;
  tC1.abort();
  await assert.rejects(pT1, { code: 'TOS_CANCELLED', status: 499 });
  assert.equal(termsUpstreamSignal.aborted, false);
  termsRelease();
  const tRes = await pT2;
  assert.equal(tRes.status, 'accepted');

  // 4. Single-caller subscription cancellation (tab close) never overwrites prior 'pro' snapshot with status:'error'.
  f.app.accounts.subscriptionAttempts.clear();
  let singleEntered, singleSignal;
  const singleReady = new Promise(r => { singleEntered = r; });
  f.app.accounts.subscriptionFetch = async (_token, { signal }) => {
    singleSignal = signal;
    singleEntered();
    await new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'SUBSCRIPTION_CANCELLED', status: 499 })), { once: true });
    });
  };
  const singleCtrl = new AbortController();
  const singlePending = f.app.accounts.refreshSubscription('acc-0', { signal: singleCtrl.signal });
  await singleReady;
  singleCtrl.abort();
  await assert.rejects(singlePending, { code: 'SUBSCRIPTION_CANCELLED', status: 499 });
  assert.equal(singleSignal.aborted, true);
  const preserved = f.app.accounts.list()[0].subscription;
  assert.equal(preserved.status, 'ok');
  assert.equal(preserved.tier, 'pro');
  assert.equal(preserved.errorCode, null);
});

test('aborted request after readJson is dropped before inference and app.close() drains work before store.unlock()', async t => {
  const f = await fixture({ allowAutomaticRecovery: true });
  t.after(() => fs.rmSync(f.store.directory, { recursive: true, force: true }));
  f.store.lock();

  // 1. Disconnect right as readJson finishes must skip execute() / openTurn.
  f.app.server.once('request', (req, res) => {
    if (req.url === '/v1/chat/completions') {
      req.once('end', () => { res.destroy(); });
    }
  });
  await new Promise(resolve => {
    const req = http.request(f.base + '/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + f.key.key, 'Content-Type': 'application/json' },
    }, res => { res.on('data', () => {}); res.on('close', resolve); res.on('end', resolve); });
    req.on('error', resolve);
    req.end(JSON.stringify({ model: 'gemini-argon', messages: [{ role: 'user', content: 'early-abort' }] }));
  });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(f.seen.length, 0);

  // 2. Start detached RequestResumption turn + background token refresh, then app.close() -> store.unlock().
  let turnEntered, turnSettledAfterCleanup = false;
  const turnReady = new Promise(r => { turnEntered = r; });
  const origRunTurn = f.app.provider.runTurn.bind(f.app.provider);
  f.app.provider.runTurn = async (...args) => {
    try {
      return await origRunTurn(...args);
    } finally {
      await new Promise(r => setTimeout(r, 35));
      turnSettledAfterCleanup = true;
    }
  };
  f.app.provider.openTurn = (_token, options) => ({
    events: (async function* () {
      turnEntered();
      await new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { code: 'NATIVE_TRANSPORT_ABORTED' }));
        }, { once: true });
      });
    })(),
    cancel() {},
  });
  const clientCtrl = new AbortController();
  const detachedReq = fetch(f.base + '/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + f.key.key,
      'Content-Type': 'application/json',
      'X-Session-ID': 'shutdown-drain-session',
    },
    body: JSON.stringify({ model: 'gemini-argon', messages: [{ role: 'user', content: 'drain check' }] }),
    signal: clientCtrl.signal,
  }).catch(() => null);
  await turnReady;
  clientCtrl.abort();
  await detachedReq;

  let refreshEntered;
  const refreshReady = new Promise(r => { refreshEntered = r; });
  f.app.accounts.invalidate('acc-1');
  f.app.accounts.refresh = async () => {
    refreshEntered();
    await new Promise(r => setTimeout(r, 80));
    return { accessToken: 'late-access', refreshToken: 'late-rotated-refresh', expiresInSeconds: 3600 };
  };
  const bgRefresh = f.app.accounts.getValidAccessToken('acc-1').catch(e => e);
  await refreshReady;

  const beforeDisk = fs.readFileSync(f.store.file, 'utf8');
  await f.app.close();
  assert.equal(turnSettledAfterCleanup, true, 'app.close() must wait for in-flight execute() cleanup before returning');
  f.store.unlock();
  await bgRefresh;
  await new Promise(r => setTimeout(r, 50));

  assert.equal(f.store.closed, true);
  assert.throws(() => f.store.save(), { code: 'STATE_CLOSED', status: 503 });
  const afterDisk = fs.readFileSync(f.store.file, 'utf8');
  assert.equal(afterDisk.includes('late-rotated-refresh'), false, 'no late refresh token write may occur after close/unlock');
  assert.equal(afterDisk, beforeDisk);
});

test('confirmed Free subscription invalidates stale pre-Free Neon verification and excludes Neon and Helium routing while keeping Helium-low/Lite', async t => {
  const preFreeAt = Date.parse('2026-10-25T12:00:00.000Z');
  const freeObservedAt = '2026-10-28T12:00:00.000Z';
  const postFreeAt = Date.parse('2026-10-28T13:00:00.000Z');
  const f = await fixture({
    subscriptionFetch: async () => ({ payload: snapshot(1), observedAt: freeObservedAt }),
  });
  t.after(f.close);

  // Seed acc-0 with pre-Free verified Neon + Helium + Flash-Lite (as if it used to be Pro).
  f.store.data.accounts[0].providerStates = {
    'gemini-neon': { state: 'verified', checkedAt: preFreeAt, mode: 3, attributionVerified: true },
    'gemini-helium': { state: 'verified', checkedAt: preFreeAt, mode: 1, attributionVerified: true },
    'gemini-flash-lite': { state: 'verified', checkedAt: preFreeAt, mode: 6 },
  };
  f.store.save();

  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'verified');
  assert.equal(f.app.pool.available('gemini-neon').some(a => a.id === 'acc-0'), true);

  // Confirm acc-0 is now Free via GetUserStatus.
  const subRes = await query(f, 'acc-0');
  assert.equal(subRes.status, 200);
  assert.equal((await subRes.json()).subscription.tier, 'free');

  const snapAfterFree = f.app.pool.snapshotAccounts().find(a => a.id === 'acc-0');
  assert.equal(snapAfterFree.modelStates['gemini-neon'].state, 'unverified');
  assert.equal(snapAfterFree.modelStates['gemini-helium'].state, 'verified');
  assert.equal(snapAfterFree.modelStates['gemini-flash-lite'].state, 'verified');
  assert.equal(snapAfterFree.routingEligibilityByModel['gemini-neon'], false);
  // The verified Helium record stays as evidence, but confirmed Free accounts never route gemini-helium
  // (thinking level 2); they route gemini-helium-low (same FAST wire mode, fixed level 1).
  assert.equal(snapAfterFree.routingEligibilityByModel['gemini-helium'], false);
  assert.equal(snapAfterFree.routingEligibilityByModel['gemini-helium-low'], true);
  assert.equal(snapAfterFree.routingEligibilityByModel['gemini-flash-lite'], true);
  assert.deepEqual(snapAfterFree.planExcludedModels, ['gemini-neon', 'gemini-carbon', 'gemini-helium']);
  assert.equal(snapAfterFree.routingEligible, true);
  const published = model => ({ publishedModel: model });
  assert.equal(f.app.pool.available('gemini-neon', published('gemini-neon')).some(a => a.id === 'acc-0'), false);
  assert.equal(f.app.pool.available('gemini-helium', published('gemini-helium')).some(a => a.id === 'acc-0'), false);
  assert.equal(f.app.pool.available('gemini-helium-low', published('gemini-helium-low')).some(a => a.id === 'acc-0'), true);
  assert.equal(f.app.pool.available('gemini-flash-lite', published('gemini-flash-lite')).some(a => a.id === 'acc-0'), true);
  // Media routing reuses the gemini-helium key as a tier profile only: Free stays a valid media target.
  assert.equal(f.app.pool.available('gemini-helium').some(a => a.id === 'acc-0'), true);

  // Disabling acc-0 must NOT misclassify helium-low/flash-lite as planExcludedModels.
  f.store.data.accounts[0].enabled = false;
  const disabledSnap = f.app.pool.snapshotAccounts().find(a => a.id === 'acc-0');
  assert.deepEqual(disabledSnap.planExcludedModels, ['gemini-neon', 'gemini-carbon', 'gemini-helium']);
  f.store.data.accounts[0].enabled = true;

  // If Google actually serves real Neon attribution AFTER freeObservedAt, verification & routing recover honestly.
  f.store.data.accounts[0].providerStates['gemini-neon'] = { state: 'verified', checkedAt: postFreeAt, mode: 3, attributionVerified: true };
  const recoveredSnap = f.app.pool.snapshotAccounts().find(a => a.id === 'acc-0');
  assert.equal(recoveredSnap.modelStates['gemini-neon'].state, 'verified');
  assert.equal(recoveredSnap.routingEligibilityByModel['gemini-neon'], true);
  assert.deepEqual(recoveredSnap.planExcludedModels, ['gemini-carbon', 'gemini-helium']); // Carbon stays out for a confirmed Free account until it is verified after the snapshot; Helium stays out on Free regardless of verification

  // A subsequent MODEL_DOWNGRADE_REJECTED on a verified model clears its stale verified state persistently.
  f.app.accounts.recordUpstreamError('acc-0', {
    code: 'MODEL_DOWNGRADE_REJECTED',
    model: 'gemini-neon',
    status: 502,
    at: postFreeAt + 1000,
    nativeEvidence: { observedMode: 3 },
  });
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'unverified');
  // Even if another model later overwrites lastError, the downgraded model remains unverified.
  f.app.accounts.recordUpstreamError('acc-0', {
    code: 'TOOL_ARGUMENT_SCHEMA_MISMATCH',
    model: 'gemini-helium',
    status: 502,
    at: postFreeAt + 2000,
  });
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'unverified');
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-helium'].state, 'verified');
});

test('Carbon verification needs mode 8 plus Carbon attribution and records attributionVerified; Neon, Helium and Flash Lite keep their own rules', () => {
  const CARBON = 'gemini-carbon';
  // Real attributions seen on a Google AI Ultra account: High (level 2), Medium (level 4) and the plain form (levels 0 and 1).
  for (const value of ['Used 4 Carbon High model', 'Used 4 Carbon Medium model', 'Used 4 Carbon model']) assert.equal(hasCarbonAttribution(value), true, value);
  for (const value of ['Used 4 Neon High model', 'Used 4 Hydrogen High model', 'Used 4 Carbonara model', 'Used 4 Carbonated model', '', null, undefined, 8]) assert.equal(hasCarbonAttribution(value), false);
  assert.deepEqual(verifiedState(CARBON, { model: CARBON, resolvedModeCategory: 8, attribution: 'Used 4 Carbon High model' }, 1000), { state: 'verified', checkedAt: 1000, mode: 8, attributionVerified: true });
  for (const result of [
    { model: CARBON, resolvedModeCategory: 8 },
    { model: CARBON, resolvedModeCategory: 8, attribution: 'Used 4 Neon High model' },
    { model: CARBON, resolvedModeCategory: 3, attribution: 'Used 4 Carbon High model' },
    { model: CARBON, resolvedModeCategory: 6, attribution: 'Used 4 Carbon High model' },
    { model: 'gemini-neon', resolvedModeCategory: 8, attribution: 'Used 4 Carbon High model' },
  ]) assert.equal(verifiedState(CARBON, result), null);
  // The other models neither accept Carbon evidence nor change what they need.
  assert.equal(verifiedState('gemini-neon', { model: 'gemini-neon', resolvedModeCategory: 3, attribution: 'Used 4 Carbon High model' }), null);
  assert.equal(verifiedState('gemini-neon', { model: 'gemini-neon', resolvedModeCategory: 3, attribution: 'Used 4 Neon High model' }).attributionVerified, true);
  assert.equal(verifiedState('gemini-helium', { model: 'gemini-helium', resolvedModeCategory: 1, attribution: 'Used 4 Carbon High model' }), null);
  assert.equal(verifiedState('gemini-helium', { model: 'gemini-helium', resolvedModeCategory: 1, attribution: 'Used 4 Hydrogen High model' }).attributionVerified, true);
  assert.equal(Object.hasOwn(verifiedState('gemini-flash-lite', { model: 'gemini-flash-lite', resolvedModeCategory: 6 }, 1000), 'attributionVerified'), false);
  // A persisted Carbon state without the attribution flag, or with another mode, is not trusted.
  const now = Date.now();
  const stateOf = persisted => modelState({ providerStates: { [CARBON]: persisted } }, CARBON).state;
  assert.equal(stateOf({ state: 'verified', checkedAt: now, mode: 8 }), 'unverified');
  assert.equal(stateOf({ state: 'verified', checkedAt: now, mode: 3, attributionVerified: true }), 'unverified');
  assert.equal(stateOf({ state: 'verified', checkedAt: now, mode: 8, attributionVerified: true }), 'verified');
  // Prototype-like ids are never a model.
  for (const model of ['__proto__', 'constructor', 'prototype']) assert.equal(verifiedState(model, { model, resolvedModeCategory: 8, attribution: 'Used 4 Carbon High model' }), null);
});

test('Neon and Carbon routing leave confirmed Free and Plus accounts out unless verified after the plan snapshot; Pro, Ultra, Ultra Neon and unconfirmed plans are not excluded', () => {
  const NEON = 'gemini-neon';
  const CARBON = 'gemini-carbon';
  const snapshotAt = Date.parse('2026-11-20T12:00:00.000Z');
  const official = (nativeTier, extra = {}) => safeSubscription({ source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier, updatedAt: new Date(snapshotAt).toISOString(), ...extra });
  const verifiedAt = (model, mode, at) => ({ [model]: { state: 'verified', checkedAt: at, mode, attributionVerified: true } });
  for (const [nativeTier, plan] of [[1, 'free'], [4, 'plus']]) {
    const account = { subscription: official(nativeTier) };
    assert.equal(account.subscription.tier, plan);
    assert.equal(isConfirmedNeonExcludedSubscription(account), true, plan);
    assert.equal(isConfirmedCarbonExcludedSubscription(account), true, plan);
    for (const [model, mode] of [[NEON, 3], [CARBON, 8]]) {
      assert.equal(modelRoutingAllowed(account, model), false, `${plan} ${model} never verified`);
      // Verification at or before the plan snapshot is stale evidence and is invalidated.
      for (const at of [snapshotAt - 1000, snapshotAt]) {
        const stale = { ...account, providerStates: verifiedAt(model, mode, at) };
        assert.equal(modelState(stale, model).state, 'unverified', `${plan} ${model} stale`);
        assert.equal(modelRoutingAllowed(stale, model), false, `${plan} ${model} stale`);
      }
      // Verification after the snapshot is honest evidence of access.
      const fresh = { ...account, providerStates: verifiedAt(model, mode, snapshotAt + 1000) };
      assert.equal(modelState(fresh, model).state, 'verified', `${plan} ${model} fresh`);
      assert.equal(modelRoutingAllowed(fresh, model), true, `${plan} ${model} fresh`);
    }
    // Helium-low and Flash Lite are never gated by Free/Plus plans. The published gemini-helium ID
    // (thinking level 2, 256k) is hard-excluded on confirmed Free accounts even with a verified record;
    // its raw routing-key eligibility stays open because media generation proxies through the same key.
    for (const other of ['gemini-helium-low', 'gemini-flash-lite']) assert.equal(modelRoutingAllowed(account, other), true, plan + ' ' + other);
    assert.equal(modelRoutingAllowed(account, 'gemini-helium'), true, plan + ' gemini-helium routing key');
    assert.equal(publishedModelRoutingAllowed(account, 'gemini-helium'), plan !== 'free', plan + ' gemini-helium');
    assert.equal(publishedModelRoutingAllowed({ ...account, providerStates: verifiedAt('gemini-helium', 1, snapshotAt + 1000) }, 'gemini-helium'), plan !== 'free', plan + ' gemini-helium verified');
  }
  for (const [label, account] of [
    ['pro', { subscription: official(2) }],
    ['ultra', { subscription: official(3) }],
    ['ultra_neon', { subscription: official(5) }],
    ['unknown tier', { subscription: official(99) }],
    ['error status', { subscription: official(1, { status: 'error', errorCode: 'SUBSCRIPTION_TIMEOUT' }) }],
    ['not official', { subscription: { source: 'unknown', rpc: 'GetUserStatus', status: 'ok', tier: 'plus', nativeTier: 4 } }],
    ['unqueried', { subscription: safeSubscription({}) }],
    ['no subscription', {}],
  ]) {
    assert.equal(isConfirmedNeonExcludedSubscription(account), false, label);
    assert.equal(isConfirmedCarbonExcludedSubscription(account), false, label);
    assert.equal(modelRoutingAllowed(account, NEON), true, label);
    assert.equal(modelRoutingAllowed(account, CARBON), true, label);
    assert.equal(publishedModelRoutingAllowed(account, 'gemini-helium'), true, label);
  }
  for (const model of ['__proto__', 'constructor', 'prototype']) assert.equal(modelRoutingAllowed({ subscription: official(1) }, model), true);
});

test('Pool and HTTP keep Neon, Carbon and Free-Helium out of plan-excluded accounts, route them to allowed tiers, and still serve Helium on Plus', async t => {
  const f = await fixture({ accountCount: 2, allowFailover: false });
  t.after(f.close);
  const official = nativeTier => ({ source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier, updatedAt: '2026-11-20T12:00:00.000Z' });
  const snap = id => f.app.pool.snapshotAccounts().find(a => a.id === id);
  const ids = model => f.app.pool.available(model, { publishedModel: model }).map(a => a.id).sort();
  assert.deepEqual(snap('acc-0').planExcludedModels, []);
  assert.equal(snap('acc-0').routingEligibilityByModel['gemini-carbon'], true);
  for (const [nativeTier, excluded] of [[1, ['gemini-neon', 'gemini-carbon', 'gemini-helium']], [4, ['gemini-neon', 'gemini-carbon']], [2, []], [3, []], [5, []]]) {
    f.store.data.accounts[0].subscription = official(nativeTier);
    const a = snap('acc-0');
    assert.deepEqual(a.planExcludedModels, excluded, 'tier ' + nativeTier);
    assert.equal(a.routingEligibilityByModel['gemini-neon'], !excluded.includes('gemini-neon'));
    assert.equal(a.routingEligibilityByModel['gemini-carbon'], !excluded.includes('gemini-carbon'));
    assert.equal(a.routingEligibilityByModel['gemini-helium'], !excluded.includes('gemini-helium'));
    assert.equal(a.routingEligibilityByModel['gemini-helium-low'], true);
    assert.equal(a.routingEligibilityByModel['gemini-flash-lite'], true);
    assert.equal(ids('gemini-neon').includes('acc-0'), !excluded.includes('gemini-neon'));
    assert.equal(ids('gemini-carbon').includes('acc-0'), !excluded.includes('gemini-carbon'));
    assert.equal(ids('gemini-helium').includes('acc-0'), !excluded.includes('gemini-helium'));
  }
  assert.deepEqual(snap('acc-1').planExcludedModels, []);
  // acc-0 is a confirmed Plus plan and acc-1 a confirmed Pro plan: only acc-1 may serve Neon and Carbon.
  f.store.data.accounts[0].subscription = official(4);
  f.store.data.accounts[1].subscription = official(2);
  f.store.save();
  assert.deepEqual(ids('gemini-carbon'), ['acc-1']);
  assert.deepEqual(ids('gemini-neon'), ['acc-1']);
  assert.deepEqual(ids('gemini-helium'), ['acc-0', 'acc-1']);
  const body = { model: 'gemini-carbon', messages: [{ role: 'user', content: 'Synthetic Carbon request' }] };
  const served = await f.api('/v1/chat/completions', { method: 'POST', body });
  assert.equal(served.status, 200); assert.equal(served.headers.get('x-native-mode'), '8'); await served.text();
  assert.equal(f.seen.length, 1); assert.equal(f.seen[0].modeCategory, 8);
  const [plus, pro] = f.app.accounts.list();
  assert.equal(plus.modelStates['gemini-carbon'].state, 'unverified');
  assert.equal(pro.modelStates['gemini-carbon'].state, 'verified'); assert.equal(pro.modelStates['gemini-carbon'].mode, 8);
  assert.equal(f.store.data.accounts[1].providerStates['gemini-carbon'].attributionVerified, true);
  assert.equal(pro.modelStates['gemini-neon'].state, 'unverified');
  assert.equal((await (await f.request('/ready')).json()).upstreamVerified, false); // /ready stays Neon-only: a verified Carbon turn does not move it
  // Without an eligible Pro/Ultra account in the pool, both Carbon and Neon are refused before any upstream call, while Helium is still served on Plus.
  f.store.data.accounts[1].enabled = false;
  const refusedCarbon = await f.api('/v1/chat/completions', { method: 'POST', body }); assert.equal(refusedCarbon.status, 503); await refusedCarbon.text();
  const refusedNeon = await f.api('/v1/chat/completions', { method: 'POST', body: { ...body, model: 'gemini-neon' } }); assert.equal(refusedNeon.status, 503); await refusedNeon.text();
  assert.equal(f.seen.length, 1);
  const hydrogen = await f.api('/v1/chat/completions', { method: 'POST', body: { ...body, model: 'gemini-helium' } });
  assert.equal(hydrogen.status, 200); await hydrogen.text(); assert.equal(f.seen.at(-1).modeCategory, 1);
});

test('Confirmed Pro account without upstream Carbon entitlement fails honestly on precondition or downgrade while keeping Neon usable', async t => {
  const f = await fixture({
    accountCount: 1,
    allowFailover: false,
    downgradeBackoffRetries: 0,
    turns: [
      { text: 'Downgraded Neon answer', mode: 3, attribution: 'Used 4 Neon High model' },
      'Neon ok',
    ],
  });
  t.after(f.close);
  f.store.data.accounts[0].subscription = { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, updatedAt: '2026-11-20T12:00:00.000Z' };
  f.store.save();
  // 1. Upstream downgrades mode 8 Carbon request to mode 3 Neon -> rejected with 502 MODEL_DOWNGRADE_REJECTED, Carbon stays unverified.
  const downgraded = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-carbon', messages: [{ role: 'user', content: 'Carbon downgrade check' }] } });
  assert.equal(downgraded.status, 502);
  assert.equal((await downgraded.json()).error.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-carbon'].state, 'unverified');
  // 2. Upstream rejects mode 8 Carbon request with gRPC FAILED_PRECONDITION (9) -> Carbon recorded as rejected, Neon stays usable.
  const origOpenTurn = f.app.provider.openTurn;
  f.app.provider.openTurn = (token, opts) => opts.modeCategory === 8
    ? { events: (async function* () { yield { type: 'end', httpStatus: 200, grpcStatus: 9, grpcMessage: 'FAILED_PRECONDITION' }; })(), cancel() {} }
    : origOpenTurn(token, opts);
  const precond = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-carbon', messages: [{ role: 'user', content: 'Carbon precondition check' }] } });
  assert.equal(precond.status, 502);
  assert.equal((await precond.json()).error.code, 'NATIVE_PRECONDITION_REQUIRED');
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-carbon'].state, 'rejected');
  const neon = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Neon still works' }] } });
  assert.equal(neon.status, 200);
  await neon.text();
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'verified');
});

test('Tier-conservation routing (lowest_first): Helium-low, Flash Lite, AdmissionQueue, session affinity, Lyria, and Veo preserve higher-tier quotas', async (t) => {
  const nowIso = '2026-12-17T00:00:00.000Z';
  const official = (nativeTier) => ({
    source: 'official',
    provider: 'google-robin',
    rpc: 'GetUserStatus',
    status: 'ok',
    nativeTier,
    updatedAt: nowIso,
    lastAttemptAt: nowIso,
  });

  // Pool order deliberately places Pro first and Free last so tests prove tier-order
  // overrides raw insertion order.
  const f = await fixture({
    accountCount: 5,
    allowFailover: true,
    allowQuotaFailover: true,
    turns: Array.from({ length: 24 }, (_, i) => ({
      text: `Reply ${i}`,
      mode: 1,
      attribution: 'Used 4 Hydrogen High model',
    })),
  });
  t.after(f.close);
  f.store.data.accounts[0].subscription = official(2); // acc-0: pro
  f.store.data.accounts[1].subscription = official(4); // acc-1: plus
  f.store.data.accounts[2].subscription = { source: 'unknown', status: 'unqueried' }; // acc-2: unknown
  f.store.data.accounts[3].subscription = official(1); // acc-3: free
  f.store.data.accounts[4].subscription = official(1); // acc-4: free
  f.store.save();

  // 1. Fresh gemini-helium-low requests round-robin across confirmed Free accounts first.
  const usedIds = [];
  for (let i = 0; i < 4; i++) {
    const res = await f.api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gemini-helium-low', messages: [{ role: 'user', content: `H-${i}` }] },
    });
    assert.equal(res.status, 200);
    await res.text();
    usedIds.push(f.app.overview().requests[0].accountId);
  }
  assert.deepEqual(usedIds, ['acc-3', 'acc-4', 'acc-3', 'acc-4'], 'gemini-helium-low must consume Free accounts before Plus/Unknown/Pro');
  // gemini-helium (thinking level 2, 256k) never consumes confirmed Free accounts: it selects Plus first.
  const heliumSlot = f.app.pool.reserveSlot('gemini-helium', null, { publishedModel: 'gemini-helium' });
  assert.equal(heliumSlot.accountId, 'acc-1', 'gemini-helium must skip confirmed Free accounts and select Plus first');
  // The raw gemini-helium routing key (media generation profiles) still serves Free accounts.
  const mediaSlot = f.app.pool.reserveSlot('gemini-helium');
  assert.ok(mediaSlot.accountId === 'acc-3' || mediaSlot.accountId === 'acc-4', 'gemini-helium media routing key must still select Free first');
  mediaSlot.release();
  heliumSlot.release();

  // 2. When Free accounts are unavailable, gemini-helium-low spills to Plus -> Unknown -> Pro in strict order.
  f.store.data.accounts[3].enabled = false;
  f.store.data.accounts[4].enabled = false;
  const rPlus = await f.api('/v1/chat/completions', {
    method: 'POST',
    headers: { 'X-Session-ID': 'sticky-plus-session' },
    body: { model: 'gemini-helium-low', messages: [{ role: 'user', content: 'H-plus' }] },
  });
  assert.equal(rPlus.status, 200);
  await rPlus.text();
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1', 'must spill to Plus when Free accounts are unavailable');

  // 3. Re-enabling Free MUST preserve sticky session affinity pinned on Plus (protects prefix-cache hit).
  f.store.data.accounts[3].enabled = true;
  const rSticky = await f.api('/v1/chat/completions', {
    method: 'POST',
    headers: { 'X-Session-ID': 'sticky-plus-session' },
    body: { model: 'gemini-helium-low', messages: [{ role: 'user', content: 'H-plus-turn-2' }] },
  });
  assert.equal(rSticky.status, 200);
  await rSticky.text();
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1', 'sticky session on Plus must stay pinned even when Free becomes available');

  // 4. AdmissionQueue / reserveSlot also respects lowest_first for gemini-helium-low and gemini-flash-lite.
  const slotH = f.app.pool.reserveSlot('gemini-helium-low');
  assert.equal(slotH.accountId, 'acc-3', 'reserveSlot must pick Free first for gemini-helium-low');
  slotH.release();
  const slotFL = f.app.pool.reserveSlot('gemini-flash-lite');
  assert.equal(slotFL.accountId, 'acc-3', 'reserveSlot must pick Free first for gemini-flash-lite');
  slotFL.release();

  // 5. Avoiding the sole available Free account fails over to Plus (never stuck on avoided Free).
  const avoidSlot = f.app.pool.reserveSlot('gemini-helium-low', { preferredAccountId: 'acc-3', avoidAccountId: 'acc-3' });
  assert.equal(avoidSlot.accountId, 'acc-1', 'avoidAccountId on sole Free account must spill to Plus');
  avoidSlot.release();

  // 6. Disabling Plus spills to Unknown, then disabling Unknown spills to Pro.
  f.store.data.accounts[3].enabled = false;
  f.store.data.accounts[1].enabled = false;
  const slotUnk = f.app.pool.reserveSlot('gemini-helium-low');
  assert.equal(slotUnk.accountId, 'acc-2', 'must spill to Unknown when Free & Plus are unavailable');
  slotUnk.release();
  f.store.data.accounts[2].enabled = false;
  const slotPro = f.app.pool.reserveSlot('gemini-helium-low');
  assert.equal(slotPro.accountId, 'acc-0', 'must spill to Pro when Free, Plus, and Unknown are unavailable');
  slotPro.release();

  // 7. Veo eligibility (excludeConfirmedFree + lowest_first) selects Plus BEFORE Pro (never Free).
  for (const a of f.store.data.accounts) a.enabled = true;
  const veoEligibility = { excludeConfirmedFree: true, preferTierOrder: 'lowest_first' };
  const veoSlot1 = f.app.pool.reserveSlot('gemini-helium', null, veoEligibility);
  assert.equal(veoSlot1.accountId, 'acc-1', 'Veo must exclude Free and select Plus before Unknown/Pro');
  veoSlot1.release();
  f.store.data.accounts[1].enabled = false;
  const veoSlot2 = f.app.pool.reserveSlot('gemini-helium', null, veoEligibility);
  assert.equal(veoSlot2.accountId, 'acc-2', 'Veo spills from Plus to Unknown');
  veoSlot2.release();
  f.store.data.accounts[2].enabled = false;
  const veoSlot3 = f.app.pool.reserveSlot('gemini-helium', null, veoEligibility);
  assert.equal(veoSlot3.accountId, 'acc-0', 'Veo spills to Pro when Plus & Unknown are unavailable');
  veoSlot3.release();

  // 8. Lyria eligibility (lowest_first) selects Free -> Plus -> Unknown -> Pro -> Ultra, and high_first fallback prefers Free before Plus.
  for (const a of f.store.data.accounts) a.enabled = true;
  const lyriaEligibility = { preferTierOrder: 'lowest_first' };
  const lyriaSlot = f.app.pool.reserveSlot('gemini-helium', null, lyriaEligibility);
  assert.ok(lyriaSlot.accountId === 'acc-3' || lyriaSlot.accountId === 'acc-4', 'Lyria must select Free first');
  lyriaSlot.release();

  // Pro (rank 3) beats Ultra (rank 4) under lowest_first when Free/Plus/Unknown are disabled.
  f.store.data.accounts[2].subscription = official(3); // acc-2: ultra
  f.store.data.accounts[3].enabled = false;
  f.store.data.accounts[4].enabled = false;
  f.store.data.accounts[1].enabled = false;
  const slotProBeforeUltra = f.app.pool.reserveSlot('gemini-helium');
  assert.equal(slotProBeforeUltra.accountId, 'acc-0', 'lowest_first must prefer Pro before Ultra');
  slotProBeforeUltra.release();

  // high_first fallback prefers Free (rank 2) before Plus (rank 3) when Pro/Ultra/Unknown are unavailable.
  f.store.data.accounts[0].enabled = false; // disable Pro
  f.store.data.accounts[2].enabled = false; // disable Ultra
  f.store.data.accounts[1].enabled = true;  // Plus
  f.store.data.accounts[3].enabled = true;  // Free
  const slotHighFallback = f.app.pool.reserveSlot('gemini-helium', null, { preferTierOrder: 'high_first' });
  assert.equal(slotHighFallback.accountId, 'acc-3', 'high_first fallback must prefer Free before Plus to preserve Plus Veo quota');
  slotHighFallback.release();
});

test('gemini-helium never routes to confirmed Free accounts: Free-only pools return 400 MODEL_REQUIRES_PAID_PLAN, paid failures keep their 429', async t => {
  const official = nativeTier => ({ source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier, updatedAt: '2026-12-18T00:00:00.000Z' });
  const body = model => ({ model, messages: [{ role: 'user', content: 'Hello' }] });
  const heliumTurn = { text: 'Paid helium ok', mode: 1, thinking: 2, attribution: 'Used 4 Hydrogen High model' };

  // 1. Confirmed Free-only pool: deterministic plan refusal, zero upstream attempts, message names the Free-tier models.
  const freeOnly = await fixture({ accountCount: 2, turns: [{ text: 'free low ok', mode: 1, thinking: 1, attribution: 'Used 4 Hydrogen High model' }, { text: 'free lite ok', mode: 6, thinking: 0 }] });
  t.after(freeOnly.close);
  for (const a of freeOnly.store.data.accounts) a.subscription = official(1);
  freeOnly.store.save();
  const refused = await freeOnly.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium') });
  assert.equal(refused.status, 400);
  const payload = await refused.json();
  assert.equal(payload.error.code, 'MODEL_REQUIRES_PAID_PLAN');
  assert.equal(payload.error.type, 'invalid_request_error');
  assert.match(payload.error.message, /gemini-helium is not available on Free-tier accounts; use gemini-helium-low \(standalone extensions also offer gemini-auto;/);
  assert.equal(freeOnly.seen.length, 0);
  // The Free-tier IDs keep serving the same confirmed Free accounts.
  const low = await freeOnly.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium-low') });
  assert.equal(low.status, 200); await low.text();
  assert.equal(freeOnly.seen.at(-1).modeCategory, 1); assert.equal(freeOnly.seen.at(-1).thinkingLevel, 1);
  const lite = await freeOnly.api('/v1/chat/completions', { method: 'POST', body: body('gemini-flash-lite') });
  assert.equal(lite.status, 200); await lite.text();

  // 2. AdmissionQueue enabled: the same deterministic 400 replaces NO_AVAILABLE_ACCOUNTS for a plan-blocked model.
  const queued = await fixture({ accountCount: 1, queueWaitMs: 500 });
  t.after(queued.close);
  queued.store.data.accounts[0].subscription = official(1);
  queued.store.save();
  const queuedRefusal = await queued.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium') });
  assert.equal(queuedRefusal.status, 400);
  assert.equal((await queuedRefusal.json()).error.code, 'MODEL_REQUIRES_PAID_PLAN');
  assert.equal(queued.seen.length, 0);

  // 3. Free + paid pool: helium routes to the paid (Plus) account only, and a paid upstream quota failure surfaces as 429.
  const mixed = await fixture({ accountCount: 2, allowFailover: false, allowQuotaFailover: true, turns: [Object.assign(Error('Synthetic quota'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 }), heliumTurn] });
  t.after(mixed.close);
  mixed.store.data.accounts[0].subscription = official(1); // free
  mixed.store.data.accounts[1].subscription = official(4); // plus
  mixed.store.save();
  const quota = await mixed.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium') });
  assert.equal(quota.status, 429);
  assert.equal((await quota.json()).error.code, 'NATIVE_QUOTA_EXHAUSTED');
  assert.equal(mixed.seen.length, 1);
  assert.equal(mixed.app.overview().requests[0].accountId, 'acc-1', 'only the Plus account may receive gemini-helium');
  const served = await mixed.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium') });
  assert.equal(served.status, 200); await served.text();
  assert.equal(mixed.seen.length, 2);
  assert.equal(mixed.app.overview().requests[0].accountId, 'acc-1');
  assert.equal(mixed.seen.at(-1).thinkingLevel, 2);
});

test('a Helium downgrade tombstones the canonical identity even when only a legacy gemini-hydrogen verification exists', async t => {
  const f = await fixture({ accountCount: 1 });
  t.after(f.close);
  const at = Date.now();
  f.store.data.accounts[0].providerStates = {
    'gemini-hydrogen': { state: 'verified', checkedAt: at, mode: 1, attributionVerified: true },
  };
  const states = () => f.app.accounts.list()[0].modelStates;
  assert.equal(states()['gemini-helium'].state, 'verified');
  assert.equal(states()['gemini-helium-low'].state, 'verified');
  f.app.accounts.recordUpstreamError('acc-0', {
    code: 'MODEL_DOWNGRADE_REJECTED', model: 'gemini-helium-low', status: 502, at: at + 1000, nativeEvidence: { observedMode: 6 },
  });
  assert.equal(f.store.data.accounts[0].providerStates['gemini-helium']?.state, 'unverified');
  assert.equal(states()['gemini-helium'].state, 'unverified');
  assert.equal(states()['gemini-helium-low'].state, 'unverified');
  // Overwriting lastError with an unrelated failure must not revive the legacy verification.
  f.app.accounts.recordUpstreamError('acc-0', { code: 'NATIVE_TURN_TIMEOUT', model: 'gemini-helium', status: 504, at: at + 2000 });
  assert.equal(states()['gemini-helium'].state, 'unverified');
  assert.equal(states()['gemini-helium-low'].state, 'unverified');
});
