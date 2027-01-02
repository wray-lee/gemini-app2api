import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import http2 from "node:http2";
import zlib from "node:zlib";
import { EventEmitter } from "node:events";
import {
  openDirectTurn,
  NATIVE_COMPATIBILITY_VERSION,
  DEFAULT_HTTP2_CONNECT_TIMEOUT_MS,
  DEFAULT_HTTP2_PING_INTERVAL_MS,
  MAX_HTTP2_PING_INTERVAL_MS,
  HTTP2_PING_INTERVAL_ENV,
  GZIP_MIN_FRAME_BYTES,
  parseHttp2PingIntervalEnv,
  resolveHttp2PingIntervalMs,
  resolveConnectTimeoutMs,
  resolveRequestGzip,
} from "../src/gateway/native-transport.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import { automaticRecoveryKind } from "../src/gateway/automatic-recovery.mjs";
import {
  GrpcMessageReader,
  frameGrpcMessage,
  NATIVE_VERSION,
} from "../native-wire/robin-current.mjs";
import { DEFAULT_OUTBOUND_USER_AGENT, connectHttp2 } from "../src/gateway/outbound-proxy.mjs";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";
import { buildConsumerToolInitial } from "../native-wire/consumer-tool-codec.mjs";
import { field, scalar, serverFor, makeFakeH2Client } from "./helpers/gateway-core-helpers.mjs";

async function pingServerFor(t, onStream) {
  let pingsReceived = 0;
  const server = http2.createServer();
  server.on("session", (session) => session.on("ping", () => { pingsReceived++; }));
  server.on("stream", onStream);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return {
    connect: () => http2.connect(`http://127.0.0.1:${server.address().port}`),
    getPings: () => pingsReceived,
  };
}

test("product transport sends exactly three native frames and half-closes prompt-only input", async (t) => {
  const prevUa = process.env.GEMINI_USER_AGENT;
  delete process.env.GEMINI_USER_AGENT;
  t.after(() => { if (prevUa === undefined) delete process.env.GEMINI_USER_AGENT; else process.env.GEMINI_USER_AGENT = prevUa; });
  let frames, ended = false;
  const connect = await serverFor(t, (stream, headers) => {
    assert.equal(headers[":path"], "/assistant.mobile.robin.RobinService/ProcessQuery");
    assert.equal(headers["grpc-timeout"], "180000m");
    assert.equal(headers["user-agent"], "node");
    assert.equal(headers["x-client-pctx"], undefined);
    const reader = new GrpcMessageReader();
    frames = [];
    stream.on("data", (b) => frames.push(...reader.push(b)));
    stream.on("end", () => {
      ended = true;
      reader.finish();
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.concat([v(9, 1), v(41, 8)])))));
    });
  });
  const raw = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic query" }], modeCategory: 8, thinkingLevel: 3 }, { connect });
  const events = [];
  for await (const event of raw.events) {
    events.push(event);
    if (event.type === "end") break;
  }
  raw.cancel();
  assert.equal(ended, true);
  assert.equal(frames.length, 3);
  const initial = field(frames[0], 1000), template = field(field(initial, 1001), 1);
  assert.equal(scalar(field(template, 47)), 8);
  assert.equal(scalar(field(template, 48)), 3);
  assert.equal(scalar(field(template, 55)), 0);
  assert.equal(scalar(field(template, 56)), 0);
  assert.equal(field(template, 31), undefined, "explicit modes must omit temporaryChat (upstream forces Auto when field 31 is set)");
  assert.equal(field(initial, 1009), undefined);
  assert.equal(field(initial, 1013), undefined);
  const metadata = field(initial, 1);
  assert.deepEqual(field(template, 13), metadata, "outer and generate metadata must match");
  assert.equal(NATIVE_COMPATIBILITY_VERSION, "1.159.4.1815");
  assert.equal(NATIVE_COMPATIBILITY_VERSION, NATIVE_VERSION);
  assert.equal(DEFAULT_OUTBOUND_USER_AGENT, "node");
  assert.equal(field(field(metadata, 3), 1).toString(), NATIVE_COMPATIBILITY_VERSION);
  assert.equal(scalar(field(metadata, 4)), 21);
  assert.match(field(metadata, 23).toString(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(events.at(-1).grpcStatus, 0);
  assert.equal(events.at(-1).httpStatus, 200);
});

for (const [status, code] of [
  [429, "NATIVE_QUOTA_EXHAUSTED"],
  [401, "NATIVE_PERMISSION_OR_AUTH"],
  [403, "NATIVE_PERMISSION_OR_AUTH"],
  [503, "NATIVE_UPSTREAM_UNAVAILABLE"],
]) {
  test("real local HTTP2 status classification " + status, async (t) => {
    const connect = await serverFor(t, (stream) => {
      stream.on("error", () => {});
      stream.respond({ ":status": status });
      stream.end();
    });
    const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic query" }] }, { connect });
    await assert.rejects(async () => { for await (const _e of turn.events) {} }, (e) => e.code === code && e.status === status);
    turn.cancel();
  });
}

test("abort before connect is rejected; cancelled native calls cannot remain pending", async () => {
  let connects = 0;
  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () => openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "fixture" }], signal: controller.signal }, { connect: () => { connects++; } }),
    (e) => e.code === "REQUEST_CANCELLED",
  );
  assert.equal(connects, 0);
});

test("truncated actual gRPC frame is rejected rather than successful empty completion", async (t) => {
  const connect = await serverFor(t, (stream) => {
    stream.on("error", () => {});
    stream.respond({ ":status": 200 });
    stream.end(Buffer.from([0, 0, 0, 0, 5, 1]));
  });
  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic query" }] }, { connect });
  await assert.rejects(async () => { for await (const _e of turn.events) {} }, (e) => e.code === "NATIVE_FRAME_REJECTED");
  turn.cancel();
});

test("real local HTTP2 captures the decoded Google error header without interpreting it", async (t) => {
  const message = "com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  const connect = await serverFor(t, (stream) => {
    stream.on("error", () => {});
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "9", "grpc-message": encodeURIComponent(message) }));
    stream.end();
  });
  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic query" }] }, { connect });
  try {
    for await (const e of turn.events) if (e.type === "end") break;
    assert.equal(turn.getSafeStatus().httpStatus, 200);
    assert.equal(turn.getSafeStatus().grpcStatus, 9);
    assert.equal(turn.getSafeStatus().grpcMessage, message);
  } finally {
    turn.cancel();
  }
});

test("HTTP 200 with trailer gRPC 14 captures UNAVAILABLE evidence cleanly", async (t) => {
  const connect = await serverFor(t, (stream) => {
    stream.on("error", () => {});
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "14", "grpc-message": encodeURIComponent("503:Service Unavailable") }));
    stream.end();
  });
  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic query" }] }, { connect });
  try {
    for await (const e of turn.events) if (e.type === "end") break;
    assert.equal(turn.getSafeStatus().httpStatus, 200);
    assert.equal(turn.getSafeStatus().grpcStatus, 14);
    assert.equal(turn.getSafeStatus().grpcMessage, "503:Service Unavailable");
  } finally {
    turn.cancel();
  }
});

test("combined HTTP 503 and gRPC headers preserve gRPC evidence and enforce conflict precedence through provider", async (t) => {
  let responseHeaders;
  const connect = await serverFor(t, (stream) => {
    stream.on("error", () => {});
    stream.resume();
    stream.on("end", () => { stream.respond(responseHeaders); stream.end(); });
  });
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "synthetic-token" },
    { openTurn: (token, options) => openDirectTurn(token, options, { connect }), timeoutMs: 1000 },
  );

  responseHeaders = { ":status": 503, "grpc-status": "14", "grpc-message": encodeURIComponent("503:Service Unavailable") };
  await assert.rejects(
    provider.runTurn("synthetic", { model: "gemini-argon", messages: [{ role: "user", content: "Synthetic query" }] }),
    (err) => {
      assert.equal(err.code, "NATIVE_UPSTREAM_UNAVAILABLE"); assert.equal(err.status, 503);
      assert.equal(err.nativeEvidence.upstreamHttpStatus, 503); assert.equal(err.nativeEvidence.grpcStatus, 14);
      assert.equal(err.nativeEvidence.upstreamMessage, "503:Service Unavailable");
      assert.equal(automaticRecoveryKind(err, "gemini-argon"), "transport");
      return true;
    },
  );

  responseHeaders = { ":status": 503, "grpc-status": "13", "grpc-message": encodeURIComponent("Internal edge error") };
  await assert.rejects(
    provider.runTurn("synthetic", { model: "gemini-argon", messages: [{ role: "user", content: "Synthetic query" }] }),
    (err) => {
      assert.equal(err.code, "NATIVE_TURN_FAILED"); assert.equal(err.status, 502);
      assert.equal(err.nativeEvidence.upstreamHttpStatus, 503); assert.equal(err.nativeEvidence.grpcStatus, 13);
      assert.equal(err.nativeEvidence.upstreamMessage, "Internal edge error");
      assert.equal(automaticRecoveryKind(err, "gemini-argon"), null);
      return true;
    },
  );
});

test("configured native deadline is sent as bounded standard gRPC milliseconds", async (t) => {
  let observed;
  const connect = await serverFor(t, (stream, headers) => {
    observed = headers["grpc-timeout"];
    stream.on("error", () => {});
    stream.resume();
    stream.on("end", () => { stream.respond({ ":status": 200, "grpc-status": "0" }); stream.end(); });
  });
  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic deadline request" }], timeoutMs: 1234 }, { connect });
  try {
    for await (const e of turn.events) if (e.type === "end") break;
  } finally {
    turn.cancel();
  }
  assert.equal(observed, "1234m");
  assert.match(observed, /^[0-9]{1,8}m$/);
  let called = false;
  assert.throws(
    () => openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "Synthetic" }], timeoutMs: 600001 }, { connect: () => { called = true; } }),
    (e) => e.code === "INVALID_TIMEOUT",
  );
  assert.equal(called, false);
});

test("mid-stream peer TCP FIN and TCP RST do not throw ERR_HTTP2_SOCKET_UNBOUND and surface recoverable transport errors", async (t) => {
  for (const mode of ["fin", "rst"]) {
    let rawSocket = null;
    const server = http2.createServer();
    server.on("connection", (sock) => { rawSocket = sock; });
    server.on("stream", (stream) => {
      stream.on("error", () => {});
      stream.resume();
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      setImmediate(() => { if (mode === "fin") rawSocket?.end(); else rawSocket?.destroy(); });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => new Promise((r) => server.close(r)));

    const connect = () => http2.connect(`http://127.0.0.1:${server.address().port}`);
    const provider = new NativeDirectProvider(
      { getValidAccessToken: async () => "synthetic-token" },
      { openTurn: (token, options) => openDirectTurn(token, options, { connect }), timeoutMs: 1000 },
    );

    await assert.rejects(
      provider.runTurn("synthetic", { model: "gemini-argon", messages: [{ role: "user", content: `Synthetic ${mode} drop` }] }),
      (err) => {
        assert.notEqual(err.code, "ERR_HTTP2_SOCKET_UNBOUND");
        assert.equal(err.status, 502);
        assert.ok(["NATIVE_STREAM_CLOSED_EARLY", "NATIVE_STREAM_RESET"].includes(err.code), `Unexpected error code for ${mode}: ${err.code}`);
        assert.equal(automaticRecoveryKind(err, "gemini-argon"), "transport");
        return true;
      },
    );
  }
});

test("native HTTP/2 transport sends periodic PING keepalive frames during silent thinking turns", async (t) => {
  assert.equal(DEFAULT_HTTP2_PING_INTERVAL_MS, 15_000);
  const { connect, getPings } = await pingServerFor(t, (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    const deadline = Date.now() + 1500;
    const waitForPings = () => {
      if (getPings() >= 2 || Date.now() >= deadline) {
        stream.write(frameGrpcMessage(m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from("Alive")))), v(9, 1), m(30, Buffer.from("Used 4 Neon High model")), v(41, 3), v(42, 2)])))));
        stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
        stream.end();
        return;
      }
      setTimeout(waitForPings, 10);
    };
    setTimeout(waitForPings, 60);
  });

  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, timeoutMs: 2000 }, { connect });
  const events = [];
  try {
    for await (const ev of turn.events) events.push(ev);
  } finally {
    turn.cancel();
  }
  assert.equal(events.at(-1).type, "end");
  assert.ok(getPings() >= 2, `Expected >= 2 HTTP/2 PING keepalives during silent turn, got ${getPings()}`);
});

test("keepalive PING is idle-gated: active inbound DATA suppresses periodic PINGs", async (t) => {
  const { connect, getPings } = await pingServerFor(t, (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    let chunks = 0;
    const ticker = setInterval(() => {
      chunks++;
      stream.write(frameGrpcMessage(m(1003, Buffer.from("Alive " + chunks))));
      if (chunks < 8) return;
      clearInterval(ticker);
      stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end();
    }, 10);
    stream.on("close", () => clearInterval(ticker));
  });

  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, timeoutMs: 4000 }, { connect });
  try {
    for await (const _event of turn.events) void _event;
  } finally {
    turn.cancel();
  }
  assert.equal(getPings(), 0, "inbound application DATA must suppress keepalive PINGs");
  assert.ok(turn.getSafeStatus().pingSentCount === 0, "no PING was sent while data flowed");
});

test("GATEWAY_HTTP2_PING_INTERVAL_MS is bounded, validated and 0 disables keepalive PING", async (t) => {
  assert.equal(DEFAULT_HTTP2_PING_INTERVAL_MS, 15_000);
  assert.equal(resolveHttp2PingIntervalMs({}), 15_000);
  assert.equal(resolveHttp2PingIntervalMs({ [HTTP2_PING_INTERVAL_ENV]: "0" }), 0);
  assert.equal(resolveHttp2PingIntervalMs({ [HTTP2_PING_INTERVAL_ENV]: "60000" }), 60_000);
  assert.equal(resolveHttp2PingIntervalMs({ [HTTP2_PING_INTERVAL_ENV]: " 300000 " }), MAX_HTTP2_PING_INTERVAL_MS);
  assert.equal(resolveHttp2PingIntervalMs({ [HTTP2_PING_INTERVAL_ENV]: "1000" }), 1_000);
  for (const bad of ["-1", "1.5", "abc", "15s", "15", "30", "999", "300001", "9999999", " "]) {
    assert.throws(() => parseHttp2PingIntervalEnv(bad), { code: "INVALID_HTTP2_PING_INTERVAL" }, bad);
  }
  assert.equal(parseHttp2PingIntervalEnv(undefined), undefined);
  assert.equal(parseHttp2PingIntervalEnv(""), undefined);

  const { connect, getPings } = await pingServerFor(t, (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    setTimeout(() => {
      stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.from("Alive")))));
    }, 120);
  });
  const previous = process.env[HTTP2_PING_INTERVAL_ENV];
  process.env[HTTP2_PING_INTERVAL_ENV] = "0";
  t.after(() => { if (previous === undefined) delete process.env[HTTP2_PING_INTERVAL_ENV]; else process.env[HTTP2_PING_INTERVAL_ENV] = previous; });
  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], timeoutMs: 2000 }, { connect });
  try {
    for await (const _event of turn.events) void _event;
  } finally {
    turn.cancel();
  }
  assert.equal(getPings(), 0, "GATEWAY_HTTP2_PING_INTERVAL_MS=0 disables periodic PINGs");
});

test("native HTTP/2 PING ACK watchdog fails unresponsive peers, ignores local ping()=false, and respects active inbound data", async () => {
  // 1. Unacked PING with zero inbound traffic fails quickly with NATIVE_CONNECTION_FAILED.
  const dead = makeFakeH2Client(() => true);
  const deadTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, pingTimeoutMs: 50, timeoutMs: 3000 }, { connect: () => dead.client });
  const t0 = Date.now();
  const loopHold = setTimeout(() => {}, 3000);
  try {
    await assert.rejects(async () => { for await (const _ev of deadTurn.events) {} }, err => err.code === "NATIVE_CONNECTION_FAILED");
  } finally {
    clearTimeout(loopHold);
  }
  assert.ok(Date.now() - t0 < 1000, "unresponsive peer must fail well before 3s timeoutMs");

  // 2. client.connecting=true skips PING and late callback from ping()=false must NOT disarm ping #2's watchdog.
  let pingsWhileConnecting = 0, bpCallCount = 0, staleCallbackRanAfterPing2 = false;
  const localBackpressure = makeFakeH2Client((cb) => {
    if (localBackpressure.client.connecting) pingsWhileConnecting++;
    bpCallCount++;
    if (bpCallCount === 1) {
      setTimeout(() => {
        if (bpCallCount >= 2) staleCallbackRanAfterPing2 = true;
        cb(Object.assign(new Error("ping cancel"), { code: "ERR_HTTP2_PING_CANCEL" }));
      }, 35);
      return false;
    }
    return true;
  });
  localBackpressure.client.connecting = true;
  setTimeout(() => { localBackpressure.client.connecting = false; }, 45);
  const bpTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 20, pingTimeoutMs: 60, timeoutMs: 2000 }, { connect: () => localBackpressure.client });
  const loopHold2 = setTimeout(() => {}, 2000);
  try {
    await assert.rejects(async () => { for await (const _ev of bpTurn.events) {} }, err => err.code === "NATIVE_CONNECTION_FAILED");
  } finally {
    clearTimeout(loopHold2);
  }
  assert.equal(pingsWhileConnecting, 0, "must never call client.ping() while client.connecting is true");
  assert.equal(staleCallbackRanAfterPing2, true, "stale callback from ping #1 must fire after ping #2 is queued");
  assert.equal(bpCallCount, 2, "ping #2's own watchdog must fire without being disarmed to allow a 3rd PING");

  // 2b. ERR_HTTP2_PING_CANCEL on a queued or unqueued PING must NOT false-fail a healthy turn.
  const cancelledPing = makeFakeH2Client((cb) => {
    setTimeout(() => cb(Object.assign(new Error("ping cancel"), { code: "ERR_HTTP2_PING_CANCEL" })), 5);
    return true;
  });
  const cancelledPingTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 20, pingTimeoutMs: 50, timeoutMs: 2000 }, { connect: () => cancelledPing.client });
  setTimeout(() => { const req = cancelledPing.getReq(); req.emit("trailers", { "grpc-status": "0" }); req.emit("end"); }, 80);
  const cancelledPingEvents = [];
  for await (const ev of cancelledPingTurn.events) cancelledPingEvents.push(ev);
  assert.equal(cancelledPingEvents.at(-1).type, "end");

  // 3. Active inbound DATA resets watchdog even while a PING ACK is delayed.
  const busy = makeFakeH2Client(() => true);
  const busyTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, pingTimeoutMs: 60, timeoutMs: 2000 }, { connect: () => busy.client });
  const frame = frameGrpcMessage(m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from("Alive")))), v(9, 1), m(30, Buffer.from("Used 4 Neon High model")), v(41, 3), v(42, 2)]))));
  const feeder = setInterval(() => { busy.getReq()?.emit("data", frame); }, 30);
  setTimeout(() => { clearInterval(feeder); const req = busy.getReq(); req.emit("trailers", { "grpc-status": "0" }); req.emit("end"); }, 150);
  const busyEvents = [];
  for await (const ev of busyTurn.events) busyEvents.push(ev);
  assert.equal(busyEvents.at(-1).type, "end");
});

test("openDirectTurn flat wire framing matches reference 3-frame gRPC layout, tracks requestBytes, and preserves FIFO queue order across compaction", async () => {
  const promptText = "Hello native wire 🚀 你好世界 " + "x".repeat(4096);
  let capturedWire = null, capturedReq = null, capturedSession = null;
  const fakeConnect = () => {
    const session = new EventEmitter();
    session.socket = new EventEmitter();
    session.close = () => session.emit("close");
    session.destroy = () => {};
    session.ping = () => {};
    session.request = () => {
      const req = new EventEmitter();
      const chunks = [];
      req.write = (c) => chunks.push(Buffer.from(c));
      req.end = (c) => { if (c) chunks.push(Buffer.from(c)); capturedWire = Buffer.concat(chunks); };
      req.close = () => {};
      capturedReq = req;
      return req;
    };
    capturedSession = session;
    return session;
  };

  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: promptText }], modeCategory: 3, thinkingLevel: 2, timeoutMs: 5000 }, { connect: fakeConnect });
  assert.ok(Buffer.isBuffer(capturedWire));
  assert.equal(turn.getSafeStatus().requestBytes, capturedWire.length);

  const reader = new GrpcMessageReader();
  const frames = reader.push(capturedWire);
  reader.finish();
  assert.equal(frames.length, 3);
  const expectedWire = Buffer.concat(
    [frames[0], Buffer.concat([v(1, 1), m(1007, m(1, Buffer.from(promptText, "utf8")))]), Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))])].map(frameGrpcMessage),
  );
  assert.equal(Buffer.compare(capturedWire, expectedWire), 0);

  capturedReq.emit("response", { ":status": 200 });
  for (let i = 0; i < 80; i++) capturedReq.emit("data", frameGrpcMessage(Buffer.from(`frame-${i}`)));
  capturedReq.emit("trailers", { "grpc-status": "0" });
  capturedReq.emit("end");

  const receivedFrames = [];
  for await (const ev of turn.events) if (ev.type === "frame") receivedFrames.push(ev.bytes.toString("utf8"));
  assert.equal(receivedFrames.length, 80);
  for (let i = 0; i < 80; i++) assert.equal(receivedFrames[i], `frame-${i}`);
  assert.ok(capturedSession);
  turn.cancel();

  const turn2 = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "cancel-queued" }], modeCategory: 3, thinkingLevel: 2, timeoutMs: 5000 }, { connect: fakeConnect });
  capturedReq.emit("response", { ":status": 200 });
  for (let i = 0; i < 10; i++) capturedReq.emit("data", frameGrpcMessage(Buffer.from(`queued-${i}`)));
  const iter2 = turn2.events[Symbol.asyncIterator]();
  const first = await iter2.next();
  assert.equal(first.done, false);
  assert.equal(first.value.bytes.toString("utf8"), "queued-0");
  turn2.cancel();
  assert.equal((await iter2.next()).done, true);
});

test("buildConsumerToolInitial rejects leading UTF-8 BOM and lone surrogates identically to TextDecoder while accepting interior U+FEFF", () => {
  assert.throws(() => buildConsumerToolInitial({ userText: "\uFEFFleading-bom" }), (err) => err?.code === "INVALID_TOOL_STRING");
  assert.throws(() => buildConsumerToolInitial({ userText: "bad-\ud800-surrogate" }), (err) => err?.code === "INVALID_TOOL_STRING");
  const interior = buildConsumerToolInitial({ userText: "ok\uFEFFinterior 🚀" });
  assert.ok(Buffer.isBuffer(interior) && interior.length > 0);
});

test("openDirectTurn uses caller-supplied clientInstanceId deterministically on the wire and rejects invalid values", () => {
  const wires = [];
  const fakeConnect = () => {
    const session = new EventEmitter();
    session.destroyed = false;
    session.closed = false;
    session.close = () => { session.closed = true; };
    session.destroy = () => { session.destroyed = true; };
    session.ping = () => {};
    session.request = () => {
      const req = new EventEmitter();
      const chunks = [];
      req.write = (c) => chunks.push(Buffer.from(c));
      req.end = (c) => { if (c) chunks.push(Buffer.from(c)); wires.push(Buffer.concat(chunks)); };
      req.close = () => {};
      return req;
    };
    return session;
  };

  const fixedId = "11111111-2222-4333-8444-555555555555";
  const t1 = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], clientInstanceId: fixedId, timeoutMs: 5000 }, { connect: fakeConnect });
  const t2 = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], clientInstanceId: fixedId, timeoutMs: 5000 }, { connect: fakeConnect });
  const t3 = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], clientInstanceId: "bad\nid", timeoutMs: 5000 }, { connect: fakeConnect });
  t1.cancel(); t2.cancel(); t3.cancel();

  assert.equal(Buffer.compare(wires[0], wires[1]), 0, "same clientInstanceId must produce identical wire bytes");
  assert.ok(wires[0].includes(Buffer.from(fixedId, "utf8")));
  assert.equal(wires[2].includes(Buffer.from("bad\nid", "utf8")), false, "invalid clientInstanceId must fall back to a fresh UUID");
  assert.notEqual(Buffer.compare(wires[0], wires[2]), 0);
});

function parseRawGrpcWire(wire) {
  const frames = [];
  for (let off = 0; off < wire.length; ) {
    const flag = wire[off], len = wire.readUInt32BE(off + 1);
    frames.push({ flag, len, payload: wire.subarray(off + 5, off + 5 + len) });
    off += 5 + len;
  }
  return frames;
}

test("opt-in requestGzip compresses >=1 KiB frames, keeps <1 KiB/incompressible frames flag 0, and aborts pre-connect (#69)", async (t) => {
  assert.equal(GZIP_MIN_FRAME_BYTES, 1024);
  assert.equal(resolveRequestGzip(undefined, {}), false);
  assert.equal(resolveRequestGzip(undefined, { GEMINI_REQUEST_GZIP: "1" }), true);
  assert.equal(resolveRequestGzip(undefined, { OPENCODE_GEMINI_REQUEST_GZIP: "true" }), true);
  assert.equal(resolveRequestGzip(undefined, { GEMINI_REQUEST_GZIP: "0", OPENCODE_GEMINI_REQUEST_GZIP: "1" }), false);
  assert.equal(resolveRequestGzip(false, { GEMINI_REQUEST_GZIP: "1" }), false);
  assert.throws(() => resolveRequestGzip("1", {}), { code: "INVALID_REQUEST_GZIP" });

  const seen = [];
  const connect = await serverFor(t, (stream, headers) => {
    const chunks = [];
    stream.on("data", (b) => chunks.push(b));
    stream.on("end", () => {
      const wire = Buffer.concat(chunks), reader = new GrpcMessageReader();
      const decoded = reader.push(wire);
      reader.finish();
      seen.push({ encoding: headers["grpc-encoding"], wire, rawFrames: parseRawGrpcWire(wire), decoded });
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.concat([v(9, 1), v(41, 3)])))));
    });
  });

  const fixedId = "22222222-3333-4444-8555-666666666666";
  const bigPrompt = "repetitive-native-gzip-line-0123456789\n".repeat(250);
  const runTurn = async (prompt, opts = {}, deps = {}) => {
    const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: prompt }], clientInstanceId: fixedId, ...opts }, { connect, ...deps });
    for await (const ev of turn.events) if (ev.type === "end") break;
    const status = turn.getSafeStatus();
    turn.cancel();
    return status;
  };

  const rawStatus = await runTurn(bigPrompt);
  const gzStatus = await runTurn(bigPrompt, { requestGzip: true });
  const smallStatus = await runTurn("tiny prompt", { requestGzip: true });
  const incompressibleCont = Buffer.concat([m(1, Buffer.from("cid1")), m(2, crypto.randomBytes(16000))]);
  await runTurn("x", { requestGzip: true, clientInstanceId: "a", continuation: incompressibleCont });
  await runTurn(bigPrompt, {}, { env: { GEMINI_REQUEST_GZIP: "1" } });

  assert.equal(seen[0].encoding, undefined);
  assert.deepEqual(seen[0].rawFrames.map((f) => f.flag), [0, 0, 0]);
  assert.equal(rawStatus.requestBytes, seen[0].wire.length);

  assert.equal(seen[1].encoding, "gzip");
  assert.deepEqual(seen[1].rawFrames.map((f) => f.flag), [1, 1, 0]);
  assert.equal(gzStatus.requestBytes, seen[1].wire.length);
  assert.ok(seen[1].wire.length < seen[0].wire.length * 0.2, `Expected >80% wire reduction: ${seen[1].wire.length} vs ${seen[0].wire.length}`);
  assert.deepEqual(zlib.gunzipSync(seen[1].rawFrames[0].payload), seen[0].rawFrames[0].payload);
  assert.deepEqual(zlib.gunzipSync(seen[1].rawFrames[1].payload), seen[0].rawFrames[1].payload);
  assert.deepEqual(seen[1].decoded, seen[0].decoded);

  assert.equal(seen[2].encoding, undefined);
  assert.deepEqual(seen[2].rawFrames.map((f) => f.flag), [0, 0, 0]);
  assert.equal(smallStatus.requestBytes, seen[2].wire.length);
  assert.equal(seen[3].encoding, undefined, "incompressible >=1 KiB payload must omit grpc-encoding");
  assert.deepEqual(seen[3].rawFrames.map((f) => f.flag), [0, 0, 0]);
  assert.equal(seen[4].encoding, "gzip");

  let abortedConnects = 0;
  const ac = new AbortController();
  const abortedTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: bigPrompt }], requestGzip: true, signal: ac.signal }, { connect: () => { abortedConnects++; return connect(); } });
  ac.abort();
  await assert.rejects(async () => { for await (const _ev of abortedTurn.events) {} }, (e) => e.code === "REQUEST_CANCELLED" && e.status === 499);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(abortedConnects, 0);
  assert.equal(abortedTurn.getSafeStatus().requestBytes, 0);
});

test("connectTimeoutMs bounds stalled proxy CONNECT handshakes while preserving full timeoutMs after remoteSettings (#69)", async (t) => {
  assert.equal(DEFAULT_HTTP2_CONNECT_TIMEOUT_MS, 10_000);
  assert.equal(resolveConnectTimeoutMs(undefined, {}), 10_000);
  assert.equal(resolveConnectTimeoutMs(0, { GEMINI_CONNECT_TIMEOUT_MS: "5000" }), 0);
  assert.equal(resolveConnectTimeoutMs(undefined, { GEMINI_CONNECT_TIMEOUT_MS: "0" }), 0);
  assert.equal(resolveConnectTimeoutMs(undefined, { OPENCODE_GEMINI_CONNECT_TIMEOUT_MS: "250" }), 250);
  assert.throws(() => resolveConnectTimeoutMs(-1, {}), { code: "INVALID_CONNECT_TIMEOUT" });
  assert.throws(() => resolveConnectTimeoutMs(undefined, { GEMINI_CONNECT_TIMEOUT_MS: "bad" }), { code: "INVALID_CONNECT_TIMEOUT" });

  const proxySockets = [];
  const proxy = http.createServer();
  proxy.on("connect", (_req, clientSocket) => {
    proxySockets.push(clientSocket);
    clientSocket.on("error", () => {});
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { for (const s of proxySockets) s.destroy(); proxy.close(r); }));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const proxyConnect = (...args) => { assert.equal(args.length, 1); return connectHttp2(args[0], {}, { env: { HTTPS_PROXY: proxyUrl } }); };

  // Default connect === connectHttp2 forwards injected { env } (HTTPS_PROXY + OPENCODE_GEMINI_CONNECT_TIMEOUT_MS) without process.env leak.
  const diagEvents = [], t0 = Date.now();
  const stalledTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "stalled proxy" }], timeoutMs: 2000, diagnostic: { event: (n) => diagEvents.push(n) } }, { env: { HTTPS_PROXY: proxyUrl, OPENCODE_GEMINI_CONNECT_TIMEOUT_MS: "70", NO_PROXY: "" } });
  await assert.rejects(async () => { for await (const _ev of stalledTurn.events) {} }, (err) => err.code === "NATIVE_TRANSPORT_TIMEOUT" && err.status === 504);
  assert.equal(proxySockets.length, 1, "default connectHttp2 must honor injected env.HTTPS_PROXY");
  assert.ok(Date.now() - t0 < 600, "stalled handshake must fail at connectTimeoutMs well before 2000ms timeoutMs");
  assert.ok(diagEvents.includes("transport_connect_timeout"));

  // connectTimeoutMs: 0 disables separate connect timer and falls back to overall timeoutMs.
  const disabledEvents = [];
  const disabledTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "disabled connect timer" }], connectTimeoutMs: 0, timeoutMs: 70, diagnostic: { event: (n) => disabledEvents.push(n) } }, { connect: proxyConnect });
  await assert.rejects(async () => { for await (const _ev of disabledTurn.events) {} }, (err) => err.code === "NATIVE_TRANSPORT_TIMEOUT" && err.status === 504);
  assert.equal(disabledEvents.includes("transport_connect_timeout"), false);
  assert.ok(disabledEvents.includes("transport_deadline"));

  const stalledProvider = new NativeDirectProvider({ getValidAccessToken: async () => "synthetic-token" }, { openTurn: (tok, opts) => openDirectTurn(tok, { ...opts, connectTimeoutMs: 60 }, { connect: proxyConnect }), timeoutMs: 2000 });
  await assert.rejects(
    stalledProvider.runTurn("synthetic", { model: "gemini-neon", messages: [{ role: "user", content: "stalled" }] }),
    (err) => err.code === "NATIVE_TURN_TIMEOUT" && err.status === 504 && err.hadGenerationProgress === false && automaticRecoveryKind(err, "gemini-neon") === "transport",
  );

  const replyFrame = frameGrpcMessage(m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from("SlowOk")))), v(9, 1), m(30, Buffer.from("Used 4 Neon High model")), v(41, 3), v(42, 2)]))));
  const slowConnect = await serverFor(t, (stream) => {
    stream.resume();
    setTimeout(() => {
      if (stream.destroyed) return;
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(replyFrame);
    }, 200);
  });
  const okProvider = new NativeDirectProvider({ getValidAccessToken: async () => "synthetic-token" }, { openTurn: (tok, opts) => openDirectTurn(tok, { ...opts, connectTimeoutMs: 70 }, { connect: slowConnect }), timeoutMs: 2000 });
  assert.equal((await okProvider.runTurn("synthetic", { model: "gemini-neon", messages: [{ role: "user", content: "slow generation" }] })).content, "SlowOk");

  const preConnected = slowConnect();
  t.after(() => preConnected.destroy());
  await new Promise((r) => preConnected.once("remoteSettings", r));
  assert.equal(preConnected.connecting, false);
  const preTurn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "pre-connected" }], connectTimeoutMs: 50, timeoutMs: 2000 }, { connect: () => preConnected });
  const preEvents = [];
  for await (const ev of preTurn.events) preEvents.push(ev);
  assert.equal(preEvents.at(-1).type, "end");
  preTurn.cancel();
});
