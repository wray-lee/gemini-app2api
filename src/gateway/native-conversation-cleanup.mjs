// Bounded best-effort deletion of a single Robin conversation created by this turn.
// Never lists, reads, or touches any conversation ID other than the one supplied.
import { lengthDelimited as m } from "../../native-wire/protobuf.mjs";
import { frameGrpcMessage, GrpcMessageReader } from "../../native-wire/robin-current.mjs";
import { connectHttp2, resolveOutboundUserAgent } from "./outbound-proxy.mjs";

export const DELETE_CONVERSATION_RPC =
  "/assistant.mobile.robin.RobinService/DeleteConversation";
const ORIGIN = "https://robinfrontend-pa.googleapis.com";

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
