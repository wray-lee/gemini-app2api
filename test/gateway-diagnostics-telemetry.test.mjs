import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./gateway-fixture.mjs";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";
import { ModelTelemetry, classifyTelemetryError, measureOutputBytes } from "../src/gateway/model-telemetry.mjs";
import { AccountPool } from "../src/gateway/pool.mjs";
import { openDirectTurn } from "../src/gateway/native-transport.mjs";
import { mockOpenTurn } from "./helpers/gateway-core-helpers.mjs";

test("ModelTelemetry measures outputBytes, classifies errors, bounds accounts, and cleans up after in-flight drain", async () => {
  let tick = 1000;
  const telemetry = new ModelTelemetry({ now: () => ++tick, maxAccounts: 2 });

  const sampleResult = {
    content: "Hello 世界",
    calls: [{ id: "call_1", name: "lookup", arguments: "{\"q\":\"test\"}" }],
  };
  const expectedBytes = Buffer.byteLength(sampleResult.content) + Buffer.byteLength(JSON.stringify(sampleResult.calls[0]));
  assert.equal(measureOutputBytes(sampleResult), expectedBytes);

  telemetry.start("acc-1", "gemini-helium", { isRetry: false });
  assert.equal(telemetry.account("acc-1")["gemini-helium"].inFlight, 1);
  telemetry.succeed("acc-1", "gemini-helium", sampleResult);

  telemetry.start("acc-1", "gemini-helium", { isRetry: true });
  telemetry.fail("acc-1", "gemini-helium", Object.assign(new Error("DO_NOT_RETAIN_THIS_SECRET_TEXT"), {
    code: "NATIVE_SOFT_ERROR_RESPONSE", status: 502,
    partialResult: { content: "partial", calls: [{ name: "c" }] },
  }));

  const partialBytes = Buffer.byteLength("partial") + Buffer.byteLength(JSON.stringify({ name: "c" }));
  const acc1 = telemetry.account("acc-1")["gemini-helium"];
  assert.equal(acc1.requests, 2); assert.equal(acc1.successes, 1); assert.equal(acc1.failures, 1);
  assert.equal(acc1.inFlight, 0); assert.equal(acc1.retries, 1); assert.equal(acc1.softErrors, 1);
  assert.equal(acc1.quotaErrors, 0); assert.equal(acc1.errorCounts.soft_error, 1);
  assert.equal(acc1.outputBytes, expectedBytes + partialBytes);
  assert.equal(acc1.lastUsedAt, 1004);
  assert.doesNotMatch(JSON.stringify(telemetry.snapshot()), /DO_NOT_RETAIN_THIS_SECRET_TEXT|Hello 世界/);

  assert.equal(classifyTelemetryError({ code: "NATIVE_SOFT_ERROR_RESPONSE", status: 429 }), "soft_error");
  assert.equal(classifyTelemetryError({ code: "NATIVE_QUOTA_EXHAUSTED", status: 429 }), "quota");
  assert.equal(classifyTelemetryError({ code: "NATIVE_PERMISSION_OR_AUTH", status: 403 }), "auth");
  assert.equal(classifyTelemetryError({ code: "INVALID_STRUCTURED_OUTPUT", status: 400 }), "protocol");
  assert.equal(classifyTelemetryError({ code: "INVALID_STRUCTURED_OUTPUT_JSON", status: 502 }), "protocol");
  assert.equal(classifyTelemetryError({ code: "STRUCTURED_OUTPUT_SCHEMA_MISMATCH", status: 502 }), "protocol");
  assert.equal(classifyTelemetryError({ code: "NATIVE_SEARCH_NOT_OBSERVED", status: 502 }), "protocol");
  assert.equal(classifyTelemetryError({ code: "UNSUPPORTED_NATIVE_TOOL_REPORT", status: 502 }), "protocol");
  assert.equal(classifyTelemetryError({ code: "MALFORMED_TOOL_CALL", status: 502 }), "protocol");
  assert.equal(classifyTelemetryError({ code: "NATIVE_PRECONDITION_REQUIRED", status: 412 }), "precondition");
  assert.equal(classifyTelemetryError({ code: "NATIVE_TRANSPORT_TIMEOUT", status: 504 }), "transient");
  assert.equal(classifyTelemetryError({ code: "UNKNOWN_FAILURE" }), "other");

  telemetry.start("acc-1", "unsupported-model");
  telemetry.succeed("acc-1", "unsupported-model", sampleResult);
  assert.equal(telemetry.snapshot().byModel["unsupported-model"], undefined);

  telemetry.start("acc-2", "gemini-neon", { isRetry: false });
  telemetry.forgetAccount("acc-2");
  assert.equal(telemetry.hasAccount("acc-2"), true);
  telemetry.fail("acc-2", "gemini-neon", { code: "NATIVE_QUOTA_EXHAUSTED", status: 429 });
  assert.equal(telemetry.hasAccount("acc-2"), false);
  const snap = telemetry.snapshot();
  assert.equal(snap.zeroPromptLogging, true);
  assert.equal(snap.byModel["gemini-neon"].quotaErrors, 1);
  assert.equal(snap.byModel["gemini-neon"].errorCounts.quota, 1);

  telemetry.start("acc-3", "gemini-auto"); telemetry.succeed("acc-3", "gemini-auto", { content: "ok" });
  telemetry.start("acc-4", "gemini-auto"); telemetry.succeed("acc-4", "gemini-auto", { content: "ok" });
  assert.equal(telemetry.hasAccount("acc-1"), false);
  assert.equal(telemetry.hasAccount("acc-3"), true);
  assert.equal(telemetry.hasAccount("acc-4"), true);
});

test("AccountPool tracks run(), retry failovers, runTest(), and forgetAccount cleanup in modelTelemetry", async () => {
  let list = [
    { id: "acc-a", enabled: true, status: "ready", authenticationStatus: "signed_in" },
    { id: "acc-b", enabled: true, status: "ready", authenticationStatus: "signed_in" },
  ];
  const accounts = { list: () => list, invalidate() {} };
  let clock = 5000;
  const pool = new AccountPool(accounts, {
    now: () => ++clock, allowFailover: true, allowQuotaFailover: true, allowAutomaticRecovery: true,
  });

  await pool.run({ owner: "tester", model: "gemini-helium" }, async (accountId) => {
    if (accountId === "acc-a") throw Object.assign(new Error("transient fail"), { code: "UPSTREAM_UNAVAILABLE", status: 503 });
    return { content: "recovered", calls: [] };
  });

  await assert.rejects(
    pool.run({ owner: "tester-soft", model: "gemini-neon" }, async () => {
      throw Object.assign(new Error("soft error"), { code: "NATIVE_SOFT_ERROR_RESPONSE", status: 502 });
    }),
    (e) => e.code === "NATIVE_SOFT_ERROR_RESPONSE",
  );

  await pool.runTest("acc-a", { model: "gemini-auto" }, async () => ({ content: "ping", calls: [] }));

  const beforeForget = pool.snapshotAccounts();
  const accA = beforeForget.find((a) => a.id === "acc-a");
  const accB = beforeForget.find((a) => a.id === "acc-b");
  assert.equal(accA.modelTelemetry["gemini-helium"].failures, 1);
  assert.equal(accA.modelTelemetry["gemini-helium"].errorCounts.transient, 1);
  assert.equal(accA.modelTelemetry["gemini-auto"].successes, 1);
  assert.equal(accB.modelTelemetry["gemini-helium"].retries, 1);
  assert.equal(accB.modelTelemetry["gemini-helium"].successes, 1);
  assert.equal(accB.modelTelemetry["gemini-helium"].outputBytes, Buffer.byteLength("recovered"));
  assert.equal(pool.modelTelemetry().byModel["gemini-neon"].softErrors, 1);

  list = list.filter((a) => a.id !== "acc-b");
  pool.forgetAccount("acc-b");
  list.push({ id: "acc-b", enabled: true, status: "ready", authenticationStatus: "signed_in" });
  const accBAgain = pool.snapshotAccounts().find((a) => a.id === "acc-b");
  assert.equal(accBAgain.modelTelemetry["gemini-helium"].requests, 0);
  const globalHydrogen = pool.modelTelemetry().byModel["gemini-helium"];
  assert.equal(globalHydrogen.requests, 2);
  assert.equal(globalHydrogen.successes, 1);
  assert.equal(globalHydrogen.failures, 1);
  assert.equal(globalHydrogen.retries, 1);
  assert.equal(globalHydrogen.errorCounts.transient, 1);
});

test("gateway overview and diagnostics expose zero-text modelTelemetry across retries, soft errors and tool calls", async (t) => {
  const f = await fixture({ accounts: 2, allowFailover: true, allowAutomaticRecovery: true });
  t.after(f.close);

  let attempt = 0;
  f.app.provider.runTurn = async (_acc, _canonical, emit) => {
    attempt++;
    if (attempt === 1) throw Object.assign(new Error("SYNTHETIC_SOFT_ERROR_BODY"), { code: "UPSTREAM_UNAVAILABLE", status: 503 });
    if (attempt === 2) {
      const content = "SECRET_SYNTHETIC_ASSISTANT_TEXT";
      const calls = [{ id: "call_demo", name: "fetch_status", arguments: "{\"key\":\"SECRET_ARG\"}" }];
      emit({ type: "delta", text: content });
      return { content, calls, nativeEvidence: { modelCompleted: true } };
    }
    throw Object.assign(new Error("SYNTHETIC_SOFT_ERROR_BODY"), { code: "NATIVE_SOFT_ERROR_RESPONSE", status: 502 });
  };

  const res = await f.api("/v1/chat/completions", {
    method: "POST", body: { model: "gemini-helium", messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_USER_PROMPT" }] },
  });
  assert.equal(res.status, 200);
  await res.json();

  const softRes = await f.api("/v1/chat/completions", {
    method: "POST", body: { model: "gemini-helium", messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_USER_PROMPT_2" }] },
  });
  assert.equal(softRes.status, 502);
  await softRes.json();

  const overview = await (await f.admin("overview")).json();
  const diagnostics = await (await f.admin("diagnostics")).json();

  for (const payload of [overview, diagnostics]) {
    const serialized = JSON.stringify(payload.modelTelemetry);
    assert.doesNotMatch(serialized, /SYNTHETIC_PRIVATE_USER_PROMPT|SECRET_SYNTHETIC_ASSISTANT_TEXT|SECRET_ARG|SYNTHETIC_SOFT_ERROR_BODY/);
    assert.equal(payload.modelTelemetry.zeroPromptLogging, true);
    const hydrogen = payload.modelTelemetry.byModel["gemini-helium"];
    assert.equal(hydrogen.requests, 3);
    assert.equal(hydrogen.successes, 1);
    assert.equal(hydrogen.failures, 2);
    assert.equal(hydrogen.retries, 1);
    assert.equal(hydrogen.softErrors, 1);
    assert.equal(hydrogen.errorCounts.transient, 1);
    assert.equal(hydrogen.errorCounts.soft_error, 1);
    const expectedBytes = Buffer.byteLength("SECRET_SYNTHETIC_ASSISTANT_TEXT") +
      Buffer.byteLength(JSON.stringify({ id: "call_demo", name: "fetch_status", arguments: "{\"key\":\"SECRET_ARG\"}" }));
    assert.equal(hydrogen.outputBytes, expectedBytes);
  }
  const perAccountSum = overview.accounts.reduce((sum, a) => sum + (a.modelTelemetry?.["gemini-helium"]?.requests || 0), 0);
  assert.equal(perAccountSum, 3);
});

test("cross-branch HTTP native_search citations and NATIVE_SEARCH_NOT_OBSERVED report ModelTelemetry safely", async t => {
  const f = await fixture({ allowFailover: false, accountCount: 1 });
  t.after(f.close);
  const s = (n, value) => m(n, Buffer.from(value));
  const groundedText = "Grounded answer doc";
  const citationUrl = "https://secret-source.example/doc";
  const citation = m(6, Buffer.concat([v(1, 0), v(2, Buffer.byteLength(groundedText)), s(3, citationUrl), s(5, "SECRET_HTML_TITLE")]));
  const source = m(14, Buffer.concat([s(5, "SECRET_SOURCE_TITLE"), s(6, "SECRET_SNIPPET"), s(8, s(1, citationUrl))]));
  const plainFrame = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([s(1, "ungrounded-resp"), m(2, s(1, "Ungrounded text"))])),
    s(30, "Used 4 Neon High model"), v(9, 1), v(11, 0), v(31, 0), v(41, 3), v(42, 2),
  ])));
  const groundedFrame = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([s(1, "grounded-resp"), m(2, s(1, groundedText)), citation, source])),
    m(8, m(2, Buffer.concat([s(1, "google"), v(3, 4)]))),
    s(30, "Used 4 Neon High model"), v(9, 1), v(11, 0), v(31, 0), v(41, 3), v(42, 2),
  ])));
  const frames = [plainFrame, groundedFrame];
  let idx = 0;
  f.app.provider.openTurn = mockOpenTurn(async function* () {
    yield { type: "frame", bytes: frames[idx++] };
    yield { type: "end", httpStatus: 200, grpcStatus: 0 };
  });

  const failRes = await f.api("/v1/chat/completions", {
    method: "POST", body: { model: "gemini-argon", native_search: true, messages: [{ role: "user", content: "SECRET_SEARCH_PROMPT_1" }] },
  });
  assert.equal(failRes.status, 502);
  const failJson = await failRes.json();
  assert.equal(failJson.error.upstream_code || failJson.error.code, "NATIVE_SEARCH_NOT_OBSERVED");

  const okRes = await f.api("/v1/chat/completions", {
    method: "POST", body: { model: "gemini-argon", native_search: true, messages: [{ role: "user", content: "SECRET_SEARCH_PROMPT_2" }] },
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.choices[0].message.content, groundedText);
  assert.equal(okJson.choices[0].message.annotations[0].type, "url_citation");
  assert.equal(okJson.choices[0].message.annotations[0].url_citation.url, citationUrl);

  const overview = await (await f.admin("overview")).json();
  const serialized = JSON.stringify(overview.modelTelemetry);
  assert.equal(overview.modelTelemetry.zeroPromptLogging, true);
  assert.doesNotMatch(serialized, /SECRET_SEARCH_PROMPT|Grounded answer doc|Ungrounded text|secret-source\.example|SECRET_HTML_TITLE|SECRET_SOURCE_TITLE|SECRET_SNIPPET/);
  assert.equal(overview.modelTelemetry.byModel["gemini-neon"].requests, 0);
  assert.equal(overview.accounts[0].modelTelemetry["gemini-neon"].errorCounts.protocol, 0);
});

test("ModelTelemetry classifies native-search metadata, decoder, limit, and thinking mismatch codes as protocol regardless of message text", async t => {
  const protocolCodes = [
    "NATIVE_SEARCH_NOT_OBSERVED", "MALFORMED_SEARCH_METADATA", "METADATA_INPUT_TOO_LARGE",
    "METADATA_INVALID_WIRE_TYPE", "METADATA_DUPLICATE_FIELD", "METADATA_INVALID_UTF8",
    "METADATA_INVALID_RANGE", "METADATA_COUNT_EXCEEDED", "METADATA_STRING_TOO_LONG",
    "NATIVE_METADATA_LIMIT", "NATIVE_TOOL_STATUS_LIMIT", "NATIVE_THINKING_MISMATCH",
    "NATIVE_ASYNC_RESPONSE_UNSUPPORTED", "INVALID_NATIVE_IMAGE_UPLOAD", "NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE",
  ];
  for (const code of protocolCodes) {
    assert.equal(classifyTelemetryError({ code, status: 502, message: "quota timeout 429 auth failure" }), "protocol", code);
  }

  const f = await fixture({ allowFailover: false, accountCount: 1 });
  t.after(f.close);
  const s = (n, value) => m(n, Buffer.from(value));
  const invalidUtf8MetadataFrame = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([s(1, "resp-2"), m(2, s(1, "answer")), m(6, m(6, Buffer.from([0xff])))])),
    m(8, m(2, Buffer.concat([s(1, "google"), v(3, 4)]))),
    s(30, "Used 4 Neon High model"), v(9, 1), v(41, 3), v(42, 2),
  ])));
  const tooManyToolStatusFrame = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([s(1, "resp-3"), m(2, s(1, "answer"))])),
    ...Array.from({ length: 257 }, () => m(8, m(2, Buffer.concat([s(1, "google"), v(3, 1)])))),
    s(30, "Used 4 Neon High model"), v(9, 1), v(41, 3), v(42, 2),
  ])));
  const frames = [invalidUtf8MetadataFrame, tooManyToolStatusFrame];
  let idx = 0;
  f.app.provider.openTurn = mockOpenTurn(async function* () {
    yield { type: "frame", bytes: frames[idx++] };
    yield { type: "end", httpStatus: 200, grpcStatus: 0 };
  });

  for (const expectedCode of ["METADATA_INVALID_UTF8", "NATIVE_TOOL_STATUS_LIMIT"]) {
    const res = await f.api("/v1/chat/completions", {
      method: "POST", body: { model: "gemini-argon", native_search: true, messages: [{ role: "user", content: "q" }] },
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.upstream_code || body.error.code, expectedCode);
  }

  const overview = await (await f.admin("overview")).json();
  const neon = overview.modelTelemetry.byModel["gemini-neon"];
  assert.equal(neon.requests, 0);
  assert.equal(neon.failures, 0);
});

test("HTTP transport protocol failures NATIVE_FRAME_REJECTED, NATIVE_INVALID_STATUS, and NATIVE_RECEIVE_LIMIT increment telemetry protocol counter", async (t) => {
  for (const code of ["NATIVE_FRAME_REJECTED", "NATIVE_INVALID_STATUS", "NATIVE_RECEIVE_LIMIT", "NATIVE_READER_BUSY", "NATIVE_TEXT_SNAPSHOT_TOOLS_FORBIDDEN"]) {
    assert.equal(classifyTelemetryError({ code, status: 502 }), "protocol", code);
  }
  assert.equal(classifyTelemetryError({ code: "NATIVE_HTTP_REJECTED", status: 502 }), "transient");
  assert.equal(classifyTelemetryError({ code: "NATIVE_CREDENTIAL_REQUIRED", status: 503 }), "auth");

  const f = await fixture({ allowFailover: false, accountCount: 1 });
  t.after(f.close);
  const injectedCodes = ["NATIVE_FRAME_REJECTED", "NATIVE_INVALID_STATUS", "NATIVE_RECEIVE_LIMIT"];
  let idx = 0;
  f.app.provider.openTurn = mockOpenTurn(async function* () {
    throw Object.assign(new Error("synthetic transport failure"), { code: injectedCodes[idx++], status: 502 });
  });

  for (const expectedCode of injectedCodes) {
    const res = await f.api("/v1/chat/completions", {
      method: "POST", body: { model: "gemini-argon", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, expectedCode);
  }

  const overview = await (await f.admin("overview")).json();
  const neon = overview.modelTelemetry.byModel["gemini-neon"];
  assert.equal(neon.requests, 3);
  assert.equal(neon.failures, 3);
  assert.equal(neon.errorCounts.protocol, 3);
  assert.equal(neon.errorCounts.other, 0);
});

test("real native transport NATIVE_CREDENTIAL_REQUIRED guard preserves HTTP 503 and auth telemetry across Chat/Responses JSON/SSE", async () => {
  const f = await fixture({ allowFailover: false, accountCount: 1 });
  try {
    f.app.provider.authManager.getValidAccessToken = async () => "   ";
    f.app.provider.openTurn = (token, opts) =>
      openDirectTurn(token, opts, { connect() { throw new Error("unexpected network connect during credential guard test"); } });

    for (const [route, baseBody] of [
      ["/v1/chat/completions", { model: "gemini-argon", messages: [{ role: "user", content: "hi" }] }],
      ["/v1/responses", { model: "gemini-argon", input: "hi" }],
    ]) {
      for (const stream of [false, true]) {
        const res = await f.api(route, { method: "POST", body: { ...baseBody, stream } });
        assert.equal(res.status, 503);
        assert.equal((await res.json()).error.code, "NATIVE_CREDENTIAL_REQUIRED");
      }
    }

    f.app.provider.authManager.getValidAccessToken = async () => {
      throw Object.assign(new Error("missing token"), { code: "NATIVE_CREDENTIAL_REQUIRED", status: 503 });
    };
    const authThrowRes = await f.api("/v1/chat/completions", {
      method: "POST", body: { model: "gemini-argon", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(authThrowRes.status, 503);
    assert.equal((await authThrowRes.json()).error.code, "NATIVE_CREDENTIAL_REQUIRED");

    const overview = await (await f.admin("overview")).json();
    const diagnostics = await (await f.admin("diagnostics")).json();
    for (const payload of [overview, diagnostics]) {
      const neon = payload.modelTelemetry.byModel["gemini-neon"];
      assert.equal(neon.requests, 5); assert.equal(neon.failures, 5);
      assert.equal(neon.errorCounts.auth, 5); assert.equal(neon.errorCounts.transient, 0); assert.equal(neon.errorCounts.other, 0);
    }
    const accountNeon = overview.accounts[0].modelTelemetry["gemini-neon"];
    assert.equal(accountNeon.requests, 5); assert.equal(accountNeon.failures, 5);
    assert.equal(accountNeon.errorCounts.auth, 5); assert.equal(accountNeon.errorCounts.transient, 0); assert.equal(accountNeon.errorCounts.other, 0);

    // Enriched sanitized diagnostics bundle includes runtime, anonymized accountSummary & recentErrors with zero PII/secrets.
    assert.equal(diagnostics.runtime.nodeVersion, process.version);
    assert.equal(diagnostics.accountSummary.total, 1);
    assert.equal(diagnostics.accountSummary.enabled, 1);
    assert.ok(Array.isArray(diagnostics.recentErrors) && diagnostics.recentErrors.length === 5);
    assert.equal(diagnostics.recentErrors[0].errorCode, "NATIVE_CREDENTIAL_REQUIRED");
    assert.equal(diagnostics.recentErrors[0].accountId, undefined);
    assert.equal(diagnostics.recentErrors[0].id, undefined);
    const serialized = JSON.stringify(diagnostics);
    assert.doesNotMatch(serialized, /synthetic-refresh|synthetic-access|acc_1|acct_|@/i);

    // Direct unit check on buildSanitizedDiagnosticsSnapshot positive projection, redaction & prototype safety
    const { buildSanitizedDiagnosticsSnapshot } = await import("../src/gateway/diagnostics-bundle.mjs");
    const snap = buildSanitizedDiagnosticsSnapshot({
      version: "1.20.0",
      accounts: [{ status: "toString", subscription: { tier: "valueOf" }, enabled: true }],
      prefixCache: { enabled: true, hits: 2, accounts: [{ accountId: "acct_secret", entries: 2 }] },
      settings: { host: "10.0.0.42", port: 18989, timeoutMs: 90000, outboundUserAgent: "InternalClient/2.0 (tenant=PRIVATE_CANARY)", effectiveOutboundUserAgent: "InternalClient/2.0 (tenant=PRIVATE_CANARY)" },
      requests: [
        { at: 2, path: "/admin/api/playground", model: "gemini-neon", status: 200, durationMs: 50, errorCode: "NATIVE_STREAM_RESET", outputIncomplete: true, nativeEvidence: { phase: "stream", upstreamHttpStatus: 200, observedMode: 6, downgradeReason: 6, upstreamMessage: "raw secret text" } },
      ],
    });
    assert.equal(snap.accountSummary.byStatus.toString, 1);
    assert.equal(snap.accountSummary.byTier.valueOf, 1);
    assert.equal(snap.accountSummary.historyOffCount, undefined);
    assert.equal(snap.prefixCache.accounts, undefined);
    assert.equal(snap.settings.host, undefined);
    assert.equal(snap.settings.hostClass, "other");
    assert.equal(snap.settings.outboundUserAgent, undefined);
    assert.equal(snap.settings.effectiveOutboundUserAgent, undefined);
    assert.equal(snap.settings.outboundUserAgentConfigured, true);
    assert.equal(snap.settings.effectiveOutboundUserAgentIsDefault, false);
    assert.doesNotMatch(JSON.stringify(snap), /PRIVATE_CANARY|10\.0\.0\.42|acct_secret|raw secret text/);
    assert.equal(snap.recentErrors[0].path, "[other endpoint]");
    assert.equal(snap.recentErrors[0].outputIncomplete, true);
    assert.equal(snap.recentErrors[0].nativeEvidence.upstreamHttpStatus, 200);
    assert.equal(snap.recentErrors[0].nativeEvidence.observedMode, 6);
    assert.equal(snap.recentErrors[0].nativeEvidence.upstreamMessage, undefined);
  } finally {
    await f.close();
  }
});
