import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Accounts } from "../src/gateway/accounts.mjs";
import { AccountPool } from "../src/gateway/pool.mjs";
import { storeFor, syntheticProfile, fakeAccounts } from "./helpers/gateway-foundation-helpers.mjs";
import { officialSub } from "./helpers/gateway-subscription-helpers.mjs";

test("account refresh is deduplicated and secrets never appear in public list", async (t) => {
  const s = storeFor(t);
  s.importProfile(syntheticProfile);
  s.data.accounts.push({
    id: "acc-fixture",
    label: "fixture",
    enabled: true,
    status: "ready",
    refreshToken: "SYNTHETIC_REFRESH",
  });
  s.save();
  let calls = 0;
  const a = new Accounts(s, {
    refresh: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return { accessToken: "SYNTHETIC_ACCESS", expiresInSeconds: 3600 };
    },
  });
  assert.deepEqual(
    await Promise.all([a.getValidAccessToken("acc-fixture"), a.getValidAccessToken("acc-fixture")]),
    ["SYNTHETIC_ACCESS", "SYNTHETIC_ACCESS"],
  );
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(s.file, "utf8").includes("SYNTHETIC_ACCESS"), false);
  assert.equal(JSON.stringify(a.list()).includes("SYNTHETIC"), false);
  a.close();
});

test("rejected refresh marks account unavailable without exposing endpoint details", async (t) => {
  const s = storeFor(t);
  s.importProfile(syntheticProfile);
  s.data.accounts.push({ id: "a", label: "fixture", enabled: true, status: "ready", refreshToken: "fixture" });
  const a = new Accounts(s, {
    refresh: async () => {
      throw Object.assign(new Error("SYNTHETIC_PRIVATE_DETAIL"), { code: "invalid_grant" });
    },
  });
  await assert.rejects(
    a.getValidAccessToken("a"),
    (e) => e.code === "NATIVE_PERMISSION_OR_AUTH" && !e.message.includes("PRIVATE"),
  );
  assert.equal(a.list()[0].status, "auth_error");
});

test("transient refresh failure retries once while permanent OAuth rejection fails immediately", async (t) => {
  const runCase = async (refreshImpl) => {
    const s = storeFor(t);
    s.importProfile(syntheticProfile);
    s.data.accounts.push({ id: "a", label: "fixture", enabled: true, status: "ready", refreshToken: "fixture" });
    let calls = 0;
    const a = new Accounts(s, {
      refreshRetryDelayMs: 1,
      refresh: async () => refreshImpl(++calls),
    });
    return { a, getCalls: () => calls };
  };

  // Case A: transient network failure recovers on single retry
  {
    const { a, getCalls } = await runCase(async (calls) => {
      if (calls === 1) throw new TypeError("fetch failed");
      return { accessToken: "RECOVERED_ACCESS", expiresInSeconds: 3600 };
    });
    assert.equal(await a.getValidAccessToken("a"), "RECOVERED_ACCESS");
    assert.equal(getCalls(), 2);
    assert.equal(a.list()[0].status, "ready");
    await a.close();
  }

  // Case B: persistent HTTP 503 retries once then throws 502 OAUTH_REFRESH_FAILED without auth_error
  {
    const { a, getCalls } = await runCase(async () => {
      throw new Error("OAuth exchange rejected (HTTP 503)");
    });
    await assert.rejects(a.getValidAccessToken("a"), (e) => e.code === "OAUTH_REFRESH_FAILED" && e.status === 502);
    assert.equal(getCalls(), 2);
    assert.equal(a.list()[0].status, "ready");
    await a.close();
  }

  // Case C: non-retryable HTTP 400 rejection fails immediately on first attempt
  {
    const { a, getCalls } = await runCase(async () => {
      throw Object.assign(new Error("OAuth exchange rejected (HTTP 400)"), { code: "OAUTH_REJECTED" });
    });
    await assert.rejects(a.getValidAccessToken("a"), (e) => e.code === "OAUTH_REFRESH_FAILED" && e.status === 502);
    assert.equal(getCalls(), 1);
    assert.equal(a.list()[0].status, "ready");
    await a.close();
  }
});

test("OAuth login saves only refresh, can cancel, requires explicit profile", async (t) => {
  const s = storeFor(t), a = new Accounts(s);
  s.data.profile = null;
  await assert.rejects(a.beginLogin("fixture"), (e) => e.code === "OAUTH_PROFILE_REQUIRED");
  s.importProfile(syntheticProfile);
  let done, closed = 0;
  const b = new Accounts(s, {
    termsAccept: async () => ({ status: "accepted", version: 1, acceptedAt: new Date().toISOString() }),
    identify: async () => ({ email: "synthetic@example.invalid", subject: "synthetic-subject" }),
    login: async () => ({
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?fixture",
      done: new Promise((r) => { done = r; }),
      close() { closed++; },
    }),
  });
  const flow = await b.beginLogin("fixture");
  await assert.rejects(b.beginLogin("other"), (e) => e.code === "LOGIN_ALREADY_PENDING");
  done({ refreshToken: "SYNTHETIC_REFRESH", accessToken: "SYNTHETIC_ACCESS", expiresInSeconds: 3600 });
  await new Promise((r) => setImmediate(r));
  assert.equal(b.flow(flow.flowId).status, "completed");
  assert.equal(b.list().length, 1);
  const second = await b.beginLogin("other");
  b.cancelFlow(second.flowId);
  assert.equal(closed, 1);
  b.close();
});

test("Accounts.cancelFlow and Accounts.close drain backgroundTasks immediately when login.done never settles", async (t) => {
  const s = storeFor(t);
  s.importProfile(syntheticProfile);
  let closedCalls = 0;
  const accounts = new Accounts(s, {
    login: async () => ({
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic",
      done: new Promise(() => {}),
      close() { closedCalls++; },
    }),
  });

  const first = await accounts.beginLogin("first-never-settles");
  assert.equal(accounts.backgroundTasks.size, 1);
  accounts.cancelFlow(first.flowId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accounts.flow(first.flowId).status, "cancelled");
  assert.equal(accounts.backgroundTasks.size, 0);
  assert.equal(closedCalls, 1);

  const second = await accounts.beginLogin("second-never-settles");
  assert.equal(accounts.backgroundTasks.size, 1);
  const drained = await Promise.race([
    accounts.close().then(() => "drained"),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 500)),
  ]);
  assert.equal(drained, "drained");
  assert.equal(accounts.flow(second.flowId).status, "cancelled");
  assert.equal(accounts.backgroundTasks.size, 0);
  assert.equal(closedCalls, 2);
});

test("soft affinity preserves owner isolation; removed cooldowns do not mask actual eligibility", async () => {
  const a = fakeAccounts(), p = new AccountPool(a);
  const x = await p.run({ owner: "one", sessionId: "s" }, async (id) => id);
  const y = await p.run({ owner: "one", sessionId: "s" }, async (id) => id);
  assert.equal(x.accountId, y.accountId);
  const z = await p.run({ owner: "two", sessionId: "s" }, async (id) => id);
  assert.notEqual(x.accountId, z.accountId);
  assert.equal(Object.hasOwn(p.stats("a"), "cooldownUntil"), false);
  assert.equal(Object.hasOwn(p.stats("b"), "cooldownUntil"), false);
  a.invalidate("a"); a.invalidate("b");
  await assert.rejects(p.run({ owner: "one" }, async () => { throw Error("must not run"); }), (e) => e.code === "NO_AVAILABLE_ACCOUNTS");
});

test("injected quota fails over once before any output and rebinds session", async () => {
  const p = new AccountPool(fakeAccounts());
  let attempts = 0;
  const out = await p.run({ owner: "one", sessionId: "sticky" }, async (id, ctx) => {
    attempts++;
    if (attempts === 1) throw Object.assign(Error("fixture"), { status: 429, code: "NATIVE_QUOTA_EXHAUSTED" });
    assert.equal(ctx.failover, true);
    return "ok";
  });
  assert.equal(attempts, 2);
  assert.equal(out.result, "ok");
  assert.equal(p.failovers.length, 1);
  const again = await p.run({ owner: "one", sessionId: "sticky" }, async (id) => id);
  assert.equal(again.accountId, out.accountId);
});

test("auth rejection not silently retried; live-validation option forbids quota switching", async () => {
  const p = new AccountPool(fakeAccounts());
  let count = 0;
  await assert.rejects(p.run({ owner: "a" }, async () => { count++; throw Object.assign(Error("fixture"), { status: 401 }); }));
  assert.equal(count, 1);
  const live = new AccountPool(fakeAccounts(), { allowFailover: false });
  await assert.rejects(live.run({ owner: "a" }, async () => { count++; throw Object.assign(Error("fixture"), { status: 429 }); }));
  assert.equal(live.failovers.length, 0);
});

test("same-session work runs concurrently; newer routing wins and transient retries release resources", async () => {
  const p = new AccountPool(fakeAccounts());
  let release;
  const first = p.run({ owner: "one", sessionId: "same" }, async () => new Promise((r) => { release = r; }));
  assert.equal(p.listSessions()[0].inFlightCount, 1);
  const second = await p.run({ owner: "one", sessionId: "same" }, async (id) => id);
  assert.equal(p.listSessions()[0].inFlightCount, 1);
  assert.equal(p.listSessions()[0].accountId, second.accountId);
  release("ok");
  await first;
  assert.equal(p.listSessions()[0].accountId, second.accountId, "late older completion cannot replace the newer route");
  assert.equal(p.listSessions()[0].inFlightCount, 0);
  let count = 0;
  await assert.rejects(p.run({ owner: "another" }, async () => { count++; throw Object.assign(Error("fixture"), { code: "NATIVE_CONNECTION_FAILED" }); }));
  assert.equal(count, 2);
  assert.equal([...p.runtime.values()].every((v) => v.inFlight === 0), true);
});

test("sticky TTL/capacity eviction and in-flight capacity never attach old routing state", async () => {
  let now = 1000;
  const p = new AccountPool(fakeAccounts(), { now: () => now, settings: () => ({ maxSessions: 1, sessionTtlMs: 1000 }) });
  const run = (id) => p.run({ owner: "one", sessionId: id }, async (a) => a);
  await run("first");
  const old = p.listSessions()[0].id;
  await run("first");
  assert.equal(p.listSessions()[0].turns, 2);
  now += 1001;
  await run("first");
  assert.notEqual(p.listSessions()[0].id, old);
  assert.equal(p.listSessions()[0].turns, 1);
  const expired = p.listSessions()[0].id;
  await run("replacement");
  assert.equal(p.sessions.size, 1);
  assert.notEqual(p.listSessions()[0].id, expired);
  let release;
  const busy = p.run({ owner: "one", sessionId: "replacement" }, () => new Promise((r) => { release = r; }));
  await assert.rejects(run("over-capacity"), (e) => e.code === "SESSION_CAPACITY");
  release("done");
  await busy;
  assert.equal(p.sessions.size, 1);
});

test("AccountPool skips session map persistence when sessionId is absent, maintains true LRU, and rechecks live inFlight on failover", async () => {
  let now = 1000;
  const p = new AccountPool(fakeAccounts(), { now: () => now++, settings: () => ({ maxSessions: 2, sessionTtlMs: 60000 }) });
  await p.run({ owner: "one", sessionId: "s1" }, async (id) => id);
  const s1InternalId = p.listSessions()[0].id;
  await p.run({ owner: "one", sessionId: "s2" }, async (id) => id);
  const s2InternalId = p.listSessions().find((s) => s.id !== s1InternalId).id;
  assert.equal(p.sessions.size, 2);

  for (let i = 0; i < 6; i++) {
    const stateless = await p.run({ owner: "one" }, async (id) => id);
    assert.match(stateless.sessionId, /^[0-9a-f-]{36}$/i);
  }
  assert.equal(p.sessions.size, 2);

  // Touch s1 so s1 becomes MRU and s2 becomes LRU.
  await p.run({ owner: "one", sessionId: "s1" }, async (id) => id);
  await p.run({ owner: "one", sessionId: "s3" }, async (id) => id);
  assert.equal(p.sessions.size, 2);
  await p.run({ owner: "one", sessionId: "s1" }, async (id) => id);
  const listed = p.listSessions();
  const retainedS1 = listed.find((s) => s.id === s1InternalId);
  assert.ok(retainedS1);
  assert.equal(retainedS1.turns, 3, "MRU session s1 must survive capacity eviction");
  assert.equal(listed.find((s) => s.id === s2InternalId), undefined, "LRU session s2 must be evicted first");

  // Live inFlight < 2 check across failover attempts:
  const livePool = new AccountPool(fakeAccounts());
  livePool.stats("b").inFlight = 2;
  const seenAccounts = [];
  const recovered = await livePool.run({ owner: "caller", sessionId: "live-failover" }, async (id, ctx) => {
    seenAccounts.push({ id, failover: ctx.failover });
    if (id === "a") {
      livePool.stats("b").inFlight = 0;
      throw Object.assign(new Error("quota"), { status: 429, code: "NATIVE_QUOTA_EXHAUSTED" });
    }
    return "recovered-on-" + id;
  });
  assert.equal(recovered.result, "recovered-on-b");
  assert.equal(recovered.accountId, "b");
  assert.deepEqual(seenAccounts, [{ id: "a", failover: false }, { id: "b", failover: true }]);
});

test("quota-aware within-tier selection prefers higher remaining quota and round-robins across the 5% top band", async () => {
  const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
  const freshAt = "2026-12-24T11:50:00.000Z";
  const futureReset = "2026-12-24T16:00:00.000Z";
  const proSub = officialSub(2, freshAt);
  const quota = (usageRows) => ({ source: "official", status: "ok", usageUpdatedAt: freshAt, usageRows });
  const list = [
    { id: "pro-15", enabled: true, status: "ready", subscription: proSub, quota: quota([{ label: "Current usage", providerPercent: 85, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }]) },
    { id: "pro-80", enabled: true, status: "ready", subscription: proSub, quota: quota([{ label: "Current usage", providerPercent: 20, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }]) },
    { id: "pro-75", enabled: true, status: "ready", subscription: proSub, quota: quota([
      { label: "Current usage", providerPercent: 90, percentMeaning: "remaining", providerTimestamp: futureReset, timestampMeaning: "window_refresh" },
      { label: "Weekly limit", providerPercent: 75, percentMeaning: "remaining", providerTimestamp: futureReset, timestampMeaning: "window_refresh" },
    ]) },
    { id: "pro-74", enabled: true, status: "ready", subscription: proSub, quota: quota([{ label: "Current usage", providerPercent: 26, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }]) },
  ];
  const pool = new AccountPool({ list: () => list }, { now: () => nowMs, allowQuotaFailover: true });
  const picked = [];
  for (let i = 0; i < 4; i++) {
    const out = await pool.run({ owner: "caller", model: "gemini-neon" }, async (id) => id);
    picked.push(out.accountId);
  }
  assert.deepEqual(picked, ["pro-80", "pro-75", "pro-80", "pro-75"]);

  // On 429 failover, healthy/mid peers (80%, 75%, 74%) are all tried before depleted 15%.
  const attempted = [];
  const failoverOut = await pool.run({ owner: "caller", model: "gemini-neon" }, async (id) => {
    attempted.push(id);
    if (id !== "pro-15") throw Object.assign(new Error("quota"), { status: 429, code: "NATIVE_QUOTA_EXHAUSTED" });
    return id;
  });
  assert.equal(failoverOut.accountId, "pro-15");
  assert.equal(attempted.length, 4);
  assert.equal(attempted[0], "pro-80");
  assert.equal(attempted[3], "pro-15");
});

test("unknown-quota accounts enter rotation at parity with healthy peers while depleted peers stay deprioritized", () => {
  const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
  const freshAt = "2026-12-24T11:55:00.000Z";
  const futureReset = "2026-12-24T15:00:00.000Z";
  const usedQuota = (pct) => ({
    source: "official",
    status: "ok",
    usageUpdatedAt: freshAt,
    usageRows: [{ label: "Current usage", providerPercent: pct, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }],
  });
  const list = [
    { id: "depleted-15", enabled: true, status: "ready", quota: usedQuota(85) },
    { id: "healthy-90", enabled: true, status: "ready", quota: usedQuota(10) },
    { id: "unprobed-null", enabled: true, status: "ready" },
    { id: "unspecified-row", enabled: true, status: "ready", quota: {
      source: "official",
      status: "ok",
      usageUpdatedAt: freshAt,
      usageRows: [{ label: "Current usage", providerPercent: 95, percentMeaning: "unspecified", providerTimestamp: futureReset, timestampMeaning: "unspecified" }],
    } },
    { id: "exhausted-0", enabled: true, status: "ready", quota: usedQuota(100) },
  ];
  const pool = new AccountPool({ list: () => list }, { now: () => nowMs });
  const slots = [];
  for (let i = 0; i < 6; i++) {
    const slot = pool.reserveSlot("gemini-neon");
    slots.push(slot.accountId);
    slot.release();
  }
  assert.deepEqual(slots, ["healthy-90", "unprobed-null", "unspecified-row", "healthy-90", "unprobed-null", "unspecified-row"]);
});

test("stale quota snapshots (>30m) and usageRows with passed window_refresh timestamps are ignored", () => {
  const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
  const freshAt = new Date(nowMs - 10 * 60 * 1000).toISOString();
  const exact30mAt = new Date(nowMs - 30 * 60 * 1000).toISOString();
  const staleAt = new Date(nowMs - 30 * 60 * 1000 - 1).toISOString();
  const passedReset = new Date(nowMs).toISOString();
  const futureReset = new Date(nowMs + 2 * 3600 * 1000).toISOString();

  // 1) Passed window_refresh row (95% used, reset <= now) is skipped so 85% weekly window wins over 60% peer.
  const resetList = [
    { id: "steady-60", enabled: true, status: "ready", quota: { source: "official", status: "ok", usageUpdatedAt: freshAt, usageRows: [{ label: "Current usage", providerPercent: 40, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }] } },
    { id: "window-reset-85", enabled: true, status: "ready", quota: { source: "official", status: "ok", usageUpdatedAt: freshAt, usageRows: [
      { label: "Current usage", providerPercent: 95, percentMeaning: "used", providerTimestamp: passedReset, timestampMeaning: "window_refresh" },
      { label: "Weekly limit", providerPercent: 15, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" },
    ] } },
  ];
  const resetPool = new AccountPool({ list: () => resetList }, { now: () => nowMs });
  const s1 = resetPool.reserveSlot("gemini-neon");
  assert.equal(s1.accountId, "window-reset-85");
  s1.release();

  // 2) Stale (>30m) low-quota snapshot becomes null (unpenalized), rotating alongside exact-30m fresh 80% peer while fresh 15% peer stays excluded.
  const staleList = [
    { id: "stale-low", enabled: true, status: "ready", quota: { source: "official", status: "ok", usageUpdatedAt: staleAt, usageRows: [{ label: "Current usage", providerPercent: 85, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }] } },
    { id: "fresh-80", enabled: true, status: "ready", quota: { source: "official", status: "ok", updatedAt: exact30mAt, usageRows: [{ label: "Current usage", providerPercent: 20, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }] } },
    { id: "fresh-15", enabled: true, status: "ready", quota: { source: "official", status: "ok", usageUpdatedAt: freshAt, usageRows: [{ label: "Current usage", providerPercent: 85, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }] } },
  ];
  const stalePool = new AccountPool({ list: () => staleList }, { now: () => nowMs });
  const stalePicks = Array.from({ length: 4 }, () => { const s = stalePool.reserveSlot("gemini-neon"); const id = s.accountId; s.release(); return id; });
  assert.deepEqual(stalePicks, ["stale-low", "fresh-80", "stale-low", "fresh-80"]);
});

test("sticky affinity and lowest-sufficient-tier conservation strictly outrank within-tier remaining quota", async () => {
  const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
  const freshAt = "2026-12-24T11:55:00.000Z";
  const futureReset = "2026-12-24T16:00:00.000Z";
  const mk = (id, nativeTier, remainingPct) => ({
    id,
    enabled: true,
    status: "ready",
    subscription: officialSub(nativeTier, freshAt),
    quota: {
      source: "official",
      status: "ok",
      usageUpdatedAt: freshAt,
      usageRows: [{ label: "Current usage", providerPercent: 100 - remainingPct, percentMeaning: "used", providerTimestamp: futureReset, timestampMeaning: "window_refresh" }],
    },
  });
  const list = [mk("pro-99", 2, 99), mk("plus-30", 4, 30), mk("free-20", 1, 20), mk("free-80", 1, 80)];
  const pool = new AccountPool({ list: () => list }, { now: () => nowMs });

  // Tier conservation: Free before Plus/Pro on gemini-auto and gemini-helium routing key, picking healthier Free first.
  const auto1 = await pool.run({ owner: "u", model: "gemini-auto" }, async (id) => id);
  assert.equal(auto1.accountId, "free-80");
  pool.stats("free-80").inFlight = 2;
  const heliumMedia = pool.reserveSlot("gemini-helium");
  assert.equal(heliumMedia.accountId, "free-20", "Free at 20% must still beat Plus 30% and Pro 99%");
  heliumMedia.release();
  const heliumPublished = pool.reserveSlot("gemini-helium", null, { publishedModel: "gemini-helium" });
  assert.equal(heliumPublished.accountId, "plus-30", "published gemini-helium excludes Free and picks Plus 30% before Pro 99%");
  heliumPublished.release();
  pool.stats("free-80").inFlight = 0;

  // Sticky preferredAccountId & fallbackPreferredAccountId affinity outrank both tier and quota.
  const pinnedPrimary = pool.reserveSlot("gemini-auto", { preferredAccountId: "free-20", fallbackPreferredAccountId: "plus-30" });
  assert.equal(pinnedPrimary.accountId, "free-20");
  pinnedPrimary.release();
  const pinnedFallback = pool.reserveSlot("gemini-auto", { preferredAccountId: "free-20", fallbackPreferredAccountId: "plus-30", avoidAccountId: "free-20" });
  assert.equal(pinnedFallback.accountId, "plus-30");
  pinnedFallback.release();
  await pool.run({ owner: "u", sessionId: "sticky-low", model: "gemini-auto", preferredAccountId: "free-20" }, async (id) => id);
  const nextSticky = await pool.run({ owner: "u", sessionId: "sticky-low", model: "gemini-auto" }, async (id) => id);
  assert.equal(nextSticky.accountId, "free-20");
});
