import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixture } from "../gateway-fixture.mjs";
import { lengthDelimited as m, varintField as v } from "../../native-wire/protobuf.mjs";

/**
 * Builds a synthetic frame-1014 continuation handle carrying conversationId and token.
 */
export const contFrame = (convId, token = "tok_opaque_1") =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, "utf8")),
    m(2, Buffer.from(token, "utf8")),
  ])));

/**
 * Builds a malformed frame-1014 handle missing conversationId.
 */
export const malformedContFrame = (token = "tok_without_conv") =>
  m(1014, m(1, m(2, Buffer.from(token, "utf8"))));

/**
 * Builds a synthetic frame-1003 upstream response payload.
 */
export const responseFrame = (
  text,
  {
    convId = null,
    mode = 3,
    thinking = 2,
    attribution = "Used 4 Neon High model",
    completed = true,
  } = {},
) =>
  m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from("rc_resp_1")),
      m(2, m(1, Buffer.from(text, "utf8"))),
    ])),
    ...(convId ? [m(2, Buffer.concat([m(1, Buffer.from(convId, "utf8")), m(2, Buffer.from("req_1"))]))] : []),
    ...(completed ? [v(9, 1)] : []),
    ...(attribution ? [m(30, Buffer.from(attribution, "utf8"))] : []),
    v(41, mode),
    v(42, thinking),
  ])));

export const sendChat = (f, body, headers = {}) =>
  f.api("/v1/chat/completions", { method: "POST", body, headers });

export const sendResponses = (f, body, headers = {}) =>
  f.api("/v1/responses", { method: "POST", body, headers });

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function gateControl() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

export const pingTool = [
  {
    type: "function",
    function: {
      name: "ping",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
];

/**
 * Creates a gateway fixture with prefix cache enabled by default and automatic cleanup.
 */
export async function setupPrefixCacheFixture(t, { enablePrefixCache = true, ...opts } = {}) {
  const f = await fixture(opts);
  t.after(f.close);
  if (enablePrefixCache) f.store.updateSettings({ prefixCacheEnabled: true });
  return f;
}

/**
 * Wraps an array of raw protobuf frame buffers into a mock provider turn.
 */
export function turnFromFrames(
  frames,
  { gate = null, delayMs = 0, hangAfter = false, end = { httpStatus: 200, grpcStatus: 0 }, cancel } = {},
) {
  return {
    events: {
      async *[Symbol.asyncIterator]() {
        if (gate) await gate;
        if (delayMs > 0) await delay(delayMs);
        for (const bytes of frames) yield { type: "frame", bytes };
        if (hangAfter) await new Promise(() => {});
        if (end) yield { type: "end", ...end };
      },
    },
    cancel: cancel ?? (() => {}),
  };
}

/**
 * Installs a single static frame sequence on `f.app.provider.openTurn`.
 */
export function mockStaticTurn(f, frames, turnOpts = {}) {
  f.app.provider.openTurn = () => turnFromFrames(frames, turnOpts);
}

/**
 * Creates an isolated env dictionary without host `GATEWAY_*` or `PORT` variables.
 */
export function isolatedGatewayEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("GATEWAY_") || k === "PORT") delete env[k];
  }
  return { ...env, ...extra };
}

/**
 * Creates an isolated temp directory and empty env file for subprocess gateway tests.
 */
export function createTempGatewayDir(t, prefix = "g2a-pc-") {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  fs.chmodSync(dir, 0o700);
  const envFile = path.join(dir, "empty.env");
  fs.writeFileSync(envFile, "# Synthetic isolated startup env\n", { mode: 0o600 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, envFile };
}
