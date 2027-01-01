import net from "node:net";
import { TextDecoder } from "node:util";
import * as protocol from "../native-provider.mjs";
import { QUOTA_DOWNGRADE_REASONS, quotaDowngradeCode, isExplicitQuotaFailure } from "./quota-failover.mjs";
import { fault } from "./state.mjs";
import { MAX_IMAGE_GEN_REFERENCE_IMAGES } from "./native-image-generation.mjs";
import { MAX_VIDEO_GEN_REFERENCE_IMAGES } from "./native-video-generation.mjs";
import {
  formatUnsupportedNativeToolGuidance,
  isNonRetryableGatewayHttpError,
  isUnsupportedNativeToolCode,
  normalizeNativeToolReportReason,
} from "./native-tool-guidance.mjs";

export function hasDuplicateHostHeader(rawHeaders) {
  if (!Array.isArray(rawHeaders)) return false;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (typeof rawHeaders[i] === "string" && rawHeaders[i].toLowerCase() === "host") {
      count++;
      if (count > 1) return true;
    }
  }
  return false;
}

/** Parse and canonicalize an HTTP Host header while keeping explicit default ports intact. */
export function parseHostHeader(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 255)
    return null;
  if (raw.startsWith("[")) {
    const match = raw.match(/^\[([0-9a-fA-F:.]+)\](?::([1-9][0-9]{0,4}))?$/);
    if (!match || net.isIP(match[1]) !== 6) return null;
    const port = match[2] ?? "";
    if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
    let parsed;
    try {
      parsed = new URL(`http://[${match[1]}]`);
    } catch {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    return { hostname, bareHost: hostname.slice(1, -1), port, family: 6 };
  }
  const match = raw.match(/^([A-Za-z0-9._-]+)(?::([1-9][0-9]{0,4}))?$/);
  if (!match) return null;
  const hostPart = match[1];
  const port = match[2] ?? "";
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
  let parsed;
  try {
    parsed = new URL(`http://${hostPart}`);
  } catch {
    return null;
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.port
  )
    return null;
  const hostname = parsed.hostname.toLowerCase();
  // Reject non-canonical IPv4 shorthand forms such as 127.1 or 2130706433.
  if (hostPart.toLowerCase() !== hostname) return null;
  return { hostname, bareHost: hostname, port, family: net.isIP(hostname) };
}

function isPrivateIPv4Bytes(a, b) {
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function parseIPv6Words(bareHost) {
  const halves = bareHost.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ];
  return groups.length === 8 ? groups.map((g) => parseInt(g, 16)) : null;
}

/** Parse optional GATEWAY_CHAT_STREAM_THOUGHTS ('0' or '1'; default false). */
export function parseChatStreamThoughtsEnv(value) {
  if (value === undefined || value === null || value === "") return false;
  if (value === "0") return false;
  if (value === "1") return true;
  throw fault("INVALID_CHAT_STREAM_THOUGHTS", 400);
}

/** Parse optional GATEWAY_STREAM_TOOL_CALLS ("0" or "1"; default false).
 * Opt-in only: publishes a validated caller tool call before the native turn ends.
 * The default keeps holding calls until the final snapshot so a same-ID revision
 * can still retract a draft call (see #11). */
export function parseStreamToolCallsEnv(value) {
  if (value === undefined || value === null || value === "") return false;
  if (value === "0") return false;
  if (value === "1") return true;
  throw fault("INVALID_STREAM_TOOL_CALLS", 400);
}

/** Parse optional GATEWAY_ALLOWED_PROBE_HOSTS (comma-separated string or array of host[:port]). */
export function parseProbeHosts(value) {
  if (value === undefined || value === null || value === "")
    return Object.freeze([]);
  let items;
  if (Array.isArray(value)) {
    if (value.length === 0) return Object.freeze([]);
    items = value;
  } else if (typeof value === "string") {
    if (Buffer.byteLength(value) > 8192) throw fault("INVALID_PROBE_HOSTS", 400);
    items = value.split(",").map((s) => s.trim());
  } else {
    throw fault("INVALID_PROBE_HOSTS", 400);
  }
  if (items.length > 64) throw fault("INVALID_PROBE_HOSTS", 400);
  const rules = [];
  for (const entry of items) {
    let raw;
    if (typeof entry === "string") {
      raw = entry.trim();
    } else if (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof entry.hostname === "string" &&
      typeof entry.port === "string"
    ) {
      raw = entry.port ? `${entry.hostname}:${entry.port}` : entry.hostname;
    } else {
      throw fault("INVALID_PROBE_HOSTS", 400);
    }
    const parsed = parseHostHeader(raw);
    if (!parsed) throw fault("INVALID_PROBE_HOSTS", 400);
    rules.push(Object.freeze({ hostname: parsed.hostname, port: parsed.port }));
  }
  return Object.freeze(rules);
}

/** Return true for built-in container/internal probe hosts or explicitly configured probe hosts. */
export function isInternalProbeHost(parsedHost, customProbeHosts = []) {
  if (
    customProbeHosts.some(
      (rule) =>
        rule.hostname === parsedHost.hostname &&
        (rule.port === "" || (parsedHost.port || "80") === rule.port),
    )
  )
    return true;
  if (parsedHost.family === 4) {
    const [a, b] = parsedHost.bareHost.split(".").map(Number);
    return isPrivateIPv4Bytes(a, b);
  }
  if (parsedHost.family === 6) {
    const words = parseIPv6Words(parsedHost.bareHost);
    if (!words) return false;
    if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true;
    if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff)
      return isPrivateIPv4Bytes(words[6] >> 8, words[6] & 0xff);
    return (words[0] & 0xfe00) === 0xfc00 || (words[0] & 0xffc0) === 0xfe80;
  }
  return (
    parsedHost.hostname === "localhost" ||
    /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(parsedHost.hostname) ||
    /\.(?:internal|local|localhost|home\.arpa|svc|svc\.cluster\.local)$/.test(
      parsedHost.hostname,
    )
  );
}

// Terminal operation failure after bounded provider recovery, never an input limit.
export const NO_OUTPUT_FAILURES = new Set(['NATIVE_STREAM_CLOSED_EARLY', 'NATIVE_TURN_TIMEOUT',
  'NATIVE_STREAM_RESET', 'NATIVE_CONNECTION_FAILED', 'NATIVE_STREAM_FAILED',
  'INCOMPLETE_NATIVE_RESPONSE', 'EMPTY_NATIVE_RESPONSE']);

export function errorPayload(error) {
  const code =
    typeof error?.code === "string" && /^[A-Z0-9_]{1,80}$/.test(error.code)
      ? error.code
      : "INTERNAL_ERROR";
  const reason = error?.nativeEvidence?.downgradeReason;
  const quotaReason = isExplicitQuotaFailure(error) && quotaDowngradeCode(reason) === code
    ? QUOTA_DOWNGRADE_REASONS[reason] : null;
  const previousCode = typeof error?.previousErrorCode === "string" && /^[A-Z0-9_]{1,80}$/.test(error.previousErrorCode) ? error.previousErrorCode : null;
  const previousRequestId = typeof error?.previousRequestId === "string" && /^req_[A-Za-z0-9_-]{1,80}$/.test(error.previousRequestId) ? error.previousRequestId : null;
  const toolReason = error?.nativeEvidence?.toolProtocolReason ?? error?.toolProtocolReason;
  const toolProtocolReason = (code === 'MALFORMED_TOOL_CALL' || previousCode === 'MALFORMED_TOOL_CALL') &&
    ['opening_fence', 'closing_fence', 'hallucinated_caller_result'].includes(toolReason) ? toolReason : null;
  const terminal = code === 'GENERATION_FAILED' && error?.terminalNoOutput === true;
  const unsupportedNativeTool = isUnsupportedNativeToolCode(code);
  const nativeToolReportReason =
    code === 'UNSUPPORTED_NATIVE_TOOL_REPORT'
      ? normalizeNativeToolReportReason(error?.nativeToolReportReason)
      : null;
  const param =
    typeof error?.param === "string" &&
    /^[A-Za-z0-9_.\[\]-]{1,160}$/.test(error.param)
      ? error.param
      : null;
  return {
    error: {
      message: terminal ? 'Generation ended without output. Gateway recovery is exhausted; this turn has failed.'
        : code === 'MALFORMED_TOOL_CALL' && toolProtocolReason === 'hallucinated_caller_result' ? `${code}: upstream emitted a synthetic caller tool result marker. No tool call was released.`
        : code === 'MALFORMED_TOOL_CALL' && toolProtocolReason ? `${code}: invalid ${toolProtocolReason} layout. No tool call was released.`
        : code === 'TOOL_CALL_LIMIT' ? 'TOOL_CALL_LIMIT: upstream emitted more than 32 tool calls in a single turn. No tool call was released.'
        : code === 'UNSUPPORTED_PARAMETER' && param ? `UNSUPPORTED_PARAMETER: ${param}`
        : code === 'UNSUPPORTED_MODEL' ? (typeof error?.publicMessage === 'string' && error.publicMessage.length > 0 ? `${code}: ${error.publicMessage}` : `UNSUPPORTED_MODEL: supported models are ${protocol.NATIVE_MODELS.join(', ')} (alias: gemini-argon -> gemini-neon)`)
        : code === 'NATIVE_UPSTREAM_UNAVAILABLE' ? 'NATIVE_UPSTREAM_UNAVAILABLE: upstream Google service temporarily unavailable (HTTP 503 / gRPC UNAVAILABLE)'
        : code === 'SERVER_SHUTDOWN' ? 'SERVER_SHUTDOWN: gateway is restarting; retry the request'
        : code === 'IMAGE_COUNT_EXCEEDED' ? 'IMAGE_COUNT_EXCEEDED: Request exceeds the context window image/media attachment limit (context_length_exceeded). Reduce attached files or compact conversation history, or raise maxRequestImages in gateway settings.'
        : code === 'IMAGES_TOO_LARGE' ? 'IMAGES_TOO_LARGE: Request exceeds the context window image/media payload limit (context_length_exceeded). Reduce attached files or compact conversation history.'
        : code === 'PROMPT_TOO_LARGE' ? 'PROMPT_TOO_LARGE: Request exceeds the context window limit (context_length_exceeded). Compact conversation history or reduce prompt size.'
        : code === 'PROMPT_SIZE_LIMIT' ? 'PROMPT_SIZE_LIMIT: Request exceeds the context window prompt size limit (context_length_exceeded). Compact conversation history or raise maxPromptBytes in gateway settings.'
        : code === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE: Request exceeds the context window payload limit (context_length_exceeded). Compact conversation history or reduce request size.'
        : code === 'MODEL_DOWNGRADE_REJECTED' ? 'MODEL_DOWNGRADE_REJECTED: upstream downgraded the requested model (check account plan eligibility and ensure Gemini Apps Activity / History is enabled on the Google account).'
        : code === 'QUOTA_AUTH_REJECTED' ? 'QUOTA_AUTH_REJECTED: Google rejected the consumer quota lookup (GetUsageInfo). Google Workspace or managed accounts may not expose consumer quota windows, so chat may still work; if sign-in expired or chat also fails, reconnect the account.'
        : unsupportedNativeTool
          ? `${code}: ${formatUnsupportedNativeToolGuidance('gateway', {
              nativeToolTurn: error?.nativeToolTurn === true,
              reportReason: nativeToolReportReason,
            })}`
        : code === 'NATIVE_YOUTUBE_DISABLED' ? 'NATIVE_YOUTUBE_DISABLED: Native YouTube analysis is disabled in gateway settings. Enable nativeYoutubeEnabled in Admin Settings, set GATEWAY_NATIVE_YOUTUBE=1, or run gemini-gateway native-youtube on.'
        : code === 'NATIVE_YOUTUBE_URL_REQUIRED' ? 'NATIVE_YOUTUBE_URL_REQUIRED: native_youtube requests must include a public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).'
        : typeof error?.publicMessage === 'string' && error.publicMessage.length > 0 ? `${code}: ${error.publicMessage}`
        : code,
      type:
        terminal ? "server_error" : error?.status === 401
          ? "authentication_error"
          : error?.status === 429 ? "rate_limit_error"
          : error?.status < 500
            ? "invalid_request_error"
            : "server_error",
      param,
      code,
      ...(terminal ? { terminal: true, retryable: false, client_action: 'stop_turn',
        upstream_code: error.upstreamCode, upstream_status: error.upstreamStatus }
        : unsupportedNativeTool ? { terminal: true, retryable: false, client_action: 'stop_turn' }
        : {}),
      ...(previousCode ? { previous_code: previousCode } : {}),
      ...(previousRequestId ? { previous_request_id: previousRequestId } : {}),
      ...(quotaReason ? { quota_fallback: true, quota_reason: quotaReason } : {}),
      ...(toolProtocolReason ? { tool_protocol_reason: toolProtocolReason } : {}),
      ...(nativeToolReportReason ? { native_tool_report_reason: nativeToolReportReason } : {}),
    },
  };
}

export function json(res, value, status = 200, extraHeaders = null) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(value));
}

export function effectiveMaxImages(settings) {
  const limit = settings?.maxRequestImages;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

export function effectiveImageGenMaxRefs(settings) {
  const opMax = effectiveMaxImages(settings);
  return opMax !== undefined ? Math.min(opMax, MAX_IMAGE_GEN_REFERENCE_IMAGES) : MAX_IMAGE_GEN_REFERENCE_IMAGES;
}

export function effectiveVideoGenMaxRefs(settings) {
  const opMax = effectiveMaxImages(settings);
  return opMax !== undefined ? Math.min(opMax, MAX_VIDEO_GEN_REFERENCE_IMAGES) : MAX_VIDEO_GEN_REFERENCE_IMAGES;
}

export async function readJson(req, limit, { distinguishNonObject = false, budget = null } = {}) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? ""))
    throw fault("JSON_CONTENT_TYPE_REQUIRED", 415);
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) {
      req.resume();
      throw fault("REQUEST_TOO_LARGE", 413);
    }
    if (budget && !budget.reserve(chunk.length)) {
      req.resume();
      throw fault("GATEWAY_BUSY", 429);
    }
    chunks.push(chunk);
  }
  let text;
  let value;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    value = JSON.parse(text);
  } catch {
    throw fault("INVALID_JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fault(distinguishNonObject ? "INVALID_REQUEST" : "INVALID_JSON");
  }
  // An operator-facing byte limit must compare UTF-8 bytes, otherwise non-ASCII input
  // is undercounted by up to 3x. `length` is the raw received body byte count.
  Object.defineProperty(value, "__promptBytes", { value: length, enumerable: false });
  return value;
}

export function only(obj, keys) {
  const unexpected = Object.keys(obj).find((k) => !keys.includes(k));
  if (unexpected !== undefined) {
    const error = fault("UNSUPPORTED_PARAMETER");
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(unexpected)) error.param = unexpected;
    throw error;
  }
}

export function createBodyBudget({ getLimit, getInFlight, setInFlight }) {
  let reservedBodyBytes = 0;
  let transferredBodyBudget = false;
  return {
    reserve(n) {
      const limit = getLimit();
      if (getInFlight() + n > limit) return false;
      setInFlight(getInFlight() + n);
      reservedBodyBytes += n;
      return true;
    },
    release() {
      if (!transferredBodyBudget && reservedBodyBytes > 0) {
        setInFlight(Math.max(0, getInFlight() - reservedBodyBytes));
        reservedBodyBytes = 0;
      }
    },
    transfer() {
      if (transferredBodyBudget) return () => {};
      transferredBodyBudget = true;
      let held = reservedBodyBytes;
      reservedBodyBytes = 0;
      return () => {
        if (held > 0) {
          setInFlight(Math.max(0, getInFlight() - held));
          held = 0;
        }
      };
    },
  };
}

export function applySecurityHeaders(res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

export function validateRequestTarget(req, origin, normalizedProbeHosts) {
  if (!origin) throw fault("STARTING", 503);
  if (hasDuplicateHostHeader(req.rawHeaders))
    throw fault("HOST_REJECTED", 403);
  const parsedHost = parseHostHeader(req.headers.host);
  if (!parsedHost) throw fault("HOST_REJECTED", 403);
  if (
    typeof req.url !== "string" ||
    !req.url.startsWith("/") ||
    req.url.startsWith("//") ||
    req.url.includes("\\") ||
    req.url.includes("#") ||
    /%(?![0-9A-Fa-f]{2})|%00|[\u0000-\u001f\u007f]/.test(req.url) ||
    /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(req.url.split("?", 1)[0])
  )
    throw fault("ENDPOINT_NOT_FOUND", 404);
  const expected = new URL(origin);
  let url;
  try {
    url = new URL(req.url, expected.origin);
  } catch {
    throw fault("ENDPOINT_NOT_FOUND", 404);
  }
  if (url.origin !== expected.origin)
    throw fault("ENDPOINT_NOT_FOUND", 404);
  const defaultPort = expected.protocol === "https:" ? "443" : "80";
  const expectedPort = expected.port || defaultPort;
  const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
  const expectedHostname = expected.hostname.toLowerCase();
  const expectedIsLoopbackHttp =
    expected.protocol === "http:" &&
    loopbackHosts.includes(expectedHostname);
  const adminAllowedHostnames = new Set(
    expectedIsLoopbackHttp ? loopbackHosts : [expectedHostname],
  );
  const isAdminHost =
    adminAllowedHostnames.has(parsedHost.hostname) &&
    (parsedHost.port || defaultPort) === expectedPort;
  const originPortSuffix =
    expectedPort === defaultPort ? "" : `:${expectedPort}`;
  const adminAllowedOrigins = new Set(
    expectedIsLoopbackHttp
      ? loopbackHosts.map((h) => `http://${h}${originPortSuffix}`)
      : [expected.origin],
  );
  const p = url.pathname;
  const isApiRoute =
    p.startsWith("/v1/") ||
    p === "/v1beta/models" ||
    p.startsWith("/v1beta/models/") ||
    p === "/mcp";
  const isProbeRoute =
    req.method === "GET" && (p === "/health" || p === "/ready");
  if (isProbeRoute) {
    if (
      !isAdminHost &&
      !isInternalProbeHost(parsedHost, normalizedProbeHosts)
    )
      throw fault("HOST_REJECTED", 403);
  } else if (!isApiRoute) {
    if (!isAdminHost) throw fault("HOST_REJECTED", 403);
  }
  return { url, p, isAdminHost, adminAllowedOrigins };
}

export function errorResponseHeaders(error, status) {
  if (isNonRetryableGatewayHttpError(error, status)) {
    return { "X-Should-Retry": "false" };
  }
  if (Number.isInteger(error?.retryAfterSeconds) && error.retryAfterSeconds > 0) {
    return { "Retry-After": String(error.retryAfterSeconds) };
  }
  return null;
}

export function writeErrorResponse(res, error) {
  if (res.destroyed || res.writableEnded) return;
  const status =
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status <= 599
      ? error.status
      : 500;
  const extraHeaders = errorResponseHeaders(error, status);
  if (!res.headersSent) json(res, errorPayload(error), status, extraHeaders);
  else res.end();
}

export function isAnthropicMessagesPath(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const cut = rawUrl.search(/[?#]/);
  const pathname = cut >= 0 ? rawUrl.slice(0, cut) : rawUrl;
  return pathname === "/v1/messages" || pathname.startsWith("/v1/messages/");
}

export function anthropicErrorType(error, status) {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 503 || status === 529) return "overloaded_error";
  if (status >= 500 || error?.terminalNoOutput === true) return "api_error";
  return "invalid_request_error";
}

export function anthropicErrorPayload(error, status) {
  const effectiveStatus =
    Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 500;
  const base = errorPayload(error).error;
  return {
    type: "error",
    error: {
      type: anthropicErrorType(error, effectiveStatus),
      message: base.message,
    },
  };
}

export function writeAnthropicErrorResponse(res, error) {
  if (res.destroyed || res.writableEnded) return;
  const status =
    Number.isInteger(error?.status) &&
    error.status >= 400 &&
    error.status <= 599
      ? error.status
      : 500;
  const extraHeaders = errorResponseHeaders(error, status);
  if (!res.headersSent) json(res, anthropicErrorPayload(error, status), status, extraHeaders);
  else res.end();
}

export function isGeminiApiPath(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const cut = rawUrl.search(/[?#]/);
  const pathname = cut >= 0 ? rawUrl.slice(0, cut) : rawUrl;
  return pathname === "/v1beta" || pathname.startsWith("/v1beta/");
}

export function geminiErrorStatus(error, status) {
  if (status === 401) return "UNAUTHENTICATED";
  if (status === 403) return "PERMISSION_DENIED";
  if (status === 404) return "NOT_FOUND";
  if (status === 412) return "FAILED_PRECONDITION";
  if (status === 429) return "RESOURCE_EXHAUSTED";
  if (status === 503 || status === 529) return "UNAVAILABLE";
  if (status === 504) return "DEADLINE_EXCEEDED";
  if (status >= 500 || error?.terminalNoOutput === true) return "INTERNAL";
  return "INVALID_ARGUMENT";
}

export function geminiErrorPayload(error, status) {
  const effectiveStatus =
    Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 500;
  const base = errorPayload(error).error;
  return {
    error: {
      code: effectiveStatus,
      message: base.message,
      status: geminiErrorStatus(error, effectiveStatus),
    },
  };
}

export function writeGeminiErrorResponse(res, error) {
  if (res.destroyed || res.writableEnded) return;
  const status =
    Number.isInteger(error?.status) &&
    error.status >= 400 &&
    error.status <= 599
      ? error.status
      : 500;
  const extraHeaders = errorResponseHeaders(error, status);
  if (!res.headersSent) json(res, geminiErrorPayload(error, status), status, extraHeaders);
  else res.end();
}
