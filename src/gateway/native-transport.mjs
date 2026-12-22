import { decodeGrpcMessage, KNOWN_GOAWAY_REASONS } from "./native-evidence.mjs";
/** Product-only native HTTP2 transport. No App, IPC, research ledger or retry.
 * Prompt tools finish one generation; caller results are new checked API turns.
 */
import http2 from "node:http2";
import net from "node:net";
import crypto from "node:crypto";
import { buildConsumerToolInitial } from "../../native-wire/consumer-tool-codec.mjs";
import {
  lengthDelimited as m,
  varintField as v,
  varint,
  MAX_MESSAGE_BYTES,
} from "../../native-wire/protobuf.mjs";
import {
  GrpcMessageReader,
  frameGrpcMessage,
  NATIVE_VERSION,
  NATIVE_PERSISTENT_CLIENT_VERSION,
} from "../../native-wire/robin-current.mjs";
import { fault } from "./oauth-client-defaults.mjs";
import { PROMPT_MAX_BYTES, temporaryChatForMode } from "../openai-contract.mjs";
import { NATIVE_RESPONSE_LIMITS as RESPONSE_LIMITS } from './native-response-limits.mjs';
import { observeNative } from './native-diagnostic.mjs';
import { connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.mjs';
export const DEFAULT_HTTP2_PING_INTERVAL_MS = 15_000;
export const DEFAULT_HTTP2_PING_TIMEOUT_MS = 30_000;
export const MAX_HTTP2_PING_INTERVAL_MS = 300_000;
export const MIN_HTTP2_PING_INTERVAL_MS = 1_000;
export const HTTP2_PING_INTERVAL_ENV = "GATEWAY_HTTP2_PING_INTERVAL_MS";
// Operator override for the keepalive PING cadence. `0` disables periodic PING
// entirely. Sub-second values and anything above MAX_HTTP2_PING_INTERVAL_MS are
// rejected rather than silently clamped: `=15` (seconds typo) would otherwise
// blast ~67 PINGs/s and trip upstream `too_many_pings` on the first silent turn.
export function parseHttp2PingIntervalEnv(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw.trim())) throw fault("INVALID_HTTP2_PING_INTERVAL");
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value > MAX_HTTP2_PING_INTERVAL_MS) throw fault("INVALID_HTTP2_PING_INTERVAL");
  if (value > 0 && value < MIN_HTTP2_PING_INTERVAL_MS) throw fault("INVALID_HTTP2_PING_INTERVAL");
  return value;
}
export function resolveHttp2PingIntervalMs(env = process.env) {
  return parseHttp2PingIntervalEnv(env[HTTP2_PING_INTERVAL_ENV]) ?? DEFAULT_HTTP2_PING_INTERVAL_MS;
}
export const MIN_CONNECT_ATTEMPT_TIMEOUT_MS = 5000;
// Node v22 defaults Happy Eyeballs per-family attempt timeout to 250ms, which aborts
// IPv4 connects over high-RTT VPN tunnels when IPv6 returns immediate EHOSTUNREACH.
export function ensureConnectAttemptTimeout(minMs = MIN_CONNECT_ATTEMPT_TIMEOUT_MS) {
  if (
    typeof net.getDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    net.getDefaultAutoSelectFamilyAttemptTimeout() < minMs
  ) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(minMs);
  }
}
ensureConnectAttemptTimeout();
export const NATIVE_ORIGIN = "https://robinfrontend-pa.googleapis.com";
export const NATIVE_RPC =
  "/assistant.mobile.robin.RobinService/ProcessQuery";
// ProcessQuery compatibility snapshot shared with native-wire/robin-current.mjs.
// A protocol constant, not a runtime App dependency or copied device identity.
// RequestMetadata.ClientType. A token minted by a specific OAuth client family must be
// presented with the matching client type: the desktop/web client (1) is rejected with
// "Invalid request metadata" when sent as the mobile client (21) and vice versa.
export const NATIVE_CLIENT_TYPE = 21;
export const NATIVE_DESKTOP_CLIENT_TYPE = 1;
export const NATIVE_COMPATIBILITY_VERSION = NATIVE_VERSION;
export const NATIVE_PERSISTENT_COMPATIBILITY_VERSION = NATIVE_PERSISTENT_CLIENT_VERSION;
const VALID_CLIENT_INSTANCE_ID_RE = /^[\x21-\x7e]{1,128}$/;

export function normalizeClientInstanceId(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed && VALID_CLIENT_INSTANCE_ID_RE.test(trimmed) ? trimmed : null;
}
const FRAME2_LEAD = Buffer.concat([v(1, 1), varint(1007n * 8n + 2n)]);
const FRAME2_INNER_TAG = varint(1n * 8n + 2n);
const FRAME3_WIRE = frameGrpcMessage(
  Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))]),
);
function buildTurnWire(initial, textBytes) {
  if (!Buffer.isBuffer(initial) || initial.length > MAX_MESSAGE_BYTES) {
    throw new RangeError("Message exceeds budget");
  }
  const textLenVarint = varint(textBytes.length);
  const innerLen = FRAME2_INNER_TAG.length + textLenVarint.length + textBytes.length;
  const outerLenVarint = varint(innerLen);
  const frame2Len = FRAME2_LEAD.length + outerLenVarint.length + innerLen;
  if (frame2Len > MAX_MESSAGE_BYTES) {
    throw new RangeError("Message exceeds budget");
  }
  const totalBytes = 5 + initial.length + 5 + frame2Len + FRAME3_WIRE.length;
  if (totalBytes > 16 * 1024 * 1024) throw fault("PROMPT_TOO_LARGE", 413);
  const wire = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  wire[offset] = 0;
  wire.writeUInt32BE(initial.length, offset + 1);
  offset += 5;
  offset += initial.copy(wire, offset);
  wire[offset] = 0;
  wire.writeUInt32BE(frame2Len, offset + 1);
  offset += 5;
  offset += FRAME2_LEAD.copy(wire, offset);
  offset += outerLenVarint.copy(wire, offset);
  offset += FRAME2_INNER_TAG.copy(wire, offset);
  offset += textLenVarint.copy(wire, offset);
  offset += textBytes.copy(wire, offset);
  FRAME3_WIRE.copy(wire, offset);
  return wire;
}
export function openDirectTurn(
  token,
  {
    messages,
    images = [],
    modeCategory = 3,
    thinkingLevel = 2,
    smartModelSelection = false,
    temporaryChat,
    clientVersion,
    clientType = NATIVE_CLIENT_TYPE,
    continuation,
    timeoutMs = 180000,
    pingIntervalMs,
    pingTimeoutMs = DEFAULT_HTTP2_PING_TIMEOUT_MS,
    signal,
    allowNativeTools = false,
    nativeToolMode = null,
    videoAspectRatio = "16:9",
    videoFormat = "mp4",
    clientInstanceId,
    emitHeaders = false,
    diagnostic,
    onHeaders,
  } = {},
  { connect = connectHttp2 } = {},
) {
  if (
    typeof token !== "string" ||
    !token ||
    token.length > 65536 ||
    /\s/.test(token)
  )
    throw fault("NATIVE_CREDENTIAL_REQUIRED", 503);
  if (
    !Array.isArray(messages) ||
    messages.length !== 1 ||
    messages[0]?.role !== "user" ||
    typeof messages[0].content !== "string" ||
    !messages[0].content
  )
    throw fault("INVALID_NATIVE_INPUT");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000)
    throw fault("INVALID_TIMEOUT");
  // Resolved lazily so the transport keeps a single keepalive policy source while
  // callers (and tests) may still pass an explicit cadence.
  if (pingIntervalMs === undefined) pingIntervalMs = resolveHttp2PingIntervalMs();
  if (signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
  const text = messages[0].content;
  if (Buffer.byteLength(text, "utf8") > PROMPT_MAX_BYTES) throw fault("PROMPT_TOO_LARGE", 413);
  const textBytes = Buffer.from(text, "utf8");
  const effectiveTemporaryChat = temporaryChat ?? temporaryChatForMode(modeCategory);
  const initial = buildConsumerToolInitial({
    userText: text,
    images,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: effectiveTemporaryChat,
    continuation,
    allowNativeTools,
    nativeToolMode,
    videoAspectRatio,
    videoFormat,
    clientMetadata: {
      clientType,
      languageCode: "en",
      interfaceLanguageCode: "en",
      clientVersion: clientVersion ?? NATIVE_COMPATIBILITY_VERSION,
      clientInstanceId: normalizeClientInstanceId(clientInstanceId) ?? crypto.randomUUID(),
      triggerType: 1,
      uiSource: 1,
    },
  }, { maxInputBytes: PROMPT_MAX_BYTES });
  let wire = buildTurnWire(initial, textBytes);
  const requestBytes = wire.length;
  const note = (name, values) => observeNative(diagnostic, 'event', name, values);
  note('transport_open', { mode: modeCategory, thinking: thinkingLevel, timeoutMs, bytes: requestBytes });
  let client,
    socket,
    connectionEnd = null,
    streamCloseCode = null,
    request,
    timer,
    pingTimer = null,
    pingAckTimer = null,
    pingInFlight = false,
    transportStartedAt = Date.now(),
    lastInboundAt = transportStartedAt,
    // Keepalive reads this, not lastInboundAt: a PING ACK must not count as
    // application liveness or the idle gate would starve the next PING.
    lastApplicationInboundAt = transportStartedAt,
    pingSentCount = 0,
    goawayCode = null,
    goawayReason = null,
    goawayUnprocessed = false,
    closed = false,
    ended = false,
    error = null,
    waiting = null,
    httpStatus = null,
    grpcStatus = null,
    grpcMessage = null,
    http2ResetCode = null,
    received = 0,
    queued = 0;
  const items = [],
    reader = new GrpcMessageReader({ maxBytes: RESPONSE_LIMITS.frameBytes, maxDecodedBytes: RESPONSE_LIMITS.queuedBytes });
  let itemHead = 0;
  const detachSocketListeners = () => {
    const current = socket;
    socket = null;
    if (!current) return;
    try { current.removeListener?.('end', socketEnd); } catch {}
    try { current.removeListener?.('close', socketClose); } catch {}
  };
  const connectionEnded = (kind) => {
    if (closed || ended || connectionEnd) return;
    // Node's socketOnClose() locally closes unfinished streams with CANCEL.
    // Capture the code BEFORE that handler so its synthetic 8 is not peer RST evidence.
    const code = request?.rstCode;
    connectionEnd = { rstCode: Number.isInteger(code) ? code : 0 };
    note(`peer_connection_${kind}`, { rstCode: connectionEnd.rstCode });
    if (kind === 'close') detachSocketListeners();
  };
  const socketEnd = () => connectionEnded('end');
  const socketClose = () => connectionEnded('close');
  const stopPing = () => {
    if (pingTimer) {
      clearTimeout(pingTimer);
      pingTimer = null;
    }
    if (pingAckTimer) {
      clearTimeout(pingAckTimer);
      pingAckTimer = null;
    }
    pingInFlight = false;
  };
  const stop = () => {
    clearTimeout(timer);
    stopPing();
    signal?.removeEventListener("abort", abort);
    detachSocketListeners();
    note('local_stream_close', { requestedCode: ended ? 0 : 8, rstCode: request?.rstCode });
    try {
      request?.close(ended ? http2.constants.NGHTTP2_NO_ERROR : http2.constants.NGHTTP2_CANCEL);
    } catch {}
    const session = client;
    const destroy = () => { note('local_session_destroy'); try { session?.destroy(); } catch {} };
    if (typeof session?.close !== "function") { destroy(); return; }
    // Graceful session shutdown flushes RST_STREAM before closing the socket.
    // A hard bound still prevents a peer from holding cleanup open forever.
    try { session?.socket?.unref?.(); } catch {}
    const cleanup = setTimeout(destroy, 250); cleanup.unref();
    session.once?.("close", () => clearTimeout(cleanup));
    try { session.close(); } catch { clearTimeout(cleanup); destroy(); }
  };
  const push = (event) => {
    if (closed) return;
    if (waiting) {
      const resolve = waiting.resolve;
      waiting = null;
      resolve({ value: event, done: false });
    } else {
      const size = event.bytes?.length ?? 0;
      if (queued + size > RESPONSE_LIMITS.queuedBytes) return fail("NATIVE_RECEIVE_LIMIT");
      queued += size;
      items.push(event);
    }
  };
  const fail = (code, status = 502) => {
    if (closed) return;
    note('transport_failure', { code });
    error = fault(code, status);
    closed = true;
    if (waiting) {
      waiting.reject(error);
      waiting = null;
    }
    stop();
  };
  const abort = () => { note('local_signal_abort'); fail("REQUEST_CANCELLED", 499); };
  const events = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (itemHead < items.length) {
        const value = items[itemHead];
        items[itemHead] = undefined;
        itemHead++;
        if (itemHead === items.length) {
          items.length = 0;
          itemHead = 0;
        } else if (itemHead >= 64 && itemHead * 2 >= items.length) {
          items.splice(0, itemHead);
          itemHead = 0;
        }
        queued -= value.bytes?.length ?? 0;
        return Promise.resolve({ value, done: false });
      }
      if (error) return Promise.reject(error);
      if (ended || closed) return Promise.resolve({ done: true });
      if (waiting) return Promise.reject(fault("NATIVE_READER_BUSY", 502));
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
      });
    },
    return() {
      cancel();
      return Promise.resolve({ done: true });
    },
  };
  const cancel = () => {
    if (closed) return;
    note('local_cancel');
    closed = true;
    items.length = 0;
    itemHead = 0;
    queued = 0;
    if (waiting) {
      waiting.resolve({ done: true });
      waiting = null;
    }
    stop();
  };
  const rejectPeerReset = () => {
    // Sample before our own stop()/cancel(); local cleanup must not become upstream evidence.
    if (closed) return false;
    const code = request?.rstCode;
    if (!Number.isInteger(code) || code <= 0 || code > 0xffffffff) return false;
    if (connectionEnd?.rstCode === 0) {
      streamCloseCode = code;
      fail("NATIVE_STREAM_CLOSED_EARLY");
      return true;
    }
    http2ResetCode = code;
    note('peer_reset', { rstCode: code });
    fail("NATIVE_STREAM_RESET");
    return true;
  };
  const status = (headers) => {
    if (headers["grpc-message"] !== undefined)
      grpcMessage = decodeGrpcMessage(headers["grpc-message"]);
    if (headers[":status"] !== undefined)
      httpStatus = Number(headers[":status"]);
    if (headers["grpc-status"] !== undefined) {
      const parsed = Number(headers["grpc-status"]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 16)
        return fail("NATIVE_INVALID_STATUS");
      grpcStatus = parsed;
    }
    if (httpStatus === 429 || grpcStatus === 8)
      return fail("NATIVE_QUOTA_EXHAUSTED", 429);
    if ([401, 403].includes(httpStatus) || [7, 16].includes(grpcStatus))
      return fail(
        "NATIVE_PERMISSION_OR_AUTH",
        [401, 403].includes(httpStatus) ? httpStatus : 403,
      );
    if (httpStatus === 503) {
      if (grpcStatus !== null && grpcStatus !== 0 && grpcStatus !== 14)
        return fail("NATIVE_TURN_FAILED");
      return fail("NATIVE_UPSTREAM_UNAVAILABLE", 503);
    }
    if (httpStatus !== null && httpStatus !== 200)
      return fail("NATIVE_HTTP_REJECTED");
  };
  timer = setTimeout(() => { note('transport_deadline'); fail("NATIVE_TRANSPORT_TIMEOUT"); }, timeoutMs);
  timer.unref();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    client = connect(NATIVE_ORIGIN);
    try {
      socket = client.socket;
      socket?.setKeepAlive?.(true, 15_000);
      socket?.prependOnceListener?.('end', socketEnd);
      socket?.prependOnceListener?.('close', socketClose);
    } catch {
      detachSocketListeners();
    }
    client.on("error", () => fail("NATIVE_CONNECTION_FAILED"));
    // Record GOAWAY unconditionally: Node forwards a non-zero session error code
    // into request.rstCode, so without this a session GOAWAY is indistinguishable
    // from a peer RST_STREAM on the admin surface.
    client.on("goaway", (code, lastStreamID, opaqueData) => {
      note('peer_goaway', { goawayCode: code });
      // A GOAWAY observed after this turn already settled is teardown noise, not
      // peer evidence for the recorded failure.
      if (closed || ended) return;
      if (Number.isInteger(code) && code >= 0 && code <= 0xffffffff) goawayCode = code;
      if (Number.isInteger(lastStreamID) && Number.isInteger(request?.id) && request.id > lastStreamID) goawayUnprocessed = true;
      if (Buffer.isBuffer(opaqueData) && opaqueData.length > 0 && opaqueData.length <= 64) {
        const reason = opaqueData.toString("utf8");
        if (KNOWN_GOAWAY_REASONS.has(reason)) goawayReason = reason;
      }
    });
    if (Number.isInteger(pingIntervalMs) && pingIntervalMs > 0 && typeof client.ping === "function") {
      let pingSeq = 0, activePingSeq = 0;
      // Self-rescheduling timeout, not a fixed-phase setInterval: after headers or a
      // DATA chunk arriving mid-interval, a fixed tick would delay the first keepalive
      // PING by up to a full extra interval (2x the documented silence budget).
      const armPingTimer = (delayMs) => {
        pingTimer = setTimeout(() => {
          pingTimer = null;
          if (closed || ended) return;
          if (client.closed || client.destroyed || client.connecting || pingInFlight) {
            armPingTimer(pingIntervalMs);
            return;
          }
          // Idle-gated keepalive: inbound application traffic already proves the
          // connection is alive, so PING only during silent thinking/prefill gaps.
          const idleMs = Date.now() - lastApplicationInboundAt;
          if (idleMs < pingIntervalMs) {
            armPingTimer(Math.max(1, pingIntervalMs - idleMs));
            return;
          }
          armPingTimer(pingIntervalMs);
          const seq = ++pingSeq;
          activePingSeq = seq;
          const pingStartedAt = Date.now();
          pingInFlight = true;
          let pingQueued = true;
          let sent = false;
          try {
            sent = client.ping((err) => {
              if (!pingQueued || seq !== activePingSeq) return;
              if (pingAckTimer) {
                clearTimeout(pingAckTimer);
                pingAckTimer = null;
              }
              pingInFlight = false;
              if (closed || ended) return;
              if (err) {
                if (err.code === "ERR_HTTP2_PING_CANCEL") return;
                note("transport_ping_timeout");
                fail("NATIVE_CONNECTION_FAILED");
                return;
              }
              lastInboundAt = Date.now();
            });
          } catch {
            pingQueued = false;
            if (activePingSeq === seq) activePingSeq = 0;
            pingInFlight = false;
            return;
          }
          if (sent === false) {
            pingQueued = false;
            if (activePingSeq === seq) activePingSeq = 0;
            pingInFlight = false;
            return;
          }
          pingSentCount++;
          if (Number.isInteger(pingTimeoutMs) && pingTimeoutMs > 0 && !closed && !ended && pingInFlight && activePingSeq === seq) {
            const armAckWatchdog = (delayMs) => {
              pingAckTimer = setTimeout(() => {
                pingAckTimer = null;
                if (closed || ended || !pingInFlight || activePingSeq !== seq) return;
                const idleSinceInbound = Date.now() - lastInboundAt;
                if (lastInboundAt >= pingStartedAt && idleSinceInbound < pingTimeoutMs) {
                  armAckWatchdog(Math.max(1, pingTimeoutMs - idleSinceInbound));
                  return;
                }
                note("transport_ping_timeout");
                fail("NATIVE_CONNECTION_FAILED");
              }, delayMs);
              pingAckTimer.unref();
            };
            armAckWatchdog(pingTimeoutMs);
          }
        }, delayMs);
        pingTimer.unref();
      };
      armPingTimer(pingIntervalMs);
    }
    request = client.request({
      ":method": "POST",
      ":path": NATIVE_RPC,
      authorization: "Bearer " + token,
      "content-type": "application/grpc",
      "grpc-timeout": `${timeoutMs}m`,
      te: "trailers",
      "user-agent": resolveOutboundUserAgent(),
    });
    request.on("response", headers => {
      lastInboundAt = Date.now();
      if (!closed) lastApplicationInboundAt = lastInboundAt;
      note('peer_headers', { httpStatus: Number(headers[':status']), grpcStatus: Number(headers['grpc-status']) });
      if (typeof onHeaders === 'function') try { onHeaders(); } catch {}
      status(headers);
      if (emitHeaders && !closed && httpStatus === 200) push({ type: 'headers', httpStatus });
    });
    request.on("trailers", headers => { lastInboundAt = Date.now(); note('peer_trailers', { grpcStatus: Number(headers['grpc-status']) }); status(headers); });
    request.on("error", () => {
      note('stream_error', { rstCode: request?.rstCode });
      if (!rejectPeerReset()) fail("NATIVE_STREAM_FAILED");
    });
    request.on("close", () => {
      note('stream_close', { rstCode: request?.rstCode });
      if (!ended && !closed && !rejectPeerReset())
        fail("NATIVE_STREAM_CLOSED_EARLY");
    });
    request.on("data", (chunk) => {
      if (closed) return;
      lastInboundAt = Date.now();
      lastApplicationInboundAt = lastInboundAt;
      note('peer_data', { bytes: chunk.length });
      try {
        received += chunk.length;
        if (received > RESPONSE_LIMITS.wireBytes) return fail("NATIVE_RECEIVE_LIMIT");
        for (const bytes of reader.push(chunk)) {
          observeNative(diagnostic, 'frame', bytes);
          push({ type: "frame", bytes });
        }
      } catch {
        fail("NATIVE_FRAME_REJECTED");
      }
    });
    request.on("end", () => {
      lastInboundAt = Date.now();
      // Not an inbound application payload: keep the last DATA age honest for evidence.
      note('stream_end', { rstCode: request?.rstCode });
      if (closed) return;
      // Node may emit readable 'end' for RST_STREAM(CANCEL). That is not a successful end.
      if (rejectPeerReset()) return;
      try {
        reader.finish();
        push({ type: "end", httpStatus, grpcStatus });
        ended = true;
        clearTimeout(timer);
        stopPing();
      } catch {
        fail("NATIVE_FRAME_REJECTED");
      }
    });
    note('local_half_close', { bytes: requestBytes });
    const payloadToSend = wire;
    wire = null;
    request.end(payloadToSend);
  } catch {
    wire = null;
    fail("NATIVE_CONNECTION_FAILED");
  }
  return {
    events,
    cancel,
    getSafeStatus: () => {
      const now = Date.now();
      // Provenance: Node forwards a non-zero session GOAWAY code into request.rstCode,
      // and a GOAWAY(0) whose lastStreamID excludes our stream also fails it
      // (REFUSED_STREAM). Both are session-level, not per-stream resets.
      const sessionGoawayFailed = goawayCode !== null && (goawayCode !== 0 || goawayUnprocessed);
      const failureScope =
        sessionGoawayFailed
          ? "session"
          : http2ResetCode !== null
            ? "stream"
            : streamCloseCode !== null || connectionEnd
              ? "connection"
              : null;
      return {
        httpStatus,
        grpcStatus,
        ...(grpcMessage ? { grpcMessage } : {}),
        ...(http2ResetCode !== null ? { http2ResetCode } : {}),
        ...(goawayCode !== null ? { http2GoawayCode: goawayCode } : {}),
        ...(goawayReason ? { http2GoawayReason: goawayReason } : {}),
        ...(failureScope ? { http2FailureScope: failureScope } : {}),
        ...(connectionEnd ? { connectionEndObserved: true } : {}),
        ...(streamCloseCode !== null ? { streamCloseCode } : {}),
        pingSentCount,
        lastApplicationDataAgoMs: Math.max(0, now - lastApplicationInboundAt),
        transportElapsedMs: Math.max(0, now - transportStartedAt),
        ended,
        receivedBytes: received,
        requestBytes,
      };
    },
  };
}
