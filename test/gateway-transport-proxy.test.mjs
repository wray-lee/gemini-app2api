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
  ensureConnectAttemptTimeout,
  MIN_CONNECT_ATTEMPT_TIMEOUT_MS,
} from "../src/gateway/native-transport.mjs";
import {
  resolveOutboundProxy,
  resolveOutboundUserAgent,
  setRuntimeOutboundUserAgent,
  clearRuntimeOutboundUserAgent,
  createConnectTunnel,
  fetchWithProxy,
} from "../src/gateway/outbound-proxy.mjs";
import { validateSettings } from "../src/gateway/state.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import { frameGrpcMessage } from "../native-wire/robin-current.mjs";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";
import { serverFor } from "./helpers/gateway-core-helpers.mjs";

test("outbound connect attempt timeout floor prevents 250ms Happy Eyeballs VPN timeouts without lowering higher user settings", (t) => {
  const prev = net.getDefaultAutoSelectFamilyAttemptTimeout();
  t.after(() => net.setDefaultAutoSelectFamilyAttemptTimeout(prev));

  assert.ok(prev >= MIN_CONNECT_ATTEMPT_TIMEOUT_MS, `Expected module-load timeout floor >= ${MIN_CONNECT_ATTEMPT_TIMEOUT_MS}, got ${prev}`);

  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  ensureConnectAttemptTimeout();
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), MIN_CONNECT_ATTEMPT_TIMEOUT_MS);

  net.setDefaultAutoSelectFamilyAttemptTimeout(8000);
  ensureConnectAttemptTimeout();
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 8000);
});

test("outbound proxy resolver honors HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, and NO_PROXY rules", () => {
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", {}), null);
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { HTTPS_PROXY: "http://127.0.0.1:7890" })?.href, "http://127.0.0.1:7890/");
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { https_proxy: "http://user:pass@127.0.0.1:7890" })?.port, "7890");
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { ALL_PROXY: "http://127.0.0.1:8080" })?.port, "8080");
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost, .googleapis.com" }), null);
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "*" }), null);
  assert.equal(resolveOutboundProxy("https://robinfrontend-pa.googleapis.com", { HTTPS_PROXY: "socks5://127.0.0.1:1080" }), null);
  assert.equal(resolveOutboundProxy("https://[::1]:8443/v1/models", { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost,::1" }), null);
  assert.equal(resolveOutboundProxy("https://[2001:db8::1]/v1/models", { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "2001:db8::1" }), null);
  assert.equal(resolveOutboundProxy("https://[::1]:8443/v1/models", { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "[::1]:443" })?.port, "7890");
});

test("HTTP CONNECT tunnel forwards HTTP/2 traffic with Proxy-Authorization and fails cleanly on proxy rejection", async (t) => {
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

  let seenAuth = null, rejectNext = false;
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
  const connectViaProxy = () => http2.connect(`http://127.0.0.1:${targetPort}`, {
    createConnection: () => createConnectTunnel(proxyUrl, "127.0.0.1", targetPort),
  });

  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "synthetic-token" },
    { openTurn: (token, options) => openDirectTurn(token, options, { connect: connectViaProxy }), timeoutMs: 2000 },
  );
  const res = await provider.runTurn("synthetic", { model: "gemini-neon", messages: [{ role: "user", content: "hello via proxy" }] });
  assert.equal(res.content, "Proxied");
  assert.equal(seenAuth, "Basic " + Buffer.from("alice:secret").toString("base64"));

  rejectNext = true;
  await assert.rejects(
    provider.runTurn("synthetic", { model: "gemini-neon", messages: [{ role: "user", content: "should fail" }] }),
    (err) => {
      assert.equal(err.status, 502);
      assert.ok(["NATIVE_CONNECTION_FAILED", "NATIVE_STREAM_CLOSED_EARLY", "NATIVE_STREAM_FAILED", "NATIVE_STREAM_RESET"].includes(err.code), `Unexpected proxy error code: ${err.code}`);
      return true;
    },
  );
});

test("fetchWithProxy routes HTTP/1 HTTPS strictly through CONNECT tunnel, handles 205 safely, and destroys tunnel on end/abort (#21)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-h1-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, "key.pem"), certPath = path.join(dir, "cert.pem");
  const gen = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=proxy-only.invalid",
  ], { encoding: "utf8" });
  if (gen.status !== 0) { t.skip("openssl unavailable"); return; }

  let slowRes = null;
  const target = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
    if (req.url === "/205") { res.writeHead(205, { "content-length": "0" }); res.end(); return; }
    if (req.url === "/slow") { slowRes = res; res.writeHead(200, { "content-type": "text/plain" }); res.write("chunk1-"); return; }
    res.writeHead(200, { "content-type": "text/plain", connection: "keep-alive" });
    res.end("via-connect-only");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { try { slowRes?.destroy(); } catch {} target.closeAllConnections?.(); target.close(r); }));

  const targetPort = target.address().port;
  const tunnelClosedEvents = [], connectTargets = [];
  const proxy = http.createServer();
  proxy.on("connect", (req, clientSocket, head) => {
    connectTargets.push(req.url);
    if (req.url !== "proxy-only.invalid:443") { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); clientSocket.destroy(); return; }
    tunnelClosedEvents.push(new Promise((resolve) => clientSocket.once("close", resolve)));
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
  t.after(() => new Promise((r) => { proxy.closeAllConnections?.(); proxy.close(r); }));

  const env = { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}` };
  const tlsOptions = { rejectUnauthorized: false };
  const waitClosed = (idx, label) => Promise.race([
    tunnelClosedEvents[idx],
    new Promise((_, rej) => setTimeout(() => rej(new Error(`tunnel socket stayed open after ${label}`)), 2000)),
  ]);

  const okRes = await fetchWithProxy("https://proxy-only.invalid/ok", {}, { env, tlsOptions });
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "via-connect-only");
  assert.deepEqual(connectTargets, ["proxy-only.invalid:443"]);
  await waitClosed(0, "200 end");

  const resetRes = await fetchWithProxy("https://proxy-only.invalid/205", {}, { env, tlsOptions });
  assert.equal(resetRes.status, 205);
  assert.equal(resetRes.body, null);
  await waitClosed(1, "205");

  const ac = new AbortController();
  const slowResp = await fetchWithProxy("https://proxy-only.invalid/slow", { signal: ac.signal }, { env, tlsOptions });
  assert.equal(slowResp.status, 200);
  const reader = slowResp.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString("utf8"), "chunk1-");
  ac.abort(new DOMException("aborted-mid-body", "AbortError"));
  await assert.rejects(() => reader.read());
  await waitClosed(2, "mid-body abort");
});

test("createConnectTunnel validates https:// proxy TLS against proxy host (DNS + IP literal) instead of CONNECT target (#36)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "https-proxy-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const makeCert = (prefix, cn, san) => {
    const keyPath = path.join(dir, `${prefix}-key.pem`), certPath = path.join(dir, `${prefix}-cert.pem`);
    const gen = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", `/CN=${cn}`, "-addext", `subjectAltName=${san}`,
    ], { encoding: "utf8" });
    return gen.status === 0 ? { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) } : null;
  };

  const proxyCert = makeCert("proxy", "localhost", "DNS:localhost,IP:127.0.0.1");
  const targetCert = makeCert("target", "proxy-only.invalid", "DNS:proxy-only.invalid");
  if (!proxyCert || !targetCert) { t.skip("openssl unavailable"); return; }

  const target = https.createServer({ key: targetCert.key, cert: targetCert.cert }, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("via-https-proxy");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { target.close(r); target.closeAllConnections?.(); }));
  const targetPort = target.address().port;

  const seenSnis = [], seenAuths = [];
  const proxy = https.createServer({ key: proxyCert.key, cert: proxyCert.cert });
  proxy.on("tlsClientError", () => {});
  proxy.on("secureConnection", (tlsSocket) => { tlsSocket.on("error", () => {}); seenSnis.push(tlsSocket.servername ?? null); });
  proxy.on("connect", (req, clientSocket, head) => {
    seenAuths.push(req.headers["proxy-authorization"] || null);
    if (req.url !== "proxy-only.invalid:443") { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); clientSocket.destroy(); return; }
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

  const resDns = await fetchWithProxy("https://proxy-only.invalid/ok", {}, { env: { HTTPS_PROXY: `https://alice:secret@localhost:${proxyPort}` }, tlsOptions });
  assert.equal(resDns.status, 200);
  assert.equal(await resDns.text(), "via-https-proxy");
  assert.equal(seenSnis[0], "localhost");
  assert.equal(seenAuths[0], "Basic " + Buffer.from("alice:secret").toString("base64"));

  const resIp = await fetchWithProxy("https://proxy-only.invalid/ok", {}, { env: { HTTPS_PROXY: `https://alice:secret@127.0.0.1:${proxyPort}` }, tlsOptions });
  assert.equal(resIp.status, 200);
  assert.equal(await resIp.text(), "via-https-proxy");
  assert.equal(seenSnis[1], false, "IP literal proxy must not send SNI servername");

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
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "bad\r\nX-Injected: 1" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "bad\nline" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "bad\x00nul" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "非ASCII/1.0" }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "a".repeat(257) }), "node");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "a".repeat(256) }), "a".repeat(256));

  const seenFetchHeaders = [];
  const mockFetch = async (_url, init) => { seenFetchHeaders.push(init.headers); return new Response("ok", { status: 200 }); };
  await fetchWithProxy("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } }, { env: {}, fetchImpl: mockFetch });
  await fetchWithProxy("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } }, { env: { GEMINI_USER_AGENT: "ops-agent/3.0" }, fetchImpl: mockFetch });
  await fetchWithProxy("https://oauth2.googleapis.com/token", { method: "GET", headers: { "User-Agent": "explicit/9.9" } }, { env: { GEMINI_USER_AGENT: "ops-agent/3.0" }, fetchImpl: mockFetch });
  assert.equal(seenFetchHeaders[0]["user-agent"], "node");
  assert.equal(seenFetchHeaders[1]["user-agent"], "ops-agent/3.0");
  assert.equal(seenFetchHeaders[2]["User-Agent"], "explicit/9.9");
  assert.equal(seenFetchHeaders[2]["user-agent"], undefined);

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

  // Live Gateway runtime User-Agent override takes precedence over GEMINI_USER_AGENT and clears cleanly by owner.
  const owner = Symbol("test-ua-owner");
  t.after(() => clearRuntimeOutboundUserAgent(owner));
  assert.equal(setRuntimeOutboundUserAgent("  admin-custom/5.1  ", owner), "admin-custom/5.1");
  assert.equal(resolveOutboundUserAgent(), "admin-custom/5.1");
  assert.equal(resolveOutboundUserAgent({ GEMINI_USER_AGENT: "env-isolated/1.0" }), "env-isolated/1.0");
  assert.throws(() => setRuntimeOutboundUserAgent("bad\r\nua", owner), TypeError);
  assert.doesNotThrow(() => validateSettings({ outboundUserAgent: "admin-custom/5.1" }, { partial: true }));
  assert.doesNotThrow(() => validateSettings({ outboundUserAgent: "" }, { partial: true }));
  assert.throws(() => validateSettings({ outboundUserAgent: "bad\nua" }, { partial: true }), { code: "INVALID_SETTINGS" });
  assert.throws(() => validateSettings({ outboundUserAgent: "非ASCII" }, { partial: true }), { code: "INVALID_SETTINGS" });
  const turnOverride = openDirectTurn("synthetic-token", { messages: [{ role: "user", content: "hi" }], modeCategory: 1, thinkingLevel: 1 }, { connect });
  for await (const ev of turnOverride.events) { if (ev.type === "end") break; }
  turnOverride.cancel();
  assert.equal(seenH2Ua, "admin-custom/5.1");
  clearRuntimeOutboundUserAgent(owner);
  assert.equal(resolveOutboundUserAgent(), "ops-h2/4.2");
});
