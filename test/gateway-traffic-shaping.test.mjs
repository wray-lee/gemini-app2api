import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fixture, textFrame } from "./gateway-fixture.mjs";
import { StateStore, parseQueueWaitMsEnv, parseQueueMaxPendingEnv, parseDowngradeBackoffRetriesEnv } from "../src/gateway/state.mjs";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";

const neonBody = (content = "Synthetic traffic shaping prompt") => ({
  model: "gemini-neon",
  messages: [{ role: "user", content }],
});

const sendChat = (f, value = neonBody(), headers = {}) =>
  f.api("/v1/chat/completions", { method: "POST", body: value, headers });

const downgradeFrame = (reason, text = "Do not release downgraded content") =>
  m(1003, m(1, Buffer.concat([
    m(1, m(2, m(1, Buffer.from(text)))),
    v(9, 1),
    v(11, 1),
    ...(reason === undefined ? [] : [v(31, reason)]),
    v(41, 6),
    v(42, 1),
  ])));

function gateControl() {
  let release;
  const promise = new Promise((r) => { release = r; });
  return { promise, release };
}

test("queueing ON: single account with maxConcurrent=8 smoothly queues 5 concurrent requests with max 2 in-flight and ready=200", async (t) => {
  const f = await fixture({
    accountCount: 1,
    queueWaitMs: 5000,
    queueMaxPending: 8,
  });
  t.after(f.close);

  let inFlight = 0;
  let peakInFlight = 0;
  let started = 0;
  const gates = [];
  let readyWhileBusy = null;

  f.app.provider.openTurn = () => {
    const idx = started++;
    const gate = gateControl();
    gates.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            await gate.promise;
            yield { type: "frame", bytes: textFrame(`Reply ${idx}`, 3, 2) };
          } finally {
            inFlight--;
          }
        },
      },
      cancel() { gate.release(); },
    };
  };

  // Fire 5 concurrent requests simultaneously on a 1-account gateway (per-account cap = 2).
  const reqs = Array.from({ length: 5 }, (_, i) => sendChat(f, neonBody(`Burst #${i}`)));

  // Wait until 2 are actively running and 3 are queued.
  const deadline = Date.now() + 2000;
  while ((started < 2 || f.app.overview().metrics.queued < 3) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(started, 2);
  assert.equal(peakInFlight, 2);
  assert.equal(f.app.overview().metrics.queued, 3);

  // /ready remains 200 while queueing is enabled and queue still has room.
  const readyRes = await f.request("/ready");
  readyWhileBusy = readyRes.status;
  assert.equal(readyWhileBusy, 200);

  // Release requests sequentially as they arrive.
  for (let i = 0; i < 5; i++) {
    while (gates.length <= i) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 15));
    gates[i].release();
  }

  const responses = await Promise.all(reqs);
  for (const res of responses) {
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.match(data.choices[0].message.content, /^Reply \d$/);
  }
  assert.equal(peakInFlight, 2);
  assert.equal(f.app.overview().metrics.queued, 0);
  assert.equal(f.app.overview().trafficShaping.queuedBytes, 0);
  assert.ok(f.app.overview().trafficShaping.totalQueued >= 3);
  const waitedHeaders = responses.map((r) => Number(r.headers.get("x-gemini-queue-wait-ms") || 0));
  assert.ok(waitedHeaders.filter((ms) => ms > 0).length >= 3);
});

test("queueing ON: structural ineligibility fails immediately with 503 without waiting", async (t) => {
  const f = await fixture({
    accountCount: 1,
    queueWaitMs: 5000,
    queueMaxPending: 8,
  });
  t.after(f.close);

  // Mark the sole account as confirmed Plus tier -> ineligible for gemini-carbon.
  f.store.data.accounts[0].subscription = {
    source: "official",
    provider: "google-robin",
    rpc: "GetUserStatus",
    status: "ok",
    nativeTier: 4,
  };
  f.store.save();

  const t0 = Date.now();
  const res = await sendChat(f, {
    model: "gemini-carbon",
    messages: [{ role: "user", content: "Carbon test on Plus" }],
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "NO_AVAILABLE_ACCOUNTS");
  assert.ok(elapsed < 1000, `Expected immediate 503 without queueing, took ${elapsed}ms`);
});

test("queueing ON: cross-model non-HoL wakeup lets idle helium account bypass blocked carbon waiter", async (t) => {
  const f = await fixture({
    accountCount: 2,
    queueWaitMs: 5000,
    queueMaxPending: 8,
  });
  t.after(f.close);

  // acc-0: Ultra (Carbon + Neon + Helium); acc-1: Plus (Helium / Flash Lite only).
  f.store.data.accounts[0].subscription = {
    source: "official",
    provider: "google-robin",
    rpc: "GetUserStatus",
    status: "ok",
    nativeTier: 3,
  };
  f.store.data.accounts[1].subscription = {
    source: "official",
    provider: "google-robin",
    rpc: "GetUserStatus",
    status: "ok",
    nativeTier: 4,
  };
  f.store.save();

  const carbonGates = [];
  f.app.provider.openTurn = (_token, options) => {
    if (options.modeCategory === 8) {
      const gate = gateControl();
      carbonGates.push(gate);
      return {
        events: {
          async *[Symbol.asyncIterator]() {
            await gate.promise;
            yield { type: "frame", bytes: textFrame("Carbon ok", 8, 2) };
          },
        },
        cancel() { gate.release(); },
      };
    }
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: textFrame("Hydrogen fast", 1, 2) };
        },
      },
      cancel() {},
    };
  };

  // Fill acc-0 (2 running Carbon + 1 queued Carbon waiter).
  const c1 = sendChat(f, { model: "gemini-carbon", messages: [{ role: "user", content: "c1" }] });
  const c2 = sendChat(f, { model: "gemini-carbon", messages: [{ role: "user", content: "c2" }] });
  const c3 = sendChat(f, { model: "gemini-carbon", messages: [{ role: "user", content: "c3" }] });

  const waitUntil = Date.now() + 2000;
  while ((carbonGates.length < 2 || f.app.overview().metrics.queued < 1) && Date.now() < waitUntil) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(carbonGates.length, 2);
  assert.equal(f.app.overview().metrics.queued, 1);

  // Now send a gemini-helium request: must run IMMEDIATELY on idle acc-1 without waiting for Carbon!
  const t0 = Date.now();
  const hydrogenRes = await sendChat(f, { model: "gemini-helium", messages: [{ role: "user", content: "hydrogen bypass" }] });
  const hydrogenElapsed = Date.now() - t0;
  assert.equal(hydrogenRes.status, 200);
  assert.equal((await hydrogenRes.json()).choices[0].message.content, "Hydrogen fast");
  assert.ok(hydrogenElapsed < 1000, `Hydrogen should not be HoL-blocked by Carbon waiter, took ${hydrogenElapsed}ms`);

  // Release Carbon turns cleanly.
  carbonGates[0].release();
  carbonGates[1].release();
  while (carbonGates.length < 3) await new Promise((r) => setTimeout(r, 10));
  carbonGates[2].release();
  const [r1, r2, r3] = await Promise.all([c1, c2, c3]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
});

test("queueing ON: enforces maxPending, maxQueuedRawBytes, timeout, client disconnect cleanup, and shutdown 503", async (t) => {
  const f = await fixture({
    accountCount: 1,
    queueWaitMs: 300,
    queueMaxPending: 2,
    maxQueuedRawBytes: 4096,
  });
  t.after(f.close);

  const gates = [];
  let providerStarts = 0;
  f.app.provider.openTurn = () => {
    providerStarts++;
    const gate = gateControl();
    gates.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield { type: "frame", bytes: textFrame("Done", 3, 2) };
        },
      },
      cancel() { gate.release(); },
    };
  };

  // Fill both slots on acc-0.
  const a1 = sendChat(f, neonBody("a1"));
  const a2 = sendChat(f, neonBody("a2"));
  while (gates.length < 2) await new Promise((r) => setTimeout(r, 10));

  // Oversized queued body (> 4096 bytes) fails fast with 429 GATEWAY_BUSY.
  const bigRes = await sendChat(f, neonBody("X".repeat(5000)));
  assert.equal(bigRes.status, 429);
  assert.equal((await bigRes.json()).error.code, "GATEWAY_BUSY");
  assert.equal(bigRes.headers.get("retry-after"), null);

  // Client disconnect while queued removes waiter immediately and never invokes provider.
  const ac = new AbortController();
  const cancelledReq = fetch(`${f.base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${f.key.key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(neonBody("will cancel while queued")),
    signal: ac.signal,
  }).catch((err) => err);
  while (f.app.overview().metrics.queued < 1) await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  await cancelledReq;
  const drainDeadline = Date.now() + 1000;
  while (f.app.overview().metrics.queued > 0 && Date.now() < drainDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(f.app.overview().metrics.queued, 0);
  assert.equal(f.app.overview().trafficShaping.queuedBytes, 0);

  // Enqueue 2 waiters (hitting maxPending=2), 3rd fails fast with 429, first 2 time out cleanly.
  const q1 = sendChat(f, neonBody("q1"));
  const q2 = sendChat(f, neonBody("q2"));
  while (f.app.overview().metrics.queued < 2) await new Promise((r) => setTimeout(r, 10));
  const q3 = await sendChat(f, neonBody("q3-overflow"));
  assert.equal(q3.status, 429);
  assert.equal((await q3.json()).error.code, "GATEWAY_BUSY");

  const [rQ1, rQ2] = await Promise.all([q1, q2]);
  assert.equal(rQ1.status, 429);
  assert.equal(rQ2.status, 429);
  assert.equal((await rQ1.json()).error.code, "GATEWAY_BUSY");
  assert.equal(f.app.overview().metrics.queued, 0);
  assert.equal(f.app.overview().trafficShaping.queuedBytes, 0);

  // Verify admin account test stays try-only 409 ACCOUNT_BUSY even with queueing ON.
  const testRes = await f.admin("accounts/acc-0/test", {
    method: "POST",
    body: { model: "gemini-neon" },
  });
  assert.equal(testRes.status, 409);
  assert.equal((await testRes.json()).error.code, "ACCOUNT_BUSY");

  // Release active turns; providerStarts must still be exactly 2 (cancelled/timed-out waiters never ran!).
  gates[0].release();
  gates[1].release();
  const [rA1, rA2] = await Promise.all([a1, a2]);
  assert.equal(rA1.status, 200);
  assert.equal(rA2.status, 200);
  assert.equal(providerStarts, 2);
});

test("queueing ON: gateway.close() immediately rejects queued waiters with 503 SERVER_SHUTDOWN and Retry-After: 2", async (t) => {
  const f = await fixture({
    accountCount: 1,
    queueWaitMs: 10000,
    queueMaxPending: 4,
  });

  const gates = [];
  f.app.provider.openTurn = () => {
    const gate = gateControl();
    gates.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield { type: "frame", bytes: textFrame("Done", 3, 2) };
        },
      },
      cancel() { gate.release(); },
    };
  };

  const a1 = sendChat(f, neonBody("a1"));
  const a2 = sendChat(f, neonBody("a2"));
  while (gates.length < 2) await new Promise((r) => setTimeout(r, 10));
  const q1 = sendChat(f, neonBody("queued-at-shutdown"));
  while (f.app.overview().metrics.queued < 1) await new Promise((r) => setTimeout(r, 10));

  const closePromise = f.close();
  const q1Res = await q1;
  assert.equal(q1Res.status, 503);
  assert.equal(q1Res.headers.get("retry-after"), "2");
  assert.equal((await q1Res.json()).error.code, "SERVER_SHUTDOWN");
  await Promise.allSettled([a1, a2]);
  await closePromise;
});

test("queueing ON: disabling last eligible account wakes queued waiter immediately with 503", async (t) => {
  const f = await fixture({
    accountCount: 1,
    queueWaitMs: 10000,
    queueMaxPending: 4,
  });
  t.after(f.close);

  const gates = [];
  f.app.provider.openTurn = () => {
    const gate = gateControl();
    gates.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield { type: "frame", bytes: textFrame("Done", 3, 2) };
        },
      },
      cancel() { gate.release(); },
    };
  };

  const a1 = sendChat(f, neonBody("a1"));
  const a2 = sendChat(f, neonBody("a2"));
  while (gates.length < 2) await new Promise((r) => setTimeout(r, 10));
  const q1 = sendChat(f, neonBody("waiter-before-disable"));
  while (f.app.overview().metrics.queued < 1) await new Promise((r) => setTimeout(r, 10));

  const patchRes = await f.admin("accounts/acc-0", {
    method: "PATCH",
    body: { enabled: false },
  });
  assert.equal(patchRes.status, 200);

  const q1Res = await q1;
  assert.equal(q1Res.status, 503);
  assert.equal((await q1Res.json()).error.code, "NO_AVAILABLE_ACCOUNTS");

  gates[0].release();
  gates[1].release();
  await Promise.all([a1, a2]);
});

test("reason-8 downgrade backoff ON: recovers on single account, paces queued requests without slot stealing, and never retries exhausted reasons 2/3/6", async (t) => {
  const f = await fixture({
    accountCount: 1,
    queueWaitMs: 5000,
    queueMaxPending: 8,
    downgradeBackoffRetries: 2,
    downgradeBackoffScheduleMs: [120, 180],
    downgradeBackoffJitter: 0,
  });
  t.after(f.close);

  // 1) Reason 8 twice -> succeeds on 3rd attempt cleanly.
  let attempts = 0;
  f.app.provider.openTurn = () => {
    const n = ++attempts;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (n <= 2) {
            yield { type: "frame", bytes: downgradeFrame(8) };
            return;
          }
          yield { type: "frame", bytes: textFrame("Recovered after backoff", 3, 2) };
        },
      },
      cancel() {},
    };
  };
  const t0 = Date.now();
  const okRes = await sendChat(f, neonBody("reason-8 recovery"));
  const elapsed = Date.now() - t0;
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-gemini-provider-attempts"), "3");
  assert.equal((await okRes.json()).choices[0].message.content, "Recovered after backoff");
  assert.ok(elapsed >= 250, `Expected ~300ms total backoff across 2 retries, got ${elapsed}ms`);

  // 2) Persistent reason 8 exhausts cleanly after 3 attempts and preserves real 429 (never 503, no Retry-After).
  attempts = 0;
  f.app.provider.openTurn = () => {
    attempts++;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: downgradeFrame(8) };
        },
      },
      cancel() {},
    };
  };
  const failRes = await sendChat(f, neonBody("persistent reason 8"));
  assert.equal(failRes.status, 429);
  assert.equal(failRes.headers.get("retry-after"), null);
  assert.equal(failRes.headers.get("x-gemini-provider-attempts"), "3");
  assert.equal((await failRes.json()).error.code, "NATIVE_QUOTA_INSUFFICIENT");
  assert.equal(attempts, 3);

  // 3) Exhausted reasons 2, 3, 6 NEVER trigger same-account backoff (1 attempt only).
  for (const reason of [2, 3, 6]) {
    attempts = 0;
    f.app.provider.openTurn = () => {
      attempts++;
      return {
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: "frame", bytes: downgradeFrame(reason) };
          },
        },
        cancel() {},
      };
    };
    const res = await sendChat(f, neonBody(`exhausted-${reason}`));
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, "NATIVE_QUOTA_EXHAUSTED");
    assert.equal(attempts, 1, `Reason ${reason} must not trigger same-account backoff`);
  }

  // 4) Pacing prevents thundering herd on same (account, model) while allowing helium through immediately!
  const r1Gate = gateControl();
  const slot2Gate = gateControl();
  let neonCallTimestamps = [];
  let downgradeTriggeredAt = 0;
  let hydrogenRanDuringPacing = false;
  let neonTurnCount = 0;
  f.app.provider.openTurn = (_token, options) => {
    if (options.modeCategory === 1) {
      hydrogenRanDuringPacing = true;
      return {
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: "frame", bytes: textFrame("Hydrogen ok", 1, 2) };
          },
        },
        cancel() {},
      };
    }
    const seq = ++neonTurnCount;
    neonCallTimestamps.push({ seq, now: Date.now() });
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (seq === 1) {
            // Wait until both r1 and r2 are in-flight before triggering reason 8.
            await r1Gate.promise;
            downgradeTriggeredAt = Date.now();
            yield { type: "frame", bytes: downgradeFrame(8) };
            return;
          }
          if (seq === 2) {
            await slot2Gate.promise;
            yield { type: "frame", bytes: textFrame("Req2 ok", 3, 2) };
            return;
          }
          yield { type: "frame", bytes: textFrame(`Neon ok #${seq}`, 3, 2) };
        },
      },
      cancel() { r1Gate.release(); slot2Gate.release(); },
    };
  };

  const r1 = sendChat(f, neonBody("r1-downgraded"));
  const r2 = sendChat(f, neonBody("r2-active"));
  while (neonTurnCount < 2) await new Promise((r) => setTimeout(r, 5));
  // Both slots are now in-flight on acc-0. Enqueue r3 (neon), then trigger r1's reason-8 downgrade.
  const r3 = sendChat(f, neonBody("r3-queued-during-pacing"));
  while (f.app.overview().metrics.queued < 1) await new Promise((r) => setTimeout(r, 5));
  r1Gate.release();
  while (!downgradeTriggeredAt) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 15));
  // Release r2 while r1 is sleeping inside its 120ms neon pacing window:
  // acc-0 drops to inFlight=1 (held by r1), but neon pacing MUST keep r3 waiting!
  slot2Gate.release();
  await r2;
  // Meanwhile a helium request on the same acc-0 MUST NOT be blocked by neon's pacing!
  const hydroRes = await sendChat(f, {
    model: "gemini-helium",
    messages: [{ role: "user", content: "hydrogen bypass" }],
  });
  assert.equal(hydroRes.status, 200);
  assert.equal(hydrogenRanDuringPacing, true);

  const [res1, res3] = await Promise.all([r1, r3]);
  assert.equal(res1.status, 200);
  assert.equal(res3.status, 200);
  // Call 3 (r1 retry or r3) MUST NOT have started before the 120ms pacing window elapsed.
  assert.equal(neonCallTimestamps.length, 4);
  const gapMs = neonCallTimestamps[2].now - downgradeTriggeredAt;
  assert.ok(gapMs >= 95, `Expected pacing gap >= 95ms before next neon attempt, got ${gapMs}ms`);
});

test("reason-8 downgrade backoff: multi-account fails over in 0ms, deadline guard surfaces 429, live validation disables backoff", async (t) => {
  // 1) Multi-account: immediately tries acc-1 with 0ms delay (never sleeps 5000ms).
  const fMulti = await fixture({
    accountCount: 2,
    downgradeBackoffRetries: 2,
    downgradeBackoffScheduleMs: [5000, 9000],
    downgradeBackoffJitter: 0,
  });
  t.after(fMulti.close);

  let calls = 0;
  fMulti.app.provider.openTurn = () => {
    calls++;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (calls === 1) {
            yield { type: "frame", bytes: downgradeFrame(8) };
            return;
          }
          yield { type: "frame", bytes: textFrame("Alternative ok", 3, 2) };
        },
      },
      cancel() {},
    };
  };
  const t0 = Date.now();
  const multiRes = await sendChat(fMulti, neonBody("multi failover"));
  const elapsed = Date.now() - t0;
  assert.equal(multiRes.status, 200);
  assert.equal(calls, 2);
  assert.ok(elapsed < 1000, `Multi-account failover must not sleep, took ${elapsed}ms`);

  // 2) Insufficient remaining deadline headroom -> surfaces 429 immediately instead of sleeping into 422 timeout.
  const fShort = await fixture({
    accountCount: 1,
    downgradeBackoffRetries: 2,
    downgradeBackoffScheduleMs: [4000, 9000],
    downgradeBackoffJitter: 0,
  });
  t.after(fShort.close);
  fShort.store.updateSettings({ timeoutMs: 2000 });
  let shortAttempts = 0;
  fShort.app.provider.openTurn = () => {
    shortAttempts++;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: downgradeFrame(8) };
        },
      },
      cancel() {},
    };
  };
  const shortRes = await sendChat(fShort, neonBody("tight deadline"));
  assert.equal(shortRes.status, 429);
  assert.equal((await shortRes.json()).error.code, "NATIVE_QUOTA_INSUFFICIENT");
  assert.equal(shortAttempts, 1);

  // 3) Live validation mode (allowFailover: false) disables downgrade backoff strictly.
  const fLive = await fixture({
    accountCount: 1,
    allowFailover: false,
    downgradeBackoffRetries: 2,
    downgradeBackoffScheduleMs: [50, 100],
    downgradeBackoffJitter: 0,
  });
  t.after(fLive.close);
  let liveAttempts = 0;
  fLive.app.provider.openTurn = () => {
    liveAttempts++;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "frame", bytes: downgradeFrame(8) };
        },
      },
      cancel() {},
    };
  };
  const liveRes = await sendChat(fLive, neonBody("live validation"));
  assert.equal(liveRes.status, 429);
  assert.equal(liveAttempts, 1);
});

test("queueing ON: MCP ask_gemini queues cleanly and RequestResumption followers bypass queue", async (t) => {
  const f = await fixture({
    accountCount: 1,
    allowAutomaticRecovery: true,
    queueWaitMs: 5000,
    queueMaxPending: 1,
  });
  t.after(f.close);

  const gates = [];
  f.app.provider.openTurn = () => {
    const gate = gateControl();
    gates.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield { type: "frame", bytes: textFrame("Queued MCP & follower ok", 3, 2) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() { gate.release(); },
    };
  };

  // Fill both slots on acc-0 (1 resumable leader + 1 normal chat) and 1 queued MCP ask_gemini (filling maxPending=1).
  const resumableBody = neonBody("resumable-leader");
  const r1 = sendChat(f, resumableBody, { "X-Session-ID": "sess-resumable" });
  const r2 = sendChat(f, neonBody("slot-2"));
  while (gates.length < 2) await new Promise((r) => setTimeout(r, 5));

  const mcpReq = f.api("/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "ask_gemini", arguments: { prompt: "mcp queued prompt", model: "gemini-neon" } },
    },
  });
  while (f.app.overview().metrics.queued < 1) await new Promise((r) => setTimeout(r, 5));

  // Queue is now FULL (1/1). A RequestResumption follower for r1 MUST STILL bypass the queue!
  const follower = sendChat(f, resumableBody, { "X-Session-ID": "sess-resumable" });
  await new Promise((r) => setTimeout(r, 40));

  // Release both active turns -> follower shares r1's output, MCP dequeues and completes cleanly.
  gates[0].release();
  gates[1].release();
  while (gates.length < 3) await new Promise((r) => setTimeout(r, 5));
  gates[2].release();

  const [res1, res2, resFollower, resMcp] = await Promise.all([r1, r2, follower, mcpReq]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.equal(resFollower.status, 200);
  assert.equal(resFollower.headers.get("x-gemini-request-resumed"), "true");
  assert.equal(resMcp.status, 200);
  const mcpJson = await resMcp.json();
  assert.equal(mcpJson.result.isError, undefined);
  assert.match(mcpJson.result.content[0].text, /Queued MCP & follower ok/);
  assert.equal(gates.length, 3);
});

test("gateway-server rejects invalid traffic-shaping env vars at startup", () => {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "gateway-ts-env-")),
  );
  fs.chmodSync(dir, 0o700);
  try {
    const cases = [
      [{ GATEWAY_QUEUE_WAIT_MS: "50" }, "INVALID_QUEUE_WAIT_MS"],
      [{ GATEWAY_QUEUE_WAIT_MS: "90001" }, "INVALID_QUEUE_WAIT_MS"],
      [{ GATEWAY_QUEUE_WAIT_MS: "abc" }, "INVALID_QUEUE_WAIT_MS"],
      [{ GATEWAY_QUEUE_MAX_PENDING: "0" }, "INVALID_QUEUE_MAX_PENDING"],
      [{ GATEWAY_QUEUE_MAX_PENDING: "33" }, "INVALID_QUEUE_MAX_PENDING"],
      [{ GATEWAY_DOWNGRADE_BACKOFF_RETRIES: "3" }, "INVALID_DOWNGRADE_BACKOFF_RETRIES"],
      [{ GATEWAY_DOWNGRADE_BACKOFF_RETRIES: "-1" }, "INVALID_DOWNGRADE_BACKOFF_RETRIES"],
    ];
    for (const [envOverrides, expectedCode] of cases) {
      const child = spawnSync(process.execPath, [path.resolve("src/gateway-server.mjs")], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          GATEWAY_DATA_DIR: dir,
          GATEWAY_HOST: "127.0.0.1",
          PORT: "0",
          ...envOverrides,
        },
        encoding: "utf8",
        timeout: 5000,
      });
      assert.notEqual(child.status, 0, `Expected startup failure for ${JSON.stringify(envOverrides)}`);
      assert.match(child.stderr, new RegExp(expectedCode));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("P1 regressions: identical queued resumable waiter attaches immediately when leader starts, boundary recovery avoids failed account under queueing, and queued /mcp gets 503 on shutdown", async (t) => {
  // 1) Two identical resumable requests both queue while full; as soon as #1 starts,
  // #2 attaches as a follower immediately without needing a second slot!
  const f1 = await fixture({
    accountCount: 1,
    allowAutomaticRecovery: true,
    queueWaitMs: 5000,
    queueMaxPending: 4,
  });
  t.after(f1.close);

  const gates1 = [];
  f1.app.provider.openTurn = () => {
    const gate = gateControl();
    gates1.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield { type: "frame", bytes: textFrame("Shared queued leader", 3, 2) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() { gate.release(); },
    };
  };

  // Occupy both slots on acc-0.
  const b1 = sendChat(f1, neonBody("busy-1"));
  const b2 = sendChat(f1, neonBody("busy-2"));
  while (gates1.length < 2) await new Promise((r) => setTimeout(r, 5));

  // Queue TWO identical resumable requests while acc-0 is full.
  const twinBody = neonBody("twin-resumable");
  const t1 = sendChat(f1, twinBody, { "X-Session-ID": "sess-twin" });
  const t2 = sendChat(f1, twinBody, { "X-Session-ID": "sess-twin" });
  while (f1.app.overview().metrics.queued < 2) await new Promise((r) => setTimeout(r, 5));

  // Release ONLY ONE busy slot (b1); b2 stays occupied!
  // t1 enters execution -> t2 MUST wake immediately as a follower (queued drops 2 -> 0) while b2 is still running!
  gates1[0].release();
  await b1;
  const deadline = Date.now() + 2000;
  while ((gates1.length < 3 || f1.app.overview().metrics.queued > 0) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(gates1.length, 3);
  assert.equal(f1.app.overview().metrics.queued, 0);

  // Release t1 (gates1[2]) while b2 (gates1[1]) is still held -> BOTH t1 and t2 finish with 200!
  gates1[2].release();
  const [rt1, rt2] = await Promise.all([t1, t2]);
  assert.equal(rt1.status, 200);
  assert.equal(rt2.status, 200);
  assert.equal(rt2.headers.get("x-gemini-request-resumed"), "true");
  assert.equal(gates1.length, 3);
  gates1[1].release();
  await b2;

  // 2) Cross-request boundary recovery with queueing ON avoids previously failed account.
  const f2 = await fixture({
    accountCount: 2,
    allowFailover: false,
    queueWaitMs: 5000,
    queueMaxPending: 4,
  });
  t.after(f2.close);

  const usedAccounts = [];
  let failFirst = true;
  f2.app.provider.openTurn = (token) => {
    const acc = f2.store.data.accounts.find((a) => token.includes(a.id) || true);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (failFirst) {
            failFirst = false;
            yield { type: "frame", bytes: downgradeFrame(8) };
            return;
          }
          yield { type: "frame", bytes: textFrame("Recovered on alt", 3, 2) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  const firstTurn = await sendChat(f2, neonBody("fail-turn-1"), { "X-Session-ID": "sess-boundary" });
  assert.equal(firstTurn.status, 429);
  const firstAcc = f2.app.overview().requests[0].accountId;
  usedAccounts.push(firstAcc);

  const secondTurn = await sendChat(f2, neonBody("retry-turn-2"), { "X-Session-ID": "sess-boundary" });
  assert.equal(secondTurn.status, 200);
  const secondAcc = f2.app.overview().requests[0].accountId;
  usedAccounts.push(secondAcc);
  assert.notEqual(secondAcc, firstAcc, `Expected boundary recovery to switch away from ${firstAcc}`);

  // 3) Queued /mcp ask_gemini receives HTTP 503 SERVER_SHUTDOWN + Retry-After: 2 on shutdown.
  const f3 = await fixture({
    accountCount: 1,
    queueWaitMs: 10000,
    queueMaxPending: 4,
  });
  const gates3 = [];
  f3.app.provider.openTurn = () => {
    const gate = gateControl();
    gates3.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield { type: "frame", bytes: textFrame("Done", 3, 2) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() { gate.release(); },
    };
  };
  const m1 = sendChat(f3, neonBody("m1"));
  const m2 = sendChat(f3, neonBody("m2"));
  while (gates3.length < 2) await new Promise((r) => setTimeout(r, 5));
  const queuedMcp = f3.api("/mcp", {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "ask_gemini", arguments: { prompt: "mcp shutdown test", model: "gemini-neon" } },
    },
  });
  while (f3.app.overview().metrics.queued < 1) await new Promise((r) => setTimeout(r, 5));

  const close3 = f3.close();
  const mcpRes = await queuedMcp;
  assert.equal(mcpRes.status, 503);
  assert.equal(mcpRes.headers.get("retry-after"), "2");
  assert.equal((await mcpRes.json()).error.code, "SERVER_SHUTDOWN");
  await Promise.allSettled([m1, m2]);
  await close3;
});

test("Admin API PATCH /admin/api/settings toggles queueing and downgrade backoff live without restart, rejects invalid bounds, and respects env defaults", async (t) => {
  // 1) Env default precedence in StateStore (fresh state omits overrides until explicitly saved).
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "g2a-ts-state-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(parseQueueWaitMsEnv("15000"), 15000);
  assert.equal(parseQueueMaxPendingEnv("20"), 20);
  assert.equal(parseDowngradeBackoffRetriesEnv("2"), 2);
  assert.throws(() => parseQueueWaitMsEnv("50"), { code: "INVALID_QUEUE_WAIT_MS" });
  assert.throws(() => parseQueueMaxPendingEnv("33"), { code: "INVALID_QUEUE_MAX_PENDING" });
  assert.throws(() => parseDowngradeBackoffRetriesEnv("3"), { code: "INVALID_DOWNGRADE_BACKOFF_RETRIES" });

  const sEnv = new StateStore({
    directory: dir,
    queueWaitMsDefault: 12000,
    queueMaxPendingDefault: 12,
    downgradeBackoffRetriesDefault: 1,
  });
  assert.equal(sEnv.settings().queueWaitMs, 12000);
  assert.equal(sEnv.settings().queueMaxPending, 12);
  assert.equal(sEnv.settings().downgradeBackoffRetries, 1);
  assert.equal(Object.hasOwn(sEnv.data.settings, "queueWaitMs"), false);
  // Explicit save overrides env default.
  sEnv.updateSettings({ queueWaitMs: 0, queueMaxPending: 8, downgradeBackoffRetries: 2 });
  assert.equal(sEnv.settings().queueWaitMs, 0);
  assert.equal(sEnv.settings().queueMaxPending, 8);
  assert.equal(sEnv.settings().downgradeBackoffRetries, 2);

  // 2) Live Admin PATCH toggles queueing OFF -> ON -> OFF (draining queued waiters cleanly on disable)
  //    and toggles downgradeBackoffRetries 0 -> 1 live without restarting the gateway.
  const f = await fixture({
    accountCount: 1,
    downgradeBackoffScheduleMs: [40, 80],
    downgradeBackoffJitter: 0,
  });
  t.after(f.close);

  // Initially OFF by default.
  const initialGet = await f.admin("settings");
  assert.equal(initialGet.status, 200);
  const initialSettings = await initialGet.json();
  assert.equal(initialSettings.queueWaitMs, 0);
  assert.equal(initialSettings.queueMaxPending, 16);
  assert.equal(initialSettings.downgradeBackoffRetries, 0);

  // Reject out-of-range Admin PATCH values cleanly.
  for (const bad of [{ queueWaitMs: 50 }, { queueWaitMs: 90001 }, { queueMaxPending: 0 }, { queueMaxPending: 33 }, { downgradeBackoffRetries: 3 }]) {
    const res = await f.admin("settings", { method: "PATCH", body: bad });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, "INVALID_SETTINGS");
  }

  // Enable queueing + backoff live via Admin UI PATCH.
  const enableRes = await f.admin("settings", {
    method: "PATCH",
    body: { queueWaitMs: 10000, queueMaxPending: 4, downgradeBackoffRetries: 1 },
  });
  assert.equal(enableRes.status, 200);
  const enabledBody = await enableRes.json();
  assert.equal(enabledBody.queueWaitMs, 10000);
  assert.equal(enabledBody.queueMaxPending, 4);
  assert.equal(enabledBody.downgradeBackoffRetries, 1);
  assert.equal(f.app.overview().trafficShaping.queueEnabled, true);
  assert.equal(f.app.overview().trafficShaping.downgradeBackoffRetries, 1);

  // Prove downgradeBackoffRetries=1 took effect live (1st attempt reason-8 -> retries same account -> 200).
  let backoffCalls = 0;
  f.app.provider.openTurn = () => {
    backoffCalls++;
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          if (backoffCalls === 1) {
            yield { type: "frame", bytes: downgradeFrame(8) };
            return;
          }
          yield { type: "frame", bytes: textFrame("Live backoff ok", 3, 2) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  const backoffRes = await sendChat(f, neonBody("live backoff test"));
  assert.equal(backoffRes.status, 200);
  assert.equal(backoffCalls, 2);

  // Prove queueing took effect live, and disabling queueWaitMs=0 mid-queue cleanly rejects waiting requests with 429 GATEWAY_BUSY.
  const gates = [];
  f.app.provider.openTurn = () => {
    const gate = gateControl();
    gates.push(gate);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          await gate.promise;
          yield { type: "frame", bytes: textFrame("Slot done", 3, 2) };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() { gate.release(); },
    };
  };
  const r1 = sendChat(f, neonBody("slot-1"));
  const r2 = sendChat(f, neonBody("slot-2"));
  while (gates.length < 2) await new Promise((r) => setTimeout(r, 5));
  const r3Queued = sendChat(f, neonBody("queued-then-disabled"));
  while (f.app.overview().metrics.queued < 1) await new Promise((r) => setTimeout(r, 5));

  // Admin disables queueing live -> queued r3 must be rejected immediately with 429 GATEWAY_BUSY (not stranded).
  const disableRes = await f.admin("settings", {
    method: "PATCH",
    body: { queueWaitMs: 0 },
  });
  assert.equal(disableRes.status, 200);
  const r3Res = await r3Queued;
  assert.equal(r3Res.status, 429);
  assert.equal((await r3Res.json()).error.code, "GATEWAY_BUSY");
  assert.equal(f.app.overview().metrics.queued, 0);

  for (const g of gates) g.release();
  const [res1, res2] = await Promise.all([r1, r2]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
});
