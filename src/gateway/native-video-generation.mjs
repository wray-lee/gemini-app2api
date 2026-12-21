/** Single-source native Gemini App (Veo) video generation runner.
 * Used by Gateway POST /v1/videos/generations (+ /mcp), standalone mcp-gemini-app,
 * and gemini-app-cli. Uses verified mobile Veo wire format (MediaGenContext video_gen
 * + field 11=3, Auto mode_category=6 / thinking_level=1, companion 16/17 for 16:9/9:16),
 * polls /assistant.mobile.robin.RobinService/GetConversationTurn until video_available,
 * enforces strict origin allowlist (contribution.usercontent.google.com/download +
 * lh3.googleusercontent.com/gg|gg-dl for thumbnails), redirect: 'error', strict HTTP 200
 * + MP4 container validation, typed native-tool isolation, irreversible generationCommitted
 * boundaries, pinned conversation identity tracking, and best-effort DeleteConversation
 * cleanup in finally (temporaryChat must be false so Google's async Veo worker writes
 * completed video results back for GetConversationTurn polling).
 */
import crypto from 'node:crypto';
import { parse } from '../../native-wire/protobuf.mjs';
import {
  decodeClientGenerateResponseFields, inspectNativeToolReports,
  frameGrpcMessage,
  GrpcMessageReader,
  NATIVE_VERSION,
} from '../../native-wire/robin-current.mjs';
import {
  buildGetConversationTurnRequest,
  decodeConversationTurnVideosDetailed,
  decodeGeneratedVideosDetailed,
} from '../../native-wire/robin-video.mjs';
import { PROMPT_MAX_BYTES } from '../openai-contract.mjs';
import { fault } from './oauth-client-defaults.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.mjs';
import { uploadNativeImages as defaultUploadNativeImages } from './image-upload.mjs';
import { connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.mjs';
import { decodeGrpcMessage, sanitizeUpstreamMessage } from './native-evidence.mjs';
import {
  deleteNativeConversation as defaultDeleteNativeConversation,
  isValidConversationId,
} from './native-conversation-cleanup.mjs';
import {
  downloadContributionMedia,
  validateContributionDownloadUrl,
} from './contribution-media-download.mjs';
import {
  classifyNativeTurnEnd,
  downloadGeneratedImage,
  extractClientGeneratePayload,
  extractModelDisplayName,
  normalizeReferenceImages,
  validateGeneratedImageUrl,
} from './native-image-generation.mjs';

export const MAX_VIDEO_GEN_PROMPT_BYTES = 32 * 1024;
export const MAX_VIDEO_GEN_REFERENCE_IMAGES = 3;
export const MAX_GENERATED_VIDEO_BYTES = 100 * 1024 * 1024;
// Bounded Base64 JSON delivery ceiling for Gateway POST /v1/videos/generations (keeps peak
// JSON serialization memory bounded while fitting typical 10s 720p Veo clips ~4.5-10 MiB;
// standalone stdio MCP and CLI retain the full 100 MiB local-file cap).
export const MAX_HTTP_JSON_VIDEO_BYTES = 32 * 1024 * 1024;
// Sized so Base64 expansion (~4/3 = ~7.33 MiB) + JSON-RPC envelope stay under the
// 8 MiB `bin/gemini-gateway mcp` stdio bridge limit while fitting typical 10s 720p Veo MP4s (~4.5-5.5 MiB).
export const MAX_HTTP_MCP_INLINE_VIDEO_BYTES = Math.floor(5.5 * 1024 * 1024);
export const MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export const MAX_VIDEO_POLL_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_VIDEO_GEN_TIMEOUT_MS = 300_000;
export const DEFAULT_VIDEO_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS = 90_000;
export const MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS = 15_000;

export const VIDEO_GEN_ASPECT_RATIOS = Object.freeze(['16:9', '9:16']);
export const VIDEO_GEN_FORMATS = Object.freeze(['mp4', 'gif']);

// Both aliases map to the verified mobile Veo Auto routing policy (modeCategory 6, thinkingLevel 1).
export const VIDEO_GEN_MODEL_SPECS = Object.freeze({
  veo: Object.freeze({
    id: 'veo',
    routingModel: 'gemini-helium',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
  'veo-3': Object.freeze({
    id: 'veo-3',
    routingModel: 'gemini-helium',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
});

export const SUPPORTED_VIDEO_GEN_MODELS = Object.freeze(Object.keys(VIDEO_GEN_MODEL_SPECS));

const GET_CONVERSATION_TURN_RPC = '/assistant.mobile.robin.RobinService/GetConversationTurn';
const ROBIN_ORIGIN = 'https://robinfrontend-pa.googleapis.com';
const SAFE_VIDEO_FILENAME_RE = /^[A-Za-z0-9._-]{1,120}$/;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function reject(code, message, status = 400, extra = {}) {
  const err = fault(code, status);
  err.publicMessage = message;
  Object.assign(err, extra);
  throw err;
}

function ensureCommittedError(err) {
  if (err && typeof err === 'object') {
    err.generationCommitted = true;
    return err;
  }
  const wrapped = fault('VIDEO_GENERATION_FAILED', 502);
  wrapped.publicMessage = String(err || 'Video generation failed after commit.');
  wrapped.generationCommitted = true;
  return wrapped;
}

function parseStrict(bytes) {
  if (!bytes || !bytes.length) return { fields: [], malformed: false };
  try {
    return { fields: parse(bytes), malformed: false };
  } catch {
    return { fields: [], malformed: true };
  }
}

function decodeStrictUtf8(buf) {
  if (!buf || !buf.length) return null;
  try {
    const decoded = strictUtf8.decode(buf);
    if (!Buffer.from(decoded, 'utf8').equals(buf)) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** Independently parse ClientGenerateResponse turn identifiers (field 2 -> 1: convId, 2: reqId)
 * and ModelResponse responseId (field 1 -> 1: respId) so malformed unrelated model display fields
 * can never suppress conversation identity tracking for GetConversationTurn polling.
 */
function extractTurnIdentifiersStrict(fields) {
  let conversationId = null;
  let requestId = null;
  let responseId = null;
  let invalidConversationId = false;

  const idsField = fields.find((f) => f.number === 2 && f.wire === 2);
  if (idsField && idsField.payload.length > 0 && idsField.payload.length <= 1024) {
    const idsParsed = parseStrict(idsField.payload);
    if (!idsParsed.malformed) {
      const convField = idsParsed.fields.find((f) => f.number === 1 && f.wire === 2);
      if (convField && convField.payload.length > 0) {
        if (convField.payload.length > 256) {
          invalidConversationId = true;
        } else {
          const decoded = decodeStrictUtf8(convField.payload);
          if (!decoded || !isValidConversationId(decoded)) {
            invalidConversationId = true;
          } else {
            conversationId = decoded;
          }
        }
      }
      const reqField = idsParsed.fields.find((f) => f.number === 2 && f.wire === 2);
      if (reqField && reqField.payload.length > 0 && reqField.payload.length <= 256) {
        const decodedReq = decodeStrictUtf8(reqField.payload);
        if (decodedReq && isValidConversationId(decodedReq)) {
          requestId = decodedReq;
        }
      }
    }
  }

  for (const modelField of fields) {
    if (modelField.number !== 1 || modelField.wire !== 2) continue;
    const modelParsed = parseStrict(modelField.payload);
    if (modelParsed.malformed) continue;
    const respField = modelParsed.fields.find((f) => f.number === 1 && f.wire === 2);
    if (respField && respField.payload.length > 0 && respField.payload.length <= 256) {
      const decodedResp = decodeStrictUtf8(respField.payload);
      if (decodedResp && isValidConversationId(decodedResp)) {
        responseId = decodedResp;
        break;
      }
    }
  }

  return { conversationId, requestId, responseId, invalidConversationId };
}

/** Monotonic block state transition: a newer frame/poll's block replaces earlier block state,
 * and any video_error in a frame/poll takes precedence over video_available in that same frame/poll
 * (so a later terminal safety/quota error can never be masked by a stale available block).
 */
function applyVideoBlockState(currentState, detailed, format = 'mp4') {
  if (!detailed) return currentState;
  if (detailed.errors?.length > 0) {
    return { kind: 'error', videos: [], pending: [], error: detailed.errors[0] };
  }
  const available = format === 'gif' ? detailed.gifs : detailed.videos;
  if (available?.length > 0) {
    return { kind: 'available', videos: available, pending: [], error: null };
  }
  if (detailed.pending?.length > 0) {
    return { kind: 'pending', videos: [], pending: detailed.pending, error: null };
  }
  return currentState;
}

export function resolveVideoGenModelSpec(rawModel = 'veo') {
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    reject('UNSUPPORTED_MODEL', `Unsupported video generation model. Supported: ${SUPPORTED_VIDEO_GEN_MODELS.join(', ')}`);
  }
  const key = rawModel.trim().toLowerCase();
  if (!Object.hasOwn(VIDEO_GEN_MODEL_SPECS, key)) {
    reject('UNSUPPORTED_MODEL', `Unsupported video generation model "${rawModel.trim()}". Supported: ${SUPPORTED_VIDEO_GEN_MODELS.join(', ')}`);
  }
  return VIDEO_GEN_MODEL_SPECS[key];
}

export function normalizeVideoAspectRatio(rawRatio = '16:9') {
  if (rawRatio === undefined || rawRatio === null || rawRatio === '') return '16:9';
  if (typeof rawRatio !== 'string') {
    reject('UNSUPPORTED_ASPECT_RATIO', `\`aspect_ratio\` must be one of: ${VIDEO_GEN_ASPECT_RATIOS.join(', ')}.`);
  }
  const trimmed = rawRatio.trim().toLowerCase();
  const alias = trimmed === 'landscape' ? '16:9' : trimmed === 'portrait' ? '9:16' : trimmed;
  if (!VIDEO_GEN_ASPECT_RATIOS.includes(alias)) {
    reject('UNSUPPORTED_ASPECT_RATIO', `Unsupported \`aspect_ratio\` "${rawRatio.trim()}". Supported: ${VIDEO_GEN_ASPECT_RATIOS.join(', ')}.`);
  }
  return alias;
}

export function normalizeVideoFormat(rawFormat = 'mp4') {
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') return 'mp4';
  if (typeof rawFormat !== 'string') {
    reject('UNSUPPORTED_VIDEO_FORMAT', `\`format\` must be one of: ${VIDEO_GEN_FORMATS.join(', ')}.`);
  }
  const normalized = rawFormat.trim().toLowerCase();
  if (!VIDEO_GEN_FORMATS.includes(normalized)) {
    reject('UNSUPPORTED_VIDEO_FORMAT', `Unsupported \`format\` "${rawFormat.trim()}". Supported: ${VIDEO_GEN_FORMATS.join(', ')}.`);
  }
  return normalized;
}

export function sanitizeVideoFilename(rawName, format = 'mp4') {
  const isGif = format === 'gif';
  const ext = isGif ? '.gif' : '.mp4';
  const fallback = isGif ? 'gemini-video.gif' : 'gemini-video.mp4';
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback;
  const base = rawName.trim().replace(/^.*[\\/]/, '');
  if (!SAFE_VIDEO_FILENAME_RE.test(base) || base.includes('..')) {
    return fallback;
  }
  const stem = base.replace(/\.(?:mp4|webm|mov|gif)$/i, '') || (isGif ? 'gemini-video' : 'gemini-video');
  return `${stem}${ext}`;
}

export function normalizeVideoGenerationRequest(
  body,
  {
    maxPromptBytes = MAX_VIDEO_GEN_PROMPT_BYTES,
    maxReferenceImages = MAX_VIDEO_GEN_REFERENCE_IMAGES,
    defaultModel = 'veo',
  } = {},
) {
  if (!isPlainObject(body)) {
    reject('INVALID_REQUEST', 'Request body must be a JSON object.');
  }
  const allowedKeys = new Set(['prompt', 'model', 'aspect_ratio', 'format', 'include_thumbnail', 'images']);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      reject('UNSUPPORTED_PARAMETER', `Unsupported parameter "${key}" for video generation.`);
    }
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    reject('INVALID_PROMPT', '`prompt` must be a non-empty string.');
  }
  const prompt = body.prompt.trim();
  if (!prompt.isWellFormed()) {
    reject('INVALID_PROMPT', '`prompt` contains invalid unpaired UTF-16 surrogates.');
  }
  const effectiveMaxPromptBytes = Math.max(1, Math.min(maxPromptBytes, PROMPT_MAX_BYTES));
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  if (promptBytes > effectiveMaxPromptBytes) {
    reject(
      'PROMPT_TOO_LARGE',
      `Video generation prompt (${promptBytes} bytes) exceeds maximum (${effectiveMaxPromptBytes} bytes).`,
      413,
    );
  }

  const rawModel = body.model === undefined || body.model === null ? defaultModel : body.model;
  const modelSpec = resolveVideoGenModelSpec(rawModel);
  const aspectRatio = normalizeVideoAspectRatio(body.aspect_ratio);
  const format = normalizeVideoFormat(body.format);
  const mimeType = format === 'gif' ? 'image/gif' : 'video/mp4';

  let includeThumbnail = false;
  if (body.include_thumbnail !== undefined && body.include_thumbnail !== null) {
    if (typeof body.include_thumbnail !== 'boolean') {
      reject('INVALID_REQUEST', '`include_thumbnail` must be a boolean.');
    }
    includeThumbnail = body.include_thumbnail;
  }

  const effectiveMaxRefs =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_VIDEO_GEN_REFERENCE_IMAGES)
      : MAX_VIDEO_GEN_REFERENCE_IMAGES;
  const referenceImages = normalizeReferenceImages(body.images, effectiveMaxRefs, {
    mediaLabel: 'video generation',
  });

  // Deterministic framing ensures Auto mode invokes the video_generation tool reliably
  // without relying on localized keyword heuristics.
  const effectivePrompt = format === 'gif'
    ? (/^generate (?:an animated )?gif\b/i.test(prompt)
      ? prompt
      : referenceImages.length > 0
        ? `Generate an animated GIF based on the attached reference image(s): ${prompt}`
        : `Generate an animated GIF: ${prompt}`)
    : (/^generate a video\b/i.test(prompt)
      ? prompt
      : referenceImages.length > 0
        ? `Generate a video based on the attached reference image(s): ${prompt}`
        : `Generate a video: ${prompt}`);
  if (Buffer.byteLength(effectivePrompt, 'utf8') > PROMPT_MAX_BYTES) {
    reject('PROMPT_TOO_LARGE', 'Encoded video generation prompt exceeds native wire input budget.', 413);
  }

  return {
    prompt,
    effectivePrompt,
    model: modelSpec.id,
    modelSpec,
    aspectRatio,
    format,
    mimeType,
    includeThumbnail,
    images: referenceImages,
  };
}

export function validateGeneratedVideoUrl(rawUrl) {
  return validateContributionDownloadUrl(rawUrl, {
    errorCode: 'UNSAFE_GENERATED_VIDEO_URL',
    mediaLabel: 'video',
  });
}

export function validateGeneratedGifUrl(rawUrl) {
  try {
    return validateGeneratedImageUrl(rawUrl, { allowGgPath: true });
  } catch (err) {
    reject(
      'UNSAFE_GENERATED_VIDEO_URL',
      err?.publicMessage || 'Generated GIF URL failed strict Google origin allowlist validation.',
      502,
      { generationCommitted: true },
    );
  }
}

export async function downloadGeneratedGif(
  rawUrl,
  accessToken,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_VIDEO_BYTES,
    fetchImpl = fetch,
    downloadImage = downloadGeneratedImage,
    filename,
  } = {},
) {
  const boundedMaxBytes = Math.max(1, Math.min(maxBytes, MAX_GENERATED_VIDEO_BYTES));
  const validatedUrl = validateGeneratedGifUrl(rawUrl);
  let downloaded;
  try {
    downloaded = await downloadImage(validatedUrl, accessToken, {
      signal,
      timeoutMs,
      maxBytes: boundedMaxBytes,
      allowGgPath: true,
      fetchImpl,
    });
  } catch (err) {
    if (err?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH') {
      reject('GENERATED_VIDEO_DOWNLOAD_AUTH', 'Google rejected OAuth authorization while downloading the generated GIF.', 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'GENERATED_IMAGE_DOWNLOAD_TIMEOUT') {
      reject('GENERATED_VIDEO_DOWNLOAD_TIMEOUT', 'Timed out downloading generated GIF from Google.', 504, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'GENERATED_IMAGE_TOO_LARGE') {
      reject('GENERATED_VIDEO_TOO_LARGE', err?.publicMessage || `Generated GIF exceeds the ${boundedMaxBytes}-byte safety limit.`, 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'UNSUPPORTED_IMAGE_FORMAT') {
      reject('UNSUPPORTED_VIDEO_FORMAT', err?.publicMessage || 'Downloaded generated GIF failed GIF87a/GIF89a validation.', 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'UNSAFE_GENERATED_IMAGE_URL') {
      reject('UNSAFE_GENERATED_VIDEO_URL', err?.publicMessage || 'Generated GIF URL failed origin validation.', 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'REQUEST_CANCELLED' || err?.code === 'NATIVE_CREDENTIAL_REQUIRED') {
      throw ensureCommittedError(err);
    }
    reject('GENERATED_VIDEO_DOWNLOAD_FAILED', err?.publicMessage || 'Failed to download generated GIF from Google.', 502, {
      generationCommitted: true,
    });
  }
  if (downloaded.mimeType !== 'image/gif') {
    reject('UNSUPPORTED_VIDEO_FORMAT', `Expected image/gif from upstream GIF generation, got ${downloaded.mimeType || 'unknown'}.`, 502, {
      generationCommitted: true,
    });
  }
  return {
    data: downloaded.data,
    mimeType: 'image/gif',
    filename: sanitizeVideoFilename(filename || 'animated_image.gif', 'gif'),
    ...(Number.isSafeInteger(downloaded.width) && downloaded.width > 0 ? { width: downloaded.width } : {}),
    ...(Number.isSafeInteger(downloaded.height) && downloaded.height > 0 ? { height: downloaded.height } : {}),
  };
}

export async function downloadGeneratedVideo(
  rawUrl,
  accessToken,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_VIDEO_BYTES,
    fetchImpl = fetch,
  } = {},
) {
  const boundedMaxBytes = Math.max(1, Math.min(maxBytes, MAX_GENERATED_VIDEO_BYTES));
  const { data, mimeType, targetUrl } = await downloadContributionMedia(rawUrl, accessToken, {
    expectedMimeType: 'video/mp4',
    maxBytes: boundedMaxBytes,
    timeoutMs,
    signal,
    fetchImpl,
    mediaLabel: 'video',
    itemLabel: 'MP4 video',
    codes: {
      unsafeUrl: 'UNSAFE_GENERATED_VIDEO_URL',
      auth: 'GENERATED_VIDEO_DOWNLOAD_AUTH',
      failed: 'GENERATED_VIDEO_DOWNLOAD_FAILED',
      badMime: 'UNSUPPORTED_VIDEO_FORMAT',
      tooLarge: 'GENERATED_VIDEO_TOO_LARGE',
      invalidBytes: 'GENERATED_VIDEO_INVALID_BYTES',
      timeout: 'GENERATED_VIDEO_DOWNLOAD_TIMEOUT',
    },
  });
  const urlObj = new URL(targetUrl);
  const filenameFromUrl = sanitizeVideoFilename(urlObj.searchParams.get('filename'));
  return {
    data,
    mimeType,
    filename: filenameFromUrl,
  };
}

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
      clientType: 21,
      languageCode: 'en',
      interfaceLanguageCode: 'en',
      clientVersion: NATIVE_VERSION,
      clientInstanceId: clientInstanceId || crypto.randomUUID(),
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

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, rejectPromise) => {
    if (signal?.aborted) {
      const err = fault('REQUEST_CANCELLED', 499);
      err.publicMessage = 'Video generation was cancelled while waiting for completion.';
      err.generationCommitted = true;
      return rejectPromise(err);
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = fault('REQUEST_CANCELLED', 499);
      err.publicMessage = 'Video generation was cancelled while waiting for completion.';
      err.generationCommitted = true;
      rejectPromise(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function throwVideoBlockError(videoErr, { committed = true } = {}) {
  const errName = videoErr?.errorName || 'UNSPECIFIED';
  const cleaned = videoErr?.userMessage ? sanitizeUpstreamMessage(videoErr.userMessage) : '';
  const extra = { generationCommitted: Boolean(committed) };
  if (errName === 'OUT_OF_QUOTA') {
    reject(
      'NATIVE_QUOTA_EXHAUSTED',
      cleaned || 'Google Gemini video generation quota is temporarily exhausted.',
      429,
      extra,
    );
  }
  if (errName === 'UNSAFE_QUERY_FOR_VIDEO_GEN' || errName === 'UNSAFE_VIDEO_GENERATED') {
    reject(
      'VIDEO_GENERATION_REJECTED',
      cleaned || `Google rejected the video generation request (${errName}).`,
      422,
      extra,
    );
  }
  if (errName === 'GENERATION_CANCELED') {
    reject(
      'REQUEST_CANCELLED',
      cleaned || 'Video generation was cancelled by upstream.',
      499,
      extra,
    );
  }
  reject(
    'VIDEO_GENERATION_FAILED',
    cleaned || `Upstream video generation failed (${errName}).`,
    502,
    extra,
  );
}

/** Phase 1: Submit the native ProcessQuery Veo video-generation turn.
 * Returns either immediate `videos` or `pending` + pinned turn identifiers for polling.
 */
export async function startNativeVideoGeneration(
  accessToken,
  normalizedRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_VIDEO_GEN_TIMEOUT_MS,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    onGenerationCommitted,
    now = Date.now,
  } = {},
) {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token.', 503);
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Video generation was cancelled.', 499);
  }
  const targetFormat = normalizedRequest.format === 'gif' ? 'gif' : 'mp4';
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = () => Math.floor(effectiveDeadlineAt - now());
  if (remainingMs() <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Video generation deadline expired before starting.', 504);
  }

  let uploadedImages = [];
  if (Array.isArray(normalizedRequest.images) && normalizedRequest.images.length > 0) {
    const uploadTimeoutMs = Math.max(1, Math.min(remainingMs(), 60_000));
    uploadedImages = await uploadImages(accessToken, normalizedRequest.images, {
      ...(signal ? { signal } : {}),
      timeoutMs: uploadTimeoutMs,
    });
  }

  const turnRemaining = remainingMs();
  if (turnRemaining <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Video generation deadline expired after uploading reference images.', 504);
  }

  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(accessToken, {
    messages: [{ role: 'user', content: normalizedRequest.effectivePrompt }],
    images: uploadedImages,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: false,
    allowNativeTools: true,
    nativeToolMode: 'video_generation',
    videoAspectRatio: normalizedRequest.aspectRatio,
    videoFormat: targetFormat,
    timeoutMs: Math.max(1, Math.min(turnRemaining, 600_000)),
    signal,
  });

  let blockState = { kind: 'none', videos: [], pending: [], error: null };
  let attribution = null;
  let modelDisplayName = null;
  let conversationId = null;
  let requestId = null;
  let responseId = null;
  let conversationIdAmbiguous = false;
  let unexpectedToolSeen = null;
  let endEvent = null;
  let hadMalformedFrame = false;
  let committed = false;
  let sawTurnIds = false;
  let sawTerminalVideoEvidence = false;

  const markCommitted = () => {
    if (committed) return;
    committed = true;
    if (typeof onGenerationCommitted === 'function') {
      try { onGenerationCommitted(); } catch {}
    }
  };
  const safeCleanupId = () => (!conversationIdAmbiguous && conversationId ? conversationId : null);

  try {
    for await (const ev of turn.events) {
      if (ev.type === 'frame') {
        const extracted = extractClientGeneratePayload(ev.bytes);
        if (extracted.status === 'malformed') {
          hadMalformedFrame = true;
          continue;
        }
        if (extracted.status !== 'present') continue;
        let fields;
        try {
          fields = parse(extracted.payload);
        } catch {
          hadMalformedFrame = true;
          continue;
        }

        // 1. Independently extract & pin conversation/request/response IDs before any
        //    unrelated display-text decoding so malformed display blocks never drop cleanup IDs.
        const ids = extractTurnIdentifiersStrict(fields);
        if (ids.invalidConversationId) {
          conversationIdAmbiguous = true;
          hadMalformedFrame = true;
        } else if (ids.conversationId) {
          if (conversationId === null) {
            conversationId = ids.conversationId;
          } else if (conversationId !== ids.conversationId) {
            conversationIdAmbiguous = true;
            hadMalformedFrame = true;
          }
        }
        if (ids.requestId) {
          if (requestId === null) requestId = ids.requestId;
          else if (requestId !== ids.requestId) conversationIdAmbiguous = true;
        }
        if (ids.responseId && responseId === null) {
          responseId = ids.responseId;
        }

        // Record once upstream assigned a conversation + request ID for this Veo turn.
        // We defer marking committed until non-quota video evidence or abnormal termination
        // so a clean Phase-1 OUT_OF_QUOTA refusal (zero video started) can fail over in pools.
        if (conversationId && requestId) {
          sawTurnIds = true;
        }

        // 2. Typed native-tool isolation: fail closed if upstream reported a foreign tool.
        try {
          if (fields.some(f => f.number === 7) || inspectNativeToolReports(fields, 'video_generation').unexpected) unexpectedToolSeen = true;
        } catch { unexpectedToolSeen = true; }
        if (unexpectedToolSeen) markCommitted();

        // 3. Best-effort attribution & model display metadata (skip display text decoding
        //    so unrelated non-UTF-8 display chunks never poison video malformed state).
        try {
          const decoded = decodeClientGenerateResponseFields(fields, { includeModels: false });
          if (decoded.attribution) attribution = decoded.attribution;
        } catch {
          hadMalformedFrame = true;
        }
        const displayName = extractModelDisplayName(fields);
        if (displayName) modelDisplayName = displayName;

        // 4. Decode VideoGenerationBlock (field 38) / GIF ImageGenerationBlock (field 21) and update monotonic state.
        const detailed = decodeGeneratedVideosDetailed(fields);
        if (detailed.malformed) hadMalformedFrame = true;
        if (detailed.hasTerminalVideoEvidence || detailed.malformed) {
          sawTerminalVideoEvidence = true;
        }
        if (detailed.hasCommittedVideoEvidence || detailed.malformed) {
          markCommitted();
        }
        blockState = applyVideoBlockState(blockState, detailed, targetFormat);
      } else if (ev.type === 'end') {
        endEvent = ev;
      }
    }
  } catch (err) {
    if (sawTurnIds) markCommitted();
    const cid = safeCleanupId();
    if (cid && err && typeof err === 'object') err.conversationId = cid;
    if (committed) throw ensureCommittedError(err);
    throw err;
  } finally {
    try { turn.cancel?.(); } catch {}
  }

  const cid = safeCleanupId();
  const terminalError = classifyNativeTurnEnd(endEvent, { signal, mediaLabel: 'video' });
  if (terminalError) {
    if (sawTurnIds) markCommitted();
    if (committed) terminalError.generationCommitted = true;
    if (cid) terminalError.conversationId = cid;
    throw terminalError;
  }

  if (unexpectedToolSeen) {
    if (sawTurnIds) markCommitted();
    reject(
      'NATIVE_VIDEO_UNEXPECTED_TOOL',
      'Upstream reported an unexpected non-video native tool invocation; response withheld for safety.',
      502,
      { ...(committed ? { generationCommitted: true } : {}), ...(cid ? { conversationId: cid } : {}) },
    );
  }

  if (conversationIdAmbiguous) {
    if (sawTurnIds) markCommitted();
    reject(
      'NATIVE_VIDEO_RESPONSE_INVALID',
      'Upstream returned conflicting or invalid conversation identifiers during video generation.',
      502,
      { ...(committed ? { generationCommitted: true } : {}) },
    );
  }

  if (blockState.kind === 'error') {
    // Google often streams an early transient `video_pending` placeholder frame before
    // enforcing daily Veo quota and terminating with `OUT_OF_QUOTA` in the same turn.
    // As long as no completed video/GIF, malformed frame, or non-quota block arrived,
    // an explicit `OUT_OF_QUOTA` refusal burned zero quota and may safely fail over.
    const isUnburnedQuotaRefusal = !hadMalformedFrame && !sawTerminalVideoEvidence && blockState.error?.errorName === 'OUT_OF_QUOTA';
    if (!isUnburnedQuotaRefusal && sawTurnIds) markCommitted();
    try {
      throwVideoBlockError(blockState.error, { committed: !isUnburnedQuotaRefusal });
    } catch (err) {
      if (cid && err && typeof err === 'object') err.conversationId = cid;
      throw err;
    }
  }

  if (blockState.kind !== 'available' && blockState.kind !== 'pending') {
    if (sawTurnIds) markCommitted();
    const errExtra = {
      ...(committed ? { generationCommitted: true } : {}),
      ...(cid ? { conversationId: cid } : {}),
    };
    if (hadMalformedFrame) {
      reject(
        'NATIVE_VIDEO_RESPONSE_INVALID',
        'Upstream Gemini response contained a malformed video-generation protobuf payload.',
        502,
        errExtra,
      );
    }
    // Intentionally do not echo arbitrary unverified model chat text into public Veo errors.
    reject(
      'VIDEO_GENERATION_NO_VIDEO',
      'Gemini completed the turn without producing or starting a generated video.',
      502,
      errExtra,
    );
  }

  // Phase 1 returned available or pending video — ensure committed before returning to Phase 1b/2.
  markCommitted();

  return {
    created: Math.floor(now() / 1000),
    model: normalizedRequest.model,
    attribution: attribution || (modelDisplayName ? `Used ${modelDisplayName} model` : null),
    modelDisplayName: modelDisplayName || null,
    conversationId: cid,
    requestId,
    responseId,
    videos: blockState.kind === 'available' ? blockState.videos : [],
    pending: blockState.kind === 'pending' ? blockState.pending : [],
    hadMalformedFrame,
    sawTerminalVideoEvidence,
  };
}

/** End-to-end Veo orchestrator:
 * Phase 1 (ProcessQuery, temporaryChat: false) -> Phase 1b (GetConversationTurn polling if pending, temporaryChat: false) ->
 * Phase 2 (same-account MP4/GIF download + optional thumbnail) -> finally (best-effort DeleteConversation).
 */
export async function runNativeVideoGeneration(
  accessToken,
  normalizedRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_VIDEO_GEN_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_VIDEO_POLL_INTERVAL_MS,
    downloadTimeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    thumbnailTimeoutMs = MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS,
    maxBytes,
    refreshAccessToken,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    pollTurn = pollNativeVideoTurn,
    downloadVideo = downloadGeneratedVideo,
    downloadGif,
    downloadThumbnail = downloadGeneratedImage,
    deleteConversation = defaultDeleteNativeConversation,
    onGenerationCommitted,
    now = Date.now,
  } = {},
) {
  const targetFormat = normalizedRequest.format === 'gif' ? 'gif' : 'mp4';
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = () => Math.floor(effectiveDeadlineAt - now());
  let activeToken = accessToken;
  let createdConversationId = null;

  let started;
  try {
    started = await startNativeVideoGeneration(activeToken, normalizedRequest, {
      signal,
      deadlineAt: effectiveDeadlineAt,
      timeoutMs,
      uploadImages,
      openTurn,
      onGenerationCommitted,
      now,
    });
    createdConversationId = started.conversationId || null;
  } catch (err) {
    if (err?.conversationId && typeof deleteConversation === 'function') {
      try {
        await deleteConversation(activeToken, err.conversationId, { timeoutMs: 10_000 });
      } catch {}
    }
    throw err;
  }

  let refreshedOnce = false;
  const refreshSameAccountTokenOnce = async () => {
    if (refreshedOnce || typeof refreshAccessToken !== 'function' || signal?.aborted || remainingMs() <= 0) {
      return null;
    }
    refreshedOnce = true;
    try {
      const fresh = await refreshAccessToken();
      if (typeof fresh === 'string' && fresh && !/\s/.test(fresh)) {
        activeToken = fresh;
        return fresh;
      }
      return null;
    } catch {
      return null;
    }
  };

  let conversationCleanedUp = null;
  const runCleanupOnce = async () => {
    if (!createdConversationId || typeof deleteConversation !== 'function') return null;
    const targetId = createdConversationId;
    createdConversationId = null;
    try {
      const res = await deleteConversation(activeToken, targetId, { timeoutMs: 10_000 });
      return res?.ok === true;
    } catch {
      return false;
    }
  };

  // Once Phase 1 returned video or pending, generation is irrevocably committed.
  // Wrap both Phase 1b (polling) and Phase 2 (download) in one committed boundary
  // and run best-effort DeleteConversation cleanup in `finally`.
  try {
    let blockState = started.videos.length
      ? { kind: 'available', videos: started.videos, pending: [], error: null }
      : { kind: 'pending', videos: [], pending: started.pending, error: null };
    let attribution = started.attribution;
    let modelDisplayName = started.modelDisplayName;

    if (blockState.kind === 'pending') {
      if (!started.conversationId || !started.requestId) {
        reject(
          'NATIVE_VIDEO_POLL_IDENTIFIERS_MISSING',
          'Upstream returned a pending video without conversation/request identifiers for polling.',
          502,
          { generationCommitted: true },
        );
      }
      const clientInstanceId = crypto.randomUUID();
      let consecutiveTransient = 0;
      let pollAttempts = 0;
      let quotaFailoverBlocked = Boolean(started.hadMalformedFrame || started.sawTerminalVideoEvidence);
      const effectivePollInterval = Math.max(0, Number.isFinite(pollIntervalMs) ? Math.floor(pollIntervalMs) : DEFAULT_VIDEO_POLL_INTERVAL_MS);
      let skipNextSleep = false;

      while (blockState.kind === 'pending') {
        if (signal?.aborted) {
          reject('REQUEST_CANCELLED', 'Video generation was cancelled while waiting for completion.', 499, {
            generationCommitted: true,
          });
        }
        const remBeforeSleep = remainingMs();
        if (remBeforeSleep <= 0) {
          reject('NATIVE_TURN_TIMEOUT', 'Timed out waiting for Google Veo video generation to finish.', 504, {
            generationCommitted: true,
          });
        }

        if (!skipNextSleep && effectivePollInterval > 0) {
          await sleepAbortable(Math.min(effectivePollInterval, remBeforeSleep), signal);
        }
        skipNextSleep = false;

        const rem = remainingMs();
        if (rem <= 0) {
          reject('NATIVE_TURN_TIMEOUT', 'Timed out waiting for Google Veo video generation to finish.', 504, {
            generationCommitted: true,
          });
        }

        let polled;
        pollAttempts++;
        try {
          polled = await pollTurn(
            activeToken,
            {
              conversationId: started.conversationId,
              requestId: started.requestId,
              responseId: started.responseId,
              clientInstanceId,
            },
            {
              signal,
              timeoutMs: Math.min(30_000, rem),
            },
          );
          consecutiveTransient = 0;
        } catch (pollErr) {
          if (signal?.aborted || pollErr?.code === 'REQUEST_CANCELLED') {
            throw ensureCommittedError(pollErr);
          }
          // Auth expiry during a long Veo render: refresh once and re-enter the main bounded
          // poll loop so deadline & transient retry rules apply uniformly.
          if (pollErr?.code === 'NATIVE_PERMISSION_OR_AUTH' && !refreshedOnce) {
            const freshToken = await refreshSameAccountTokenOnce();
            if (freshToken) {
              if (remainingMs() <= 0) {
                reject('NATIVE_TURN_TIMEOUT', 'Timed out waiting for Google Veo video generation to finish.', 504, {
                  generationCommitted: true,
                });
              }
              skipNextSleep = true;
              continue;
            }
            throw ensureCommittedError(pollErr);
          }
          // Allow up to 3 consecutive transient network/5xx/single-poll-timeout blips during long Veo renders
          // as long as overall deadline still has remaining time.
          const isTransient =
            pollErr?.code === 'NATIVE_UPSTREAM_UNAVAILABLE' ||
            pollErr?.code === 'NATIVE_TURN_TIMEOUT' ||
            (Number.isInteger(pollErr?.status) && pollErr.status >= 500 && pollErr.status <= 504);
          if (isTransient && consecutiveTransient < 3 && remainingMs() > 0) {
            consecutiveTransient++;
            continue;
          }
          throw ensureCommittedError(pollErr);
        }

        if (polled.unexpectedTool) {
          reject('NATIVE_VIDEO_UNEXPECTED_TOOL', 'Unexpected tool in video polling response.', 502, { generationCommitted: true });
        }
        if (polled.attribution) attribution = polled.attribution;
        if (polled.modelDisplayName) modelDisplayName = polled.modelDisplayName;

        if (polled.malformed || polled.hasTerminalVideoEvidence) {
          quotaFailoverBlocked = true;
        }
        blockState = applyVideoBlockState(blockState, polled, targetFormat);
        if (blockState.kind === 'error') {
          const isUnburnedPollQuota =
            pollAttempts === 1 &&
            !quotaFailoverBlocked &&
            blockState.error?.errorName === 'OUT_OF_QUOTA';
          throwVideoBlockError(blockState.error, { committed: !isUnburnedPollQuota });
        }
        if (blockState.kind === 'available') {
          break;
        }
        if (polled.pending?.length > 0) {
          continue;
        }
        if (polled.malformed) {
          reject(
            'NATIVE_VIDEO_RESPONSE_INVALID',
            'Upstream returned a malformed GetConversationTurn video payload.',
            502,
            { generationCommitted: true },
          );
        }
        // Neither video, pending, nor error — fail closed so we don't spin until timeout.
        reject(
          'VIDEO_GENERATION_NO_VIDEO',
          'Upstream conversation turn finished without a generated video.',
          502,
          { generationCommitted: true },
        );
      }
    }

    const selected = blockState.videos[0];
    if (targetFormat === 'gif') {
      validateGeneratedGifUrl(selected.url);
    } else {
      validateGeneratedVideoUrl(selected.url);
    }

    const computeDownloadBudget = () => {
      const rem = remainingMs();
      if (rem <= 0) {
        reject('GENERATED_VIDEO_DOWNLOAD_TIMEOUT', `Video generation deadline expired before downloading ${targetFormat.toUpperCase()}.`, 504, {
          generationCommitted: true,
        });
      }
      return Math.max(1, Math.min(downloadTimeoutMs, rem));
    };

    const runPrimaryDownload = (token) => {
      const opts = {
        signal,
        timeoutMs: computeDownloadBudget(),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      };
      if (targetFormat === 'gif') {
        if (typeof downloadGif === 'function') {
          return downloadGif(selected.url, token, { ...opts, filename: selected.filename });
        }
        return downloadGeneratedGif(selected.url, token, {
          ...opts,
          filename: selected.filename,
          downloadImage: downloadThumbnail,
        });
      }
      return downloadVideo(selected.url, token, opts);
    };

    let downloaded;
    try {
      downloaded = await runPrimaryDownload(activeToken);
    } catch (err) {
      if (err?.code === 'GENERATED_VIDEO_DOWNLOAD_AUTH' && !signal?.aborted) {
        const freshToken = await refreshSameAccountTokenOnce();
        if (!freshToken) {
          reject(
            'GENERATED_VIDEO_DOWNLOAD_FAILED',
            `Video was generated, but OAuth authorization failed while downloading the ${targetFormat.toUpperCase()}.`,
            502,
            { generationCommitted: true },
          );
        }
        try {
          downloaded = await runPrimaryDownload(freshToken);
        } catch (retryErr) {
          if (retryErr?.code === 'GENERATED_VIDEO_DOWNLOAD_AUTH') {
            reject(
              'GENERATED_VIDEO_DOWNLOAD_FAILED',
              'Video was generated, but Google rejected OAuth authorization on download retry.',
              502,
              { generationCommitted: true },
            );
          }
          throw ensureCommittedError(retryErr);
        }
      } else {
        throw ensureCommittedError(err);
      }
    }

    // Optional thumbnail uses a strictly bounded supplemental budget recomputed from remainingMs()
    // so slow thumbnail downloads never exceed the deadline or discard an already-downloaded video.
    let thumbnail = null;
    if (normalizedRequest.includeThumbnail && selected.thumbnailUrl && !signal?.aborted && remainingMs() > 500) {
      const attemptThumb = async (token) => {
        const rem = remainingMs();
        if (rem <= 500) return null;
        const supplementalBudget = Math.max(500, Math.min(thumbnailTimeoutMs, Math.floor(rem / 2)));
        const thumbAbort = new AbortController();
        const thumbTimer = setTimeout(() => thumbAbort.abort(), supplementalBudget);
        const onParentAbort = () => thumbAbort.abort();
        if (signal) {
          if (signal.aborted) thumbAbort.abort();
          else signal.addEventListener('abort', onParentAbort, { once: true });
        }
        try {
          return await downloadThumbnail(selected.thumbnailUrl, token, {
            signal: thumbAbort.signal,
            timeoutMs: supplementalBudget,
            allowGgPath: true,
          });
        } finally {
          clearTimeout(thumbTimer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      };
      try {
        thumbnail = await attemptThumb(activeToken);
      } catch (thumbErr) {
        const isThumbAuth =
          thumbErr?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH' ||
          (thumbErr?.code === 'NATIVE_PERMISSION_OR_AUTH' && thumbErr?.generationCommitted === true);
        if (isThumbAuth && !signal?.aborted && remainingMs() > 500) {
          const freshToken = await refreshSameAccountTokenOnce();
          if (freshToken && !signal?.aborted && remainingMs() > 500) {
            try {
              thumbnail = await attemptThumb(freshToken);
            } catch {
              thumbnail = null;
            }
          }
        }
      }
    }

    // Run cleanup before returning so callers can observe `conversationCleanedUp: true | false | null`
    // without ever discarding a successfully downloaded MP4/GIF.
    conversationCleanedUp = await runCleanupOnce();

    return {
      created: started.created,
      model: started.model,
      attribution: attribution || (modelDisplayName ? `Used ${modelDisplayName} model` : null),
      modelDisplayName: modelDisplayName || null,
      conversationCleanedUp,
      videos: [
        {
          data: downloaded.data,
          format: targetFormat,
          aspectRatio: normalizedRequest.aspectRatio,
          mimeType: downloaded.mimeType,
          filename: downloaded.filename,
          ...(Number.isSafeInteger(downloaded.width || selected.width) && (downloaded.width || selected.width) > 0
            ? { width: downloaded.width || selected.width }
            : {}),
          ...(Number.isSafeInteger(downloaded.height || selected.height) && (downloaded.height || selected.height) > 0
            ? { height: downloaded.height || selected.height }
            : {}),
          ...(Number.isSafeInteger(selected.durationMs) && selected.durationMs > 0 ? { durationMs: selected.durationMs } : {}),
          ...(thumbnail
            ? {
                thumbnail: {
                  data: thumbnail.data,
                  mimeType: thumbnail.mimeType,
                  width: thumbnail.width,
                  height: thumbnail.height,
                },
              }
            : {}),
        },
      ],
    };
  } catch (err) {
    if (err?.code === 'NATIVE_QUOTA_EXHAUSTED' && err?.generationCommitted === false) {
      throw err;
    }
    throw ensureCommittedError(err);
  } finally {
    if (createdConversationId) {
      await runCleanupOnce();
    }
  }
}
