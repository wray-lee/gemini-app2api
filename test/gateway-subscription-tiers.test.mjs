import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { parse, lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { decodeSubscription, safeSubscription, buildSubscriptionRequest, SUBSCRIPTION_CAPABILITY_USER_TIER } from '../src/gateway/subscription.mjs';
import { fetchGoogleHistory, updateGoogleHistory, fetchGoogleMemory, updateGoogleMemory, fetchGoogleWatermark, updateGoogleWatermark, fetchGoogleSubscription, SUBSCRIPTION_RPC } from '../src/gateway/subscription-transport.mjs';
import { fixture } from './gateway-fixture.mjs';
import { snapshot, observedAt, query, replyPrefConnect, statusTransport } from './helpers/gateway-subscription-helpers.mjs';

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
  let val = 0, shift = 0;
  for (const byte of capList.payload) { val |= (byte & 127) << shift; shift += 7; if (!(byte & 128)) break; }
  assert.equal(val, SUBSCRIPTION_CAPABILITY_USER_TIER);
  assert.equal(val, 529);
});

test('History reads are read-only and scoped only to bard_activity_enabled, including explicit false', async () => {
  const sent = [];
  const reply = payload => replyPrefConnect(payload, { onSend: (req) => sent.push(req) });
  for (const enabled of [false, true]) {
    const prefs = Buffer.concat([v(5, Number(enabled)), v(200, Number(!enabled))]);
    assert.equal(await fetchGoogleHistory('synthetic', reply(m(1, prefs))), enabled);
    const read = sent.pop();
    assert.equal(read.path, '/assistant.mobile.robin.RobinService/ReadUserPreferences');
    assert.deepEqual(read.fields.map(f => f.number), [1, 2]);
    assert.deepEqual(read.fields[0].payload, m(1, Buffer.from('bard_activity_enabled')));
  }
  assert.equal(await fetchGoogleHistory('synthetic', reply(m(1, v(200, 1)))), null);
  for (const bytes of [v(1, 0), m(1, v(5, 2)), m(1, Buffer.concat([v(5, 1), v(5, 0)]))]) {
    await assert.rejects(fetchGoogleHistory('synthetic', reply(bytes)), { code: 'INVALID_HISTORY_PREFERENCE' });
  }
});

test('History write transport is scoped strictly to field 5 (bard_activity_enabled) and experimental controls stay unexposed', async t => {
  const seen = [];
  const reply = (bytes, rpcExpected) => replyPrefConnect(bytes, { rpcExpected, onSend: (req) => seen.push(req.fields) });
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
  const reply = (bytes, rpcExpected) => replyPrefConnect(bytes, { rpcExpected, onSend: (req) => seen.push(req.fields) });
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

  f.app.accounts.memoryUpdate = async () => {};
  const badRes = await f.admin(path, { method: 'PATCH', body: { enabled: true, confirmed: true } });
  assert.equal(badRes.status, 502);
  assert.equal((await badRes.json()).error?.code, 'MEMORY_UPDATE_UNCONFIRMED');
});

test('Watermark read/write transport is scoped strictly to field 185 (enable_visible_watermark)', async () => {
  const seen = [];
  const reply = (bytes, rpcExpected) => replyPrefConnect(bytes, { rpcExpected, onSend: (req) => seen.push(req.fields) });
  assert.equal(await fetchGoogleWatermark('synthetic', reply(m(1, v(5, 1)))), null);
  assert.equal(await fetchGoogleWatermark('synthetic', reply(m(1, Buffer.concat([v(5, 1), v(185, 0), v(200, 1)])))), false);
  assert.equal(await fetchGoogleWatermark('synthetic', reply(m(1, v(185, 1)))), true);
  for (const bytes of [v(1, 0), m(1, v(185, 2)), m(1, Buffer.concat([v(185, 1), v(185, 0)]))]) {
    await assert.rejects(fetchGoogleWatermark('synthetic', reply(bytes)), { code: 'INVALID_WATERMARK_PREFERENCE' });
  }
  await updateGoogleWatermark('synthetic', false, reply(v(1, 1)));
  const writeMsg = parse(seen.at(-1)[0].payload);
  assert.deepEqual(writeMsg.map(f => [f.number, f.payload[0]]), [[185, 0]]);
  const maskMsg = parse(seen.at(-1)[1].payload);
  assert.equal(maskMsg[0].payload.toString('utf8'), 'enable_visible_watermark');
  await assert.rejects(updateGoogleWatermark('synthetic', false, reply(v(1, 2))), { code: 'WATERMARK_UPDATE_UNCONFIRMED' });
});

test('Watermark check and confirmed update enforce CSRF, confirmation, read-back, and keep prefix cache', async t => {
  let currentWatermark = null;
  let reads = 0;
  const writes = [];
  const f = await fixture({
    accountCount: 1,
    watermarkFetch: async () => { reads++; return currentWatermark; },
    watermarkUpdate: async (_id, enabled) => { writes.push(enabled); currentWatermark = enabled; },
  });
  t.after(f.close);
  const path = 'accounts/acc-0/watermark';
  const seedRes = await f.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'seed watermark cache retention' }] },
  });
  assert.equal(seedRes.status, 200);
  assert.equal((await (await f.admin('prefix-cache')).json()).entries, 1);

  assert.ok((await f.api('/admin/api/' + path, { method: 'POST', body: {} })).status >= 400);
  assert.ok((await f.request('/admin/api/' + path, { method: 'PATCH', body: { enabled: false, confirmed: true } })).status >= 400);
  const noConfirmRes = await f.admin(path, { method: 'PATCH', body: { enabled: false } });
  assert.equal(noConfirmRes.status, 400);
  assert.equal((await noConfirmRes.json()).error?.code, 'WATERMARK_CONFIRMATION_REQUIRED');
  const badTypeRes = await f.admin(path, { method: 'PATCH', body: { enabled: 'no', confirmed: true } });
  assert.equal(badTypeRes.status, 400);
  assert.equal((await badTypeRes.json()).error?.code, 'INVALID_WATERMARK_SETTING');
  assert.equal(writes.length, 0);

  const checkRes = await f.admin(path, { method: 'POST', body: {} });
  assert.equal(checkRes.status, 200);
  assert.equal((await checkRes.json()).watermark.enabled, null);
  assert.equal((await f.admin(path, { method: 'POST', body: {} })).status, 429);
  assert.equal(reads, 1);

  const updateRes = await f.admin(path, { method: 'PATCH', body: { enabled: false, confirmed: true } });
  assert.equal(updateRes.status, 200);
  assert.equal((await updateRes.json()).watermark.enabled, false);
  assert.deepEqual(writes, [false]);
  assert.equal(reads, 2);
  assert.equal((await (await f.admin('prefix-cache')).json()).entries, 1);
  assert.ok(f.store.data.accounts.every(a => !Object.hasOwn(a, 'watermark')));

  f.app.accounts.watermarkUpdate = async () => {};
  const badRes = await f.admin(path, { method: 'PATCH', body: { enabled: true, confirmed: true } });
  assert.equal(badRes.status, 502);
  assert.equal((await badRes.json()).error?.code, 'WATERMARK_UPDATE_UNCONFIRMED');
  assert.equal((await (await f.admin('prefix-cache')).json()).entries, 1);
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

test('read-only status transport requires one complete HTTP200/gRPC0 unary payload', async (ctx) => {
  const prevUa = process.env.GEMINI_USER_AGENT;
  delete process.env.GEMINI_USER_AGENT;
  ctx.after(() => { if (prevUa === undefined) delete process.env.GEMINI_USER_AGENT; else process.env.GEMINI_USER_AGENT = prevUa; });
  const t = statusTransport(r => { r.emit('response', { ':status': 200 }); r.emit('data', frameGrpcMessage(snapshot())); r.emit('trailers', { 'grpc-status': '0' }); r.emit('end'); });
  const result = await fetchGoogleSubscription('synthetic-token', { connect: t.connect });
  assert.equal(decodeSubscription(result.payload).tier, 'pro'); assert.equal(t.state.requests, 1);
  for (const invalid of ['missing_status', 'reset', 'multiple']) {
    const t = statusTransport(r => { r.emit('response', { ':status': 200 }); r.emit('data', frameGrpcMessage(snapshot())); if (invalid === 'multiple') r.emit('data', frameGrpcMessage(snapshot())); if (invalid !== 'missing_status') r.emit('trailers', { 'grpc-status': '0' }); if (invalid === 'reset') r.rstCode = 8; r.emit('end'); });
    await assert.rejects(fetchGoogleSubscription('synthetic-token', { connect: t.connect }), e => /^SUBSCRIPTION_/.test(e.code)); assert.equal(t.state.requests, 1);
  }
});

test('status transport does not retry rejection, timeout or cancellation, or echo upstream bodies', async () => {
  for (const [headers, code] of [[{ ':status': 403 }, 'SUBSCRIPTION_AUTH_REJECTED'], [{ ':status': 429 }, 'SUBSCRIPTION_RATE_LIMITED'], [{ ':status': 200, 'grpc-status': '9' }, 'SUBSCRIPTION_PRECONDITION_REQUIRED']]) {
    const t = statusTransport(r => r.emit('response', headers)); await assert.rejects(fetchGoogleSubscription('synthetic-token', { connect: t.connect }), { code }); assert.equal(t.state.requests, 1);
  }
  const t = statusTransport(() => {}); await assert.rejects(fetchGoogleSubscription('synthetic-token', { connect: t.connect, timeoutMs: 10 }), { code: 'SUBSCRIPTION_TIMEOUT' });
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
    subscriptionFetch: async (_token, { signal }) => { subUpstreamSignal = signal; subEntered(); await subGate; return { payload: snapshot(2), observedAt }; },
    quotaFetch: async (_token, { signal }) => { quotaUpstreamSignal = signal; quotaEntered(); await quotaGate; return { payload: Buffer.alloc(0), observedAt }; },
    termsAccept: async (_token, { signal }) => { termsUpstreamSignal = signal; termsEntered(); await termsGate; return { status: 'accepted', version: 1, legacyVersion: null, acceptedAt: observedAt }; },
  });
  t.after(f.close);
  f.store.data.accounts[0].googleSubject = 'sub-acc-0';

  const subC1 = new AbortController(), subC2 = new AbortController();
  const pSub1 = f.app.accounts.refreshSubscription('acc-0', { signal: subC1.signal });
  const pSub2 = f.app.accounts.refreshSubscription('acc-0', { signal: subC2.signal });
  await subReady; subC1.abort();
  await assert.rejects(pSub1, { code: 'SUBSCRIPTION_CANCELLED', status: 499 });
  assert.equal(subUpstreamSignal.aborted, false, 'shared upstream signal must remain active for remaining waiter');
  subRelease();
  const subRes = await pSub2;
  assert.equal(subRes.status, 'ok'); assert.equal(subRes.tier, 'pro');

  const qC1 = new AbortController(), qC2 = new AbortController();
  const pQ1 = f.app.accounts.refreshQuota('acc-0', { signal: qC1.signal });
  const pQ2 = f.app.accounts.refreshQuota('acc-0', { signal: qC2.signal });
  await quotaReady; qC1.abort();
  await assert.rejects(pQ1, { code: 'QUOTA_CANCELLED', status: 499 });
  assert.equal(quotaUpstreamSignal.aborted, false);
  quotaRelease(); await pQ2;

  const tC1 = new AbortController(), tC2 = new AbortController();
  const pT1 = f.app.accounts.acceptTerms('acc-0', { confirmed: true, signal: tC1.signal });
  const pT2 = f.app.accounts.acceptTerms('acc-0', { confirmed: true, signal: tC2.signal });
  await termsReady; tC1.abort();
  await assert.rejects(pT1, { code: 'TOS_CANCELLED', status: 499 });
  assert.equal(termsUpstreamSignal.aborted, false);
  termsRelease();
  assert.equal((await pT2).status, 'accepted');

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
  await singleReady; singleCtrl.abort();
  await assert.rejects(singlePending, { code: 'SUBSCRIPTION_CANCELLED', status: 499 });
  assert.equal(singleSignal.aborted, true);
  const preserved = f.app.accounts.list()[0].subscription;
  assert.equal(preserved.status, 'ok'); assert.equal(preserved.tier, 'pro'); assert.equal(preserved.errorCode, null);
});

test('aborted request after readJson is dropped before inference and app.close() drains work before store.unlock()', async t => {
  const f = await fixture({ allowAutomaticRecovery: true });
  t.after(() => fs.rmSync(f.store.directory, { recursive: true, force: true }));
  f.store.lock();

  f.app.server.once('request', (req, res) => {
    if (req.url === '/v1/chat/completions') req.once('end', () => { res.destroy(); });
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

  let turnEntered, turnSettledAfterCleanup = false;
  const turnReady = new Promise(r => { turnEntered = r; });
  const origRunTurn = f.app.provider.runTurn.bind(f.app.provider);
  f.app.provider.runTurn = async (...args) => {
    try { return await origRunTurn(...args); }
    finally { await new Promise(r => setTimeout(r, 35)); turnSettledAfterCleanup = true; }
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
    headers: { Authorization: 'Bearer ' + f.key.key, 'Content-Type': 'application/json', 'X-Session-ID': 'shutdown-drain-session' },
    body: JSON.stringify({ model: 'gemini-argon', messages: [{ role: 'user', content: 'drain check' }] }),
    signal: clientCtrl.signal,
  }).catch(() => null);
  await turnReady; clientCtrl.abort(); await detachedReq;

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
