import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, PASSWORD as PASSWORD_FIXTURE } from "./gateway-fixture.mjs";
import { createGateway } from "../src/gateway/app.mjs";
import { PersistentConversationLedger, PERSISTENT_LEDGER_RETENTION_MARGIN_MS } from "../src/gateway/persistent-conversation-ledger.mjs";
import { DEFAULT_CONTINUATION_IDLE_TTL_MS } from "../src/gateway/continuation-cache.mjs";
import { StateStore, parsePrefixCacheEnv } from "../src/gateway/state.mjs";
import { NativeDirectProvider, normalizeChatRequest } from "../src/native-provider.mjs";
import { openDirectTurn, NATIVE_COMPATIBILITY_VERSION } from "../src/gateway/native-transport.mjs";
import { NATIVE_VERSION, NATIVE_PERSISTENT_CLIENT_VERSION } from "../native-wire/robin-current.mjs";
import { parse } from "../native-wire/protobuf.mjs";
import { buildConsumerToolInitial } from "../native-wire/consumer-tool-codec.mjs";
import http2 from "node:http2";
import { GrpcMessageReader, frameGrpcMessage } from "../native-wire/robin-current.mjs";
import { lengthDelimited as m } from "../native-wire/protobuf.mjs";

const chat = { model: "gemini-neon", messages: [{ role: "user", content: "hello" }] };
const tick = () => new Promise((r) => setTimeout(r, 10));

function fieldValues(bytes, number) {
  return parse(bytes).filter((f) => f.number === number);
}
function nestedClientVersion(initial) {
  // initial: seq -> 1000 -> 1(metadata) ; metadata field 3 -> string(1, version)
  const outer = parse(initial);
  const init = outer.find((f) => f.number === 1000);
  const inner = parse(init.payload);
  const metaField = inner.find((f) => f.number === 1);
  const meta = parse(metaField.payload);
  const versionField = meta.find((f) => f.number === 3);
  if (!versionField) return null;
  const v = parse(versionField.payload).find((f) => f.number === 1);
  return v ? v.payload.toString("utf8") : null;
}
function templateField31(initial) {
  const outer = parse(initial);
  const init = outer.find((f) => f.number === 1000);
  const inner = parse(init.payload);
  const tplField = inner.find((f) => f.number === 1001);
  const tpl = parse(tplField.payload);
  const generate = tpl.find((f) => f.number === 1);
  const fields = parse(generate.payload);
  return fields.filter((f) => f.number === 31).length;
}

async function captureWire(t, opts) {
  let frames = [];
  const server = http2.createServer();
  server.on("stream", (stream) => {
    stream.on("error", () => {});
    const reader = new GrpcMessageReader();
    const chunks = [];
    stream.on("data", (b) => chunks.push(b));
    stream.on("end", () => {
      const all = Buffer.concat(chunks);
      // test server receives raw grpc bytes; decode frames via reader fed with all data
      frames = reader.push(all);
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.concat([])))));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const connect = () => http2.connect("http://127.0.0.1:" + server.address().port);
  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic query" }], modeCategory: 8, thinkingLevel: 3, ...opts }, { connect });
  for await (const e of turn.events) { if (e.type === "end") break; }
  turn.cancel();
  return frames[0];
}


test("flag off: transport wire matches v1.18.0 mode-8 contract (field 31 omitted, current version)", async (t) => {
  const initial = await captureWire(t, {});
  assert.equal(templateField31(initial), 0);
  assert.equal(nestedClientVersion(initial), NATIVE_VERSION);
  assert.equal(NATIVE_COMPATIBILITY_VERSION, NATIVE_VERSION);
});

test("flag on: transport omits field 31 and uses persistent client version", async (t) => {
  const initial = await captureWire(t, { temporaryChat: false, clientVersion: NATIVE_PERSISTENT_CLIENT_VERSION });
  assert.equal(templateField31(initial), 0);
  assert.equal(nestedClientVersion(initial), NATIVE_PERSISTENT_CLIENT_VERSION);
  assert.equal(NATIVE_PERSISTENT_CLIENT_VERSION, NATIVE_VERSION);
});


test("provider flag off: explicit mode uses v1.18.0 temporaryChat false and no clientVersion override", async (t) => {
  const seen = [];
  const { lengthDelimited: mm, varintField: vv } = await import("../native-wire/protobuf.mjs");
  const frame = mm(1003, mm(1, Buffer.concat([mm(1, mm(2, mm(1, Buffer.from("ok")))), vv(9, 1), mm(30, Buffer.from("Used 4 Neon High model")), vv(41, 3), vv(42, 2)])));
  const provider = new NativeDirectProvider({ getValidAccessToken: async () => "tok" }, {
    openTurn: (token, opts) => { seen.push(opts); return { events: { async *[Symbol.asyncIterator]() { yield { type: "frame", bytes: frame }; yield { type: "end", httpStatus: 200, grpcStatus: 0 }; } }, cancel() {} }; },
  });
  await provider.runTurn("acc-0", normalizeChatRequest({ model: "gemini-neon", messages: [{ role: "user", content: "hi" }] }), () => {});
  assert.equal(seen[0].temporaryChat, false);
  assert.equal(Object.hasOwn(seen[0], "clientVersion"), false);
});

test("provider flag on: temporaryChat false, persistent version, observed ids recorded incl. on failure", async (t) => {
  const { lengthDelimited: mm, varintField: vv } = await import("../native-wire/protobuf.mjs");
  const observed = [];
  const convFrame = (text) => mm(1003, mm(1, Buffer.concat([
    mm(1, mm(2, mm(1, Buffer.from(text)))),
    mm(2, mm(1, Buffer.from("conv-persist-1"))),
    vv(9, 1), mm(30, Buffer.from("Used 4 Neon High model")), vv(41, 3), vv(42, 2),
  ])));
  const handleFrame = mm(1014, mm(1, mm(1, Buffer.from("conv-persist-1"))));
  // success path
  {
    const seen = [];
    const provider = new NativeDirectProvider({ getValidAccessToken: async () => "tok" }, {
      persistentChat: true,
      onConversationObserved: (acc, cid) => observed.push([acc, cid]),
      openTurn: (token, opts) => { seen.push(opts); return { events: { async *[Symbol.asyncIterator]() { yield { type: "frame", bytes: convFrame("ok") }; yield { type: "frame", bytes: handleFrame }; yield { type: "end", httpStatus: 200, grpcStatus: 0 }; } }, cancel() {} }; },
    });
    const result = await provider.runTurn("acc-9", normalizeChatRequest({ model: "gemini-neon", messages: [{ role: "user", content: "hi" }] }), () => {});
    assert.equal(seen[0].temporaryChat, false);
    assert.equal(seen[0].clientVersion, NATIVE_PERSISTENT_CLIENT_VERSION);
    assert.deepEqual(result.persistentConversationIds, ["conv-persist-1"]);
    assert.ok(observed.some(([, c]) => c === "conv-persist-1"));
  }
  // failure after observation (downgrade frame carries conv id, then rejects)
  {
    observed.length = 0;
    const badFrame = mm(1003, mm(1, Buffer.concat([
      mm(1, mm(2, mm(1, Buffer.from("x")))),
      mm(2, mm(1, Buffer.from("conv-fail-1"))),
      vv(9, 1), mm(30, Buffer.from("Used 4 Helium High model")), vv(41, 1), vv(42, 2),
    ])));
    const provider = new NativeDirectProvider({ getValidAccessToken: async () => "tok" }, {
      persistentChat: true,
      onConversationObserved: (acc, cid) => observed.push([acc, cid]),
      openTurn: () => ({ events: { async *[Symbol.asyncIterator]() { yield { type: "frame", bytes: badFrame }; yield { type: "end", httpStatus: 200, grpcStatus: 0 }; } }, cancel() {} }),
    });
    await assert.rejects(provider.runTurn("acc-9", normalizeChatRequest({ model: "gemini-neon", messages: [{ role: "user", content: "hi" }] }), () => {}));
    assert.ok(observed.some(([, c]) => c === "conv-fail-1"), "failure-path observation recorded");
  }
});

test("attribution: Helium High accepted for helium; Auto/Legacy/Flash/conflicts rejected", async (t) => {
  const { lengthDelimited: mm, varintField: vv } = await import("../native-wire/protobuf.mjs");
  const mk = (attribution, mode) => {
    const frame = mm(1003, mm(1, Buffer.concat([mm(1, mm(2, mm(1, Buffer.from("ok")))), vv(9, 1), ...(attribution ? [mm(30, Buffer.from(attribution))] : []), vv(41, mode), vv(42, 2)])));
    return new NativeDirectProvider({ getValidAccessToken: async () => "tok" }, {
      openTurn: () => ({ events: { async *[Symbol.asyncIterator]() { yield { type: "frame", bytes: frame }; yield { type: "end", httpStatus: 200, grpcStatus: 0 }; } }, cancel() {} }),
    });
  };
  const helium = normalizeChatRequest({ model: "gemini-helium", messages: [{ role: "user", content: "hi" }] });
  assert.equal((await mk("Used Helium High model", 1).runTurn("a", helium, () => {})).content, "ok");
  assert.equal((await mk("Used 4 Helium High model", 1).runTurn("a", helium, () => {})).content, "ok");
  for (const bad of ["Used Auto model", "Used Legacy model", "Used 4 Flash model", "Used 4 Neon High model", null]) {
    await assert.rejects(mk(bad, 1).runTurn("a", helium, () => {}), (e) => e.code === "MODEL_DOWNGRADE_REJECTED");
  }
  // Neon request must not accept Helium
  const neon = normalizeChatRequest({ model: "gemini-neon", messages: [{ role: "user", content: "hi" }] });
  await assert.rejects(mk("Used Helium High model", 3).runTurn("a", neon, () => {}), (e) => e.code === "MODEL_DOWNGRADE_REJECTED");
  // Anchoring: lookalike words are not helium evidence
  await assert.rejects(mk("Used HeliumHigh model", 1).runTurn("a", helium, () => {}), (e) => e.code === "MODEL_DOWNGRADE_REJECTED");
});

test("ledger: record-on-observe, persistence, startup sweep, retention ordering, backoff retention, touch", async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1_700_000_000_000;
  const deletions = [];
  let deleteResult = { ok: true };
  const make = () => new PersistentConversationLedger({
    directory: dir,
    retentionTtlMs: DEFAULT_CONTINUATION_IDLE_TTL_MS + PERSISTENT_LEDGER_RETENTION_MARGIN_MS,
    now: () => now,
    getAccessToken: async () => "tok",
    accountExists: () => true,
    deleteConversation: async (token, cid) => { deletions.push(cid); return deleteResult; },
    sweepIntervalMs: 60_000,
  });
  const ledger = make();
  ledger.start();
  // persistence file written on record
  assert.equal(ledger.record("acc-0", "conv-a"), true);
  assert.equal(ledger.snapshot().size, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "persistent-conversations.json"), "utf8"));
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.entries[0].conversationId, "conv-a");
  // touch updates lastUsedAt
  const before = saved.entries[0].lastUsedAt;
  now += 1000;
  assert.equal(ledger.touch("acc-0", "conv-a"), true);
  // settle with no live cursor deletes immediately
  ledger.settleTurn(["conv-a"]);
  await tick(); await tick();
  assert.ok(deletions.includes("conv-a"));
  assert.equal(ledger.snapshot().size, 0);
  assert.equal(ledger.snapshot().deleted, 1);
  // retention > continuation TTL
  assert.ok(PERSISTENT_LEDGER_RETENTION_MARGIN_MS > 0);
  assert.ok(DEFAULT_CONTINUATION_IDLE_TTL_MS + PERSISTENT_LEDGER_RETENTION_MARGIN_MS > DEFAULT_CONTINUATION_IDLE_TTL_MS);
  // startup sweep: pre-existing entry eligible immediately
  ledger.record("acc-0", "conv-b");
  await tick();
  const ledger2 = make();
  ledger2.start();
  await ledger2.sweep();
  await tick();
  assert.ok(deletions.includes("conv-b"), "startup-loaded entry deleted on first sweep");
  assert.equal(ledger2.snapshot().size, 0);
  await ledger2.stop();
  // Delete failures remain queued through repeated backoff.
  deleteResult = { ok: false, code: "CLEANUP_TIMEOUT" };
  const ledger3 = make();
  ledger3.start();
  ledger3.record("acc-0", "conv-c");
  ledger3.settleTurn(["conv-c"]);
  await tick(); await tick();
  assert.equal(ledger3.snapshot().failed, 1);
  assert.equal(ledger3.snapshot().size, 1, "entry kept after first failure");
  await ledger3.sweep();
  assert.equal(deletions.filter((c) => c === "conv-c").length, 1, "backoff blocks immediate retry");
  now += 31_000;
  await ledger3.sweep();
  await tick();
  assert.equal(deletions.filter((c) => c === "conv-c").length, 1, "still within retention+backoff window accounting");
  // Advance past backoff and retention repeatedly without dropping the ID.
  for (let i = 0; i < 8; i++) {
    now += 16 * 60 * 1000;
    await ledger3.sweep();
    await tick(); await tick();
  }
  assert.equal(ledger3.snapshot().size, 1, "cleanup ID retained after repeated failures");
  assert.equal(ledger3.snapshot().dropped, 0);
  await ledger3.stop();
  await ledger.stop();
});

test("ledger: missing account retains pending cleanup without deletion", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-test2-"));
  const deletions = [];
  const ledger = new PersistentConversationLedger({
    directory: dir,
    retentionTtlMs: 1000,
    getAccessToken: async () => "tok",
    accountExists: () => false,
    deleteConversation: async (t2, cid) => { deletions.push(cid); return { ok: true }; },
  });
  try {
    ledger.record("gone", "conv-gone");
    ledger.settleTurn(["conv-gone"]);
    await tick(); await tick();
    assert.equal(deletions.length, 0);
    assert.equal(ledger.snapshot().size, 1);
    assert.equal(ledger.snapshot().failed, 1);
    assert.equal(ledger.snapshot().dropped, 0);
  } finally {
    await ledger.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gateway flag on: ordinary chat omits temporaryChat at provider, ledger records + settle deletes; overview exposes counts only", async (t) => {
  const deletions = [];
  const f = await fixture({
    turns: ["Synthetic answer"],
    allowPersistentChat: true,
    deleteConversation: async (token, cid) => { deletions.push([token, cid]); return { ok: true }; },
  });
  t.after(() => f.close());
  // Disable prefix cache (ON by default since v1.18.0) so no live cursor holds the conversation.
  f.store.updateSettings({ prefixCacheEnabled: false });
  const res = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(res.status, 200);
  assert.equal(f.seen[0].temporaryChat, false);
  assert.equal(f.seen[0].clientVersion, NATIVE_PERSISTENT_CLIENT_VERSION);
  assert.ok(f.persistentLedger, "ledger exposed");
  for (let i = 0; i < 20 && !deletions.length; i++) await tick();
  assert.ok(deletions.some(([, c]) => c === "synthetic-persistent-conversation"), "settle deleted observed conversation");
  const overview = await (await f.admin("overview")).json();
  assert.equal(overview.persistentChat.enabled, true);
  assert.equal(typeof overview.persistentChat.size, "number");
  assert.ok(overview.persistentChat.deleted >= 1);
  const raw = JSON.stringify(overview.persistentChat);
  assert.ok(!raw.includes("synthetic-persistent-conversation"), "overview never exposes ids");
  assert.ok(!raw.includes("synthetic-access"), "overview never exposes tokens");
});

test("ledger: CLEANUP_NOT_FOUND drops as deleted; CLEANUP_REJECTED keeps backoff retry", async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-test3-"));
  let now = 1_700_000_000_000;
  let deleteResult = { ok: false, code: "CLEANUP_NOT_FOUND" };
  const deletions = [];
  const ledger = new PersistentConversationLedger({
    directory: dir,
    retentionTtlMs: 1000,
    now: () => now,
    getAccessToken: async () => "tok",
    accountExists: () => true,
    deleteConversation: async (token, cid) => { deletions.push(cid); return deleteResult; },
  });
  try {
    ledger.record("acc-0", "conv-nf");
    ledger.settleTurn(["conv-nf"]);
    await tick(); await tick();
    assert.equal(ledger.snapshot().size, 0, "NOT_FOUND drops entry");
    assert.equal(ledger.snapshot().deleted, 1);
    assert.equal(ledger.snapshot().failed, 0);
    deleteResult = { ok: false, code: "CLEANUP_REJECTED" };
    ledger.record("acc-0", "conv-rej");
    ledger.settleTurn(["conv-rej"]);
    await tick(); await tick();
    assert.equal(ledger.snapshot().size, 1, "REJECTED keeps entry for backoff");
    assert.equal(ledger.snapshot().failed, 1);
    assert.equal(ledger.snapshot().deleted, 1, "REJECTED is not counted as deleted");
    deleteResult = { ok: true };
    now += 60_000;
    await ledger.sweep();
    await tick(); await tick();
    assert.equal(ledger.snapshot().size, 0, "retry after backoff deletes");
  } finally {
    await ledger.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gateway playground turn settles and deletes its persistent conversation", async (t) => {
  const deletions = [];
  const f = await fixture({
    turns: ["Synthetic answer"],
    allowPersistentChat: true,
    deleteConversation: async (token, cid) => { deletions.push(cid); return { ok: true }; },
  });
  t.after(() => f.close());
  const res = await fetch(f.base + "/admin/api/playground", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: f.cookie, Origin: f.base, "X-CSRF-Token": f.csrf },
    body: JSON.stringify(chat),
  });
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  for (let i = 0; i < 20 && !deletions.length; i++) await tick();
  assert.ok(deletions.includes("synthetic-persistent-conversation"), "playground settle deleted conversation");
  await tick(); await tick();
  assert.equal(f.persistentLedger.snapshot().size, 0);
  assert.equal(f.persistentLedger.snapshot().inFlight, 0, "inFlight drained after playground settle");
});

test("custom provider: persistent mismatch rejected; injected observer wrapped into ledger", async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "gw-custom-provider-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({ directory: dir, adminPassword: PASSWORD_FIXTURE });
  const fakeProvider = { persistentChat: true, runTurn: async () => ({ content: "ok", calls: [] }) };
  assert.throws(
    () => createGateway({ store, provider: fakeProvider, allowPersistentChat: false }),
    (e) => e.code === "PROVIDER_PERSISTENT_CHAT_MISMATCH",
  );
  // flag on + injected provider: app wraps onConversationObserved into the ledger
  const deletions = [];
  const observed = [];
  const provider2 = {
    persistentChat: true,
    onConversationObserved: (acc, cid) => observed.push([acc, cid]),
    runTurn: async (accountId, body, onDelta, context) => {
      provider2.onConversationObserved(accountId, "conv-custom-1");
      throw Object.assign(new Error("synthetic failure"), { code: "NATIVE_TURN_FAILED", status: 502 });
    },
  };
  const store2 = new StateStore({ directory: dir, adminPassword: PASSWORD_FIXTURE });
  store2.data.accounts.push({ id: "acc-0", label: "Fixture", enabled: true, status: "ready", refreshToken: "synthetic", createdAt: Date.now() });
  store2.save();
  const app = createGateway({
    store: store2,
    accounts: { list: () => [{ id: "acc-0", enabled: true, status: "ready", authenticationStatus: "signed_in" }], getValidAccessToken: async () => "tok", recordProviderSuccess() {}, recordUpstreamError() {}, close() {} },
    provider: provider2,
    allowPersistentChat: true,
    allowFailover: false,
    deleteConversation: async (token, cid) => { deletions.push(cid); return { ok: true }; },
  });
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const key = store2.createKey("synthetic");
    const res = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key.key, "Content-Type": "application/json" },
      body: JSON.stringify(chat),
    });
    assert.equal(res.status, 502);
    await res.arrayBuffer();
    assert.ok(observed.some(([, c]) => c === "conv-custom-1"), "injected observer still called");
    for (let i = 0; i < 20 && !deletions.length; i++) await tick();
    assert.ok(deletions.includes("conv-custom-1"), "wrapped observer recorded into ledger and settle deleted");
  } finally {
    await app.close();
  }
});

test("gateway flag off: v1.18.0 explicit-mode wire options (temporaryChat false, no clientVersion)", async (t) => {
  const f = await fixture({ turns: ["Synthetic answer"] });
  t.after(() => f.close());
  const res = await f.api("/v1/chat/completions", { method: "POST", body: chat });
  assert.equal(res.status, 200);
  assert.equal(f.seen[0].temporaryChat, false);
  assert.equal(Object.hasOwn(f.seen[0], "clientVersion"), false);
  assert.equal(f.persistentLedger, null);
  const overview = await (await f.admin("overview")).json();
  assert.equal(overview.persistentChat.enabled, false);
});


test("ledger rejects corrupt state, storage failure and admission beyond capacity without losing IDs", async (t) => {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-safety-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "persistent-conversations.json");
  const make = (extra = {}) => new PersistentConversationLedger({directory, retentionTtlMs: 1000, getAccessToken: async () => "tok", accountExists: () => true, deleteConversation: async () => ({ok: true}), ...extra});
  fs.writeFileSync(file, "broken-json");
  assert.throws(() => make().start(), e => e.code === "PERSISTENT_LEDGER_CORRUPT");
  assert.equal(fs.readFileSync(file, "utf8"), "broken-json");
  fs.unlinkSync(file);
  const ledger = make({maxEntries: 1});
  ledger.start();
  const release = ledger.beginTurn();
  assert.throws(() => ledger.beginTurn(), e => e.code === "PERSISTENT_LEDGER_FULL");
  ledger.record("a", "tracked"); release();
  assert.throws(() => ledger.beginTurn(), e => e.code === "PERSISTENT_LEDGER_FULL");
  assert.equal(ledger.snapshot().size, 1);
  const again = ledger.beginTurn("tracked"); again();
  ledger.settleTurn(["tracked"]); await tick(); await tick();
  await ledger.stop();
  const missing = make({directory: path.join(directory, "missing")});
  assert.throws(() => missing.beginTurn(), e => e.code === "PERSISTENT_LEDGER_WRITE_FAILED");
  assert.equal(missing.snapshot().storageFailed, true);
});

test("ledger rechecks active work after token refresh and balances repeated records", async (t) => {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-race-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let resume, calls = 0;
  const token = new Promise(resolve => { resume = resolve; });
  const ledger = new PersistentConversationLedger({directory, retentionTtlMs: 1000, getAccessToken: () => token, accountExists: () => true, deleteConversation: async () => { calls++; return {ok: true}; }});
  ledger.record("a", "same"); ledger.settleTurn(["same"]);
  ledger.record("a", "same"); ledger.record("a", "same");
  resume("tok"); await tick(); await tick();
  assert.equal(calls, 0, "delete must not race a newly active turn");
  ledger.settleTurn(["same", "same"]); await tick(); await tick();
  assert.equal(calls, 1); assert.equal(ledger.snapshot().inFlight, 0);
  await ledger.stop();
});


test("ledger expires idle reusable conversations only after retention and evicts the cursor before deletion", async (t) => {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-expiry-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = 10000, live = true;
  const events = [];
  const ledger = new PersistentConversationLedger({directory, retentionTtlMs: 1000, now: () => now,
    getAccessToken: async () => "tok", accountExists: () => true,
    isLiveConversation: () => live,
    evictConversation: () => { live = false; events.push("evict"); },
    deleteConversation: async () => { events.push("delete"); return {ok: true}; },
  });
  ledger.record("a", "retained"); ledger.settleTurn(["retained"]);
  now += 999; await ledger.sweep(); assert.deepEqual(events, []);
  now += 1; await ledger.sweep(); assert.deepEqual(events, ["evict", "delete"]);
  assert.equal(ledger.snapshot().size, 0); await ledger.stop();
});


test("ledger shutdown drains an existing sweep and stops starting work at the flush deadline", async (t) => {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-drain-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  let now = 1000, releaseToken, calls = 0;
  const token = new Promise(resolve => { releaseToken = resolve; });
  const ledger = new PersistentConversationLedger({directory, retentionTtlMs: 1, now: () => now,
    getAccessToken: () => token, accountExists: () => true,
    deleteConversation: async () => {calls++; return {ok: true};}, isLiveConversation: () => true,
  });
  ledger.record("a", "one");ledger.record("a", "two");ledger.settleTurn(["one", "two"]);
  now += 10;const sweep = ledger.sweep();const closing = ledger.stop({flushTimeoutMs: 15});
  now += 20;releaseToken("tok");await closing;await sweep;await tick();
  assert.equal(calls, 0);assert.equal(ledger.snapshot().size, 2);
});


test("gateway startup cleanup has initialized accounts and shutdown closes accounts after a storage error", async (t) => {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || "/tmp", "ledger-startup-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const file = path.join(directory, "persistent-conversations.json");
  fs.writeFileSync(file, JSON.stringify({version: 1, entries: [{accountId: "acc-0", conversationId: "startup", lastUsedAt: 1}]}));
  const store = new StateStore({directory, adminPassword: PASSWORD_FIXTURE});
  store.data.accounts.push({id: "acc-0", enabled: true, status: "ready", refreshToken: "synthetic", createdAt: Date.now()});store.save();
  let deleted = 0;
  const accounts = {list: () => [{id: "acc-0", enabled: true, status: "ready"}], getValidAccessToken: async () => "tok", close() {}};
  const app = createGateway({store, accounts, allowPersistentChat: true, deleteConversation: async () => {deleted++; return {ok: true};}});
  await app.listen({host: "127.0.0.1", port: 0});
  for (let i = 0; i < 20 && app.persistentLedger.snapshot().size; i++) await tick();
  assert.equal(deleted, 1);assert.equal(app.persistentLedger.snapshot().failed, 0);
  let closed = false;
  const closeAccounts = app.accounts.close.bind(app.accounts);
  app.accounts.close = async () => {closed = true; await closeAccounts();};
  fs.rmSync(file, {force: true});fs.mkdirSync(file);
  await assert.rejects(app.close(), e => e.code === "PERSISTENT_LEDGER_WRITE_FAILED");assert.equal(closed, true);
});
