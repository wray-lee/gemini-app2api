import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { StateStore, parsePrefixCacheEnv } from "../src/gateway/state.mjs";
import {
  ContinuationCache,
  DEFAULT_MAX_CONTINUATION_ENTRIES,
  DEFAULT_MAX_CONTINUATION_PER_OWNER,
  MAX_CONTINUATION_ENTRIES,
  PREFIX_CACHE_MAX_ENTRIES_ENV,
  PREFIX_CACHE_MAX_PER_OWNER_ENV,
  PREFIX_CACHE_IDLE_TTL_MINUTES_ENV,
  PREFIX_CACHE_MAX_AGE_MINUTES_ENV,
  parsePrefixCacheMaxEntriesEnv,
  parsePrefixCacheMaxPerOwnerEnv,
  resolvePrefixCacheLimits,
  resolvePrefixCacheLimitsEnv,
  resolvePrefixCacheTtlEnv,
} from "../src/gateway/continuation-cache.mjs";
import {
  contFrame,
  createTempGatewayDir,
  gateControl,
  isolatedGatewayEnv,
  responseFrame,
  sendChat,
  setupPrefixCacheFixture,
  turnFromFrames,
} from "./helpers/prefix-cache-helpers.mjs";

test("prefixCacheEnabled defaults ON, respects GATEWAY_PREFIX_CACHE=0 opt-out precedence, and toggles live via Admin API", async (t) => {
  const { dir } = createTempGatewayDir(t, "g2a-pc-state-");

  assert.equal(parsePrefixCacheEnv(undefined), undefined);
  assert.equal(parsePrefixCacheEnv("1"), true);
  assert.equal(parsePrefixCacheEnv("0"), false);
  assert.throws(() => parsePrefixCacheEnv("yes"), { code: "INVALID_PREFIX_CACHE" });

  const sEnv = new StateStore({ directory: dir, prefixCacheDefault: false });
  assert.equal(sEnv.settings().prefixCacheEnabled, false);
  assert.equal(Object.hasOwn(sEnv.data.settings, "prefixCacheEnabled"), false);
  sEnv.updateSettings({ prefixCacheEnabled: true });
  assert.equal(sEnv.settings().prefixCacheEnabled, true);

  const f = await setupPrefixCacheFixture(t, { accountCount: 1, enablePrefixCache: false });
  assert.equal(f.store.settings().prefixCacheEnabled, true);

  const bad = await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: "true" } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, "INVALID_SETTINGS");

  const seen = [];
  f.app.provider.openTurn = (_token, opts) => {
    seen.push(opts);
    return turnFromFrames([contFrame("c_off_1"), responseFrame("Hello!", { convId: "c_off_1" })]);
  };

  assert.equal(f.app.overview().prefixCache.enabled, true);
  const r1 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Seed turn" }] });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(f.app.overview().prefixCache.entries, 1);

  const offPatch = await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: false } });
  assert.equal(offPatch.status, 200);
  assert.equal((await offPatch.json()).prefixCacheEnabled, false);
  assert.equal(f.app.overview().prefixCache.enabled, false);
  assert.equal(f.app.overview().prefixCache.entries, 0);

  const offRes = await sendChat(f, { model: "gemini-neon", store: false, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.headers.get("x-gemini-prefix-cache"), null);
  assert.equal(seen[1].continuation, undefined);
  assert.equal(f.app.overview().prefixCache.entries, 0);

  const onPatch = await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: true } });
  assert.equal(onPatch.status, 200);
  assert.equal((await onPatch.json()).prefixCacheEnabled, true);
  assert.equal(f.app.overview().prefixCache.enabled, true);
});

test("prefix cache capacity limits: strict env/option validation, default 128/8, and zero ambient env bleed into standalone caches", (t) => {
  assert.deepEqual(resolvePrefixCacheLimits(), {
    maxEntries: DEFAULT_MAX_CONTINUATION_ENTRIES,
    maxEntriesPerOwner: DEFAULT_MAX_CONTINUATION_PER_OWNER,
  });
  assert.deepEqual(resolvePrefixCacheLimitsEnv({}), { maxEntries: 128, maxEntriesPerOwner: 8 });
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_ENTRIES_ENV]: "", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "" }),
    { maxEntries: 128, maxEntriesPerOwner: 8 },
  );
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_ENTRIES_ENV]: "4" }),
    { maxEntries: 4, maxEntriesPerOwner: 4 },
  );
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_ENTRIES_ENV]: " 256 ", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: " 128 " }),
    { maxEntries: 256, maxEntriesPerOwner: 128 },
  );
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({
      [PREFIX_CACHE_MAX_ENTRIES_ENV]: String(MAX_CONTINUATION_ENTRIES),
      [PREFIX_CACHE_MAX_PER_OWNER_ENV]: String(MAX_CONTINUATION_ENTRIES),
    }),
    { maxEntries: 1024, maxEntriesPerOwner: 1024 },
  );
  assert.deepEqual(
    resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_ENTRIES_ENV]: "1", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "1" }),
    { maxEntries: 1, maxEntriesPerOwner: 1 },
  );

  for (const bad of ["0", "-1", "1.5", "abc", "1025", "99999", " "]) {
    assert.throws(() => parsePrefixCacheMaxEntriesEnv(bad), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" }, bad);
    assert.throws(() => parsePrefixCacheMaxPerOwnerEnv(bad), { code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER" }, bad);
  }
  assert.throws(
    () => resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_ENTRIES_ENV]: "16", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "32" }),
    { code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER" },
  );
  assert.throws(
    () => resolvePrefixCacheLimitsEnv({ [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "200" }),
    { code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER" },
  );
  for (const badArg of ["bad", [], 42]) {
    if (typeof badArg !== "number") {
      assert.throws(() => resolvePrefixCacheLimits(badArg), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" });
    }
    assert.throws(() => new ContinuationCache(badArg), { code: "INVALID_PREFIX_CACHE_MAX_ENTRIES" });
  }
  assert.throws(() => new ContinuationCache({ maxEntries: 8, maxEntriesPerOwner: 16 }), {
    code: "INVALID_PREFIX_CACHE_MAX_PER_OWNER",
  });
  const nullCtor = new ContinuationCache(null);
  assert.equal(nullCtor.maxEntries, 128);
  assert.equal(nullCtor.maxEntriesPerOwner, 8);

  const cacheModuleUrl = new URL("../src/gateway/continuation-cache.mjs", import.meta.url).href;
  for (const probeEnv of [
    { [PREFIX_CACHE_MAX_ENTRIES_ENV]: "512", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "256" },
    { [PREFIX_CACHE_MAX_ENTRIES_ENV]: "not-a-number", [PREFIX_CACHE_MAX_PER_OWNER_ENV]: "-5" },
  ]) {
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { ContinuationCache } from ${JSON.stringify(cacheModuleUrl)}; const c = new ContinuationCache(); console.log(JSON.stringify(c.snapshot({ enabled: true })));`,
      ],
      { env: isolatedGatewayEnv(probeEnv), encoding: "utf8", timeout: 5000 },
    );
    assert.equal(probe.status, 0, probe.stderr);
    const snap = JSON.parse(probe.stdout.trim());
    assert.equal(snap.maxEntries, 128);
    assert.equal(snap.maxEntriesPerOwner, 8);
  }

  const { dir: srvDir, envFile } = createTempGatewayDir(t, "g2a-pc-srv-");
  const badStart = spawnSync(process.execPath, [path.resolve("src/gateway-server.mjs")], {
    env: isolatedGatewayEnv({
      GATEWAY_DATA_DIR: srvDir,
      GATEWAY_ENV_FILE: envFile,
      GATEWAY_PREFIX_CACHE_MAX_ENTRIES: "16",
      GATEWAY_PREFIX_CACHE_MAX_PER_OWNER: "32",
    }),
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(badStart.signal, null);
  assert.equal(badStart.status, 1);
  const startFailed = JSON.parse(badStart.stderr.trim().split("\n").pop());
  assert.equal(startFailed.event, "gateway.start_failed");
  assert.equal(startFailed.code, "INVALID_PREFIX_CACHE_MAX_PER_OWNER");
  assert.equal(fs.existsSync(path.join(srvDir, "state.json")), false);
});

test("gateway-server.mjs propagates non-default GATEWAY_PREFIX_CACHE_MAX_* env vars end-to-end to Admin overview", async (t) => {
  const { dir: srvDir, envFile } = createTempGatewayDir(t, "g2a-pc-e2e-");
  const adminPassword = "synthetic-startup-pass-46";
  const child = spawn(process.execPath, [path.resolve("src/gateway-server.mjs")], {
    env: isolatedGatewayEnv({
      GATEWAY_DATA_DIR: srvDir,
      GATEWAY_ENV_FILE: envFile,
      GATEWAY_ADMIN_PASSWORD: adminPassword,
      GATEWAY_PREFIX_CACHE: "1",
      GATEWAY_PREFIX_CACHE_MAX_ENTRIES: "256",
      GATEWAY_PREFIX_CACHE_MAX_PER_OWNER: "32",
      PORT: "0",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });

  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`gateway failed to start: stdout=${stdout} stderr=${stderr}`)), 10_000);
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === "gateway.started" && parsed.origin) {
            clearTimeout(timer);
            resolve(parsed.origin);
            return;
          }
        } catch {}
      }
    });
    exited.then(([code]) => {
      clearTimeout(timer);
      reject(new Error(`gateway exited early (${code}): stdout=${stdout} stderr=${stderr}`));
    });
  });

  const loginRes = await fetch(`${baseUrl}/admin/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ password: adminPassword }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get("set-cookie").split(";")[0];
  const overviewRes = await fetch(`${baseUrl}/admin/api/overview`, { headers: { Cookie: cookie } });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.prefixCache.enabled, true);
  assert.equal(overview.prefixCache.maxEntries, 256);
  assert.equal(overview.prefixCache.maxEntriesPerOwner, 32);
});

test("ContinuationCache snapshot purges expired entries, aggregates per-account counts, and returns clear() count", () => {
  let now = 1_000_000;
  const cache = new ContinuationCache({ now: () => now, idleTtlMs: 10_000, maxAgeMs: 60_000 });

  assert.equal(cache.commitSeed({ owner: "owner-1", partition: "p1", accountId: "acc-0", nextPrefixHash: "h_a1", contBytes: Buffer.from("tok_a1"), convId: "c_a1", enabledEpoch: cache.epoch }), true);
  assert.equal(cache.commitSeed({ owner: "owner-1", partition: "p1", accountId: "acc-0", nextPrefixHash: "h_a2", contBytes: Buffer.from("tok_a2"), convId: "c_a2", enabledEpoch: cache.epoch }), true);
  assert.equal(cache.commitSeed({ owner: "owner-1", partition: "p1", accountId: "acc-1", nextPrefixHash: "h_b1", contBytes: Buffer.from("tok_b1"), convId: "c_b1", enabledEpoch: cache.epoch }), true);

  const firstLease = cache.acquireLease({ owner: "owner-1", partition: "p1", prefixHash: "h_a1" });
  assert.ok(firstLease);
  assert.equal(firstLease.commit({ nextPrefixHash: "h_a1_t2", nextContBytes: Buffer.from("tok_a1_t2"), nextConvId: "c_a1" }), true);
  const leased = cache.acquireLease({ owner: "owner-1", partition: "p1", prefixHash: "h_a1_t2" });
  assert.ok(leased);

  const basic = cache.snapshot({ enabled: true });
  assert.equal(basic.accounts, undefined);
  assert.equal(basic.entries, 3);
  assert.equal(basic.available, 2);
  assert.equal(basic.leased, 1);
  assert.equal(basic.available + basic.leased, basic.entries);
  assert.equal(basic.idleTtlMs, 10_000);
  assert.equal(basic.maxAgeMs, 60_000);

  const detailed = cache.snapshot({ enabled: true, includeAccounts: true });
  assert.deepEqual(detailed.accounts, [
    { accountId: "acc-0", entries: 2, available: 1, leased: 1, turns: 3 },
    { accountId: "acc-1", entries: 1, available: 1, leased: 0, turns: 1 },
  ]);

  now += 15_000;
  const afterExpiry = cache.snapshot({ enabled: true, includeAccounts: true });
  assert.equal(afterExpiry.entries, 1);
  assert.equal(afterExpiry.available, 0);
  assert.equal(afterExpiry.leased, 1);
  assert.deepEqual(afterExpiry.accounts, [
    { accountId: "acc-0", entries: 1, available: 0, leased: 1, turns: 2 },
  ]);

  assert.equal(cache.clear(), 1);
  assert.equal(cache.clear(), 0);
  assert.equal(cache.snapshot({ enabled: true, includeAccounts: true }).entries, 0);
});

test("Admin /admin/api/prefix-cache inspect & manual clear: per-account isolation, leased safety, validation, CSRF, and zero convId leakage", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 3 });

  let seq = 0;
  let gateForNextTurn = null;
  let enteredForNextTurn = null;
  const openTurnCalls = [];
  f.app.provider.openTurn = (_token, opts) => {
    const idx = ++seq;
    const match = Buffer.isBuffer(opts.continuation) ? opts.continuation.toString("utf8").match(/c_secret_conv_\d+/) : null;
    const convId = match ? match[0] : `c_secret_conv_${idx}`;
    openTurnCalls.push({ idx, hasContinuation: Buffer.isBuffer(opts.continuation) });
    const myGate = gateForNextTurn;
    const myEntered = enteredForNextTurn;
    gateForNextTurn = null;
    enteredForNextTurn = null;
    myEntered?.();
    return turnFromFrames([contFrame(convId, `tok_secret_${idx}`), responseFrame(`Reply #${idx}`, { convId })], { gate: myGate });
  };

  assert.equal((await fetch(`${f.base}/admin/api/prefix-cache`)).status, 401);
  assert.equal((await fetch(`${f.base}/admin/api/prefix-cache/clear`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: f.base },
    body: JSON.stringify({ scope: "all" }),
  })).status, 401);
  assert.equal((await fetch(`${f.base}/admin/api/prefix-cache/clear`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: f.cookie, Origin: f.base },
    body: JSON.stringify({ scope: "all" }),
  })).status, 403);

  const setEnabled = (id, enabled) => {
    const a = f.store.data.accounts.find((x) => x.id === id);
    a.enabled = enabled;
    a.status = enabled ? "ready" : "disabled";
    f.store.save();
  };
  setEnabled("acc-1", false);
  setEnabled("acc-2", false);
  const rSeed0 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Hello acc-0" }] });
  assert.equal(rSeed0.status, 200);
  assert.equal(rSeed0.headers.get("x-gemini-prefix-cache"), "seed");

  setEnabled("acc-0", false);
  setEnabled("acc-1", true);
  const rSeed1 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Hello acc-1" }] });
  assert.equal(rSeed1.status, 200);
  assert.equal(rSeed1.headers.get("x-gemini-prefix-cache"), "seed");
  setEnabled("acc-0", true);
  setEnabled("acc-2", true);

  const pc = await (await f.admin("prefix-cache")).json();
  assert.doesNotMatch(JSON.stringify(pc), /c_secret_conv|tok_secret|prefixHash|contBytes|@/);
  assert.equal(pc.enabled, true);
  assert.equal(pc.entries, 2);
  assert.equal(pc.available, 2);
  assert.equal(pc.leased, 0);
  assert.equal(pc.accounts.length, 3);
  const byId = new Map(pc.accounts.map((a) => [a.accountId, a]));
  assert.equal(byId.get("acc-0").entries, 1);
  assert.equal(byId.get("acc-1").entries, 1);
  assert.equal(byId.get("acc-2").entries, 0);

  for (const [badBody, expectedCode] of [
    [{}, "INVALID_PREFIX_CACHE_CLEAR"],
    [{ scope: "invalid" }, "INVALID_PREFIX_CACHE_CLEAR"],
    [{ scope: "all", accountId: "acc-0" }, "INVALID_PREFIX_CACHE_CLEAR"],
    [{ scope: "account" }, "INVALID_PREFIX_CACHE_CLEAR"],
    [{ scope: "account", accountId: "" }, "INVALID_PREFIX_CACHE_CLEAR"],
    [{ scope: "account", accountId: "../bad" }, "INVALID_PREFIX_CACHE_CLEAR"],
    [{ scope: "all", extra: true }, "UNSUPPORTED_PARAMETER"],
  ]) {
    const res = await f.admin("prefix-cache/clear", { method: "POST", body: badBody });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
    assert.equal((await res.json()).error.code, expectedCode);
  }

  const notFound = await f.admin("prefix-cache/clear", { method: "POST", body: { scope: "account", accountId: "acc-does-not-exist" } });
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error.code, "ACCOUNT_NOT_FOUND");

  const callsBeforeClear = openTurnCalls.length;
  const clearOne = await f.admin("prefix-cache/clear", { method: "POST", body: { scope: "account", accountId: "acc-0" } });
  assert.equal(clearOne.status, 200);
  const clearOneJson = await clearOne.json();
  assert.equal(clearOneJson.ok, true);
  assert.equal(clearOneJson.scope, "account");
  assert.equal(clearOneJson.accountId, "acc-0");
  assert.equal(clearOneJson.cleared, 1);
  assert.equal(clearOneJson.prefixCache.entries, 1);
  assert.equal(openTurnCalls.length, callsBeforeClear);
  assert.equal(f.app.overview().audit[0].action, "prefix_cache.cleared");
  assert.equal(f.app.overview().audit[0].target, "acc-0");

  const gate = gateControl();
  const entered = gateControl();
  gateForNextTurn = gate.promise;
  enteredForNextTurn = entered.release;
  const inFlightPromise = sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Hello acc-1" },
      { role: "assistant", content: "Reply #2" },
      { role: "user", content: "Follow up on acc-1" },
    ],
  });
  await entered.promise;
  const midSnap = await (await f.admin("prefix-cache")).json();
  assert.equal(midSnap.entries, 1);
  assert.equal(midSnap.leased, 1);
  assert.equal(midSnap.available, 0);

  const clearAll = await f.admin("prefix-cache/clear", { method: "POST", body: { scope: "all" } });
  assert.equal(clearAll.status, 200);
  const clearAllJson = await clearAll.json();
  assert.equal(clearAllJson.scope, "all");
  assert.equal(clearAllJson.cleared, 1);
  assert.equal(clearAllJson.prefixCache.entries, 0);
  assert.equal(f.app.overview().audit[0].action, "prefix_cache.cleared");
  assert.equal(f.app.overview().audit[0].target, "all");

  gate.release();
  const inFlightRes = await inFlightPromise;
  assert.equal(inFlightRes.status, 200);
  assert.equal(inFlightRes.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal((await (await f.admin("prefix-cache")).json()).entries, 0);
});

test("prefix cache #66: TTL env overrides validate bounds/range, track retirement reasons, and extend idle gaps in OpenCode cleanup factory", async () => {
  assert.deepEqual(resolvePrefixCacheTtlEnv({}), { idleTtlMs: 60 * 60_000, maxAgeMs: 180 * 60_000 });
  assert.deepEqual(
    resolvePrefixCacheTtlEnv({ [PREFIX_CACHE_IDLE_TTL_MINUTES_ENV]: " 120 ", [PREFIX_CACHE_MAX_AGE_MINUTES_ENV]: " 360 " }),
    { idleTtlMs: 120 * 60_000, maxAgeMs: 360 * 60_000 },
  );
  assert.deepEqual(
    resolvePrefixCacheTtlEnv({ [PREFIX_CACHE_IDLE_TTL_MINUTES_ENV]: "1", [PREFIX_CACHE_MAX_AGE_MINUTES_ENV]: "1440" }),
    { idleTtlMs: 60_000, maxAgeMs: 1440 * 60_000 },
  );
  for (const bad of ["0", "-5", "1441", "1.5", "abc"]) {
    assert.throws(() => resolvePrefixCacheTtlEnv({ [PREFIX_CACHE_IDLE_TTL_MINUTES_ENV]: bad }), { code: "INVALID_PREFIX_CACHE_IDLE_TTL_MINUTES" });
    assert.throws(() => resolvePrefixCacheTtlEnv({ [PREFIX_CACHE_MAX_AGE_MINUTES_ENV]: bad }), { code: "INVALID_PREFIX_CACHE_MAX_AGE_MINUTES" });
  }
  assert.throws(
    () => resolvePrefixCacheTtlEnv({ [PREFIX_CACHE_IDLE_TTL_MINUTES_ENV]: "240" }),
    { code: "INVALID_PREFIX_CACHE_TTL_RANGE" },
  );
  assert.throws(
    () => resolvePrefixCacheTtlEnv({ [PREFIX_CACHE_IDLE_TTL_MINUTES_ENV]: "120", [PREFIX_CACHE_MAX_AGE_MINUTES_ENV]: "90" }),
    { code: "INVALID_PREFIX_CACHE_TTL_RANGE" },
  );

  // OpenCode cleanup factory 65-minute idle matrix (Issue #66)
  const { createOpenCodeAutoCleanup } = await import("../extensions/opencode/fetch-cleanup.js");
  const contBytes = Buffer.from("synthetic-continuation-handle");
  for (const [label, env, expectedHit, expectedPending, expectedIdleRetire] of [
    ["defaults (60m/180m)", {}, false, 1, 1],
    ["auto-delete off only", { GEMINI_AUTO_DELETE_CONVERSATIONS: "0" }, false, 0, 1],
    ["custom 120m/360m", { [PREFIX_CACHE_IDLE_TTL_MINUTES_ENV]: "120", [PREFIX_CACHE_MAX_AGE_MINUTES_ENV]: "360" }, true, 0, 0],
  ]) {
    let clock = 1_000_000;
    const managed = createOpenCodeAutoCleanup({ env, deleteConversation: async () => ({ ok: true }) });
    const cache = managed.createContinuationCache({ now: () => clock });
    const seeded = cache.commitSeed({
      owner: "opencode", partition: "sess-1", accountId: "acct-1",
      nextPrefixHash: "hash-1", contBytes, convId: "c_test_65m", enabledEpoch: cache.epoch,
    });
    assert.equal(seeded, true, label);
    clock += 65 * 60_000;
    const lease = cache.acquireLease({ owner: "opencode", partition: "sess-1", prefixHash: "hash-1", availableAccountIds: new Set(["acct-1"]) });
    assert.equal(Boolean(lease), expectedHit, `${label}: cursor hit at 65m`);
    lease?.releaseWithoutCommit();
    assert.equal(managed.autoCleanup.snapshot().pending, expectedPending, `${label}: pending cleanup`);
    assert.equal(cache.snapshot({ enabled: true }).retirements.idle, expectedIdleRetire, `${label}: idle retirement counter`);
  }

  // Distinguish maxAge & maxTurns retirement counters
  let clock2 = 10_000;
  const cache2 = new ContinuationCache({ idleTtlMs: 60_000, maxAgeMs: 90_000, maxTurnsPerConversation: 2, now: () => clock2 });
  cache2.commitSeed({ owner: "o", partition: "p", accountId: "a", nextPrefixHash: "h1", contBytes, convId: "c_turns", enabledEpoch: cache2.epoch });
  const l1 = cache2.acquireLease({ owner: "o", partition: "p", prefixHash: "h1", availableAccountIds: new Set(["a"]) });
  assert.equal(l1.commit({ nextPrefixHash: "h2", nextContBytes: contBytes, nextConvId: "c_turns" }), false);
  assert.equal(cache2.snapshot({ enabled: true }).retirements.maxTurns, 1);

  cache2.commitSeed({ owner: "o", partition: "p", accountId: "a", nextPrefixHash: "h3", contBytes, convId: "c_age", enabledEpoch: cache2.epoch });
  clock2 += 50_000;
  const l2 = cache2.acquireLease({ owner: "o", partition: "p", prefixHash: "h3", availableAccountIds: new Set(["a"]) });
  clock2 += 50_000; // total age 100s > maxAge 90s
  assert.equal(l2.commit({ nextPrefixHash: "h4", nextContBytes: contBytes, nextConvId: "c_age" }), false);
  assert.equal(cache2.snapshot({ enabled: true }).retirements.maxAge, 1);

  // Lazy purge when BOTH idle (60m) and maxAge (180m) have elapsed by 240m records the earlier cause (idle)
  let clock3 = 0;
  const cache3 = new ContinuationCache({ idleTtlMs: 60 * 60_000, maxAgeMs: 180 * 60_000, now: () => clock3 });
  cache3.commitSeed({ owner: "o", partition: "p", accountId: "a", nextPrefixHash: "h5", contBytes, convId: "c_lazy", enabledEpoch: cache3.epoch });
  clock3 += 240 * 60_000;
  const snap3 = cache3.snapshot({ enabled: true });
  assert.equal(snap3.retirements.idle, 1);
  assert.equal(snap3.retirements.maxAge, 0);
});
