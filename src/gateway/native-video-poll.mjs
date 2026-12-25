/** Unary HTTP/2 gRPC poller for /assistant.mobile.robin.RobinService/GetConversationTurn. */
import crypto from 'node:crypto';
import {
  frameGrpcMessage,
  GrpcMessageReader,
  NATIVE_VERSION,
} from '../../native-wire/robin-current.mjs';
import {
  buildGetConversationTurnRequest,
  decodeConversationTurnVideosDetailed,
} from '../../native-wire/robin-video.mjs';
import { fault } from './oauth-client-defaults.mjs';
import { connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.mjs';
import { normalizeClientInstanceId, NATIVE_CLIENT_TYPE } from './native-transport.mjs';
import { decodeGrpcMessage } from './native-evidence.mjs';
import { classifyNativeTurnEnd } from './native-image-generation.mjs';
import { MAX_VIDEO_POLL_RESPONSE_BYTES, reject } from './native-video-contract.mjs';

export const GET_CONVERSATION_TURN_RPC = '/assistant.mobile.robin.RobinService/GetConversationTurn';
export const ROBIN_ORIGIN = 'https://robinfrontend-pa.googleapis.com';

/** Bounded unary HTTP/2 gRPC call to /assistant.mobile.robin.RobinService/GetConversationTurn.
 * Mirrors native-conversation-cleanup.mjs: idempotent settle, aggregate wire-byte cap,
 * strict unary single-frame enforcement, RST_STREAM/aborted/close-early checks, and full cleanup.
 */
export async function pollNativeVideoTurn(
  accessToken,
  {
    conversationId,
    requestId,
    responseId,
    clientInstanceId,
  },
  {
    signal,
    timeoutMs = 30_000,
    maxBytes = MAX_VIDEO_POLL_RESPONSE_BYTES,
    origin = ROBIN_ORIGIN,
    connect = connectHttp2,
    clientType = null,
  } = {},
) {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token for video polling.', 503, {
      generationCommitted: true,
    });
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Video generation polling was cancelled.', 499, {
      generationCommitted: true,
    });
  }
  const boundedTimeoutMs = Math.max(1, Math.min(Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 30_000, 60_000));
  const boundedMaxBytes = Math.max(1024, Math.min(Number.isFinite(maxBytes) ? Math.floor(maxBytes) : MAX_VIDEO_POLL_RESPONSE_BYTES, MAX_VIDEO_POLL_RESPONSE_BYTES));
  const payload = buildGetConversationTurnRequest({
    conversationId,
    requestId,
    responseId,
    clientMetadata: {
      clientType: Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? clientType : NATIVE_CLIENT_TYPE,
      languageCode: 'en',
      interfaceLanguageCode: 'en',
      clientVersion: NATIVE_VERSION,
      clientInstanceId: normalizeClientInstanceId(clientInstanceId) ?? crypto.randomUUID(),
      triggerType: 1,
      uiSource: 1,
      videoGenerationCapabilities: true,
    },
    generateMessageTree: true,
    temporaryChat: false,
  });

  const result = await new Promise((resolve, rejectPromise) => {
    let client = null;
    let req = null;
    let timer = null;
    let settled = false;
    let httpStatus = null;
    let grpcStatus = null;
    let grpcMessage = null;
    let invalidStatus = false;
    let receivedBytes = 0;
    let frameCount = 0;
    let firstFrame = null;
    let ended = false;
    const reader = new GrpcMessageReader({ maxBytes: boundedMaxBytes });

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { req?.close(); } catch {}
      try { client?.destroy(); } catch {}
      if (err) rejectPromise(err);
      else resolve(value);
    };

    const makePollError = (code, message, status = 502, cause = null) => {
      const err = fault(code, status);
      err.publicMessage = message;
      err.generationCommitted = true;
      if (cause) err.cause = cause;
      return err;
    };

    const onAbort = () => {
      finish(makePollError('REQUEST_CANCELLED', 'Video generation polling was cancelled.', 499));
    };

    const onHeaders = (headers) => {
      if (settled) return;
      if (headers[':status'] !== undefined) {
        const parsed = Number(headers[':status']);
        if (Number.isInteger(parsed)) httpStatus = parsed;
        else invalidStatus = true;
      }
      if (headers['grpc-status'] !== undefined) {
        const raw = String(headers['grpc-status']);
        if (/^\d{1,2}$/.test(raw) && Number(raw) <= 16) grpcStatus = Number(raw);
        else invalidStatus = true;
      }
      if (headers['grpc-message'] !== undefined) {
        grpcMessage = decodeGrpcMessage(String(headers['grpc-message']));
      }
    };

    timer = setTimeout(() => {
      finish(makePollError('NATIVE_TURN_TIMEOUT', 'Timed out while polling video generation status.', 504));
    }, boundedTimeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      client = connect(origin);
      client.on('error', (err) => {
        finish(makePollError('NATIVE_UPSTREAM_UNAVAILABLE', 'Transient error while polling Google video generation status.', 503, err));
      });
      client.on('close', () => {
        if (!settled) {
          finish(makePollError('NATIVE_UPSTREAM_UNAVAILABLE', 'Connection closed while polling Google video generation status.', 503));
        }
      });

      req = client.request({
        ':method': 'POST',
        ':path': GET_CONVERSATION_TURN_RPC,
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/grpc',
        te: 'trailers',
        'grpc-timeout': `${boundedTimeoutMs}m`,
        'user-agent': resolveOutboundUserAgent(),
      });

      req.on('response', onHeaders);
      req.on('trailers', onHeaders);
      req.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        receivedBytes += buf.length;
        if (receivedBytes > boundedMaxBytes) {
          finish(makePollError('NATIVE_VIDEO_POLL_TOO_LARGE', 'GetConversationTurn response exceeded safety byte budget.', 502));
          return;
        }
        try {
          const decodedFrames = reader.push(buf);
          for (const frame of decodedFrames) {
            frameCount++;
            if (frameCount > 1) {
              finish(makePollError('NATIVE_VIDEO_RESPONSE_INVALID', 'Unary GetConversationTurn RPC returned multiple frames.', 502));
              return;
            }
            firstFrame = frame;
          }
        } catch (err) {
          finish(makePollError('NATIVE_VIDEO_RESPONSE_INVALID', 'Malformed gRPC frame in GetConversationTurn response.', 502, err));
        }
      });
      req.on('aborted', () => {
        finish(makePollError('NATIVE_UPSTREAM_UNAVAILABLE', 'GetConversationTurn stream aborted by upstream.', 503));
      });
      req.on('error', (err) => {
        finish(makePollError('NATIVE_UPSTREAM_UNAVAILABLE', 'Transient stream error while polling Google video generation status.', 503, err));
      });
      req.on('end', () => {
        ended = true;
      });
      req.on('close', () => {
        if (settled) return;
        if (Number.isInteger(req?.rstCode) && req.rstCode > 0) {
          finish(makePollError('NATIVE_UPSTREAM_UNAVAILABLE', 'GetConversationTurn stream reset by upstream.', 503));
          return;
        }
        if (!ended) {
          finish(makePollError('NATIVE_UPSTREAM_UNAVAILABLE', 'GetConversationTurn stream closed early.', 503));
          return;
        }
        try {
          reader.finish();
        } catch (err) {
          finish(makePollError('NATIVE_VIDEO_RESPONSE_INVALID', 'Truncated gRPC frame in GetConversationTurn response.', 502, err));
          return;
        }
        if (invalidStatus) {
          finish(makePollError('NATIVE_VIDEO_RESPONSE_INVALID', 'GetConversationTurn returned invalid HTTP/gRPC status headers.', 502));
          return;
        }
        finish(null, { httpStatus, grpcStatus, grpcMessage, frame: firstFrame });
      });
      req.end(frameGrpcMessage(payload));
    } catch (err) {
      finish(makePollError('NATIVE_UPSTREAM_UNAVAILABLE', 'Failed to open HTTP/2 request for video status polling.', 503, err));
    }
  });

  const endErr = classifyNativeTurnEnd(
    { httpStatus: result.httpStatus, grpcStatus: result.grpcStatus, grpcMessage: result.grpcMessage },
    { signal, mediaLabel: 'video' },
  );
  if (endErr) {
    endErr.generationCommitted = true;
    throw endErr;
  }
  if (!result.frame) {
    reject('NATIVE_VIDEO_POLL_EMPTY', 'Upstream returned an empty GetConversationTurn response.', 502, {
      generationCommitted: true,
    });
  }
  return decodeConversationTurnVideosDetailed(result.frame);
}
