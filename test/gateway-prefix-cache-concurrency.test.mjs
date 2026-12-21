import test from "node:test";
import assert from "node:assert/strict";
import { ContinuationCache } from "../src/gateway/continuation-cache.mjs";
import {
  contFrame,
  gateControl,
  responseFrame,
  sendChat,
  setupPrefixCacheFixture,
  turnFromFrames,
} from "./helpers/prefix-cache-helpers.mjs";

test("ContinuationCache unit: per-owner LRU bounds, 1-head-per-conversation, maxTurnsPerConversation, and churn circuit breaker", () => {
  let now = 1_000_000;
  const cache = new ContinuationCache({
    maxEntries: 4,
    maxEntriesPerOwner: 2,
    idleTtlMs: 1000,
    maxAgeMs: 5000,
    maxTurnsPerConversation: 2,
    now: () => now,
  });

  const avail = new Set(["acc-1"]);
  const e = cache.epoch;
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p1", contBytes: Buffer.from("b1"), convId: "c1", enabledEpoch: e }), true);
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p2", contBytes: Buffer.from("b2"), convId: "c2", enabledEpoch: e }), true);
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p3", contBytes: Buffer.from("b3"), convId: "c3", enabledEpoch: e }), true);
  assert.equal(cache.peekAccountId("k1", "", "p1"), null);
  assert.equal(cache.peekAccountId("k1", "", "p2"), "acc-1");
  assert.equal(cache.peekAccountId("k1", "", "p3"), "acc-1");

  const lease = cache.acquireLease({ owner: "k1", partition: "", prefixHash: "p2", availableAccountIds: avail });
  assert.ok(lease);
  assert.equal(lease.commit({ nextPrefixHash: "p2_next", nextContBytes: Buffer.from("b2n"), nextConvId: "c2", savedWireBytes: 500 }), false);
  assert.equal(cache.peekAccountId("k1", "", "p2"), null);
  assert.equal(cache.peekAccountId("k1", "", "p2_next"), null);
  assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: "p4", contBytes: Buffer.from("b4"), convId: "c4", enabledEpoch: e }), true);
  assert.equal(cache.peekAccountId("k1", "", "p3"), "acc-1");
  assert.equal(cache.peekAccountId("k1", "", "p4"), "acc-1");

  now += 2000;
  assert.equal(cache.peekAccountId("k1", "", "p3"), null);
});

test("multi-owner isolation, mid-turn developer hoist, concurrent fork leasing, key revoke, and account disable eviction", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  const gates = [];
  const enteredGates = [];
  let seq = 0;
  f.app.provider.openTurn = (_token, opts) => {
    const mySeq = ++seq;
    const gate = mySeq >= 4 && mySeq <= 5 ? gateControl() : null;
    if (gate) {
      gates.push(gate);
      enteredGates[mySeq - 4]?.release();
    }
    const cid = opts.continuation ? "c_shared_1" : `c_shared_${mySeq}`;
    return turnFromFrames(
      [contFrame(cid, `t_${mySeq}`), responseFrame(`Answer ${mySeq}`, { convId: cid })],
      { gate: gate?.promise ?? null, cancel: () => gate?.release() },
    );
  };

  const seedR = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Base prompt" }] });
  assert.equal(seedR.status, 200);
  assert.equal(seedR.headers.get("x-gemini-prefix-cache"), "seed");

  const key2 = f.store.createKey("second-owner");
  const owner2Res = await fetch(f.base + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key2.key}` },
    body: JSON.stringify({
      model: "gemini-neon",
      messages: [
        { role: "user", content: "Base prompt" },
        { role: "assistant", content: "Answer 1" },
        { role: "user", content: "Follow up from key2" },
      ],
    }),
  });
  assert.equal(owner2Res.status, 200);
  assert.equal(owner2Res.headers.get("x-gemini-prefix-cache"), "miss");

  const devRes = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Base prompt" },
      { role: "assistant", content: "Answer 1" },
      { role: "developer", content: "Updated environment constraints" },
      { role: "user", content: "Continue" },
    ],
  });
  assert.equal(devRes.status, 200);
  assert.equal(devRes.headers.get("x-gemini-prefix-cache"), "seed");

  enteredGates.push(gateControl(), gateControl());
  const forkA = sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Base prompt" },
      { role: "assistant", content: "Answer 1" },
      { role: "user", content: "Branch A" },
    ],
  });
  await enteredGates[0].promise;
  const forkB = sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Base prompt" },
      { role: "assistant", content: "Answer 1" },
      { role: "user", content: "Branch B" },
    ],
  });
  await enteredGates[1].promise;
  for (const g of gates) g.release();
  const [resA, resB] = await Promise.all([forkA, forkB]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(resA.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(resB.headers.get("x-gemini-prefix-cache"), "miss");

  assert.ok(f.app.overview().prefixCache.entries >= 2);
  assert.equal((await f.admin(`keys/${key2.id}`, { method: "DELETE" })).status, 200);
  const accId = f.app.accounts.list()[0].id;
  assert.equal((await f.admin(`accounts/${accId}`, { method: "PATCH", body: { enabled: false } })).status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);
});

test("in-flight API key revoke blocks late seed write-back, and delta 429 failover updates header to miss", async (t) => {
  const fRev = await setupPrefixCacheFixture(t, { accountCount: 1 });
  const entered = gateControl();
  const gate = gateControl();
  const tempKey = fRev.store.createKey("ephemeral-owner");
  fRev.app.provider.openTurn = () => {
    entered.release();
    return turnFromFrames(
      [contFrame("c_revoked_inflight"), responseFrame("Late finish", { convId: "c_revoked_inflight" })],
      { gate: gate.promise, cancel: () => gate.release() },
    );
  };
  const inflightSeed = fetch(fRev.base + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tempKey.key}` },
    body: JSON.stringify({ model: "gemini-neon", messages: [{ role: "user", content: "Mid-flight revoke" }] }),
  });
  await entered.promise;
  assert.equal((await fRev.admin(`keys/${tempKey.id}`, { method: "DELETE" })).status, 200);
  gate.release();
  assert.equal((await inflightSeed).status, 200);
  assert.equal(fRev.app.overview().prefixCache.entries, 0);

  const fFo = await setupPrefixCacheFixture(t, { accountCount: 2, allowQuotaFailover: true });
  let step = 0;
  fFo.app.provider.openTurn = (_token, opts) => {
    const n = ++step;
    if (n === 1) return turnFromFrames([contFrame("c_fo_1"), responseFrame("Seeded on acc0", { convId: "c_fo_1" })]);
    if (n === 2) {
      assert.equal(Buffer.isBuffer(opts.continuation), true);
      return turnFromFrames([], { end: { httpStatus: 429, grpcStatus: 8 } });
    }
    assert.equal(opts.continuation, undefined);
    return turnFromFrames([contFrame("c_fo_2"), responseFrame("Succeeded on acc1", { convId: "c_fo_2" })]);
  };
  await sendChat(fFo, { model: "gemini-neon", messages: [{ role: "user", content: "Failover seed" }] });
  const foRes = await sendChat(fFo, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Failover seed" },
      { role: "assistant", content: "Seeded on acc0" },
      { role: "user", content: "Trigger 429 failover" },
    ],
  });
  assert.equal(foRes.status, 200);
  assert.equal(foRes.headers.get("x-gemini-prefix-cache"), "miss");
  assert.equal((await foRes.json()).usage.prompt_tokens_details, undefined);
});

test("prefix cache capacity limits: single-key 12-conversation workload (#46), admin toggle preservation, multi-partition key revoke, and lease/multi-owner isolation", async (t) => {
  const fDefault = await setupPrefixCacheFixture(t, { accountCount: 1 });
  let seqDefault = 0;
  fDefault.app.provider.openTurn = (_token, opts) => {
    const id = ++seqDefault;
    const convId = opts.continuation ? `c_def_hit_${id}` : `c_def_${id}`;
    return turnFromFrames([contFrame(convId, `tok_${id}`), responseFrame(`Reply ${id}`, { convId })]);
  };
  const defReplies = [];
  for (let i = 0; i < 12; i++) {
    const res = await sendChat(
      fDefault,
      { model: "gemini-neon", messages: [{ role: "user", content: `Default conv ${i}` }] },
      { "x-session-id": `sess-def-${i}` },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-prefix-cache"), "seed");
    defReplies.push((await res.json()).choices[0].message.content);
  }
  const snapDef = fDefault.app.overview().prefixCache;
  assert.equal(snapDef.entries, 8);
  assert.equal(snapDef.maxEntries, 128);
  assert.equal(snapDef.maxEntriesPerOwner, 8);
  assert.equal(snapDef.evictions, 4);

  const rOldest = await sendChat(
    fDefault,
    {
      model: "gemini-neon",
      messages: [
        { role: "user", content: "Default conv 0" },
        { role: "assistant", content: defReplies[0] },
        { role: "user", content: "Followup 0" },
      ],
    },
    { "x-session-id": "sess-def-0" },
  );
  assert.equal(rOldest.status, 200);
  assert.equal(rOldest.headers.get("x-gemini-prefix-cache"), "miss");

  const fRaised = await setupPrefixCacheFixture(t, {
    accountCount: 1,
    prefixCacheLimits: { maxEntries: 256, maxEntriesPerOwner: 32 },
  });
  let seqRaised = 0;
  let fixedReply = null;
  const observedHits = [];
  fRaised.app.provider.openTurn = (_token, opts) => {
    const id = ++seqRaised;
    let convId;
    if (opts.continuation) {
      const match = opts.continuation.toString("utf8").match(/c_raised_\d+/);
      convId = match ? match[0] : `c_raised_unknown_${id}`;
      observedHits.push(convId);
    } else {
      convId = `c_raised_${id}`;
    }
    return turnFromFrames([contFrame(convId, `tok_${convId}_${id}`), responseFrame(fixedReply ?? `Answer ${id}`, { convId })]);
  };

  const raisedReplies = [];
  for (let i = 0; i < 12; i++) {
    const res = await sendChat(
      fRaised,
      { model: "gemini-neon", messages: [{ role: "user", content: `Raised conv ${i}` }] },
      { "x-session-id": `sess-raised-${i}` },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-prefix-cache"), "seed");
    raisedReplies.push((await res.json()).choices[0].message.content);
  }
  const snapRaisedAfterSeed = fRaised.app.overview().prefixCache;
  assert.equal(snapRaisedAfterSeed.entries, 12);
  assert.equal(snapRaisedAfterSeed.maxEntries, 256);
  assert.equal(snapRaisedAfterSeed.maxEntriesPerOwner, 32);
  assert.equal(snapRaisedAfterSeed.evictions, 0);

  for (let i = 0; i < 12; i++) {
    const res = await sendChat(
      fRaised,
      {
        model: "gemini-neon",
        messages: [
          { role: "user", content: `Raised conv ${i}` },
          { role: "assistant", content: raisedReplies[i] },
          { role: "user", content: `Turn 2 for ${i}` },
        ],
      },
      { "x-session-id": `sess-raised-${i}` },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-prefix-cache"), "hit", `conv ${i} must hit with per-owner=32`);
  }
  const snapRaisedAfterHits = fRaised.app.overview().prefixCache;
  assert.equal(snapRaisedAfterHits.hits, 12);
  assert.equal(snapRaisedAfterHits.misses, 0);
  assert.equal(snapRaisedAfterHits.evictions, 0);

  assert.equal((await fRaised.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: false } })).status, 200);
  assert.equal(fRaised.app.overview().prefixCache.entries, 0);
  assert.equal(fRaised.app.overview().prefixCache.maxEntries, 256);
  assert.equal(fRaised.app.overview().prefixCache.maxEntriesPerOwner, 32);
  assert.equal((await fRaised.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: true } })).status, 200);
  assert.equal(fRaised.app.overview().prefixCache.maxEntries, 256);
  assert.equal(fRaised.app.overview().prefixCache.maxEntriesPerOwner, 32);

  fixedReply = "Identical assistant reply";
  const keyA = await (await fRaised.admin("keys", { method: "POST", body: { label: "owner-a" } })).json();
  const keyB = await (await fRaised.admin("keys", { method: "POST", body: { label: "owner-b" } })).json();
  const callAs = (apiKey, sid, messages) =>
    fetch(`${fRaised.base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, "x-session-id": sid },
      body: JSON.stringify({ model: "gemini-neon", messages }),
    });
  const sameSeedMsg = [{ role: "user", content: "Identical user prompt" }];
  const sameFollowupMsg = [
    { role: "user", content: "Identical user prompt" },
    { role: "assistant", content: "Identical assistant reply" },
    { role: "user", content: "Next turn" },
  ];
  assert.equal((await callAs(keyA.key, "S1", sameSeedMsg)).headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal((await callAs(keyA.key, "S2", sameSeedMsg)).headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal((await callAs(keyB.key, "S1", sameSeedMsg)).headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(fRaised.app.overview().prefixCache.entries, 3);

  assert.equal((await callAs(keyA.key, "S3", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "miss");
  observedHits.length = 0;
  assert.equal((await callAs(keyA.key, "S1", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal((await callAs(keyA.key, "S2", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(observedHits.length, 2);
  assert.notEqual(observedHits[0], observedHits[1], "S1 and S2 must hit distinct cursors");

  assert.equal((await fRaised.admin(`keys/${keyA.id}`, { method: "DELETE" })).status, 200);
  assert.equal(fRaised.app.overview().prefixCache.entries, 1);
  assert.equal((await callAs(keyB.key, "S1", sameFollowupMsg)).headers.get("x-gemini-prefix-cache"), "hit");
  fixedReply = null;

  const cache = new ContinuationCache({ maxEntries: 3, maxEntriesPerOwner: 2 });
  const avail = new Set(["acc-1"]);
  const e = cache.epoch;
  assert.equal(cache.commitSeed({ owner: "owner-a", partition: "shared", accountId: "acc-1", nextPrefixHash: "same-prefix", contBytes: Buffer.from("a1"), convId: "ca1", enabledEpoch: e }), true);
  assert.equal(cache.commitSeed({ owner: "owner-b", partition: "shared", accountId: "acc-1", nextPrefixHash: "same-prefix", contBytes: Buffer.from("b1"), convId: "cb1", enabledEpoch: e }), true);
  const leaseA = cache.acquireLease({ owner: "owner-a", partition: "shared", prefixHash: "same-prefix", availableAccountIds: avail });
  const leaseB = cache.acquireLease({ owner: "owner-b", partition: "shared", prefixHash: "same-prefix", availableAccountIds: avail });
  assert.equal(leaseA.convId, "ca1");
  assert.equal(leaseB.convId, "cb1");
  assert.equal(cache.commitSeed({ owner: "owner-c", partition: "p", accountId: "acc-1", nextPrefixHash: "p3", contBytes: Buffer.from("c1"), convId: "cc1", enabledEpoch: e }), true);
  const leaseC = cache.acquireLease({ owner: "owner-c", partition: "p", prefixHash: "p3", availableAccountIds: avail });
  assert.equal(leaseC.convId, "cc1");
  assert.equal(cache.commitSeed({ owner: "owner-d", partition: "p", accountId: "acc-1", nextPrefixHash: "p4", contBytes: Buffer.from("d1"), convId: "cd1", enabledEpoch: e }), false);
  assert.equal(cache.snapshot({ enabled: true }).entries, 3);
  assert.equal(cache.snapshot({ enabled: true }).leased, 3);
  leaseA.releaseWithoutCommit();
  leaseB.releaseWithoutCommit();
  leaseC.releaseWithoutCommit();
  assert.equal(cache.commitSeed({ owner: "owner-d", partition: "p", accountId: "acc-1", nextPrefixHash: "p4", contBytes: Buffer.from("d1"), convId: "cd1", enabledEpoch: e }), true);
  assert.equal(cache.snapshot({ enabled: true }).entries, 3);
});

test("admission queue prefers the prefix-cache cursor account over a stale session affinity", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 2, queueWaitMs: 5000, queueMaxPending: 16 });
  const seen = [];
  f.app.provider.openTurn = (_token, opts) => {
    const idx = seen.length + 1;
    seen.push({ hasContinuation: Buffer.isBuffer(opts.continuation) });
    const convId = Buffer.isBuffer(opts.continuation) ? "c_adm_1" : `c_adm_${idx}`;
    return turnFromFrames([contFrame(convId, `tok_adm_${idx}`), responseFrame(`Admission reply #${idx}`, { convId })]);
  };

  const session = { "X-Session-ID": "admission_affinity" };
  const convA = [{ role: "user", content: "Conversation A first question" }];
  const r1 = await sendChat(f, { model: "gemini-neon", messages: convA }, session);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  const cursorAccount = f.app.overview().requests[0].accountId;

  f.store.data.accounts.find((a) => a.id === cursorAccount).enabled = false;
  const r2 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Conversation B first question" }] }, session);
  assert.equal(r2.status, 200);
  assert.notEqual(f.app.overview().requests[0].accountId, cursorAccount);
  f.store.data.accounts.find((a) => a.id === cursorAccount).enabled = true;

  const r3 = await sendChat(f, {
    model: "gemini-neon",
    messages: [...convA, { role: "assistant", content: "Admission reply #1" }, { role: "user", content: "Conversation A second question" }],
  }, session);
  assert.equal(r3.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, cursorAccount);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(seen.at(-1).hasContinuation, true);
});

test("admission queue falls back to the session affinity account when the prefix-cache cursor account is busy", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 3, queueWaitMs: 5000, queueMaxPending: 16 });
  const seen = [];
  f.app.provider.openTurn = (_token, opts) => {
    const idx = seen.length + 1;
    seen.push({ hasContinuation: Buffer.isBuffer(opts.continuation) });
    const convId = Buffer.isBuffer(opts.continuation) ? "c_fb_1" : `c_fb_${idx}`;
    return turnFromFrames([contFrame(convId, `tok_fb_${idx}`), responseFrame(`Fallback reply #${idx}`, { convId })]);
  };

  const session = { "X-Session-ID": "admission_fallback" };
  const convA = [{ role: "user", content: "Conversation A first question" }];
  const r1 = await sendChat(f, { model: "gemini-neon", messages: convA }, session);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  const cursorAccount = f.app.overview().requests[0].accountId;

  const held = [];
  t.after(() => { for (const reservation of held) reservation.release(); });
  for (let i = 0; i < 2; i++) {
    const reservation = f.app.pool.reserveSlot("gemini-neon", { preferredAccountId: cursorAccount });
    assert.equal(reservation?.accountId, cursorAccount);
    held.push(reservation);
  }

  const r2 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Conversation B first question" }] }, session);
  assert.equal(r2.status, 200);
  const affinityAccount = f.app.overview().requests[0].accountId;
  assert.notEqual(affinityAccount, cursorAccount);
  const failoversBefore = f.app.pool.failovers.length;

  const r3 = await sendChat(f, {
    model: "gemini-neon",
    messages: [...convA, { role: "assistant", content: "Fallback reply #1" }, { role: "user", content: "Conversation A second question" }],
  }, session);
  assert.equal(r3.status, 200);
  assert.equal(f.app.overview().requests[0].accountId, affinityAccount);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "miss");
  assert.equal(seen.at(-1).hasContinuation, false);
  assert.equal(f.app.pool.failovers.length, failoversBefore);
});
