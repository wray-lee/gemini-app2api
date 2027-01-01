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
