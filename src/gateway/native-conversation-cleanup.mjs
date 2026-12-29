// Bounded best-effort listing and deletion of Robin conversations.
// Never extracts or returns conversation titles or message text.
import { lengthDelimited as m, varintField, parse } from "../../native-wire/protobuf.mjs";
import {
  buildRequestMetadata,
  frameGrpcMessage,
  GrpcMessageReader,
  NATIVE_VERSION,
} from "../../native-wire/robin-current.mjs";
import { connectHttp2, resolveOutboundUserAgent } from "./outbound-proxy.mjs";

export const DELETE_CONVERSATION_RPC =
  "/assistant.mobile.robin.RobinService/DeleteConversation";
export const LIST_CONVERSATIONS_RPC =
  "/assistant.mobile.robin.RobinService/ListConversations";
export const TRANSIENT_CLEANUP_FAILURE_CODES = Object.freeze(new Set([
  "CLEANUP_TIMEOUT",
  "CLEANUP_CONNECTION_FAILED",
  "CLEANUP_STREAM_FAILED",
  "CLEANUP_CLOSED_EARLY",
]));
const ORIGIN = "https://robinfrontend-pa.googleapis.com";
const MAX_LIST_RESPONSE_BYTES = 4 * 1024 * 1024;
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const listRequestMetadata = (clientType = 21) =>
  buildRequestMetadata({
    clientType: Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? clientType : 21,
    clientVersion: NATIVE_VERSION,
    uiSource: 1,
    languageCode: "en",
    interfaceLanguageCode: "en",
  });

export function isValidConversationId(value) {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 256 &&
    !/[\x00-\x1f\x7f\s]/.test(value)
  );
}

export async function deleteNativeConversation(
  accessToken,
  conversationId,
  { timeoutMs = 5000, connect = connectHttp2 } = {},
) {
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    accessToken.length > 65536 ||
    /\s/.test(accessToken)
  ) {
    return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };
  }
  if (!isValidConversationId(conversationId)) {
    return { ok: false, code: "CLEANUP_INVALID_CONVERSATION_ID" };
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    return { ok: false, code: "CLEANUP_INVALID_TIMEOUT" };
  }

  return new Promise((resolve) => {
    let client, request, timer;
    let settled = false;
    let httpStatus = null;
    let grpcStatus = null;
    let invalidStatus = false;
    let receivedBytes = 0;
    let frameCount = 0;
    const MAX_CLEANUP_RESPONSE_BYTES = 64 * 1024;
    const reader = new GrpcMessageReader({ maxBytes: MAX_CLEANUP_RESPONSE_BYTES });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { request?.close(); } catch {}
      try { client?.destroy(); } catch {}
      resolve(result);
    };
    const onHeaders = (headers) => {
      if (headers[":status"] !== undefined) {
        const parsed = Number(headers[":status"]);
        if (Number.isInteger(parsed)) httpStatus = parsed;
        else invalidStatus = true;
      }
      if (headers["grpc-status"] !== undefined) {
        const raw = String(headers["grpc-status"]);
        if (/^\d{1,2}$/.test(raw) && Number(raw) <= 16) grpcStatus = Number(raw);
        else invalidStatus = true;
      }
    };
    timer = setTimeout(() => finish({ ok: false, code: "CLEANUP_TIMEOUT" }), timeoutMs);
    timer.unref?.();
    try {
      client = connect(ORIGIN);
      client.on("error", () => finish({ ok: false, code: "CLEANUP_CONNECTION_FAILED" }));
      client.on("close", () => {
        if (!settled) finish({ ok: false, code: "CLEANUP_CLOSED_EARLY" });
      });
      request = client.request({
        ":method": "POST",
        ":path": DELETE_CONVERSATION_RPC,
        authorization: "Bearer " + accessToken,
        "content-type": "application/grpc",
        te: "trailers",
        "grpc-timeout": `${timeoutMs}m`,
        "user-agent": resolveOutboundUserAgent(),
      });
      request.on("response", onHeaders);
      request.on("trailers", onHeaders);
      request.on("data", (chunk) => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_CLEANUP_RESPONSE_BYTES) {
          finish({ ok: false, code: "CLEANUP_RESPONSE_TOO_LARGE" });
          return;
        }
        try {
          const frames = reader.push(chunk);
          frameCount += frames.length;
          if (frameCount > 1) {
            finish({ ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });
            return;
          }
        } catch {
          finish({ ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });
        }
      });
      request.on("error", () => finish({ ok: false, code: "CLEANUP_STREAM_FAILED" }));
      request.on("close", () => {
        if (!settled) finish({ ok: false, code: "CLEANUP_CLOSED_EARLY" });
      });
      request.on("end", () => {
        if (settled) return;
        if (Number.isInteger(request?.rstCode) && request.rstCode > 0) {
          finish({ ok: false, code: "CLEANUP_STREAM_RESET" });
          return;
        }
        try {
          reader.finish();
        } catch {
          finish({ ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });
          return;
        }
        if (!invalidStatus && httpStatus === 200 && grpcStatus === 0) {
          finish({ ok: true });
        } else if (!invalidStatus && grpcStatus === 5) {
          // NOT_FOUND only: the id is already gone, so deletion is complete.
          finish({ ok: false, code: "CLEANUP_NOT_FOUND" });
        } else {
          finish({ ok: false, code: "CLEANUP_REJECTED" });
        }
      });
      request.end(frameGrpcMessage(m(1, Buffer.from(conversationId, "utf8"))));
    } catch {
      finish({ ok: false, code: "CLEANUP_CONNECTION_FAILED" });
    }
  });
}

function isValidAccessToken(accessToken) {
  return (
    typeof accessToken === "string" &&
    accessToken.length > 0 &&
    accessToken.length <= 65536 &&
    !/\s/.test(accessToken)
  );
}

function decodeVarint(buf) {
  let value = 0n;
  let shift = 0n;
  for (let i = 0; i < buf.length && i < 10; i++) {
    const b = buf[i];
    if (i === 9 && b > 1) return null;
    value |= BigInt(b & 127) << shift;
    if (!(b & 128)) return value;
    shift += 7n;
  }
  return null;
}

function normalizePageToken(pageToken) {
  if (pageToken === null || pageToken === undefined || pageToken === "") {
    return { ok: true, buffer: null };
  }
  if (Buffer.isBuffer(pageToken)) {
    if (pageToken.length > 65536) return { ok: false, buffer: null };
    return { ok: true, buffer: pageToken.length > 0 ? pageToken : null };
  }
  if (typeof pageToken === "string") {
    if (pageToken.length > 65536) return { ok: false, buffer: null };
    const decoded = Buffer.from(pageToken, "base64");
    return { ok: true, buffer: decoded.length > 0 ? decoded : null };
  }
  return { ok: false, buffer: null };
}

function parseListConversationsFrame(frameBytes) {
  const fields = parse(frameBytes);
  const conversations = [];
  let nextPageToken = null;

  for (const field of fields) {
    if (field.number === 1 && field.wire === 2) {
      const itemFields = parse(field.payload);
      let conversationId = null;
      let updatedAtMs = null;
      for (const itemField of itemFields) {
        if (itemField.number === 1 && itemField.wire === 2) {
          const decoded = utf8Fatal.decode(itemField.payload);
          if (isValidConversationId(decoded)) conversationId = decoded;
        } else if (itemField.number === 6 && itemField.wire === 2) {
          const tsFields = parse(itemField.payload);
          for (const tsField of tsFields) {
            if (tsField.number === 1 && tsField.wire === 0) {
              const secBig = decodeVarint(tsField.payload);
              if (secBig !== null) {
                const seconds = Number(secBig);
                const ms = seconds * 1000;
                if (Number.isSafeInteger(seconds) && seconds >= 0 && Number.isSafeInteger(ms)) {
                  updatedAtMs = ms;
                }
              }
            }
          }
        }
      }
      if (conversationId) {
        conversations.push({ conversationId, updatedAtMs });
      }
    } else if (field.number === 2 && field.wire === 2) {
      nextPageToken = field.payload.length > 0 ? Buffer.from(field.payload) : null;
    }
  }

  return { conversations, nextPageToken };
}

function sleepWithAbort(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function listNativeConversationsPage(
  accessToken,
  { pageSize = 100, pageToken = null, timeoutMs = 10000, connect = connectHttp2, signal, clientType = 21 } = {},
) {
  const fail = (code) => ({ ok: false, code, conversations: [], nextPageToken: null });
  if (!isValidAccessToken(accessToken)) return fail("CLEANUP_INVALID_CREDENTIAL");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    return fail("CLEANUP_INVALID_TIMEOUT");
  }
  const tokenNorm = normalizePageToken(pageToken);
  if (!tokenNorm.ok) return fail("CLEANUP_INVALID_PAGE_TOKEN");
  if (signal?.aborted) return fail("CLEANUP_ABORTED");

  const clampedPageSize = Number.isFinite(pageSize)
    ? Math.max(1, Math.min(100, Math.trunc(pageSize)))
    : 100;
  const reqParts = [varintField(1, clampedPageSize)];
  if (tokenNorm.buffer) reqParts.push(m(2, tokenNorm.buffer));
  // Include ROBINRequestMetadata (field 4, clientType 21) so accounts whose Terms
  // acceptance was recorded via AcceptTermsOfService (clientType 21) without ever
  // opening web Gemini do not fail ListConversations with gRPC 9 FAILED_PRECONDITION.
  reqParts.push(m(4, listRequestMetadata(clientType)));
  const payload = Buffer.concat(reqParts);

  return new Promise((resolve) => {
    let client, request, timer;
    let settled = false;
    let httpStatus = null;
    let grpcStatus = null;
    let invalidStatus = false;
    let receivedBytes = 0;
    const frames = [];
    const reader = new GrpcMessageReader({ maxBytes: MAX_LIST_RESPONSE_BYTES });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try { request?.close(); } catch {}
      try { client?.destroy(); } catch {}
      resolve(result);
    };
    const onAbort = () => finish(fail("CLEANUP_ABORTED"));
    const onHeaders = (headers) => {
      if (headers[":status"] !== undefined) {
        const parsed = Number(headers[":status"]);
        if (Number.isInteger(parsed)) httpStatus = parsed;
        else invalidStatus = true;
      }
      if (headers["grpc-status"] !== undefined) {
        const raw = String(headers["grpc-status"]);
        if (/^\d{1,2}$/.test(raw) && Number(raw) <= 16) grpcStatus = Number(raw);
        else invalidStatus = true;
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(fail("CLEANUP_TIMEOUT")), timeoutMs);
    timer.unref?.();

    try {
      client = connect(ORIGIN);
      client.on("error", () => finish(fail("CLEANUP_CONNECTION_FAILED")));
      client.on("close", () => {
        if (!settled) finish(fail("CLEANUP_CLOSED_EARLY"));
      });
      request = client.request({
        ":method": "POST",
        ":path": LIST_CONVERSATIONS_RPC,
        authorization: "Bearer " + accessToken,
        "content-type": "application/grpc",
        te: "trailers",
        "grpc-timeout": `${timeoutMs}m`,
        "user-agent": resolveOutboundUserAgent(),
      });
      request.on("response", onHeaders);
      request.on("trailers", onHeaders);
      request.on("data", (chunk) => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_LIST_RESPONSE_BYTES) {
          finish(fail("CLEANUP_RESPONSE_TOO_LARGE"));
          return;
        }
        try {
          const parsedFrames = reader.push(chunk);
          for (const frame of parsedFrames) frames.push(frame);
          if (frames.length > 1) {
            finish(fail("CLEANUP_MALFORMED_RESPONSE"));
            return;
          }
        } catch {
          finish(fail("CLEANUP_MALFORMED_RESPONSE"));
        }
      });
      request.on("error", () => finish(fail("CLEANUP_STREAM_FAILED")));
      request.on("close", () => {
        if (!settled) finish(fail("CLEANUP_CLOSED_EARLY"));
      });
      request.on("end", () => {
        if (settled) return;
        if (Number.isInteger(request?.rstCode) && request.rstCode > 0) {
          finish(fail("CLEANUP_STREAM_RESET"));
          return;
        }
        try {
          reader.finish();
        } catch {
          finish(fail("CLEANUP_MALFORMED_RESPONSE"));
          return;
        }
        if (invalidStatus || httpStatus !== 200 || grpcStatus !== 0) {
          finish(fail("CLEANUP_REJECTED"));
          return;
        }
        if (frames.length === 0) {
          finish({ ok: true, conversations: [], nextPageToken: null });
          return;
        }
        try {
          const parsed = parseListConversationsFrame(frames[0]);
          finish({ ok: true, conversations: parsed.conversations, nextPageToken: parsed.nextPageToken });
        } catch {
          finish(fail("CLEANUP_MALFORMED_RESPONSE"));
        }
      });
      request.end(frameGrpcMessage(payload));
    } catch {
      finish(fail("CLEANUP_CONNECTION_FAILED"));
    }
  });
}

export async function listAllNativeConversations(
  accessToken,
  { pageSize = 100, maxPages = 50, maxConversations = 5000, signal, timeoutMs = 10000, connect = connectHttp2, clientType = 21 } = {},
) {
  const safeMaxPages = Number.isFinite(maxPages) && maxPages >= 1 ? Math.trunc(maxPages) : 50;
  const safeMaxConversations = Number.isFinite(maxConversations) && maxConversations >= 1 ? Math.trunc(maxConversations) : 5000;
  const conversations = [];
  const seenIds = new Set();
  const seenTokens = new Set();
  let pageToken = null;
  let pages = 0;
  let truncated = false;

  while (true) {
    if (signal?.aborted) {
      return { ok: false, conversations, truncated: conversations.length > 0, pages, code: "CLEANUP_ABORTED" };
    }
    const page = await listNativeConversationsPage(accessToken, {
      pageSize,
      pageToken,
      timeoutMs,
      connect,
      signal,
      clientType,
    });
    if (!page.ok) {
      return {
        ok: false,
        conversations,
        truncated: conversations.length > 0,
        pages,
        code: page.code,
      };
    }
    pages += 1;

    for (let i = 0; i < page.conversations.length; i++) {
      const conv = page.conversations[i];
      if (seenIds.has(conv.conversationId)) continue;
      seenIds.add(conv.conversationId);
      conversations.push(conv);
      if (conversations.length >= safeMaxConversations) {
        const hasMoreInPage = page.conversations.slice(i + 1).some((c) => !seenIds.has(c.conversationId));
        if (hasMoreInPage || page.nextPageToken) truncated = true;
        return { ok: true, conversations, truncated, pages, code: null };
      }
    }

    if (!page.nextPageToken || page.nextPageToken.length === 0) {
      break;
    }
    const tokenHex = page.nextPageToken.toString("hex");
    if (seenTokens.has(tokenHex) || pages >= safeMaxPages) {
      truncated = true;
      break;
    }
    seenTokens.add(tokenHex);
    pageToken = page.nextPageToken;
  }

  return { ok: true, conversations, truncated, pages, code: null };
}

export async function clearAllNativeConversations({
  getAccessToken,
  excludeIds = null,
  shouldSkipId = null,
  concurrency = 3,
  delayMs = 150,
  maxPages = 50,
  maxConversations = 5000,
  signal,
  timeoutMs = 10000,
  connect = connectHttp2,
  clientType = 21,
} = {}) {
  const emptyResult = (code, extra = {}) => ({
    ok: false,
    discovered: 0,
    attempted: 0,
    deleted: 0,
    skippedActive: 0,
    failed: 0,
    remaining: 0,
    verified: false,
    truncated: false,
    code,
    ...extra,
  });

  if (typeof getAccessToken !== "function") {
    return emptyResult("CLEANUP_INVALID_CREDENTIAL");
  }
  if (signal?.aborted) {
    return emptyResult("CLEANUP_ABORTED");
  }

  const fetchToken = async () => {
    try {
      const tok = await getAccessToken();
      return isValidAccessToken(tok) ? tok : null;
    } catch {
      return null;
    }
  };

  const initialToken = await fetchToken();
  if (!initialToken) {
    return emptyResult("CLEANUP_INVALID_CREDENTIAL");
  }

  const listed = await listAllNativeConversations(initialToken, {
    pageSize: 100,
    maxPages,
    maxConversations,
    signal,
    timeoutMs,
    connect,
    clientType,
  });
  if (!listed.ok) {
    return emptyResult(listed.code, {
      discovered: listed.conversations.length,
      remaining: listed.conversations.length,
      truncated: listed.truncated,
    });
  }

  const excludedSet =
    excludeIds instanceof Set
      ? excludeIds
      : excludeIds && typeof excludeIds[Symbol.iterator] === "function"
        ? new Set(excludeIds)
        : new Set();
  const isExcluded = (convId) => {
    if (excludedSet.has(convId)) return true;
    if (typeof shouldSkipId === "function") {
      try {
        return Boolean(shouldSkipId(convId));
      } catch {
        return false;
      }
    }
    return false;
  };

  const targets = [];
  let skippedActive = 0;
  for (const conv of listed.conversations) {
    if (isExcluded(conv.conversationId)) skippedActive += 1;
    else targets.push(conv.conversationId);
  }

  const discovered = listed.conversations.length;
  const workerCount = Number.isFinite(concurrency) ? Math.max(1, Math.min(5, Math.trunc(concurrency))) : 3;
  const safeDelayMs = Number.isFinite(delayMs) && delayMs >= 0 ? Math.min(10000, Math.trunc(delayMs)) : 150;
  const deleteTimeoutMs = Number.isInteger(timeoutMs) ? Math.max(1, Math.min(15000, timeoutMs)) : 10000;

  let attempted = 0;
  let deleted = 0;
  let failed = 0;
  let skippedInBatch = 0;
  let lastFailureCode = null;

  for (let i = 0; i < targets.length; i += workerCount) {
    if (signal?.aborted) {
      return {
        ok: false,
        discovered,
        attempted,
        deleted,
        skippedActive,
        failed,
        remaining: Math.max(0, targets.length - deleted - skippedInBatch),
        verified: false,
        truncated: listed.truncated,
        code: "CLEANUP_ABORTED",
      };
    }

    const batchToken = await fetchToken();
    if (!batchToken) {
      const unattempted = targets.length - i;
      attempted += unattempted;
      failed += unattempted;
      lastFailureCode = "CLEANUP_INVALID_CREDENTIAL";
      break;
    }

    const batch = targets.slice(i, i + workerCount);
    const results = await Promise.all(
      batch.map(async (conversationId) => {
        if (isExcluded(conversationId)) {
          return { skippedActive: true };
        }
        let res = await deleteNativeConversation(batchToken, conversationId, {
          timeoutMs: deleteTimeoutMs,
          connect,
        });
        if (!res.ok && TRANSIENT_CLEANUP_FAILURE_CODES.has(res.code) && !signal?.aborted) {
          await sleepWithAbort(safeDelayMs, signal);
          if (!signal?.aborted) {
            if (isExcluded(conversationId)) {
              return { skippedActive: true };
            }
            const retryToken = await fetchToken();
            if (retryToken) {
              res = await deleteNativeConversation(retryToken, conversationId, {
                timeoutMs: deleteTimeoutMs,
                connect,
              });
            } else {
              res = { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };
            }
          }
        }
        return res;
      }),
    );

    for (const res of results) {
      if (res?.skippedActive) {
        skippedActive += 1;
        skippedInBatch += 1;
        continue;
      }
      attempted += 1;
      if (res.ok) deleted += 1;
      else {
        failed += 1;
        lastFailureCode = res.code ?? "CLEANUP_FAILED";
      }
    }

    if (i + workerCount < targets.length && !signal?.aborted && safeDelayMs > 0) {
      await sleepWithAbort(safeDelayMs, signal);
    }
  }

  if (signal?.aborted) {
    return {
      ok: false,
      discovered,
      attempted,
      deleted,
      skippedActive,
      failed,
      remaining: Math.max(0, targets.length - deleted - skippedInBatch),
      verified: false,
      truncated: listed.truncated,
      code: "CLEANUP_ABORTED",
    };
  }

  let verified = false;
  let remaining = failed;
  let recheckCode = null;
  const freshToken = await fetchToken();
  if (freshToken) {
    const recheck = await listNativeConversationsPage(freshToken, {
      pageSize: 100,
      timeoutMs,
      connect,
      signal,
      clientType,
    });
    if (recheck.ok) {
      verified = true;
      remaining = recheck.conversations.filter((c) => !isExcluded(c.conversationId)).length;
    } else {
      recheckCode = recheck.code;
    }
  } else {
    recheckCode = "CLEANUP_INVALID_CREDENTIAL";
  }

  const ok = failed === 0 && verified && remaining === 0 && !listed.truncated;
  const code = ok
    ? null
    : lastFailureCode ?? recheckCode ?? (remaining > 0 || listed.truncated ? "CLEANUP_REMAINING" : null);

  return {
    ok,
    discovered,
    attempted,
    deleted,
    skippedActive,
    failed,
    remaining,
    verified,
    truncated: listed.truncated,
    code,
  };
}
