// Opt-in GATEWAY_STREAM_TOOL_CALLS: publish a validated caller tool call before the
// native turn ends, while the default keeps holding calls until the final snapshot.
import test from "node:test";
import assert from "node:assert/strict";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import { parseStreamToolCallsEnv } from "../src/gateway/http-utils.mjs";
import { fixture, tools } from "./gateway-fixture.mjs";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";

const call = key => "```tool_call\n" + JSON.stringify({ name: "fixture_lookup", arguments: { key } }) + "\n```\n";
const snapshot = (text, { id = "synthetic-id", complete = false, mode = 3 } = {}) => ({
  type: "frame",
  bytes: m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from(id)), ...(text === null ? [] : [m(2, m(1, Buffer.from(text)))])])),
    m(30, Buffer.from("Used 4 Neon High model")),
    v(9, Number(complete)), v(41, mode), v(42, 2),
  ]))),
});
const end = { type: "end", httpStatus: 200, grpcStatus: 0 };
const request = { model: "gemini-argon", messages: [{ role: "user", content: "Continue." }], tools };

test("GATEWAY_STREAM_TOOL_CALLS parses strictly and defaults off", () => {
  assert.equal(parseStreamToolCallsEnv(undefined), false);
  assert.equal(parseStreamToolCallsEnv(""), false);
  assert.equal(parseStreamToolCallsEnv("0"), false);
  assert.equal(parseStreamToolCallsEnv("1"), true);
  assert.throws(() => parseStreamToolCallsEnv("yes"), { code: "INVALID_STREAM_TOOL_CALLS" });
});

test("default keeps a closed tool call unpublished until the final snapshot", async () => {
  const emitted = [];
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "synthetic-only" },
    { openTurn: () => ({ events: (async function* () {
      yield snapshot(call("draft"));
      yield snapshot(call("draft"), { complete: true });
      yield end;
    })(), cancel() {} }) },
  );
  const result = await provider.runTurn("synthetic", request, d => emitted.push(d), { incrementalOutput: true, deferToolCalls: true });
  assert.equal(result.calls.length, 1);
  assert.equal(emitted.filter(x => x.call).length, 1);
  assert.equal(emitted.filter(x => x.call).at(-1).call.function.arguments, "{\"key\":\"draft\"}");
});

test("deferToolCalls:false publishes the validated call as soon as its fence closes", async () => {
  const emitted = [];
  let sawCallBeforeEnd = false;
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "synthetic-only" },
    { openTurn: () => ({ events: (async function* () {
      yield snapshot(call("early"));
      sawCallBeforeEnd = emitted.some(x => x.call);
      yield snapshot(call("early"), { complete: true });
      yield end;
    })(), cancel() {} }) },
  );
  const result = await provider.runTurn("synthetic", request, d => emitted.push(d), { incrementalOutput: true, deferToolCalls: false });
  assert.equal(sawCallBeforeEnd, true, "call must be delivered before the turn ends");
  assert.equal(result.calls.length, 1);
  assert.equal(emitted.filter(x => x.call).length, 1, "call must not be delivered twice");
});

test("gateway switch: both modes deliver exactly one validated tool_calls over SSE", async t => {
  const mk = () => ({
    openTurn: () => ({
      events: (async function* () {
        yield snapshot(call("live"));
        yield snapshot(call("live"), { complete: true });
        yield end;
      })(),
      cancel() {},
    }),
  });
  for (const streamToolCalls of [false, true]) {
    const f = await fixture({ allowFailover: false, streamToolCalls });
    t.after(f.close);
    f.app.provider.openTurn = mk().openTurn;
    const res = await f.api("/v1/chat/completions", { method: "POST",
      body: { model: request.model, stream: true, tools, messages: request.messages } });
    assert.equal(res.status, 200);
    const wire = await res.text();
    // Both modes must deliver exactly one validated call with the right arguments.
    const chunks = wire.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
    const calls = chunks.flatMap(c => c.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].function.arguments, "{\"key\":\"live\"}");
    const finishes = chunks.filter(c => c.choices?.[0]?.finish_reason === "tool_calls");
    assert.equal(finishes.length, 1);
  }
});

test("Admin setting streamToolCalls overrides the startup default live", async t => {
  const seen = [];
  const f = await fixture({ allowFailover: false });
  t.after(f.close);
  const original = f.app.provider.runTurn?.bind(f.app.provider);
  f.app.provider.runTurn = (...args) => {
    seen.push(args.at(-1)?.deferToolCalls);
    return original(...args);
  };
  const send = () => f.api("/v1/chat/completions", { method: "POST",
    body: { model: request.model, stream: true, tools, messages: request.messages } });

  // 1. Startup default: calls are held until the final snapshot.
  assert.equal((await send()).status, 200);
  assert.equal(seen.at(-1), true, "default must defer tool calls");

  // 2. Toggle ON through the Admin API, no restart.
  const patch = await f.admin("settings", { method: "PATCH", body: { streamToolCalls: true } });
  assert.equal(patch.status, 200);
  assert.equal((await patch.json()).streamToolCalls, true);
  assert.equal((await send()).status, 200);
  assert.equal(seen.at(-1), false, "enabled setting must publish tool calls early");

  // 3. Toggle back OFF.
  assert.equal((await f.admin("settings", { method: "PATCH", body: { streamToolCalls: false } })).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal(seen.at(-1), true, "disabling must restore deferral");
});

test("streamToolCalls is validated as a boolean setting", async t => {
  const f = await fixture({ allowFailover: false });
  t.after(f.close);
  assert.equal((await f.admin("settings", { method: "PATCH", body: { streamToolCalls: "yes" } })).status, 400);
  const effective = await (await f.admin("settings")).json();
  assert.equal(effective.streamToolCalls, false);
  assert.equal(effective.settings?.streamToolCalls ?? effective.streamToolCalls, false);
});

test("a silent stall returns zero-progress NATIVE_TURN_TIMEOUT that is retryable transport", async t => {
  const f = await fixture({ allowFailover: true, allowAutomaticRecovery: true, accountCount: 2 });
  t.after(f.close);
  f.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      yield { type: "headers", httpStatus: 200 };
      await new Promise(() => {});
    })(),
  });
  const { automaticRecoveryKind } = await import("../src/gateway/automatic-recovery.mjs");
  let stallErr = null;
  try {
    await f.app.provider.runTurn("acc-0",
      { model: "gemini-argon", messages: [{ role: "user", content: "stall" }] },
      () => {}, { incrementalOutput: true, preProgressTimeoutMs: 40 });
  } catch (err) { stallErr = err; }
  assert.equal(stallErr?.code, "NATIVE_TURN_TIMEOUT");
  assert.equal(stallErr?.status, 504);
  assert.equal(stallErr?.hadGenerationProgress, false);
  assert.equal(automaticRecoveryKind(stallErr, "gemini-argon"), "transport");
});

test("a chat keepalive is a real non-ping data event that never commits output", async t => {
  const f = await fixture({ allowFailover: true, allowAutomaticRecovery: true, accountCount: 2, keepaliveHeadersDelayMs: 10 });
  t.after(f.close);
  f.store.data.settings.timeoutMs = 400;
  f.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () { await new Promise(() => {}); })(),
  });
  const res = await f.api("/v1/chat/completions", { method: "POST",
    body: { model: "gemini-argon", stream: true, messages: [{ role: "user", content: "hi" }] } });
  const wire = await res.text();
  // The keepalive frame is a chat.completion.chunk with an empty delta and no content.
  const frames = wire.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
  const keepalives = frames.filter(x => x.choices?.[0]?.delta && Object.keys(x.choices[0].delta).length === 0);
  assert.ok(keepalives.length >= 1, "expected an empty-delta keepalive chunk");
  assert.ok(frames.every(x => x.choices?.[0]?.delta?.content === undefined), "keepalive must not publish content");
  assert.match(wire, /GENERATION_FAILED|NATIVE_TURN_TIMEOUT/);
});

test("automaticRecoveryKind treats a zero-progress 504 as retryable transport", async () => {
  const { automaticRecoveryKind } = await import("../src/gateway/automatic-recovery.mjs");
  const timeout = (extra = {}, evidence = {}) => ({
    code: "NATIVE_TURN_TIMEOUT", status: 504,
    nativeEvidence: { phase: "read", nativeRefusalPresent: false, upstreamHttpStatus: 200, grpcStatus: 0, ...evidence },
    ...extra,
  });
  assert.equal(automaticRecoveryKind(timeout({ hadGenerationProgress: false }), "gemini-neon"), "transport");
  // Output already published, refusal evidence, or no zero-progress proof stay terminal.
  assert.equal(automaticRecoveryKind(timeout(), "gemini-neon"), null);
  assert.equal(automaticRecoveryKind(timeout({ hadGenerationProgress: true }), "gemini-neon"), null);
  assert.equal(automaticRecoveryKind(timeout({ hadGenerationProgress: false, requestDeadlineExceeded: true }), "gemini-neon"), null);
  assert.equal(automaticRecoveryKind(timeout({ hadGenerationProgress: false }, { nativeRefusalPresent: true }), "gemini-neon"), null);
  assert.equal(automaticRecoveryKind(timeout({ hadGenerationProgress: false }, { nativeTextBytes: 12 }), "gemini-neon"), null);
});

test("a same-id rewrite of the last bytes is absorbed instead of failing the turn", async t => {
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true });
  t.after(f.close);
  // Snapshot A then B: B rewrites the last 186 bytes of text the client already saw
  // (the shape that used to fail as NON_MONOTONIC_NATIVE_RESPONSE at snapshot_stream).
  const head = "Derivation. " + "x".repeat(2400);
  const a = head + "y".repeat(186);
  const b = head + "Z".repeat(186) + "w".repeat(94);
  let attempts = 0;
  f.app.provider.openTurn = () => {
    attempts++;
    return {
      cancel() {},
      events: (async function* () {
        yield snapshot(a, { id: "same-id", complete: false });
        yield snapshot(b, { id: "same-id", complete: true });
        yield end;
      })(),
    };
  };
  const res = await f.api("/v1/chat/completions", { method: "POST",
    body: { model: "gemini-argon", stream: true, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const wire = await res.text();
  assert.equal(attempts, 1, "a recoverable rewrite must not need another attempt");
  assert.doesNotMatch(wire, /NON_MONOTONIC_NATIVE_RESPONSE/);
  const chunks = wire.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
  const text = chunks.flatMap(c => c.choices ?? []).map(c => c.delta?.content ?? "").join("");
  assert.equal(text, b, "the delivered text must equal the final snapshot exactly");
});

test("a same-id rewrite inside a published tool call is absorbed", async t => {
  // Live failures: streamToolCalls publishes the validated call as soon as its fence
  // closes; Gemini App then restates the same fence with revised arguments while the
  // prose before it stays intact. The delivered call cannot be retracted, so the turn
  // must complete with the call the caller already holds instead of failing.
  const head = "I will look that up. " + "p".repeat(1800);
  const draft = head + call("draft");
  const final = "I will look that up. " + "p".repeat(1800) + call("refined");
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true, streamToolCalls: true });
  t.after(f.close);
  let attempts = 0;
  f.app.provider.openTurn = () => {
    attempts++;
    return {
      cancel() {},
      events: (async function* () {
        yield snapshot(draft, { complete: false });
        yield snapshot(final, { complete: true });
        yield end;
      })(),
    };
  };
  const res = await f.api("/v1/chat/completions", { method: "POST",
    body: { model: "gemini-argon", stream: true, tools, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const wire = await res.text();
  assert.equal(attempts, 1, "an absorbable rewrite must not need another attempt");
  assert.doesNotMatch(wire, /NON_MONOTONIC_NATIVE_RESPONSE/);
  const chunks = wire.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
  const delivered = chunks.flatMap(c => c.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []);
  assert.equal(delivered.length, 1, "the call must be delivered exactly once");
  assert.equal(JSON.parse(delivered[0].function.arguments).key, "draft",
    "the call the caller already received is kept");
});

test("a same-id rewrite that changes the tool name still fails closed", async t => {
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true, streamToolCalls: true });
  t.after(f.close);
  const other = name => "```tool_call\n" + JSON.stringify({ name, arguments: { key: "x" } }) + "\n```\n";
  f.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      yield snapshot(other("fixture_lookup"), { complete: false });
      yield snapshot(other("fixture_other"), { complete: true });
      yield end;
    })(),
  });
  const res = await f.api("/v1/chat/completions", { method: "POST",
    body: { model: "gemini-argon", stream: true, tools, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const wire = await res.text();
  assert.match(wire, /NON_MONOTONIC_NATIVE_RESPONSE/);
});

test("a rewrite just above the prefix gate is absorbed, not published in full", async t => {
  // Live failure shape: 2202 bytes of prose were published and the rewrite landed 70 bytes
  // from the end, below the old 2048 + 512 holdback threshold.
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true });
  t.after(f.close);
  const head = "D".repeat(2132);
  const a = head + "y".repeat(70);
  const b = head + "Z".repeat(70) + "tail".repeat(10);
  let attempts = 0;
  f.app.provider.openTurn = () => {
    attempts++;
    return {
      cancel() {},
      events: (async function* () {
        yield snapshot(a, { id: "same-id", complete: false });
        yield snapshot(b, { id: "same-id", complete: true });
        yield end;
      })(),
    };
  };
  const res = await f.api("/v1/chat/completions", { method: "POST",
    body: { model: "gemini-argon", stream: true, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const wire = await res.text();
  assert.equal(attempts, 1);
  assert.doesNotMatch(wire, /NON_MONOTONIC_NATIVE_RESPONSE/);
  const chunks = wire.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
  const text = chunks.flatMap(c => c.choices ?? []).map(c => c.delta?.content ?? "").join("");
  assert.equal(text, b);
});

test("every chat chunk carries the id the first chunk committed", async t => {
  // Keepalives are written during the comments_only phase, before the provider identity
  // arrives. The provider identity then carries its own id, which used to rewrite the id
  // of every later chunk mid-stream (issue #101 review point 1).
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false, keepaliveHeadersDelayMs: 10 });
  t.after(f.close);
  f.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      await new Promise(r => setTimeout(r, 80));
      yield snapshot("Second try", { complete: true });
      yield end;
    })(),
  });
  const res = await f.api("/v1/chat/completions", { method: "POST",
    body: { model: "gemini-argon", stream: true, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const wire = await res.text();
  const frames = wire.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
  assert.ok(frames.length >= 3, `expected keepalive + data frames, saw ${frames.length}`);
  const ids = [...new Set(frames.map(x => x.id))];
  assert.equal(ids.length, 1, `one stream must carry one id, saw ${ids.join(", ")}`);
  assert.ok(frames.some(x => x.choices?.[0]?.delta?.content === "Second try"));
});

test("tail holdback window scales with output and stays capped", async () => {
  const { tailHoldUtf8Bytes, STREAM_TAIL_HOLD_MIN_COMMIT_BYTES, STREAM_TAIL_HOLD_SMALL_BYTES,
    STREAM_TAIL_HOLD_MEDIUM_BYTES, STREAM_TAIL_HOLD_LARGE_BYTES } = await import("../src/gateway/native-stream-buffer.mjs");
  assert.equal(tailHoldUtf8Bytes(2048), 0, "below the commit boundary nothing is held");
  assert.equal(tailHoldUtf8Bytes(STREAM_TAIL_HOLD_MIN_COMMIT_BYTES), STREAM_TAIL_HOLD_SMALL_BYTES);
  assert.equal(tailHoldUtf8Bytes(8191), STREAM_TAIL_HOLD_SMALL_BYTES);
  assert.equal(tailHoldUtf8Bytes(8192), STREAM_TAIL_HOLD_MEDIUM_BYTES);
  assert.equal(tailHoldUtf8Bytes(24576), STREAM_TAIL_HOLD_LARGE_BYTES);
  assert.equal(tailHoldUtf8Bytes(10_000_000), STREAM_TAIL_HOLD_LARGE_BYTES, "window stays capped");
});
