import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { fixture, textFrame, tools, toolBlock } from "./gateway-fixture.mjs";
import { createRequestTimings, MAX_TIMING_ATTEMPTS } from "../src/gateway/request-timings.mjs";
import { createResponseDelivery } from "../src/gateway/response-delivery.mjs";
import { safeNativeEvidence } from "../src/gateway/native-evidence.mjs";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";
import { mockOpenTurn } from "./helpers/gateway-core-helpers.mjs";

const chat = { model: "gemini-argon", messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_PROMPT" }] };

test('Update checks use fixed public endpoints, stable releases, bounded responses and a single-flight cache', async () => {
  const { createUpdateChecker, installedVersion } = await import('../src/gateway/update-check.mjs');
  for (const product of ['gateway','mcp','pi','cli','opencode','openclaw']) assert.match(installedVersion(product), /^\d+\.\d+\.\d+$/);
  assert.throws(() => createUpdateChecker('constructor'), TypeError);
  let calls = 0, now = 0;
  const check = createUpdateChecker('gateway', { current: '1.9.9', now: () => now, request: async (url, init) => {
    assert.equal(url,'https://api.github.com/repos/ShawTim/gemini-app2api/releases/latest');
    assert.equal(init.redirect, 'error'); assert.equal(init.credentials,'omit');
    assert.deepEqual(Object.keys(init.headers).sort(), ['accept','user-agent']);
    calls++;
    return Response.json({ tag_name:'v1.10.0', draft:false, prerelease:false, body:'UNTRUSTED', html_url:'http://example.invalid' });
  }});
  const [a,b] = await Promise.all([check(),check()]);
  assert.deepEqual(a, {current:'1.9.9',latest:'1.10.0',available:true,checkedAt:0});
  assert.deepEqual(a,b); assert.equal(calls,1);
  now=60000; await check(); assert.equal(calls,1);
  await check({manual:true}); assert.equal(calls,2);
  now+=86400000; await check(); assert.equal(calls,3);
  for (const sample of [{tag_name:'v2.0.0',prerelease:true,draft:false}, {tag_name:'v2.1.0; data',prerelease:false,draft:false}, {tag_name:'v2.0.0',prerelease:false,draft:true}]) {
    assert.equal((await createUpdateChecker('gateway',{request:async()=>Response.json(sample)})()).available, null);
  }
  const npm = async request => createUpdateChecker('mcp',{current:'1.0.1',request})();
  const result=await npm(async url=>{assert.equal(url,'https://registry.npmjs.org/mcp-gemini-app/latest'); return Response.json({name:'mcp-gemini-app',version:'1.0.0'});});
  assert.equal(result.available,false);
  for (const request of [async()=>Response.json({name:'wrong',version:'99.0.0'}), async()=>new Response('x'.repeat(262145)),async()=>{throw Error('offline');}]) {
    assert.equal((await npm(request)).available,null);
  }
});

test('Update checks require authenticated same-origin admin action and reject remote input', async t => {
  let calls = 0;
  const f = await fixture({checkUpdates:async ({manual})=>{calls++;return {available:manual};}}); t.after(f.close);
  const post={ method:'POST',body:{manual:true} };
  for (const send of [f.request,f.api]) assert.ok((await send('/admin/api/updates/check',post)).status>=400);
  assert.equal((await f.admin('updates/check',{method:'POST',body:{url:'https://example.invalid'}})).status,400);
  assert.equal((await f.admin('updates/check',{method:'POST',body:{manual:'true'}})).status,400);
  assert.equal(calls,0);
  assert.equal((await (await f.admin('updates/check',post)).json()).available,true);
  assert.equal(calls,1); assert.equal(f.seen.length,0);
});

test("safe native evidence is a bounded fixed whitelist", () => {
  const result = safeNativeEvidence({
    phase: "PRIVATE", upstreamHttpStatus: "PRIVATE", grpcStatus: 999,
    receivedBytes: -1, observedMode: Infinity, token: "PRIVATE", reply: "PRIVATE", frameCount: 0,
  });
  assert.equal(result.phase, null); assert.equal(result.grpcStatus, null);
  assert.equal(result.receivedBytes, null); assert.equal(result.frameCount, 0);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|token|reply/);
});

test("fallback and downgrade reasons retain only bounded optional numeric evidence", () => {
  for (const [fallback, downgradeReason] of [[0, 0], [1, 2], [1, 5], [1, 2147483647]]) {
    const evidence = safeNativeEvidence({ fallback, downgradeReason });
    assert.equal(evidence.fallback, fallback);
    assert.equal(evidence.downgradeReason, downgradeReason);
    assert.deepEqual(safeNativeEvidence(evidence), evidence);
  }
  for (const value of [undefined, null, -1, Infinity, 1.5, "PRIVATE", {}, 2147483648]) {
    const evidence = safeNativeEvidence({ fallback: value, downgradeReason: value });
    assert.equal(Object.hasOwn(evidence, "fallback"), false);
    assert.equal(Object.hasOwn(evidence, "downgradeReason"), false);
  }
  assert.equal(Object.hasOwn(safeNativeEvidence({ fallback: 2 }), "fallback"), false);
});

test("quota and non-quota downgrade reasons survive early cancellation into admin evidence", async t => {
  for (const reason of [1, 2, 5]) {
    const f = await fixture({ allowFailover: false }); t.after(f.close);
    let cancelled = false;
    f.app.provider.openTurn = mockOpenTurn(async function* () {
      yield { type: "frame", bytes: m(1003, m(1, Buffer.concat([v(11, 1), v(31, reason), v(41, 6), v(42, 1)]))) };
      throw Error("Must cancel before consuming the rest of a downgraded answer");
    }, { cancel() { cancelled = true; } });
    const response = await f.api("/v1/chat/completions", { method: "POST", body: chat });
    assert.equal(response.status, reason === 2 ? 429 : 502);
    const payload = await response.json();
    assert.equal(payload.error.code, reason === 2 ? "NATIVE_QUOTA_EXHAUSTED" : "MODEL_DOWNGRADE_REJECTED");
    if (reason === 2) assert.equal(payload.error.quota_reason, "QUOTA_EXHAUSTED");
    assert.equal(payload.error.nativeEvidence, undefined);
    const evidence = f.app.overview().requests[0].nativeEvidence;
    assert.equal(evidence.observedMode, 6); assert.equal(evidence.fallback, 1);
    assert.equal(evidence.downgradeReason, reason); assert.equal(evidence.modelCompleted, false);
    assert.equal(evidence.downgradeTrigger, "mode");
    assert.equal(evidence.attributionPresent, false);
    assert.equal(evidence.readExit, "none");
    assert.equal(cancelled, true);
    assert.equal(f.app.accounts.list().find(a => a.lastError).lastError.nativeEvidence.downgradeReason, reason);
  }
});

test("HTTP failure correlates to admin-only native status without leaking content", async (t) => {
  const f = await fixture({ allowFailover: false }); t.after(f.close);
  f.app.provider.openTurn = mockOpenTurn(
    async function* () { yield { type: "end", httpStatus: 200, grpcStatus: 13 }; },
    { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 13, ended: true, receivedBytes: 32, token: "SYNTHETIC_PRIVATE_TOKEN" }) },
  );
  const r = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(r.status, 502);
  const id = r.headers.get("x-request-id"); assert.ok(id);
  const body = await r.json();
  assert.equal(body.error.code, "NATIVE_TURN_FAILED");
  assert.equal(body.error.nativeEvidence, undefined);
  const overview = await (await f.admin("overview")).json();
  assert.deepEqual(overview.requests.find((x) => x.id === id).nativeEvidence, {
    phase: "end", upstreamHttpStatus: 200, grpcStatus: 13, wireEnded: true,
    modelCompleted: false, frameCount: 0, receivedBytes: 32, observedMode: null, observedThinking: null,
    attributionPresent: false, attributionVerified: false, readExit: "wire_end",
  });
  assert.doesNotMatch(JSON.stringify(overview), /SYNTHETIC_PRIVATE/);
  assert.equal((await f.api("/admin/api/overview")).status, 401);
});

test("decoder errors are distinguishable from a completed upstream rejection", async (t) => {
  const f = await fixture({ allowFailover: false }); t.after(f.close);
  f.app.provider.openTurn = mockOpenTurn(
    async function* () { yield { type: "frame", bytes: Buffer.from([0xff]) }; },
    { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false, receivedBytes: 1 }) },
  );
  const r = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(r.status, 502); await r.json();
  const evidence = f.app.overview().requests[0].nativeEvidence;
  assert.equal(evidence.phase, "decode"); assert.equal(evidence.upstreamHttpStatus, 200);
  assert.equal(evidence.grpcStatus, null); assert.equal(evidence.frameCount, 1);
});

test("transport quota/auth classifications remain stopping errors with safe evidence", async (t) => {
  const f = await fixture({ allowFailover: false }); t.after(f.close);
  for (const [code, status, grpc] of [["NATIVE_QUOTA_EXHAUSTED", 429, 8], ["NATIVE_PERMISSION_OR_AUTH", 403, 7]]) {
    let opened = 0;
    f.app.provider.openTurn = mockOpenTurn(
      async function* () { opened++; throw Object.assign(Error("SYNTHETIC_PRIVATE"), { code }); },
      { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: grpc, ended: false, receivedBytes: 0 }) },
    );
    const r = await f.api("/v1/chat/completions", { method: "POST", body: chat });
    assert.equal(r.status, status); assert.equal((await r.json()).error.code, code); assert.equal(opened, 1);
    const e = f.app.overview().requests[0].nativeEvidence;
    assert.equal(e.grpcStatus, grpc); assert.equal(e.phase, "read");
  }
});

test("Google grpc-message is decoded and preserved verbatim, with only sensitive data redacted", async () => {
  const { decodeGrpcMessage, sanitizeUpstreamMessage } = await import("../src/gateway/native-evidence.mjs");
  const original = "com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  assert.equal(decodeGrpcMessage(encodeURIComponent(original)), original);
  assert.equal(decodeGrpcMessage("bad%escape"), "bad%escape");
  const gskSecret = "gsk_" + "A1b2C3d4_E5f6-G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U";
  const safe = sanitizeUpstreamMessage(
    "user@example.invalid Bearer SYNTHETIC_PRIVATE " + ["ya29", "SYNTHETIC_PRIVATE"].join(".") + " " + gskSecret + " https://accounts.google.com/o/oauth2/auth?code=PRIVATE 123456789012345",
  );
  assert.doesNotMatch(safe, /example.invalid|SYNTHETIC_PRIVATE|gsk_|A1b2C3d4|https:\/\/|123456789012345/);
  assert.match(safe, /\[identifier redacted\]/);
  assert.ok(sanitizeUpstreamMessage("x ".repeat(10000)).length <= 2048);
});

test("Google original error reaches admin request and account views, persists, but not public API", async (t) => {
  const f = await fixture({ allowFailover: false }); t.after(f.close);
  const message = "com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  f.app.provider.openTurn = mockOpenTurn(
    async function* () { yield { type: "end", httpStatus: 200, grpcStatus: 9 }; },
    { getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, grpcMessage: message, ended: true, receivedBytes: 123 }) },
  );
  const r = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(r.status, 502);
  assert.doesNotMatch(await r.text(), /BardStatusException|terms of service/);
  const overview = await (await f.admin("overview")).json();
  assert.equal(overview.requests[0].nativeEvidence.upstreamMessage, message);
  const failed = (await (await f.admin("accounts")).json()).accounts.find((a) => a.lastError);
  assert.equal(failed.lastError.nativeEvidence.upstreamMessage, message);
  assert.equal(failed.lastError.nativeEvidence.upstreamHttpStatus, 200);
  assert.equal(failed.lastError.nativeEvidence.grpcStatus, 9);
  const { StateStore } = await import("../src/gateway/state.mjs");
  const { Accounts } = await import("../src/gateway/accounts.mjs");
  const restored = new Accounts(new StateStore({ directory: f.store.directory }));
  assert.equal(restored.list().find((a) => a.id === failed.id).lastError.nativeEvidence.upstreamMessage, message);
  assert.equal((await f.request("/admin/api/accounts")).status, 401);
});

test("diagnostic save failure does not replace Google's original failure status", async (t) => {
  const f = await fixture({ allowFailover: false }); t.after(f.close);
  f.app.accounts.recordUpstreamError = () => { throw Error("SYNTHETIC_PRIVATE"); };
  f.app.provider.openTurn = mockOpenTurn(async function* () { yield { type: "end", httpStatus: 200, grpcStatus: 9 }; });
  const r = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(r.status, 502);
  assert.equal((await r.json()).error.code, "NATIVE_PRECONDITION_REQUIRED");
});

test("createRequestTimings tracks monotonic logical vs physical attempt stages and bounds attempts", () => {
  let now = 1000;
  const t = createRequestTimings({ monotonic: () => now });

  now = 1005; const a1 = t.startAttempt();
  a1.imageDownload(12.4); a1.imageUpload(30.6);
  now = 1050; a1.openStart();
  now = 1085; a1.headers(); a1.headers();
  now = 1140; a1.firstVerifiedText();
  now = 1160; a1.finish(false);

  now = 1170; const a2 = t.startAttempt();
  a2.imageUpload(5); a2.openStart();
  now = 1190; a2.headers(); a2.blobRetry(); a2.imageUpload(22);
  now = 1220; a2.openStart();
  now = 1255; a2.headers();
  now = 1310; a2.firstVerifiedText();
  now = 1345; t.markFirstPublishedText();
  now = 1360; a2.finish(true);

  now = 1370;
  const snap = t.snapshot();
  assert.equal(snap.totalMs, 370); assert.equal(snap.imageDownloadMs, 12);
  assert.equal(snap.imageUploadMs, 58); assert.equal(snap.openToHeadersMs, 35);
  assert.equal(snap.firstVerifiedTextMs, 140); assert.equal(snap.firstPublishedTextMs, 345);
  assert.equal(snap.attempts.length, 2);
  assert.deepEqual(snap.attempts[0], {
    attempt: 1, startedAtMs: 5, durationMs: 155, imageDownloadMs: 12, imageUploadMs: 31,
    openToHeadersMs: 35, firstVerifiedTextMs: 135, firstPublishedTextMs: null, blobRetries: 0, outcome: "error",
  });
  assert.deepEqual(snap.attempts[1], {
    attempt: 2, startedAtMs: 170, durationMs: 190, imageDownloadMs: null, imageUploadMs: 27,
    openToHeadersMs: 35, firstVerifiedTextMs: 140, firstPublishedTextMs: 175, blobRetries: 1, outcome: "ok",
  });

  const capped = createRequestTimings({ monotonic: () => now });
  for (let i = 0; i < MAX_TIMING_ATTEMPTS + 4; i++) capped.startAttempt().finish(true);
  const capSnap = capped.snapshot();
  assert.equal(capSnap.attempts.length, MAX_TIMING_ATTEMPTS);
  assert.equal(capSnap.omittedAttempts, 4);
});

test("gateway request timings distinguish streaming published text from headers/keepalive/tool-only turns without leaking PII", async (t) => {
  const f = await fixture({ accountCount: 1, allowFailover: false });
  t.after(() => f.close());

  f.app.provider.openTurn = mockOpenTurn(async function* (opts) {
    opts.onHeaders?.();
    yield { type: "headers", httpStatus: 200 };
    yield { type: "frame", bytes: textFrame("A".repeat(2600), 3, 2) };
    yield { type: "end", httpStatus: 200, grpcStatus: 0 };
  });
  const streamRes = await f.api("/v1/chat/completions", {
    method: "POST", body: { model: "gemini-argon", stream: true, messages: [{ role: "user", content: "PRIVATE_TIMING_PROMPT" }] },
  });
  assert.equal(streamRes.status, 200); await streamRes.text();
  const streamRow = f.app.overview().requests[0];
  assert.ok(streamRow.timings);
  assert.equal(streamRow.durationMs, streamRow.timings.totalMs);
  assert.equal(streamRow.timings.imageDownloadMs, null);
  assert.equal(streamRow.timings.imageUploadMs, null);
  assert.ok(Number.isInteger(streamRow.timings.openToHeadersMs) && streamRow.timings.openToHeadersMs >= 0);
  assert.ok(Number.isInteger(streamRow.timings.firstVerifiedTextMs) && streamRow.timings.firstVerifiedTextMs >= 0);
  assert.ok(Number.isInteger(streamRow.timings.firstPublishedTextMs) && streamRow.timings.firstPublishedTextMs >= streamRow.timings.firstVerifiedTextMs);
  assert.equal(streamRow.timings.attempts.length, 1);
  assert.equal(streamRow.timings.attempts[0].outcome, "ok");
  assert.ok(Number.isInteger(streamRow.timings.attempts[0].firstPublishedTextMs));

  f.app.provider.openTurn = mockOpenTurn(async function* (opts) {
    opts.onHeaders?.();
    yield { type: "headers", httpStatus: 200 };
    yield { type: "frame", bytes: textFrame(toolBlock, 3, 2) };
    yield { type: "end", httpStatus: 200, grpcStatus: 0 };
  });
  const toolRes = await f.api("/v1/chat/completions", {
    method: "POST", body: { model: "gemini-argon", stream: true, tools, tool_choice: "required", messages: [{ role: "user", content: "PRIVATE_TIMING_TOOL" }] },
  });
  assert.equal(toolRes.status, 200); await toolRes.text();
  const toolRow = f.app.overview().requests[0];
  assert.equal(toolRow.toolCalls, 1);
  assert.equal(toolRow.timings.firstPublishedTextMs, null);
  assert.equal(toolRow.timings.attempts[0].firstPublishedTextMs, null);

  f.app.provider.openTurn = mockOpenTurn(async function* (opts) {
    opts.onHeaders?.();
    yield { type: "frame", bytes: textFrame("PRIVATE_TIMING_REPLY", 3, 2) };
    yield { type: "end", httpStatus: 200, grpcStatus: 0 };
  });
  const jsonRes = await f.api("/v1/chat/completions", {
    method: "POST", body: { model: "gemini-argon", stream: false, messages: [{ role: "user", content: "PRIVATE_TIMING_BUFFERED" }] },
  });
  assert.equal(jsonRes.status, 200);
  assert.equal((await jsonRes.json()).timings, undefined);
  const jsonRow = f.app.overview().requests[0];
  assert.ok(Number.isInteger(jsonRow.timings.openToHeadersMs) && jsonRow.timings.openToHeadersMs >= 0);
  assert.ok(Number.isInteger(jsonRow.timings.firstVerifiedTextMs));
  assert.ok(Number.isInteger(jsonRow.timings.firstPublishedTextMs));
  assert.equal(jsonRow.timings.attempts[0].firstPublishedTextMs, null);
  assert.doesNotMatch(JSON.stringify(f.app.overview().requests.map(r => r.timings)), /PRIVATE|TIMING|acc-|http/);
});

test("request timings reject post-finish/superseded open callbacks, mark write acceptance before drain, cover native_search and short-output retries", async (t) => {
  // 1. Late headers after finish() and stale openStart() callback after blob retry are ignored.
  {
    let now = 100;
    const timing = createRequestTimings({ monotonic: () => now });
    const a1 = timing.startAttempt();
    const markFirstOpen = a1.openStart();
    now = 110; a1.finish(false);
    now = 130; markFirstOpen(); a1.headers(); a1.firstVerifiedText();
    const snap1 = timing.snapshot();
    assert.equal(snap1.attempts[0].durationMs, 10);
    assert.equal(snap1.attempts[0].openToHeadersMs, null);
    assert.equal(snap1.attempts[0].firstVerifiedTextMs, null);

    now = 200;
    const a2 = timing.startAttempt();
    const staleOpen = a2.openStart();
    a2.blobRetry();
    now = 220; const freshOpen = a2.openStart();
    now = 230; staleOpen();
    assert.equal(timing.snapshot().openToHeadersMs, null);
    now = 255; freshOpen(); a2.finish(true);
    const snap2 = timing.snapshot();
    assert.equal(snap2.openToHeadersMs, 35);
    assert.equal(snap2.attempts[1].openToHeadersMs, 35);
  }

  // 2. Backpressured res.write() === false records firstPublishedTextMs at write acceptance (10ms), not drain (50ms).
  {
    let now = 0, resolveTextWritten;
    const timing = createRequestTimings({ monotonic: () => now });
    const textWritten = new Promise(resolve => { resolveTextWritten = resolve; });
    const mockRes = Object.assign(new EventEmitter(), {
      headersSent: false, destroyed: false, writableEnded: false, writableNeedDrain: false, chunks: [],
      writeHead() { this.headersSent = true; }, flushHeaders() {}, removeHeader() {},
      write(chunk) {
        this.chunks.push(String(chunk));
        if (String(chunk).includes("BACKPRESSURE_TEXT")) { this.writableNeedDrain = true; resolveTextWritten(); return false; }
        return true;
      },
      end() { this.writableEnded = true; },
    });
    const delivery = createResponseDelivery(mockRes, {
      route: "chat", stream: true, model: "gemini-neon",
      onFirstPublishedText: () => timing.markFirstPublishedText(),
    });
    now = 5;
    await delivery.accept({ start: true, response: { model: "gemini-neon" } });
    assert.equal(timing.snapshot().firstPublishedTextMs, null, "role chunk must not trigger firstPublishedTextMs");
    now = 10;
    const writePromise = delivery.accept({ content: "BACKPRESSURE_TEXT" + "X".repeat(2100) });
    await textWritten;
    assert.equal(timing.snapshot().firstPublishedTextMs, 10);
    now = 50; mockRes.writableNeedDrain = false; mockRes.emit("drain");
    await writePromise;
    assert.equal(timing.snapshot().firstPublishedTextMs, 10);
    delivery.close();
  }

  // 3. Real pool + delivery short-output retry: Attempt 1 held behind PREFIX_BYTES and reset, Attempt 2 publishes.
  {
    const f = await fixture({ accountCount: 2, allowFailover: true, allowAutomaticRecovery: true });
    t.after(() => f.close());
    let calls = 0;
    f.app.provider.openTurn = mockOpenTurn(async function* (opts) {
      const attemptNo = ++calls;
      opts.onHeaders?.();
      yield { type: "headers", httpStatus: 200 };
      if (attemptNo === 1) {
        yield { type: "frame", bytes: textFrame("Short held prefix", 3, 2) };
        throw Object.assign(new Error("synthetic reset"), { code: "NATIVE_STREAM_RESET", status: 502 });
      }
      yield { type: "frame", bytes: textFrame("Recovered " + "B".repeat(2200), 3, 2) };
      yield { type: "end", httpStatus: 200, grpcStatus: 0 };
    });
    const res = await f.api("/v1/chat/completions", {
      method: "POST", body: { model: "gemini-argon", stream: true, messages: [{ role: "user", content: "retry short prefix" }] },
    });
    assert.equal(res.status, 200); await res.text();
    const row = f.app.overview().requests[0];
    assert.equal(row.providerAttempts, 2);
    assert.equal(row.timings.attempts.length, 2);
    assert.equal(row.timings.attempts[0].outcome, "error");
    assert.ok(Number.isInteger(row.timings.attempts[0].firstVerifiedTextMs));
    assert.equal(row.timings.attempts[0].firstPublishedTextMs, null);
    assert.equal(row.timings.attempts[1].outcome, "ok");
    assert.ok(Number.isInteger(row.timings.attempts[1].firstVerifiedTextMs));
    assert.ok(Number.isInteger(row.timings.attempts[1].firstPublishedTextMs));
    assert.ok(row.timings.firstPublishedTextMs >= row.timings.attempts[1].startedAtMs);
  }

  // 4. native_search forwards the same attempt timing observer into inner runTurn.
  {
    const f = await fixture({ accountCount: 1, allowFailover: false });
    t.after(() => f.close());
    const searchFrame = m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([m(1, Buffer.from("resp_search_1")), m(2, m(1, Buffer.from("Verified search answer")))])),
      m(8, m(2, Buffer.concat([m(1, Buffer.from("google")), v(3, 4)]))),
      m(30, Buffer.from("Used 4 Neon High model")), v(9, 1), v(41, 3), v(42, 2),
    ])));
    f.app.provider.openTurn = mockOpenTurn(async function* (opts) {
      opts.onHeaders?.();
      yield { type: "frame", bytes: searchFrame };
      await new Promise(r => setTimeout(r, 25));
      yield { type: "end", httpStatus: 200, grpcStatus: 0 };
    });
    const res = await f.api("/v1/chat/completions", {
      method: "POST", body: { model: "gemini-argon", native_search: true, messages: [{ role: "user", content: "search timing test" }] },
    });
    assert.equal(res.status, 200); await res.json();
    const row = f.app.overview().requests[0];
    assert.ok(Number.isInteger(row.timings.openToHeadersMs) && row.timings.openToHeadersMs >= 0);
    assert.ok(Number.isInteger(row.timings.firstVerifiedTextMs) && row.timings.firstVerifiedTextMs >= 0);
    assert.ok(Number.isInteger(row.timings.firstPublishedTextMs) && row.timings.firstPublishedTextMs >= row.timings.firstVerifiedTextMs);
    assert.ok(row.timings.totalMs - row.timings.firstVerifiedTextMs >= 15, `expected verified text before 25ms tail wait: ${JSON.stringify(row.timings)}`);
  }
});

test("attribution, downgrade trigger and read exit retain only fixed evidence enums", () => {
  for (const expected of [
    { attributionPresent: true, attributionVerified: true, downgradeTrigger: "mode", readExit: "wire_end" },
    { attributionPresent: false, attributionVerified: false, downgradeTrigger: "missing_attribution", readExit: "none" },
  ]) {
    const evidence = safeNativeEvidence(expected);
    assert.deepEqual({ attributionPresent: evidence.attributionPresent, attributionVerified: evidence.attributionVerified, downgradeTrigger: evidence.downgradeTrigger, readExit: evidence.readExit }, expected);
    assert.deepEqual(safeNativeEvidence(evidence), evidence);
  }
  for (const trigger of ["attribution", "fallback", "reason"]) assert.equal(safeNativeEvidence({ downgradeTrigger: trigger }).downgradeTrigger, trigger);
  for (const readExit of ["complete_grace", "deferred_tool_error", "suppressed_after_valid_call", "suppressed_after_valid_text"]) assert.equal(safeNativeEvidence({ readExit }).readExit, readExit);
  const bad = safeNativeEvidence({ attributionPresent: "PRIVATE", attributionVerified: 1, downgradeTrigger: "PRIVATE", readExit: "PRIVATE_TOKEN" });
  assert.equal(Object.hasOwn(bad, "attributionPresent"), false);
  assert.equal(Object.hasOwn(bad, "attributionVerified"), false);
  assert.equal(Object.hasOwn(bad, "downgradeTrigger"), false);
  assert.equal(Object.hasOwn(bad, "readExit"), false);
  assert.doesNotMatch(JSON.stringify(bad), /PRIVATE|TOKEN/);
});

test("provider downgrade triggers are first-wins evidence with no unverified output", async t => {
  const frame = ({ mode = 3, thinking = 2, completed = 1, fallback = 0, downgradeReason = 0, attribution } = {}) =>
    m(1003, m(1, Buffer.concat([
      m(1, m(2, m(1, Buffer.from("SYNTHETIC_EVIDENCE_TEXT")))),
      v(9, completed),
      v(11, fallback),
      ...(attribution !== undefined ? [m(30, Buffer.from(attribution))] : []),
      v(31, downgradeReason),
      v(41, mode),
      v(42, thinking),
    ])));
  const cases = [
    {
      name: "attribution mismatch",
      model: "gemini-helium",
      frame: frame({ mode: 1, attribution: "Used 4 Neon High model" }),
      trigger: "attribution", attributionPresent: true, attributionVerified: false, readExit: "none",
    },
    {
      name: "fallback only",
      model: "gemini-neon",
      frame: frame({ mode: 3, attribution: "Used 4 Neon High model", fallback: 1 }),
      trigger: "fallback", attributionPresent: true, attributionVerified: true, readExit: "none", fallback: 1,
    },
    {
      name: "reason only",
      model: "gemini-neon",
      frame: frame({ mode: 3, attribution: "Used 4 Neon High model", downgradeReason: 5 }),
      trigger: "reason", attributionPresent: true, attributionVerified: true, readExit: "none", downgradeReason: 5,
    },
    {
      name: "missing attribution at completion",
      model: "gemini-helium",
      frame: frame({ mode: 1 }),
      trigger: "missing_attribution", attributionPresent: false, attributionVerified: false, readExit: "wire_end",
    },
    {
      name: "attribution wins over fallback and reason in one frame",
      model: "gemini-helium",
      frame: frame({ mode: 1, attribution: "Used 4 Neon High model", fallback: 1, downgradeReason: 5 }),
      trigger: "attribution", attributionPresent: true, attributionVerified: false, readExit: "none",
    },
    {
      name: "fallback wins over reason in one frame",
      model: "gemini-neon",
      frame: frame({ mode: 3, attribution: "Used 4 Neon High model", fallback: 1, downgradeReason: 5 }),
      trigger: "fallback", attributionPresent: true, attributionVerified: true, readExit: "none",
    },
  ];
  for (const c of cases) {
    const f = await fixture({ allowFailover: false }); t.after(f.close);
    f.app.provider.openTurn = () => ({
      events: { async *[Symbol.asyncIterator]() {
        yield { type: "frame", bytes: c.frame };
        yield { type: "end", httpStatus: 200, grpcStatus: 0 };
      } },
      cancel() {},
    });
    const response = await f.api("/v1/chat/completions", { method: "POST", body: { ...chat, model: c.model } });
    assert.equal(response.status, 502, c.name);
    const bodyText = await response.text();
    const payload = JSON.parse(bodyText);
    assert.equal(payload.error.code, "MODEL_DOWNGRADE_REJECTED", c.name);
    assert.equal(payload.error.nativeEvidence, undefined, c.name);
    assert.doesNotMatch(bodyText, /SYNTHETIC_EVIDENCE_TEXT/, c.name);
    const evidence = f.app.overview().requests[0].nativeEvidence;
    assert.equal(evidence.downgradeTrigger, c.trigger, c.name);
    assert.equal(evidence.attributionPresent, c.attributionPresent, c.name);
    assert.equal(evidence.attributionVerified, c.attributionVerified, c.name);
    assert.equal(evidence.readExit, c.readExit, c.name);
    if (c.fallback !== undefined) assert.equal(evidence.fallback, c.fallback, c.name);
    if (c.downgradeReason !== undefined) assert.equal(evidence.downgradeReason, c.downgradeReason, c.name);
    assert.doesNotMatch(JSON.stringify(evidence), /SYNTHETIC/, c.name);
  }
});
