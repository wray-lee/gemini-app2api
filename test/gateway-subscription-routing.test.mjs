import test from 'node:test';
import assert from 'node:assert/strict';
import { varintField as v } from '../native-wire/protobuf.mjs';
import { decodeSubscription, safeSubscription } from '../src/gateway/subscription.mjs';
import { hasCarbonAttribution, isConfirmedNeonExcludedSubscription, isConfirmedCarbonExcludedSubscription, modelRoutingAllowed, publishedModelRoutingAllowed, modelState, verifiedState } from '../src/gateway/provider-state.mjs';
import { fixture } from './gateway-fixture.mjs';
import { snapshot, observedAt, query, officialSub } from './helpers/gateway-subscription-helpers.mjs';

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
  assert.equal(pool.hasEligibleAccount('gemini-helium', { requireConfirmedHighResImageTier: true }), false);
  for (const next of [1, 0, 999, null]) {
    promo = next;
    f.app.accounts.subscriptionAttempts.clear();
    assert.equal((await query(f)).status, 200);
    assert.equal(pool.hasEligibleAccount(model), true);
    assert.equal(pool.hasEligibleAccount('gemini-helium', { requireConfirmedHighResImageTier: true }), true);
  }
  for (const status of ['error', 'missing', 'unqueried']) {
    assert.equal(modelRoutingAllowed({ subscription: { ...regular.subscription, status, nativePromo: 2 } }, model), true);
  }
});

test('confirmed Free subscription invalidates stale pre-Free Neon verification and excludes Neon and Helium routing while keeping Auto', async t => {
  const preFreeAt = Date.parse('2026-10-25T12:00:00.000Z');
  const freeObservedAt = '2026-10-28T12:00:00.000Z';
  const postFreeAt = Date.parse('2026-10-28T13:00:00.000Z');
  const f = await fixture({
    subscriptionFetch: async () => ({ payload: snapshot(1), observedAt: freeObservedAt }),
  });
  t.after(f.close);

  f.store.data.accounts[0].providerStates = {
    'gemini-neon': { state: 'verified', checkedAt: preFreeAt, mode: 3, attributionVerified: true },
    'gemini-helium': { state: 'verified', checkedAt: preFreeAt, mode: 1, attributionVerified: true },
    'gemini-auto': { state: 'verified', checkedAt: preFreeAt, mode: 6 },
  };
  f.store.save();

  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'verified');
  assert.equal(f.app.pool.available('gemini-neon').some(a => a.id === 'acc-0'), true);

  const subRes = await query(f, 'acc-0');
  assert.equal(subRes.status, 200);
  assert.equal((await subRes.json()).subscription.tier, 'free');

  const snapAfterFree = f.app.pool.snapshotAccounts().find(a => a.id === 'acc-0');
  assert.equal(snapAfterFree.modelStates['gemini-neon'].state, 'unverified');
  assert.equal(snapAfterFree.modelStates['gemini-helium'].state, 'verified');
  assert.equal(snapAfterFree.modelStates['gemini-auto'].state, 'verified');
  assert.equal(snapAfterFree.routingEligibilityByModel['gemini-neon'], false);
  assert.equal(snapAfterFree.routingEligibilityByModel['gemini-helium'], false);
  assert.equal(snapAfterFree.routingEligibilityByModel['gemini-auto'], true);
  assert.equal(Object.hasOwn(snapAfterFree.routingEligibilityByModel, 'gemini-flash-lite'), false);
  assert.deepEqual(snapAfterFree.planExcludedModels, ['gemini-neon', 'gemini-carbon', 'gemini-helium']);
  assert.equal(snapAfterFree.routingEligible, true);
  const published = model => ({ publishedModel: model });
  assert.equal(f.app.pool.available('gemini-neon', published('gemini-neon')).some(a => a.id === 'acc-0'), false);
  assert.equal(f.app.pool.available('gemini-helium', published('gemini-helium')).some(a => a.id === 'acc-0'), false);
  assert.equal(f.app.pool.available('gemini-auto', published('gemini-auto')).some(a => a.id === 'acc-0'), true);
  assert.equal(f.app.pool.available('gemini-helium').some(a => a.id === 'acc-0'), true);

  f.store.data.accounts[0].enabled = false;
  assert.deepEqual(f.app.pool.snapshotAccounts().find(a => a.id === 'acc-0').planExcludedModels, ['gemini-neon', 'gemini-carbon', 'gemini-helium']);
  f.store.data.accounts[0].enabled = true;

  f.store.data.accounts[0].providerStates['gemini-neon'] = { state: 'verified', checkedAt: postFreeAt, mode: 3, attributionVerified: true };
  const recoveredSnap = f.app.pool.snapshotAccounts().find(a => a.id === 'acc-0');
  assert.equal(recoveredSnap.modelStates['gemini-neon'].state, 'verified');
  assert.equal(recoveredSnap.routingEligibilityByModel['gemini-neon'], true);
  assert.deepEqual(recoveredSnap.planExcludedModels, ['gemini-carbon', 'gemini-helium']);

  f.app.accounts.recordUpstreamError('acc-0', {
    code: 'MODEL_DOWNGRADE_REJECTED',
    model: 'gemini-neon',
    status: 502,
    at: postFreeAt + 1000,
    nativeEvidence: { observedMode: 3 },
  });
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'unverified');
  f.app.accounts.recordUpstreamError('acc-0', {
    code: 'TOOL_ARGUMENT_SCHEMA_MISMATCH',
    model: 'gemini-helium',
    status: 502,
    at: postFreeAt + 2000,
  });
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'unverified');
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-helium'].state, 'verified');
});

test('Carbon verification needs mode 8 plus Carbon attribution and records attributionVerified; Neon, Helium and Auto keep their own rules', () => {
  const CARBON = 'gemini-carbon';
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
  assert.equal(verifiedState('gemini-neon', { model: 'gemini-neon', resolvedModeCategory: 3, attribution: 'Used 4 Carbon High model' }), null);
  assert.equal(verifiedState('gemini-neon', { model: 'gemini-neon', resolvedModeCategory: 3, attribution: 'Used 4 Neon High model' }).attributionVerified, true);
  assert.equal(verifiedState('gemini-helium', { model: 'gemini-helium', resolvedModeCategory: 1, attribution: 'Used 4 Carbon High model' }), null);
  assert.equal(verifiedState('gemini-helium', { model: 'gemini-helium', resolvedModeCategory: 1, attribution: 'Used 4 Hydrogen High model' }).attributionVerified, true);
  assert.equal(Object.hasOwn(verifiedState('gemini-auto', { model: 'gemini-auto', resolvedModeCategory: 6 }, 1000), 'attributionVerified'), false);
  assert.equal(verifiedState('gemini-flash-lite', { model: 'gemini-flash-lite', resolvedModeCategory: 6 }, 1000), null);
  const now = Date.now();
  const stateOf = persisted => modelState({ providerStates: { [CARBON]: persisted } }, CARBON).state;
  assert.equal(stateOf({ state: 'verified', checkedAt: now, mode: 8 }), 'unverified');
  assert.equal(stateOf({ state: 'verified', checkedAt: now, mode: 3, attributionVerified: true }), 'unverified');
  assert.equal(stateOf({ state: 'verified', checkedAt: now, mode: 8, attributionVerified: true }), 'verified');
  for (const model of ['__proto__', 'constructor', 'prototype']) assert.equal(verifiedState(model, { model, resolvedModeCategory: 8, attribution: 'Used 4 Carbon High model' }), null);
});

test('Neon and Carbon routing leave confirmed Free and Plus accounts out unless verified after the plan snapshot; Pro, Ultra, Ultra Neon and unconfirmed plans are not excluded', () => {
  const NEON = 'gemini-neon', CARBON = 'gemini-carbon';
  const snapshotAt = Date.parse('2026-11-20T12:00:00.000Z');
  const official = (nativeTier, extra = {}) => safeSubscription(officialSub(nativeTier, new Date(snapshotAt).toISOString(), extra));
  const verifiedAt = (model, mode, at) => ({ [model]: { state: 'verified', checkedAt: at, mode, attributionVerified: true } });
  for (const [nativeTier, plan] of [[1, 'free'], [4, 'plus']]) {
    const account = { subscription: official(nativeTier) };
    assert.equal(account.subscription.tier, plan);
    assert.equal(isConfirmedNeonExcludedSubscription(account), true, plan);
    assert.equal(isConfirmedCarbonExcludedSubscription(account), true, plan);
    for (const [model, mode] of [[NEON, 3], [CARBON, 8]]) {
      assert.equal(modelRoutingAllowed(account, model), false, `${plan} ${model} never verified`);
      for (const at of [snapshotAt - 1000, snapshotAt]) {
        const stale = { ...account, providerStates: verifiedAt(model, mode, at) };
        assert.equal(modelState(stale, model).state, 'unverified', `${plan} ${model} stale`);
        assert.equal(modelRoutingAllowed(stale, model), false, `${plan} ${model} stale`);
      }
      const fresh = { ...account, providerStates: verifiedAt(model, mode, snapshotAt + 1000) };
      assert.equal(modelState(fresh, model).state, 'verified', `${plan} ${model} fresh`);
      assert.equal(modelRoutingAllowed(fresh, model), true, `${plan} ${model} fresh`);
    }
    assert.equal(modelRoutingAllowed(account, 'gemini-auto'), true, plan + ' gemini-auto');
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
  const snap = id => f.app.pool.snapshotAccounts().find(a => a.id === id);
  const ids = model => f.app.pool.available(model, { publishedModel: model }).map(a => a.id).sort();
  assert.deepEqual(snap('acc-0').planExcludedModels, []);
  assert.equal(snap('acc-0').routingEligibilityByModel['gemini-carbon'], true);
  for (const [nativeTier, excluded] of [[1, ['gemini-neon', 'gemini-carbon', 'gemini-helium']], [4, ['gemini-neon', 'gemini-carbon']], [2, []], [3, []], [5, []]]) {
    f.store.data.accounts[0].subscription = officialSub(nativeTier);
    const a = snap('acc-0');
    assert.deepEqual(a.planExcludedModels, excluded, 'tier ' + nativeTier);
    assert.equal(a.routingEligibilityByModel['gemini-neon'], !excluded.includes('gemini-neon'));
    assert.equal(a.routingEligibilityByModel['gemini-carbon'], !excluded.includes('gemini-carbon'));
    assert.equal(a.routingEligibilityByModel['gemini-helium'], !excluded.includes('gemini-helium'));
    assert.equal(a.routingEligibilityByModel['gemini-auto'], true);
    assert.equal(Object.hasOwn(a.routingEligibilityByModel, 'gemini-flash-lite'), false);
    assert.equal(ids('gemini-neon').includes('acc-0'), !excluded.includes('gemini-neon'));
    assert.equal(ids('gemini-carbon').includes('acc-0'), !excluded.includes('gemini-carbon'));
    assert.equal(ids('gemini-helium').includes('acc-0'), !excluded.includes('gemini-helium'));
  }
  assert.deepEqual(snap('acc-1').planExcludedModels, []);
  f.store.data.accounts[0].subscription = officialSub(4);
  f.store.data.accounts[1].subscription = officialSub(2);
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
  assert.equal((await (await f.request('/ready')).json()).upstreamVerified, false);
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
    turns: [{ text: 'Downgraded Neon answer', mode: 3, attribution: 'Used 4 Neon High model' }, 'Neon ok'],
  });
  t.after(f.close);
  f.store.data.accounts[0].subscription = officialSub(2);
  f.store.save();
  const downgraded = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-carbon', messages: [{ role: 'user', content: 'Carbon downgrade check' }] } });
  assert.equal(downgraded.status, 502);
  assert.equal((await downgraded.json()).error.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-carbon'].state, 'unverified');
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
  const official = (nativeTier) => officialSub(nativeTier, nowIso, { lastAttemptAt: nowIso });

  const f = await fixture({
    accountCount: 5,
    allowFailover: true,
    allowQuotaFailover: true,
    turns: Array.from({ length: 24 }, (_, i) => ({ text: `Reply ${i}`, mode: 1, attribution: 'Used 4 Hydrogen High model' })),
  });
  t.after(f.close);
  f.store.data.accounts[0].subscription = official(2); // acc-0: pro
  f.store.data.accounts[1].subscription = official(4); // acc-1: plus
  f.store.data.accounts[2].subscription = { source: 'unknown', status: 'unqueried' }; // acc-2: unknown
  f.store.data.accounts[3].subscription = official(1); // acc-3: free
  f.store.data.accounts[4].subscription = official(1); // acc-4: free
  f.store.save();

  const usedIds = [];
  for (let i = 0; i < 4; i++) {
    const res = await f.api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gemini-auto', messages: [{ role: 'user', content: `H-${i}` }] },
    });
    assert.equal(res.status, 200);
    await res.text();
    usedIds.push(f.app.overview().requests[0].accountId);
  }
  assert.deepEqual(usedIds, ['acc-3', 'acc-4', 'acc-3', 'acc-4'], 'gemini-auto must consume Free accounts before Plus/Unknown/Pro');
  const heliumSlot = f.app.pool.reserveSlot('gemini-helium', null, { publishedModel: 'gemini-helium' });
  assert.equal(heliumSlot.accountId, 'acc-1', 'gemini-helium must skip confirmed Free accounts and select Plus first');
  const mediaSlot = f.app.pool.reserveSlot('gemini-helium');
  assert.ok(mediaSlot.accountId === 'acc-3' || mediaSlot.accountId === 'acc-4', 'gemini-helium media routing key must still select Free first');
  mediaSlot.release();
  heliumSlot.release();

  f.store.data.accounts[3].enabled = false;
  f.store.data.accounts[4].enabled = false;
  const rPlus = await f.api('/v1/chat/completions', {
    method: 'POST',
    headers: { 'X-Session-ID': 'sticky-plus-session' },
    body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'H-plus' }] },
  });
  assert.equal(rPlus.status, 200);
  await rPlus.text();
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1', 'must spill to Plus when Free accounts are unavailable');

  f.store.data.accounts[3].enabled = true;
  const rSticky = await f.api('/v1/chat/completions', {
    method: 'POST',
    headers: { 'X-Session-ID': 'sticky-plus-session' },
    body: { model: 'gemini-auto', messages: [{ role: 'user', content: 'H-plus-turn-2' }] },
  });
  assert.equal(rSticky.status, 200);
  await rSticky.text();
  assert.equal(f.app.overview().requests[0].accountId, 'acc-1', 'sticky session on Plus must stay pinned even when Free becomes available');

  const slotH = f.app.pool.reserveSlot('gemini-auto');
  assert.equal(slotH.accountId, 'acc-3', 'reserveSlot must pick Free first for gemini-auto');
  slotH.release();

  const avoidSlot = f.app.pool.reserveSlot('gemini-auto', { preferredAccountId: 'acc-3', avoidAccountId: 'acc-3' });
  assert.equal(avoidSlot.accountId, 'acc-1', 'avoidAccountId on sole Free account must spill to Plus');
  avoidSlot.release();

  f.store.data.accounts[3].enabled = false;
  f.store.data.accounts[1].enabled = false;
  const slotUnk = f.app.pool.reserveSlot('gemini-auto');
  assert.equal(slotUnk.accountId, 'acc-2', 'must spill to Unknown when Free & Plus are unavailable');
  slotUnk.release();
  f.store.data.accounts[2].enabled = false;
  const slotPro = f.app.pool.reserveSlot('gemini-auto');
  assert.equal(slotPro.accountId, 'acc-0', 'must spill to Pro when Free, Plus, and Unknown are unavailable');
  slotPro.release();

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

  for (const a of f.store.data.accounts) a.enabled = true;
  const lyriaSlot = f.app.pool.reserveSlot('gemini-helium', null, { preferTierOrder: 'lowest_first' });
  assert.ok(lyriaSlot.accountId === 'acc-3' || lyriaSlot.accountId === 'acc-4', 'Lyria must select Free first');
  lyriaSlot.release();

  f.store.data.accounts[2].subscription = official(3); // acc-2: ultra
  f.store.data.accounts[3].enabled = false;
  f.store.data.accounts[4].enabled = false;
  f.store.data.accounts[1].enabled = false;
  const slotProBeforeUltra = f.app.pool.reserveSlot('gemini-helium');
  assert.equal(slotProBeforeUltra.accountId, 'acc-0', 'lowest_first must prefer Pro before Ultra');
  slotProBeforeUltra.release();

  f.store.data.accounts[0].enabled = false;
  f.store.data.accounts[2].enabled = false;
  f.store.data.accounts[1].enabled = true;
  f.store.data.accounts[3].enabled = true;
  const slotHighFallback = f.app.pool.reserveSlot('gemini-helium', null, { preferTierOrder: 'high_first' });
  assert.equal(slotHighFallback.accountId, 'acc-3', 'high_first fallback must prefer Free before Plus to preserve Plus Veo quota');
  slotHighFallback.release();
});

test('gemini-helium never routes to confirmed Free accounts: Free-only pools return 400 MODEL_REQUIRES_PAID_PLAN, paid failures keep their 429', async t => {
  const official = nativeTier => officialSub(nativeTier, '2026-12-18T00:00:00.000Z');
  const body = model => ({ model, messages: [{ role: 'user', content: 'Hello' }] });
  const heliumTurn = { text: 'Paid helium ok', mode: 1, thinking: 2, attribution: 'Used 4 Hydrogen High model' };

  const freeOnly = await fixture({ accountCount: 2, turns: [{ text: 'free auto ok', mode: 6, thinking: 1 }, { text: 'free lite alias ok', mode: 6, thinking: 0 }] });
  t.after(freeOnly.close);
  for (const a of freeOnly.store.data.accounts) a.subscription = official(1);
  freeOnly.store.save();
  const refused = await freeOnly.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium') });
  assert.equal(refused.status, 400);
  const payload = await refused.json();
  assert.equal(payload.error.code, 'MODEL_REQUIRES_PAID_PLAN');
  assert.equal(payload.error.type, 'invalid_request_error');
  assert.match(payload.error.message, /gemini-helium is not available on Free-tier accounts; use gemini-auto \(native tool modes keep their own supported models\)/);
  assert.equal(freeOnly.seen.length, 0);
  const autoRes = await freeOnly.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium-low') });
  assert.equal(autoRes.status, 200); await autoRes.text();
  assert.equal(freeOnly.seen.at(-1).modeCategory, null); assert.equal(freeOnly.seen.at(-1).thinkingLevel, null); assert.equal(freeOnly.seen.at(-1).smartModelSelection, true);
  const lite = await freeOnly.api('/v1/chat/completions', { method: 'POST', body: body('gemini-flash-lite') });
  assert.equal(lite.status, 200);
  assert.equal((await lite.json()).model, 'gemini-auto');
  assert.equal(freeOnly.seen.at(-1).modeCategory, null); assert.equal(freeOnly.seen.at(-1).thinkingLevel, null); assert.equal(freeOnly.seen.at(-1).smartModelSelection, true);

  const queued = await fixture({ accountCount: 1, queueWaitMs: 500 });
  t.after(queued.close);
  queued.store.data.accounts[0].subscription = official(1);
  queued.store.save();
  const queuedRefusal = await queued.api('/v1/chat/completions', { method: 'POST', body: body('gemini-helium') });
  assert.equal(queuedRefusal.status, 400);
  assert.equal((await queuedRefusal.json()).error.code, 'MODEL_REQUIRES_PAID_PLAN');
  assert.equal(queued.seen.length, 0);

  const mixed = await fixture({ accountCount: 2, allowFailover: false, allowQuotaFailover: true, turns: [Object.assign(Error('Synthetic quota'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 }), heliumTurn] });
  t.after(mixed.close);
  mixed.store.data.accounts[0].subscription = official(1);
  mixed.store.data.accounts[1].subscription = official(4);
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
  f.app.accounts.recordUpstreamError('acc-0', {
    code: 'MODEL_DOWNGRADE_REJECTED', model: 'gemini-helium', status: 502, at: at + 1000, nativeEvidence: { observedMode: 6 },
  });
  assert.equal(f.store.data.accounts[0].providerStates['gemini-helium']?.state, 'unverified');
  assert.equal(states()['gemini-helium'].state, 'unverified');
  f.app.accounts.recordUpstreamError('acc-0', { code: 'NATIVE_TURN_TIMEOUT', model: 'gemini-helium', status: 504, at: at + 2000 });
  assert.equal(states()['gemini-helium'].state, 'unverified');
});
