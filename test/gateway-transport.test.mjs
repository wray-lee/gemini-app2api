import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import http2 from "node:http2";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  openDirectTurn,
  NATIVE_COMPATIBILITY_VERSION,
  DEFAULT_HTTP2_PING_INTERVAL_MS,
  MAX_HTTP2_PING_INTERVAL_MS,
  HTTP2_PING_INTERVAL_ENV,
  parseHttp2PingIntervalEnv,
  resolveHttp2PingIntervalMs,
  ensureConnectAttemptTimeout,
  MIN_CONNECT_ATTEMPT_TIMEOUT_MS,
} from "../src/gateway/native-transport.mjs";
import {
  resolveOutboundProxy,
  resolveOutboundUserAgent,
  createConnectTunnel,
  fetchWithProxy,
} from "../src/gateway/outbound-proxy.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import { automaticRecoveryKind } from "../src/gateway/automatic-recovery.mjs";
import {
  GrpcMessageReader,
  frameGrpcMessage,
  NATIVE_VERSION,
  GATEWAY_USER_AGENT,
} from "../native-wire/robin-current.mjs";
import {
  parse,
  lengthDelimited as m,
  varintField as v,
} from "../native-wire/protobuf.mjs";
import { buildConsumerToolInitial } from "../native-wire/consumer-tool-codec.mjs";
const field = (bytes, n) => parse(bytes).find((f) => f.number === n)?.payload;
const number = (b) => b?.reduce((n, x, i) => n + (x & 127) * 2 ** (7 * i), 0);
async function serverFor(t, handler) {
  const server = http2.createServer();
  server.on("stream", handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return () => http2.connect(`http://127.0.0.1:${server.address().port}`);
}
test("product transport sends exactly three native frames and half-closes prompt-only input", async (t) => {
  const prevUa = process.env.GEMINI_USER_AGENT;
  delete process.env.GEMINI_USER_AGENT;
  t.after(() => { if (prevUa === undefined) delete process.env.GEMINI_USER_AGENT; else process.env.GEMINI_USER_AGENT = prevUa; });
  let frames,
    ended = false;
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
      stream.respond(
        { ":status": 200, "content-type": "application/grpc" },
        { waitForTrailers: true },
      );
      stream.on("wantTrailers", () =>
        stream.sendTrailers({ "grpc-status": "0" }),
      );
      stream.end(
        frameGrpcMessage(m(1003, m(1, Buffer.concat([v(9, 1), v(41, 8)])))),
      );
    });
  });
  const raw = openDirectTurn(
    "synthetic-token",
    {
      messages: [{ role: "user", content: "Synthetic query" }],
      modeCategory: 8,
      thinkingLevel: 3,
    },
    { connect },
  );
  const events = [];
  for await (const event of raw.events) {
    events.push(event);
    if (event.type === "end") break;
  }
  raw.cancel();
  assert.equal(ended, true);
  assert.equal(frames.length, 3);
  const initial = field(frames[0], 1000),
    template = field(field(initial, 1001), 1);
  assert.equal(number(field(template, 47)), 8);
  assert.equal(number(field(template, 48)), 3);
  assert.equal(number(field(template, 55)), 0);
  assert.equal(number(field(template, 56)), 0);
  assert.equal(field(template, 31), undefined, "explicit modes must omit temporaryChat (upstream forces Auto when field 31 is set)");
  assert.equal(field(initial, 1009), undefined);
  assert.equal(field(initial, 1013), undefined);
  const metadata = field(initial, 1);
  assert.deepEqual(field(template, 13), metadata, "outer and generate metadata must match");
  assert.equal(NATIVE_COMPATIBILITY_VERSION, "1.159.4.1815");
  assert.equal(NATIVE_COMPATIBILITY_VERSION, NATIVE_VERSION);
  assert.equal(GATEWAY_USER_AGENT, "node");
  assert.equal(field(field(metadata, 3), 1).toString(), NATIVE_COMPATIBILITY_VERSION);
  assert.equal(number(field(metadata, 4)), 21);
  assert.match(field(metadata, 23).toString(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(events.at(-1).grpcStatus, 0);
  assert.equal(events.at(-1).httpStatus, 200);
});
for (const [status, code] of [
  [429, "NATIVE_QUOTA_EXHAUSTED"],
  [401, "NATIVE_PERMISSION_OR_AUTH"],
  [403, "NATIVE_PERMISSION_OR_AUTH"],
  [503, "NATIVE_UPSTREAM_UNAVAILABLE"],
])
  test("real local HTTP2 status classification " + status, async (t) => {
    const connect = await serverFor(t, (stream) => {
      stream.on("error", () => {});
      stream.respond({ ":status": status });
      stream.end();
    });
    const turn = openDirectTurn(
      "synthetic-token",
      { messages: [{ role: "user", content: "Synthetic query" }] },
      { connect },
    );
    await assert.rejects(
      async () => {
        for await (const e of turn.events) {
        }
      },
      (e) => e.code === code && e.status === status,
    );
    turn.cancel();
  });
test("abort before connect is rejected; cancelled native calls cannot remain pending", async () => {
  let connects = 0;
  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () =>
      openDirectTurn(
        "synthetic-token",
        {
          messages: [{ role: "user", content: "fixture" }],
          signal: controller.signal,
        },
        {
          connect: () => {
            connects++;
          },
        },
      ),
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
  const turn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "Synthetic query" }] },
    { connect },
  );
  await assert.rejects(
    async () => {
      for await (const e of turn.events) {
      }
    },
    (e) => e.code === "NATIVE_FRAME_REJECTED",
  );
  turn.cancel();
});

test("real local HTTP2 captures the decoded Google error header without interpreting it", async (t) => {
  const message =
    "com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  const connect = await serverFor(t, (stream) => {
    stream.on("error", () => {});
    stream.resume();
    stream.respond(
      { ":status": 200, "content-type": "application/grpc" },
      { waitForTrailers: true },
    );
    stream.on("wantTrailers", () =>
      stream.sendTrailers({
        "grpc-status": "9",
        "grpc-message": encodeURIComponent(message),
      }),
    );
    stream.end();
  });
  const turn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "Synthetic query" }] },
    { connect },
  );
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
    stream.respond(
      { ":status": 200, "content-type": "application/grpc" },
      { waitForTrailers: true },
    );
    stream.on("wantTrailers", () =>
      stream.sendTrailers({
        "grpc-status": "14",
        "grpc-message": encodeURIComponent("503:Service Unavailable"),
      }),
    );
    stream.end();
  });
  const turn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "Synthetic query" }] },
    { connect },
  );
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
    stream.on("end", () => {
      stream.respond(responseHeaders);
      stream.end();
    });
  });
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "synthetic-token" },
    {
      openTurn: (token, options) =>
        openDirectTurn(token, options, { connect }),
      timeoutMs: 1000,
    },
  );

  // HTTP 503 + gRPC 14 preserves grpcStatus: 14 and qualifies as recoverable transport outage.
  responseHeaders = {
    ":status": 503,
    "grpc-status": "14",
    "grpc-message": encodeURIComponent("503:Service Unavailable"),
  };
  await assert.rejects(
    provider.runTurn("synthetic", {
      model: "gemini-argon",
      messages: [{ role: "user", content: "Synthetic query" }],
    }),
    (err) => {
      assert.equal(err.code, "NATIVE_UPSTREAM_UNAVAILABLE");
      assert.equal(err.status, 503);
      assert.equal(err.nativeEvidence.upstreamHttpStatus, 503);
      assert.equal(err.nativeEvidence.grpcStatus, 14);
      assert.equal(err.nativeEvidence.upstreamMessage, "503:Service Unavailable");
      assert.equal(automaticRecoveryKind(err, "gemini-argon"), "transport");
      return true;
    },
  );

  // Conflicting HTTP 503 + gRPC 13 (INTERNAL) preserves grpcStatus: 13 and must not recover as 503 unavailable.
  responseHeaders = {
    ":status": 503,
    "grpc-status": "13",
    "grpc-message": encodeURIComponent("Internal edge error"),
  };
  await assert.rejects(
    provider.runTurn("synthetic", {
      model: "gemini-argon",
      messages: [{ role: "user", content: "Synthetic query" }],
    }),
    (err) => {
      assert.equal(err.code, "NATIVE_TURN_FAILED");
      assert.equal(err.status, 502);
      assert.equal(err.nativeEvidence.upstreamHttpStatus, 503);
      assert.equal(err.nativeEvidence.grpcStatus, 13);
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
    stream.on("end", () => {
      stream.respond({ ":status": 200, "grpc-status": "0" });
      stream.end();
    });
  });
  const turn = openDirectTurn(
    "synthetic-token",
    {
      messages: [{ role: "user", content: "Synthetic deadline request" }],
      timeoutMs: 1234,
    },
    { connect },
  );
  try {
    for await (const e of turn.events) if (e.type === "end") break;
  } finally {
    turn.cancel();
  }
  assert.equal(observed, "1234m");
  assert.match(observed, /^[0-9]{1,8}m$/);
  let called = false;
  assert.throws(
    () =>
      openDirectTurn(
        "synthetic-token",
        {
          messages: [{ role: "user", content: "Synthetic" }],
          timeoutMs: 600001,
        },
        {
          connect: () => {
            called = true;
          },
        },
      ),
    (e) => e.code === "INVALID_TIMEOUT",
  );
  assert.equal(called, false);
});

test("mid-stream peer TCP FIN and TCP RST do not throw ERR_HTTP2_SOCKET_UNBOUND and surface recoverable transport errors", async (t) => {
  for (const mode of ["fin", "rst"]) {
    let rawSocket = null;
    const server = http2.createServer();
    server.on("connection", (sock) => {
      rawSocket = sock;
    });
    server.on("stream", (stream) => {
      stream.on("error", () => {});
      stream.resume();
      stream.respond(
        { ":status": 200, "content-type": "application/grpc" },
        { waitForTrailers: true },
      );
      setImmediate(() => {
        if (mode === "fin") rawSocket?.end();
        else rawSocket?.destroy();
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => new Promise((r) => server.close(r)));

    const connect = () => http2.connect(`http://127.0.0.1:${server.address().port}`);
    const provider = new NativeDirectProvider(
      { getValidAccessToken: async () => "synthetic-token" },
      {
        openTurn: (token, options) => openDirectTurn(token, options, { connect }),
        timeoutMs: 1000,
      },
    );

    await assert.rejects(
      provider.runTurn("synthetic", {
        model: "gemini-argon",
        messages: [{ role: "user", content: `Synthetic ${mode} drop` }],
      }),
      (err) => {
        assert.notEqual(err.code, "ERR_HTTP2_SOCKET_UNBOUND");
        assert.equal(err.status, 502);
        assert.ok(
          ["NATIVE_STREAM_CLOSED_EARLY", "NATIVE_STREAM_RESET"].includes(err.code),
          `Unexpected error code for ${mode}: ${err.code}`,
        );
        assert.equal(automaticRecoveryKind(err, "gemini-argon"), "transport");
        return true;
      },
    );
  }
});

test("outbound connect attempt timeout floor prevents 250ms Happy Eyeballs VPN timeouts without lowering higher user settings", (t) => {
  const prev = net.getDefaultAutoSelectFamilyAttemptTimeout();
  t.after(() => net.setDefaultAutoSelectFamilyAttemptTimeout(prev));

  assert.ok(
    prev >= MIN_CONNECT_ATTEMPT_TIMEOUT_MS,
    `Expected module-load timeout floor >= ${MIN_CONNECT_ATTEMPT_TIMEOUT_MS}, got ${prev}`,
  );

  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  ensureConnectAttemptTimeout();
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), MIN_CONNECT_ATTEMPT_TIMEOUT_MS);

  net.setDefaultAutoSelectFamilyAttemptTimeout(8000);
  ensureConnectAttemptTimeout();
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 8000);
});

test("native HTTP/2 transport sends periodic PING keepalive frames during silent thinking turns", async (t) => {
  assert.equal(DEFAULT_HTTP2_PING_INTERVAL_MS, 15_000);
  let pingsReceived = 0;
  const server = http2.createServer();
  server.on("session", (session) => {
    session.on("ping", () => { pingsReceived++; });
  });
  server.on("stream", (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    setTimeout(() => {
      stream.write(frameGrpcMessage(m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from("Alive")))), v(9, 1), m(30, Buffer.from("Used 4 Neon High model")), v(41, 3), v(42, 2)])))));
      stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end();
    }, 95);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));

  const connect = () => http2.connect(`http://127.0.0.1:${server.address().port}`);
  const turn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, timeoutMs: 2000 },
    { connect },
  );
  const events = [];
  try {
    for await (const ev of turn.events) events.push(ev);
  } finally {
    turn.cancel();
  }
  assert.equal(events.at(-1).type, "end");
  assert.ok(pingsReceived >= 2, `Expected >= 2 HTTP/2 PING keepalives during silent turn, got ${pingsReceived}`);
});

test("keepalive PING is idle-gated: active inbound DATA suppresses periodic PINGs", async (t) => {
  let pingsReceived = 0;
  const server = http2.createServer();
  server.on("session", (session) => {
    session.on("ping", () => { pingsReceived++; });
  });
  server.on("stream", (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    let chunks = 0;
    const ticker = setInterval(() => {
      chunks++;
      // One frame every 10ms keeps application traffic inside the 25ms PING window.
      stream.write(frameGrpcMessage(m(1003, Buffer.from("Alive " + chunks))));
      if (chunks < 8) return;
      clearInterval(ticker);
      stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end();
    }, 10);
    stream.on("close", () => clearInterval(ticker));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));

  const connect = () => http2.connect(`http://127.0.0.1:${server.address().port}`);
  const turn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, timeoutMs: 4000 },
    { connect },
  );
  try {
    for await (const _event of turn.events) void _event;
  } finally {
    turn.cancel();
  }
  assert.equal(pingsReceived, 0, "inbound application DATA must suppress keepalive PINGs");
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

  // The override reaches a real turn: 0 removes every keepalive PING on a silent stream.
  let pingsReceived = 0;
  const server = http2.createServer();
  server.on("session", (session) => {
    session.on("ping", () => { pingsReceived++; });
  });
  server.on("stream", (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    setTimeout(() => {
      stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.from("Alive")))));
    }, 120);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const previous = process.env[HTTP2_PING_INTERVAL_ENV];
  process.env[HTTP2_PING_INTERVAL_ENV] = "0";
  t.after(() => {
    if (previous === undefined) delete process.env[HTTP2_PING_INTERVAL_ENV];
    else process.env[HTTP2_PING_INTERVAL_ENV] = previous;
  });
  const connect = () => http2.connect(`http://127.0.0.1:${server.address().port}`);
  const turn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "hi" }], timeoutMs: 2000 },
    { connect },
  );
  try {
    for await (const _event of turn.events) void _event;
  } finally {
    turn.cancel();
  }
  assert.equal(pingsReceived, 0, "GATEWAY_HTTP2_PING_INTERVAL_MS=0 disables periodic PINGs");
});

test("native HTTP/2 PING ACK watchdog fails unresponsive peers, ignores local ping()=false, and respects active inbound data", async () => {
  const { EventEmitter } = await import("node:events");
  const makeFakeClient = (pingImpl) => {
    const client = new EventEmitter();
    client.closed = false;
    client.destroyed = false;
    client.ping = pingImpl;
    client.close = () => { client.closed = true; client.emit("close"); };
    client.destroy = () => { client.destroyed = true; };
    let reqStream = null;
    client.request = () => {
      reqStream = new EventEmitter();
      reqStream.end = () => {};
      reqStream.close = () => {};
      setTimeout(() => reqStream.emit("response", { ":status": 200, "content-type": "application/grpc" }), 5);
      return reqStream;
    };
    return { client, getReq: () => reqStream };
  };

  // 1. Unacked PING with zero inbound traffic fails quickly with NATIVE_CONNECTION_FAILED.
  const dead = makeFakeClient(() => true); // queues ping, never invokes ACK callback
  const deadTurn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, pingTimeoutMs: 50, timeoutMs: 3000 },
    { connect: () => dead.client },
  );
  const t0 = Date.now();
  const loopHold = setTimeout(() => {}, 3000);
  try {
    await assert.rejects(async () => {
      for await (const _ev of deadTurn.events) {}
    }, err => err.code === "NATIVE_CONNECTION_FAILED");
  } finally {
    clearTimeout(loopHold);
  }
  assert.ok(Date.now() - t0 < 1000, "unresponsive peer must fail well before 3s timeoutMs");

  // 2. client.connecting=true skips PING (zero calls while connecting) and a late callback
  //    from an unqueued ping()=false arriving AFTER a subsequent queued PING must NOT disarm the new watchdog.
  let pingsWhileConnecting = 0;
  let bpCallCount = 0;
  let staleCallbackRanAfterPing2 = false;
  const localBackpressure = makeFakeClient((cb) => {
    if (localBackpressure.client.connecting) pingsWhileConnecting++;
    bpCallCount++;
    if (bpCallCount === 1) {
      // Unqueued ping()=false whose callback arrives AFTER ping #2 has already been queued.
      setTimeout(() => {
        if (bpCallCount >= 2) staleCallbackRanAfterPing2 = true;
        cb(Object.assign(new Error('ping cancel'), { code: 'ERR_HTTP2_PING_CANCEL' }));
      }, 35);
      return false;
    }
    // Ping #2 IS queued and never ACKed -> must still trip ping #2's watchdog despite ping #1's late callback!
    return true;
  });
  localBackpressure.client.connecting = true;
  setTimeout(() => { localBackpressure.client.connecting = false; }, 45);
  const bpTurn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 20, pingTimeoutMs: 60, timeoutMs: 2000 },
    { connect: () => localBackpressure.client },
  );
  const loopHold2 = setTimeout(() => {}, 2000);
  try {
    await assert.rejects(async () => {
      for await (const _ev of bpTurn.events) {}
    }, err => err.code === "NATIVE_CONNECTION_FAILED");
  } finally {
    clearTimeout(loopHold2);
  }
  assert.equal(pingsWhileConnecting, 0, "must never call client.ping() while client.connecting is true");
  assert.equal(staleCallbackRanAfterPing2, true, "stale callback from ping #1 must fire after ping #2 is queued");
  assert.equal(bpCallCount, 2, "ping #2's own watchdog must fire without being disarmed to allow a 3rd PING");

  // 2b. ERR_HTTP2_PING_CANCEL on a queued or unqueued PING must NOT false-fail a healthy turn.
  const cancelledPing = makeFakeClient((cb) => {
    setTimeout(() => cb(Object.assign(new Error('ping cancel'), { code: 'ERR_HTTP2_PING_CANCEL' })), 5);
    return true;
  });
  const cancelledPingTurn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 20, pingTimeoutMs: 50, timeoutMs: 2000 },
    { connect: () => cancelledPing.client },
  );
  setTimeout(() => {
    const req = cancelledPing.getReq();
    req.emit("trailers", { "grpc-status": "0" });
    req.emit("end");
  }, 80);
  const cancelledPingEvents = [];
  for await (const ev of cancelledPingTurn.events) cancelledPingEvents.push(ev);
  assert.equal(cancelledPingEvents.at(-1).type, "end");

  // 3. Active inbound DATA resets watchdog even while a PING ACK is delayed.
  const busy = makeFakeClient(() => true);
  const busyTurn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "hi" }], pingIntervalMs: 25, pingTimeoutMs: 60, timeoutMs: 2000 },
    { connect: () => busy.client },
  );
  const frame = frameGrpcMessage(m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from("Alive")))), v(9, 1), m(30, Buffer.from("Used 4 Neon High model")), v(41, 3), v(42, 2)]))));
  const feeder = setInterval(() => { busy.getReq()?.emit("data", frame); }, 30);
  setTimeout(() => {
    clearInterval(feeder);
    const req = busy.getReq();
    req.emit("trailers", { "grpc-status": "0" });
    req.emit("end");
  }, 150);
  const busyEvents = [];
  for await (const ev of busyTurn.events) busyEvents.push(ev);
  assert.equal(busyEvents.at(-1).type, "end");
});

test("outbound proxy resolver honors HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, and NO_PROXY rules", () => {
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", {}), null);
  assert.equal(
    resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { HTTPS_PROXY: "http://127.0.0.1:7890" })?.href,
    "http://127.0.0.1:7890/",
  );
  assert.equal(
    resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { https_proxy: "http://user:pass@127.0.0.1:7890" })?.port,
    "7890",
  );
  assert.equal(
    resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { ALL_PROXY: "http://127.0.0.1:8080" })?.port,
    "8080",
  );
  assert.equal(
    resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", {
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost, .googleapis.com",
    }),
    null,
  );
  assert.equal(
    resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", {
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "*",
    }),
    null,
  );
  assert.equal(
    resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { HTTPS_PROXY: "socks5://127.0.0.1:1080" }),
    null,
  );
});

test("HTTP CONNECT tunnel forwards HTTP/2 traffic with Proxy-Authorization and fails cleanly on proxy rejection", async (t) => {
  // Upstream HTTP/2 target
  const target = http2.createServer();
  target.on("stream", (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.write(frameGrpcMessage(m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from("Proxied")))), v(9, 1), m(30, Buffer.from("Used 4 Neon High model")), v(41, 3), v(42, 2)])))));
    stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.end();
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => target.close(r)));

  // Local HTTP CONNECT proxy
  let seenAuth = null;
  let rejectNext = false;
  const proxy = http.createServer();
  proxy.on("connect", (req, clientSocket, head) => {
    seenAuth = req.headers["proxy-authorization"] || null;
    if (rejectNext) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => proxy.close(r)));

  const proxyUrl = new URL(`http://alice:secret@127.0.0.1:${proxy.address().port}`);
  const targetPort = target.address().port;
  const connectViaProxy = () =>
    http2.connect(`http://127.0.0.1:${targetPort}`, {
      createConnection: () => createConnectTunnel(proxyUrl, "127.0.0.1", targetPort),
    });

  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "synthetic-token" },
    { openTurn: (token, options) => openDirectTurn(token, options, { connect: connectViaProxy }), timeoutMs: 2000 },
  );
  const res = await provider.runTurn("synthetic", {
    model: "gemini-neon",
    messages: [{ role: "user", content: "hello via proxy" }],
  });
  assert.equal(res.content, "Proxied");
  assert.equal(seenAuth, "Basic " + Buffer.from("alice:secret").toString("base64"));

  // Proxy 407 rejection surfaces cleanly as NATIVE_CONNECTION_FAILED (502)
  rejectNext = true;
  await assert.rejects(
    provider.runTurn("synthetic", {
      model: "gemini-neon",
      messages: [{ role: "user", content: "should fail" }],
    }),
    (err) => {
      assert.equal(err.status, 502);
      assert.ok(
        ["NATIVE_CONNECTION_FAILED", "NATIVE_STREAM_CLOSED_EARLY", "NATIVE_STREAM_FAILED", "NATIVE_STREAM_RESET"].includes(err.code),
        `Unexpected proxy error code: ${err.code}`,
      );
      return true;
    },
  );
});

test("openDirectTurn flat wire framing matches reference 3-frame gRPC layout, tracks requestBytes, and preserves FIFO queue order across compaction", async () => {
  const promptText = "Hello native wire 🚀 你好世界 " + "x".repeat(4096);
  let capturedWire = null;
  let capturedReq = null;
  let capturedSession = null;
  const { EventEmitter } = await import("node:events");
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
      req.end = (c) => {
        if (c) chunks.push(Buffer.from(c));
        capturedWire = Buffer.concat(chunks);
      };
      req.close = () => {};
      capturedReq = req;
      return req;
    };
    capturedSession = session;
    return session;
  };

  const turn = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: promptText }], modeCategory: 3, thinkingLevel: 2, timeoutMs: 5000 },
    { connect: fakeConnect },
  );
  assert.ok(Buffer.isBuffer(capturedWire));
  assert.equal(turn.getSafeStatus().requestBytes, capturedWire.length);

  // Decode the 3 gRPC frames and verify exact byte-for-byte match against reference encoding
  const reader = new GrpcMessageReader();
  const frames = reader.push(capturedWire);
  reader.finish();
  assert.equal(frames.length, 3);
  const expectedWire = Buffer.concat(
    [
      frames[0],
      Buffer.concat([v(1, 1), m(1007, m(1, Buffer.from(promptText, "utf8")))]),
      Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))]),
    ].map(frameGrpcMessage),
  );
  assert.equal(Buffer.compare(capturedWire, expectedWire), 0);

  // Enqueue 80 frames before consuming to exercise O(1) cursor compaction (threshold >= 64)
  capturedReq.emit("response", { ":status": 200 });
  for (let i = 0; i < 80; i++) {
    const payload = Buffer.from(`frame-${i}`);
    capturedReq.emit("data", frameGrpcMessage(payload));
  }
  capturedReq.emit("trailers", { "grpc-status": "0" });
  capturedReq.emit("end");

  const receivedFrames = [];
  for await (const ev of turn.events) {
    if (ev.type === "frame") receivedFrames.push(ev.bytes.toString("utf8"));
  }
  assert.equal(receivedFrames.length, 80);
  for (let i = 0; i < 80; i++) assert.equal(receivedFrames[i], `frame-${i}`);
  assert.ok(capturedSession);
  turn.cancel();

  // Cancelling while unconsumed frames are queued clears the queue cleanly
  const turn2 = openDirectTurn(
    "synthetic-token",
    { messages: [{ role: "user", content: "cancel-queued" }], modeCategory: 3, thinkingLevel: 2, timeoutMs: 5000 },
    { connect: fakeConnect },
  );
  capturedReq.emit("response", { ":status": 200 });
  for (let i = 0; i < 10; i++) {
    capturedReq.emit("data", frameGrpcMessage(Buffer.from(`queued-${i}`)));
  }
  const iter2 = turn2.events[Symbol.asyncIterator]();
  const first = await iter2.next();
  assert.equal(first.done, false);
  assert.equal(first.value.bytes.toString("utf8"), "queued-0");
  turn2.cancel();
  const afterCancel = await iter2.next();
  assert.equal(afterCancel.done, true);
});

test("buildConsumerToolInitial rejects leading UTF-8 BOM and lone surrogates identically to TextDecoder while accepting interior U+FEFF", () => {
  assert.throws(
    () => buildConsumerToolInitial({ userText: "\uFEFFleading-bom" }),
    (err) => err?.code === "INVALID_TOOL_STRING",
  );
  assert.throws(
    () => buildConsumerToolInitial({ userText: "bad-\ud800-surrogate" }),
    (err) => err?.code === "INVALID_TOOL_STRING",
  );
  const interior = buildConsumerToolInitial({ userText: "ok\uFEFFinterior 🚀" });
  assert.ok(Buffer.isBuffer(interior) && interior.length > 0);
});

test("fetchWithProxy routes HTTP/1 HTTPS strictly through CONNECT tunnel, handles 205 safely, and destroys tunnel on end/abort (#21)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-h1-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  const gen = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1",
    "-subj", "/CN=proxy-only.invalid",
  ], { encoding: "utf8" });
  if (gen.status !== 0) {
    t.skip("openssl unavailable");
    return;
  }

  let slowRes = null;
  const target = https.createServer({
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  }, (req, res) => {
    if (req.url === "/205") {
      res.writeHead(205, { "content-length": "0" });
      res.end();
      return;
    }
    if (req.url === "/slow") {
      slowRes = res;
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("chunk1-");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain", connection: "keep-alive" });
    res.end("via-connect-only");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => {
    try { slowRes?.destroy(); } catch {}
    target.closeAllConnections?.();
    target.close(r);
  }));

  const targetPort = target.address().port;
  const tunnelClosedEvents = [];
  let connectTargets = [];
  const proxy = http.createServer();
  proxy.on("connect", (req, clientSocket, head) => {
    connectTargets.push(req.url);
    // Only route the unroutable hostname proxy-only.invalid to our local HTTPS server.
    if (req.url !== "proxy-only.invalid:443") {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const closed = new Promise((resolve) => clientSocket.once("close", resolve));
    tunnelClosedEvents.push(closed);
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => {
    proxy.closeAllConnections?.();
    proxy.close(r);
  }));

  const env = { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}` };
  const tlsOptions = { rejectUnauthorized: false };

  // 1. Unroutable host succeeds ONLY because https.request traverses our CONNECT tunnel, and socket closes on body end.
  const okRes = await fetchWithProxy("https://proxy-only.invalid/ok", {}, { env, tlsOptions });
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "via-connect-only");
  assert.deepEqual(connectTargets, ["proxy-only.invalid:443"]);
  await Promise.race([
    tunnelClosedEvents[0],
    new Promise((_, rej) => setTimeout(() => rej(new Error("tunnel socket stayed open after 200 end")), 2000)),
  ]);

  // 2. 205 Reset Content returns cleanly with null body (never throws TypeError inside response callback) and closes tunnel.
  const resetRes = await fetchWithProxy("https://proxy-only.invalid/205", {}, { env, tlsOptions });
  assert.equal(resetRes.status, 205);
  assert.equal(resetRes.body, null);
  await Promise.race([
    tunnelClosedEvents[1],
    new Promise((_, rej) => setTimeout(() => rej(new Error("tunnel socket stayed open after 205")), 2000)),
  ]);

  // 3. Mid-body abort rejects body read and destroys tunnel socket promptly.
  const ac = new AbortController();
  const slowResp = await fetchWithProxy("https://proxy-only.invalid/slow", { signal: ac.signal }, { env, tlsOptions });
  assert.equal(slowResp.status, 200);
  const reader = slowResp.body.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString("utf8"), "chunk1-");
  ac.abort(new DOMException("aborted-mid-body", "AbortError"));
  await assert.rejects(() => reader.read());
  await Promise.race([
    tunnelClosedEvents[2],
    new Promise((_, rej) => setTimeout(() => rej(new Error("tunnel socket stayed open after mid-body abort")), 2000)),
  ]);
});


test("createConnectTunnel validates https:// proxy TLS against proxy host (DNS + IP literal) instead of CONNECT target (#36)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "https-proxy-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const makeCert = (prefix, cn, san) => {
    const keyPath = path.join(dir, `${prefix}-key.pem`);
    const certPath = path.join(dir, `${prefix}-cert.pem`);
    const gen = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "1",
      "-subj", `/CN=${cn}`,
      "-addext", `subjectAltName=${san}`,
    ], { encoding: "utf8" });
    if (gen.status !== 0) return null;
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  };

  const proxyCert = makeCert("proxy", "localhost", "DNS:localhost,IP:127.0.0.1");
  const targetCert = makeCert("target", "proxy-only.invalid", "DNS:proxy-only.invalid");
  if (!proxyCert || !targetCert) {
    t.skip("openssl unavailable");
    return;
  }

  const target = https.createServer({ key: targetCert.key, cert: targetCert.cert }, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("via-https-proxy");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { target.close(r); target.closeAllConnections?.(); }));
  const targetPort = target.address().port;

  const seenSnis = [];
  const seenAuths = [];
  const proxy = https.createServer({ key: proxyCert.key, cert: proxyCert.cert });
  proxy.on("tlsClientError", () => {});
  proxy.on("secureConnection", (tlsSocket) => {
    tlsSocket.on("error", () => {});
    seenSnis.push(tlsSocket.servername ?? null);
  });
  proxy.on("connect", (req, clientSocket, head) => {
    seenAuths.push(req.headers["proxy-authorization"] || null);
    if (req.url !== "proxy-only.invalid:443") {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
    clientSocket.on("close", () => upstream.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => { proxy.closeAllConnections?.(); proxy.close(); });
  const proxyPort = proxy.address().port;

  const tlsOptions = { proxyCa: proxyCert.cert, ca: targetCert.cert, rejectUnauthorized: true };

  // 1. DNS hostname https:// proxy validates proxy cert against `localhost` (not `proxy-only.invalid`)
  const resDns = await fetchWithProxy("https://proxy-only.invalid/ok", {}, {
    env: { HTTPS_PROXY: `https://alice:secret@localhost:${proxyPort}` },
    tlsOptions,
  });
  assert.equal(resDns.status, 200);
  assert.equal(await resDns.text(), "via-https-proxy");
  assert.equal(seenSnis[0], "localhost");
  assert.equal(seenAuths[0], "Basic " + Buffer.from("alice:secret").toString("base64"));

  // 2. IPv4 literal https:// proxy disables SNI (RFC 6066) while still verifying IP SAN against 127.0.0.1
  const resIp = await fetchWithProxy("https://proxy-only.invalid/ok", {}, {
    env: { HTTPS_PROXY: `https://alice:secret@127.0.0.1:${proxyPort}` },
    tlsOptions,
  });
  assert.equal(resIp.status, 200);
  assert.equal(await resIp.text(), "via-https-proxy");
  assert.equal(seenSnis[1], false, "IP literal proxy must not send SNI servername");

  // 3. Proxy cert mismatch still fails closed (targetCert is NOT valid for localhost)
  await assert.rejects(
    () => fetchWithProxy("https://proxy-only.invalid/ok", {}, {
      env: { HTTPS_PROXY: `https://localhost:${proxyPort}` },
      tlsOptions: { proxyCa: targetCert.cert, ca: targetCert.cert, rejectUnauthorized: true },
    }),
  );
});

test("resolveOutboundUserAgent defaults to 'node', validates GEMINI_USER_AGENT, and propagates through openDirectTurn + fetchWithProxy (#37)", async (t) => {
  assert.equal(resolveOutboundUserAgent({}), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "   " }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "  custom-client/2.1  " }), "custom-client/2.1");
  // Reject header injection / control chars / non-ASCII / >256 bytes and fall back safely
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "bad\r\nX-Injected: 1" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "bad\nline" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "bad\x00nul" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "非ASCII/1.0" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "a".repeat(257) }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "a".repeat(256) }), "a".repeat(256));

  // Direct fetchWithProxy injects default 'node' or GEMINI_USER_AGENT when caller omits user-agent
  const seenFetchHeaders = [];
  const mockFetch = async (_url, init) => {
    seenFetchHeaders.push(init.headers);
    return new Response("ok", { status: 200 });
  };
  await fetchWithProxy("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } }, { env: {}, fetchImpl: mockFetch });
  await fetchWithProxy("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } }, { env: { GEMINI_USER_AGENT: "ops-agent/3.0" }, fetchImpl: mockFetch });
  await fetchWithProxy("https://oauth2.googleapis.com/token", { method: "GET", headers: { "User-Agent": "explicit/9.9" } }, { env: { GEMINI_USER_AGENT: "ops-agent/3.0" }, fetchImpl: mockFetch });
  assert.equal(seenFetchHeaders[0]["user-agent"], "node");
  assert.equal(seenFetchHeaders[1]["user-agent"], "ops-agent/3.0");
  assert.equal(seenFetchHeaders[2]["User-Agent"], "explicit/9.9");
  assert.equal(seenFetchHeaders[2]["user-agent"], undefined);

  // End-to-end openDirectTurn propagates GEMINI_USER_AGENT override to HTTP/2 headers
  const prevUa = process.env.GEMINI_USER_AGENT;
  process.env.GEMINI_USER_AGENT = "ops-h2/4.2";
  t.after(() => { if (prevUa === undefined) delete process.env.GEMINI_USER_AGENT; else process.env.GEMINI_USER_AGENT = prevUa; });
  let seenH2Ua = null;
  const connect = await serverFor(t, (stream, headers) => {
    seenH2Ua = headers["user-agent"];
    stream.on("data", () => {});
    stream.on("end", () => {
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.concat([v(9, 1), v(41, 1)])))));
    });
  });
  const turn = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], modeCategory: 1, thinkingLevel: 1 }, { connect });
  for await (const ev of turn.events) { if (ev.type === "end") break; }
  turn.cancel();
  assert.equal(seenH2Ua, "ops-h2/4.2");
});
