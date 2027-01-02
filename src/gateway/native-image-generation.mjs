/** Single-source native Gemini App (Nano Banana) image generation & editing runner.
 * Used by both Gateway POST /v1/images/generations (+ /mcp) and standalone mcp-gemini-app.
 * Uses temporaryChat: true (no visible chat history), strict origin allowlist,
 * redirect: 'error' (never leaks OAuth Bearer token), separated generation vs download
 * retry boundaries, and bounded magic-byte validation.
 */
import { parse, lengthDelimited as message, varintField } from '../../native-wire/protobuf.mjs';
import { robinUnary } from './native-unary.mjs';
import {
  decodeClientGenerateResponseFields,
  buildRequestMetadata, NATIVE_VERSION,
} from '../../native-wire/robin-current.mjs';
import { decodeGeneratedImagesDetailed, imageDownloadTicket } from '../../native-wire/robin-assets.mjs';
import {
  decodeImageBytes,
  decodeImageDataUrl,
  MAX_TOTAL_IMAGE_BYTES,
  SUPPORTED_IMAGE_MIMES,
} from '../image-input.mjs';
import { PROMPT_MAX_BYTES, canonicalModel } from '../openai-contract.mjs';
import { fault } from './oauth-client-defaults.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.mjs';
import { uploadNativeImages as defaultUploadNativeImages, resolveNativeImageAttachments } from './image-upload.mjs';
import {
  autoMediaModel, checkMediaTools,
  consumeNativeMediaTurn,
  DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
} from './native-media-turn.mjs';
import { fetchWithProxy } from './outbound-proxy.mjs';
import { sanitizeUpstreamMessage } from './native-evidence.mjs';

export const MAX_IMAGE_GEN_PROMPT_BYTES = 32 * 1024;
export const MAX_IMAGE_GEN_REFERENCE_IMAGES = 10;
export const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_HTTP_MCP_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 180_000;
export const DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

export const IMAGE_GEN_ASPECT_RATIOS = Object.freeze([
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '4:5',
  '5:4',
  '21:9',
]);

export const OPENAI_IMAGE_SIZE_TO_ASPECT = Object.freeze({
  '1024x1024': '1:1',
  '1536x1024': '3:2',
  '1024x1536': '2:3',
  '1792x1024': '16:9',
  '1024x1792': '9:16',
  auto: null,
});

const IMAGE_GEN_QUALITY_ALIASES = Object.freeze({
  auto: 'auto',
  high: 'high',
  hd: 'high',
  standard: 'standard',
});
export const IMAGE_GEN_QUALITY_INPUTS = Object.freeze(Object.keys(IMAGE_GEN_QUALITY_ALIASES));

export function normalizeImageQuality(raw, { allowNull = true } = {}) {
  if (raw === undefined) return 'auto';
  if (raw === null) {
    if (allowNull) return 'auto';
    reject('INVALID_IMAGE_QUALITY', `Unsupported \`quality\`. Supported: ${IMAGE_GEN_QUALITY_INPUTS.join(', ')}.`);
  }
  if (typeof raw !== 'string') {
    reject('INVALID_IMAGE_QUALITY', `Unsupported \`quality\`. Supported: ${IMAGE_GEN_QUALITY_INPUTS.join(', ')}.`);
  }
  const key = raw.trim().toLowerCase();
  if (!key || !Object.hasOwn(IMAGE_GEN_QUALITY_ALIASES, key)) {
    reject('INVALID_IMAGE_QUALITY', `Unsupported \`quality\`. Supported: ${IMAGE_GEN_QUALITY_INPUTS.join(', ')}.`);
  }
  return IMAGE_GEN_QUALITY_ALIASES[key];
}

export function resolveImageQualityRouting(quality = 'auto') {
  if (quality === 'high') {
    return {
      requireConfirmedHighResImageTier: true,
      preferTierOrder: 'high_first',
      routingLabel: 'confirmed_high_res',
    };
  }
  if (quality === 'standard') {
    return {
      requireConfirmedHighResImageTier: false,
      preferTierOrder: 'standard_first',
      routingLabel: 'standard_first',
    };
  }
  return {
    requireConfirmedHighResImageTier: false,
    preferTierOrder: 'high_first',
    routingLabel: 'high_first',
  };
}

export const IMAGE_GEN_MODEL_SPECS = Object.freeze({
  'nano-banana': autoMediaModel('nano-banana', 'gemini-helium'),
  'nano-banana-3': autoMediaModel('nano-banana-3', 'gemini-helium'),
  'gemini-helium': autoMediaModel('gemini-helium', 'gemini-helium'),
  'gemini-neon': autoMediaModel('gemini-neon', 'gemini-neon'),
  'gemini-auto': autoMediaModel('gemini-auto', 'gemini-auto'),
});

export const SUPPORTED_IMAGE_GEN_MODELS = Object.freeze(Object.keys(IMAGE_GEN_MODEL_SPECS));

const GENERATED_IMAGE_PATH_RE = /^\/gg-dl\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const GENERATED_THUMBNAIL_PATH_RE = /^\/(?:gg-dl|gg)\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const ALLOWED_GENERATED_MIMES = new Set(SUPPORTED_IMAGE_MIMES);
const IMAGE_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:generated_image_content|image_generation_content)\/[^\s]+/gi;

function isPlainObject(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  );
}

function reject(code, message, status = 400, extra = null) {
  const err = fault(code, status);
  err.publicMessage = message;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  throw err;
}

function ensureCommittedError(err) {
  if (err && typeof err === 'object') {
    err.generationCommitted = true;
    return err;
  }
  const wrapped = fault('NATIVE_TURN_FAILED', 502);
  wrapped.publicMessage = 'Image generation failed after commit.';
  wrapped.generationCommitted = true;
  return wrapped;
}

const STALE_BLOB_REJECTION_CODES = new Set([
  'NATIVE_HTTP_REJECTED',
  'NATIVE_INVALID_STATUS',
  'NATIVE_PRECONDITION_REQUIRED',
  'NATIVE_TURN_FAILED',
]);

export function resolveImageGenModelSpec(rawModel = 'nano-banana', { allowAutoModel = false } = {}) {
  const supported = allowAutoModel
    ? SUPPORTED_IMAGE_GEN_MODELS
    : SUPPORTED_IMAGE_GEN_MODELS.filter((id) => id !== 'gemini-auto');
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    reject('UNSUPPORTED_MODEL', `Unsupported image generation model. Supported: ${supported.join(', ')}`);
  }
  const key = canonicalModel(rawModel.trim().toLowerCase());
  if (!Object.hasOwn(IMAGE_GEN_MODEL_SPECS, key) || (key === 'gemini-auto' && !allowAutoModel)) {
    reject('UNSUPPORTED_MODEL', `Unsupported image generation model "${rawModel}". Supported: ${supported.join(', ')}`);
  }
  return IMAGE_GEN_MODEL_SPECS[key];
}

export function normalizeReferenceImages(rawImages, maxReferenceImages, { mediaLabel = 'image editing' } = {}) {
  if (rawImages === undefined || rawImages === null) return [];
  if (!Array.isArray(rawImages)) {
    reject('INVALID_IMAGE_INPUT', '`images` must be an array of reference images.');
  }
  if (rawImages.length > maxReferenceImages) {
    reject('IMAGE_COUNT_EXCEEDED', `At most ${maxReferenceImages} reference images are supported for ${mediaLabel}.`, 413);
  }
  let totalBytes = 0;
  const decoded = [];
  for (const item of rawImages) {
    let img;
    if (typeof item === 'string') {
      img = decodeImageDataUrl(item.trim());
    } else if (isPlainObject(item) && Buffer.isBuffer(item.data) && typeof item.mimeType === 'string') {
      img = decodeImageBytes(item.data, item.mimeType);
    } else if (isPlainObject(item) && typeof item.url === 'string') {
      img = decodeImageDataUrl(item.url.trim());
    } else {
      reject('INVALID_IMAGE_INPUT', 'Each reference image must be a data:image/... URL or decoded image buffer.');
    }
    totalBytes += img.data.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      reject('IMAGES_TOO_LARGE', 'Total reference image bytes exceed the request limit.', 413);
    }
    decoded.push({ data: img.data, mimeType: img.mimeType, width: img.width, height: img.height });
  }
  return decoded;
}

export function buildImageGenerationPrompt(prompt, { aspectRatio = null, hasReferenceImages = false } = {}) {
  const lead = hasReferenceImages
    ? 'Generate a new edited image based on the attached reference image(s) and this instruction:'
    : 'Generate an image matching this description:';
  const ratioLine = aspectRatio ? `\n\nAspect ratio: ${aspectRatio}.` : '';
  return `${lead}\n\n${prompt}${ratioLine}`;
}

export function normalizeImageGenerationRequest(
  body,
  {
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    maxPromptBytes = MAX_IMAGE_GEN_PROMPT_BYTES,
    defaultModel = 'nano-banana',
    allowAutoModel = false,
    allowNullQuality = true,
  } = {},
) {
  if (!isPlainObject(body)) {
    reject('INVALID_REQUEST_BODY', 'Request body must be a JSON object.');
  }
  const effectivePromptLimit =
    Number.isSafeInteger(maxPromptBytes) && maxPromptBytes > 0
      ? Math.min(maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
      : MAX_IMAGE_GEN_PROMPT_BYTES;
  const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!rawPrompt) {
    reject('INVALID_PROMPT', '`prompt` must be a non-empty string.');
  }
  if (!rawPrompt.isWellFormed() || Buffer.byteLength(rawPrompt, 'utf8') > effectivePromptLimit) {
    reject('PROMPT_TOO_LARGE', `\`prompt\` must be valid UTF-8 and at most ${effectivePromptLimit} bytes.`, 413);
  }

  const modelSpec = resolveImageGenModelSpec(body.model === undefined ? defaultModel : body.model, { allowAutoModel });

  if (body.n !== undefined && body.n !== null) {
    if (typeof body.n !== 'number' || !Number.isInteger(body.n) || body.n !== 1) {
      reject('UNSUPPORTED_IMAGE_COUNT', 'Only `n: 1` is supported per image generation request.');
    }
  }

  const responseFormat = body.response_format === undefined || body.response_format === null
    ? 'b64_json'
    : body.response_format;
  if (typeof responseFormat !== 'string') {
    reject('INVALID_RESPONSE_FORMAT', '`response_format` must be "b64_json".');
  }
  if (responseFormat === 'url') {
    reject(
      'UNSUPPORTED_RESPONSE_FORMAT',
      'Only `response_format: "b64_json"` is supported because upstream Google image URLs require OAuth authentication and expire.',
    );
  }
  if (responseFormat !== 'b64_json') {
    reject('INVALID_RESPONSE_FORMAT', 'Unsupported `response_format`; expected "b64_json".');
  }

  let sizeAspect = null;
  if (body.size !== undefined && body.size !== null && body.size !== '') {
    if (typeof body.size !== 'string' || !Object.hasOwn(OPENAI_IMAGE_SIZE_TO_ASPECT, body.size.trim().toLowerCase())) {
      reject(
        'INVALID_IMAGE_SIZE',
        `Unsupported \`size\`. Supported: ${Object.keys(OPENAI_IMAGE_SIZE_TO_ASPECT).join(', ')} (or use \`aspect_ratio\`).`,
      );
    }
    sizeAspect = OPENAI_IMAGE_SIZE_TO_ASPECT[body.size.trim().toLowerCase()];
  }

  let explicitAspect = null;
  if (body.aspect_ratio !== undefined && body.aspect_ratio !== null && body.aspect_ratio !== '') {
    if (typeof body.aspect_ratio !== 'string' || !IMAGE_GEN_ASPECT_RATIOS.includes(body.aspect_ratio.trim())) {
      reject(
        'INVALID_ASPECT_RATIO',
        `Unsupported \`aspect_ratio\`. Supported: ${IMAGE_GEN_ASPECT_RATIOS.join(', ')}.`,
      );
    }
    explicitAspect = body.aspect_ratio.trim();
  }

  if (sizeAspect && explicitAspect && sizeAspect !== explicitAspect) {
    reject('CONFLICTING_ASPECT_RATIO', `\`size\` (${body.size}) conflicts with \`aspect_ratio\` (${explicitAspect}).`);
  }

  const quality = normalizeImageQuality(body.quality, { allowNull: allowNullQuality });

  const aspectRatio = explicitAspect || sizeAspect || null;
  const referenceImages = normalizeReferenceImages(body.images, maxReferenceImages);
  const effectivePrompt = buildImageGenerationPrompt(rawPrompt, {
    aspectRatio,
    hasReferenceImages: referenceImages.length > 0,
  });
  if (Buffer.byteLength(effectivePrompt, 'utf8') > PROMPT_MAX_BYTES) {
    reject('PROMPT_TOO_LARGE', 'Encoded image generation prompt exceeds native wire input budget.', 413);
  }

  return {
    prompt: rawPrompt,
    effectivePrompt,
    model: modelSpec.id,
    modelSpec,
    aspectRatio,
    quality,
    n: 1,
    responseFormat: 'b64_json',
    images: referenceImages,
  };
}

export function classifyNativeTurnEnd(endEvent, { signal, mediaLabel = 'image' } = {}) {
  const labelCap = mediaLabel.charAt(0).toUpperCase() + mediaLabel.slice(1);
  if (signal?.aborted) {
    const err = fault('REQUEST_CANCELLED', 499);
    err.publicMessage = `${labelCap} generation request was cancelled.`;
    return err;
  }
  if (!endEvent) {
    const err = fault('NATIVE_TURN_FAILED', 502);
    err.publicMessage = `Upstream Gemini ${mediaLabel} generation stream ended without a terminal status.`;
    return err;
  }
  const { httpStatus, grpcStatus } = endEvent;
  if (httpStatus === 200 && grpcStatus === 0) return null;

  if (httpStatus === 429 || grpcStatus === 8) {
    const err = fault('NATIVE_QUOTA_EXHAUSTED', 429);
    err.publicMessage = `Google Gemini ${mediaLabel} generation quota is temporarily exhausted.`;
    return err;
  }
  if (httpStatus === 401 || httpStatus === 403 || grpcStatus === 7 || grpcStatus === 16) {
    const err = fault('NATIVE_PERMISSION_OR_AUTH', 403);
    err.publicMessage = `Google rejected OAuth authorization for ${mediaLabel} generation.`;
    return err;
  }
  if (grpcStatus === 9) {
    const err = fault('NATIVE_PRECONDITION_REQUIRED', 400);
    err.publicMessage = 'Google returned a precondition failure (FAILED_PRECONDITION).';
    return err;
  }
  if (grpcStatus === 4) {
    const err = fault('NATIVE_TURN_TIMEOUT', 504);
    err.publicMessage = `Upstream Gemini ${mediaLabel} generation timed out (DEADLINE_EXCEEDED).`;
    return err;
  }
  if (grpcStatus === 1) {
    const err = fault('REQUEST_CANCELLED', 499);
    err.publicMessage = `Upstream Gemini ${mediaLabel} generation was cancelled.`;
    return err;
  }
  if (httpStatus === 503 || grpcStatus === 14) {
    const err = fault('NATIVE_UPSTREAM_UNAVAILABLE', 503);
    err.publicMessage = 'Upstream Google Gemini service is temporarily unavailable.';
    return err;
  }
  const err = fault('NATIVE_TURN_FAILED', 502);
  err.publicMessage = `Upstream Gemini ${mediaLabel} generation turn failed (HTTP ${httpStatus ?? 'unknown'}, gRPC ${grpcStatus ?? 'unknown'}).`;
  return err;
}

export function validateGeneratedImageUrl(rawUrl, { allowGgPath = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2048 || /[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    reject('UNSAFE_GENERATED_IMAGE_URL', 'Upstream returned an invalid generated image URL.', 502);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    reject('UNSAFE_GENERATED_IMAGE_URL', 'Upstream returned an unparseable generated image URL.', 502);
  }
  const pathRe = allowGgPath ? GENERATED_THUMBNAIL_PATH_RE : GENERATED_IMAGE_PATH_RE;
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'lh3.googleusercontent.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !pathRe.test(parsed.pathname)
  ) {
    reject('UNSAFE_GENERATED_IMAGE_URL', 'Upstream generated image URL failed strict Google origin verification.', 502);
  }
  const fullPath = parsed.pathname.includes('=') ? parsed.pathname : `${parsed.pathname}=s0`;
  return `https://lh3.googleusercontent.com${fullPath}`;
}

// ProcessQuery can serve a 1K preview even on Pro. Redeem the same asset's
// opaque ticket, never regenerate or use an unvalidated alternate URL.
async function resolveImageDownload(token, ticket, { signal, timeoutMs, connect, clientType = null }) {
  const effectiveClientType =
    Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? clientType : 21;
  const request = Buffer.concat([
    message(1, ticket),
    message(2, buildRequestMetadata({ clientType: effectiveClientType, clientVersion: NATIVE_VERSION, uiSource: 1,
      languageCode: 'en', interfaceLanguageCode: 'en', imageGenerationCapabilities: true })),
    varintField(3, 1), // isTemporaryChat: match the original image turn
  ]);
  let response;
  try {
    response = await robinUnary(token, '/assistant.mobile.robin.RobinService/DownloadGeneratedImage', request,
      { signal, timeoutMs: Math.min(15000, timeoutMs), connect });
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    if (err?.code === 'IMAGE_DOWNLOAD_AUTH_REJECTED') throw fault('GENERATED_IMAGE_DOWNLOAD_AUTH', 502);
    // Quality is an account-tier constraint. An unavailable upscale must not
    // destroy a valid generation. Only fall back to this turn's validated preview.
    const status = Number.isInteger(err.grpcStatus) && err.grpcStatus >= 1 && err.grpcStatus <= 16
      ? 'grpc-' + err.grpcStatus : Number.isInteger(err.httpStatus) && err.httpStatus >= 400 && err.httpStatus <= 599
        ? 'http-' + err.httpStatus : 'unavailable';
    return { source: 'preview-' + status };
  }
  const fields = parse(response.payload);
  const urls = fields.filter(f => f.number === 1), skipped = fields.filter(f => f.number === 3);
  if (skipped.length > 1 || skipped.some(f => f.wire !== 0 || f.payload.length !== 1 || f.payload[0] > 1)) throw fault('GENERATED_IMAGE_DOWNLOAD_FAILED', 502);
  if (skipped[0]?.payload[0] === 1) return { source: 'preview-resource-exhausted' };
  if (!urls.length) return { source: 'preview-no-url' };
  if (urls.length !== 1 || urls[0].wire !== 2 || urls[0].payload.length > 2048) throw fault('GENERATED_IMAGE_DOWNLOAD_FAILED', 502);
  return { source: 'download-rpc', url: validateGeneratedImageUrl(urls[0].payload.toString('utf8')) };
}

export async function downloadGeneratedImage(
  rawUrl,
  accessToken,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_IMAGE_BYTES,
    allowGgPath = false,
    asset, quality = 'standard', connect,
    fetchImpl = fetch,
    clientType = null,
  } = {},
) {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token for generated image download.', 503);
  }
  let targetUrl = validateGeneratedImageUrl(rawUrl, { allowGgPath });
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Image download was cancelled.', 499);
  }
  const boundedTimeoutMs = Math.max(1, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS);

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason || new Error('Aborted'));
  signal?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('Generated image download timed out'));
  }, boundedTimeoutMs);
  timer.unref?.();

  let response = null;
  let reader = null;
  let completed = false;
  try {
    let downloadSource = 'direct';
    if (asset && !allowGgPath && quality !== 'standard' && Math.max(asset.width || 0, asset.height || 0) < 2048) {
      const ticket = imageDownloadTicket(asset);
      const fullSize = ticket ? await resolveImageDownload(accessToken, ticket, {
        signal: controller.signal, timeoutMs: Math.max(1, Math.floor(boundedTimeoutMs / 2)), connect, clientType,
      }) : { source: 'preview-no-ticket' };
      downloadSource = fullSize.source;
      if (fullSize.url) targetUrl = fullSize.url;
    }
    response = await fetchWithProxy(
      targetUrl,
      {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: SUPPORTED_IMAGE_MIMES.join(', '),
        },
        signal: controller.signal,
      },
      { fetchImpl },
    );

    if (response.status === 401 || response.status === 403) {
      reject(
        'GENERATED_IMAGE_DOWNLOAD_AUTH',
        'Google rejected OAuth authorization while downloading the generated image.',
        502,
        { downloadAuthStatus: response.status, generationCommitted: true },
      );
    }
    if (response.status !== 200) {
      reject(
        'GENERATED_IMAGE_DOWNLOAD_FAILED',
        `Failed to download generated image (upstream HTTP ${response.status}).`,
        502,
        { generationCommitted: true },
      );
    }

    const rawCt = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (rawCt && !ALLOWED_GENERATED_MIMES.has(rawCt)) {
      reject('UNSUPPORTED_IMAGE_FORMAT', `Upstream returned unsupported image MIME type (${rawCt}).`, 502, {
        generationCommitted: true,
      });
    }

    const declaredLen = response.headers.get('content-length');
    if (declaredLen !== null && (!/^\d+$/.test(declaredLen) || Number(declaredLen) > maxBytes)) {
      reject('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${maxBytes}-byte safety limit.`, 502, {
        generationCommitted: true,
      });
    }

    const chunks = [];
    let total = 0;
    if (!response.body || typeof response.body.getReader !== 'function') {
      reject('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream generated image response did not expose a readable stream.', 502, {
        generationCommitted: true,
      });
    }
    reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        reject('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${maxBytes}-byte safety limit.`, 502, {
          generationCommitted: true,
        });
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }

    if (total === 0) {
      reject('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream returned an empty generated image payload.', 502, {
        generationCommitted: true,
      });
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    let decoded;
    try {
      decoded = decodeImageBytes(bytes, rawCt || undefined);
    } catch {
      reject('UNSUPPORTED_IMAGE_FORMAT', 'Downloaded generated image failed magic-byte/header validation.', 502, {
        generationCommitted: true,
      });
    }
    completed = true;
    return {
      data: decoded.data,
      mimeType: decoded.mimeType,
      width: decoded.width,
      height: decoded.height,
      ...(asset ? { downloadSource } : {}),
    };
  } catch (err) {
    if (err?.code && err?.status) throw err;
    if (signal?.aborted) reject('REQUEST_CANCELLED', 'Image download was cancelled.', 499, { generationCommitted: true });
    if (timedOut) {
      reject('GENERATED_IMAGE_DOWNLOAD_TIMEOUT', 'Timed out downloading generated image from Google.', 504, {
        generationCommitted: true,
      });
    }
    reject('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Failed to download generated image from Google.', 502, {
      generationCommitted: true,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (!completed) {
      try {
        if (reader) {
          reader.cancel().catch(() => {});
        } else if (response?.body && !response.bodyUsed && typeof response.body.cancel === 'function') {
          response.body.cancel().catch(() => {});
        }
      } catch {}
      if (!controller.signal.aborted) {
        try { controller.abort(); } catch {}
      }
    }
    try { reader?.releaseLock?.(); } catch {}
  }
}

export function extractClientGeneratePayload(frameBytes) {
  let outer;
  try {
    outer = parse(frameBytes);
  } catch {
    return { status: 'malformed', payload: null };
  }
  const ext1003 = outer.find(f => f.number === 1003 && f.wire === 2);
  if (!ext1003 || !ext1003.payload.length) return { status: 'absent', payload: null };
  let wrapper;
  try {
    wrapper = parse(ext1003.payload);
  } catch {
    return { status: 'malformed', payload: null };
  }
  const inner = wrapper.find(f => f.number === 1 && f.wire === 2);
  if (!inner || !inner.payload.length) return { status: 'absent', payload: null };
  return { status: 'present', payload: inner.payload };
}

export function extractModelDisplayName(fields) {
  const f = fields.find(item => item.number === 52 && item.wire === 2);
  if (!f || !f.payload.length) return null;
  try {
    return f.payload.toString('utf8');
  } catch {
    return null;
  }
}

/** Phase 1: Upload reference images (if any) and run the native ProcessQuery image-generation turn.
 * Once this resolves, upstream generation is committed and MUST NOT be replayed on download errors.
 */
export async function generateNativeImageAsset(
  accessToken,
  normalizedRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_IMAGE_GEN_TIMEOUT_MS,
    accountId = null,
    blobCache = null,
    clientInstanceId = null,
    clientType = null,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    onGenerationCommitted,
    diagnostics,
    now = Date.now,
  } = {},
) {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token.', 503);
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Image generation was cancelled.', 499);
  }
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = () => Math.floor(effectiveDeadlineAt - now());
  if (remainingMs() <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Image generation deadline expired before starting.', 504);
  }

  let uploadedImages = [];
  let usedCachedKeys = [];
  if (Array.isArray(normalizedRequest.images) && normalizedRequest.images.length > 0) {
    diagnostics?.startUpload?.();
    const uploadTimeoutMs = Math.max(1, Math.min(remainingMs(), 60_000));
    const resolved = await resolveNativeImageAttachments(accessToken, normalizedRequest.images, {
      accountId,
      blobCache,
      uploadImages,
      ...(signal ? { signal } : {}),
      timeoutMs: uploadTimeoutMs,
      maxUploadTimeoutMs: 60_000,
      now,
    });
    uploadedImages = resolved.attachments;
    usedCachedKeys = resolved.usedCachedKeys;
    diagnostics?.finishUpload?.();
  }

  const turnRemaining = remainingMs();
  if (turnRemaining <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Image generation deadline expired after uploading reference images.', 504);
  }

  diagnostics?.setPhase?.('open');
  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(accessToken, {
    messages: [{ role: 'user', content: normalizedRequest.effectivePrompt }],
    images: uploadedImages,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: 'image_generation',
    ...(clientInstanceId ? { clientInstanceId } : {}),
    ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
    timeoutMs: Math.max(1, Math.min(turnRemaining, 600_000)),
    signal,
    onHeaders: () => diagnostics?.recordHeaders?.(),
  });

  let latestImages = [];
  let requiresImage = false;
  let latestText = '';
  let attribution = null;
  let modelDisplayName = null;
  let hadMalformedFrame = false;
  let observedFrames = 0;
  let committed = false;
  const evictStaleCachedBlobs = (err) => {
    if (
      blobCache &&
      usedCachedKeys.length > 0 &&
      !committed &&
      observedFrames === 0 &&
      STALE_BLOB_REJECTION_CODES.has(err?.code)
    ) {
      for (const key of usedCachedKeys) {
        try { blobCache.delete(key); } catch {}
      }
    }
  };
  const markCommitted = () => {
    if (committed) return;
    committed = true;
    if (typeof onGenerationCommitted === 'function') {
      try { onGenerationCommitted(); } catch {}
    }
  };

  let turnResult;
  try {
    turnResult = await consumeNativeMediaTurn(turn, {
      signal,
      deadlineAt: effectiveDeadlineAt,
      now,
      mediaLabel: 'image',
      postCompleteGraceMs,
      postAssetIdleMs,
      diagnostics,
      onCommit: markCommitted,
      onFrame: (frameBytes) => {
        observedFrames++;
        const extracted = extractClientGeneratePayload(frameBytes);
        if (extracted.status === 'malformed') {
          hadMalformedFrame = true;
          return { malformed: true };
        }
        if (extracted.status !== 'present') return {};
        let fields;
        try {
          fields = parse(extracted.payload);
        } catch {
          hadMalformedFrame = true;
          return { malformed: true };
        }
        let modelCompleted = false;
        let sawTextField = false;
        try {
          const decoded = decodeClientGenerateResponseFields(fields);
          if (decoded.attribution) attribution = decoded.attribution;
          const text = decoded.models?.[0]?.text;
          if (typeof text === 'string') {
            latestText = text;
            sawTextField = true;
          }
          if (decoded.completed === true) modelCompleted = true;
        } catch {
          hadMalformedFrame = true;
        }
        const displayName = extractModelDisplayName(fields);
        if (displayName) modelDisplayName = displayName;
        const detailed = decodeGeneratedImagesDetailed(fields);
        if (checkMediaTools(fields, 'image_generation', markCommitted, detailed.images.length > 0 || latestImages.length > 0)) requiresImage = true;
        if (detailed.malformed) hadMalformedFrame = true;
        if (detailed.images.length > 0) {
          latestImages = detailed.images;
        }
        const cleanedText = latestText.replace(IMAGE_PLACEHOLDER_RE, '').trim();
        const assetSignature = latestImages.length > 0
          ? latestImages.map((img) => `${img.url}|${img.imageId || ''}|${img.width || 0}x${img.height || 0}`).join('\n')
          : null;
        return {
          hasAsset: latestImages.length > 0,
          assetSignature,
          ...(sawTextField ? { hasTerminalText: cleanedText.length > 0 } : {}),
          hasEvidence: requiresImage || detailed.hasGeneratedImageEvidence === true,
          modelCompleted,
          malformed: hadMalformedFrame,
        };
      },
    });
  } catch (err) {
    evictStaleCachedBlobs(err);
    if (committed || latestImages.length > 0) {
      throw ensureCommittedError(err);
    }
    throw err;
  }

  if (turnResult.exitReason === 'wire_end') {
    const terminalError = classifyNativeTurnEnd(turnResult.endEvent, { signal });
    if (terminalError) {
      evictStaleCachedBlobs(terminalError);
      if (committed || latestImages.length > 0) {
        throw ensureCommittedError(terminalError);
      }
      throw terminalError;
    }
  } else if (signal?.aborted) {
    const cancelErr = fault('REQUEST_CANCELLED', 499);
    cancelErr.publicMessage = 'Image generation request was cancelled.';
    throw committed || latestImages.length > 0 ? ensureCommittedError(cancelErr) : cancelErr;
  }

  if (!latestImages.length) {
    if (requiresImage) throw ensureCommittedError(Object.assign(fault('UNSUPPORTED_NATIVE_TOOL_REPORT', 502), { nativeToolTurn: true }));
    if (hadMalformedFrame) {
      reject(
        'NATIVE_IMAGE_RESPONSE_INVALID',
        'Upstream Gemini response contained a malformed image-generation protobuf payload.',
        502,
        committed ? { generationCommitted: true } : null,
      );
    }
    const cleanedText = sanitizeUpstreamMessage(
      latestText.replace(IMAGE_PLACEHOLDER_RE, '').trim(),
    );
    const reason = cleanedText
      ? `Gemini did not produce an image: ${cleanedText}`
      : 'Gemini completed the turn without producing a generated image.';
    reject(
      'IMAGE_GENERATION_NO_IMAGE',
      reason,
      cleanedText ? 422 : 502,
      committed ? { generationCommitted: true } : null,
    );
  }

  return {
    created: Math.floor(now() / 1000),
    model: normalizedRequest.model,
    attribution: attribution || (modelDisplayName ? `Used ${modelDisplayName} model` : null),
    modelDisplayName: modelDisplayName || null,
    assets: latestImages,
    exitReason: turnResult.exitReason,
    wireEnded: turnResult.wireEnded,
  };
}

/** Orchestrates Phase 1 (generation) and Phase 2 (same-account download with optional
 * download-only OAuth refresh retry so a committed generation is never replayed).
 */
export async function runNativeImageGeneration(
  accessToken,
  normalizedRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_IMAGE_GEN_TIMEOUT_MS,
    downloadTimeoutMs = DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_IMAGE_BYTES,
    accountId = null,
    blobCache = null,
    clientInstanceId = null,
    clientType = null,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    refreshAccessToken,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    downloadImage = downloadGeneratedImage,
    onGenerationCommitted,
    diagnostics,
    now = Date.now,
  } = {},
) {
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const generated = await generateNativeImageAsset(accessToken, normalizedRequest, {
    signal,
    deadlineAt: effectiveDeadlineAt,
    timeoutMs,
    accountId,
    blobCache,
    clientInstanceId,
    clientType,
    postCompleteGraceMs,
    postAssetIdleMs,
    uploadImages,
    openTurn,
    onGenerationCommitted,
    diagnostics,
    now,
  });

  // Phase 2 is strictly post-commit: once Phase 1 resolved, NO error may ever escape
  // without `generationCommitted: true`.
  try {
    const selected = generated.assets[0];
    const computeDownloadBudget = () => {
      const left = Math.floor(effectiveDeadlineAt - now());
      if (left <= 0) {
        reject('GENERATED_IMAGE_DOWNLOAD_TIMEOUT', 'Image generation deadline expired before download completed.', 504, {
          generationCommitted: true,
        });
      }
      return Math.max(1, Math.min(left, downloadTimeoutMs));
    };

    diagnostics?.setPhase?.('download');
    let downloaded;
    try {
      downloaded = await downloadImage(selected.url, accessToken, {
        asset: selected, quality: normalizedRequest.quality, signal,
        timeoutMs: computeDownloadBudget(),
        maxBytes,
        ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
      });
    } catch (err) {
      const isDownloadAuth =
        err?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH' ||
        (err?.code === 'NATIVE_PERMISSION_OR_AUTH' && err?.generationCommitted === true);
      if (isDownloadAuth && typeof refreshAccessToken === 'function' && !signal?.aborted) {
        diagnostics?.setPhase?.('download_auth_refresh');
        let freshToken;
        try {
          freshToken = await refreshAccessToken();
        } catch (refreshErr) {
          if (signal?.aborted || refreshErr?.code === 'NATIVE_TURN_TIMEOUT' || refreshErr?.code === 'REQUEST_CANCELLED') {
            throw ensureCommittedError(refreshErr);
          }
          reject(
            'GENERATED_IMAGE_DOWNLOAD_FAILED',
            'Image was generated, but refreshing OAuth authorization for download failed.',
            502,
            { generationCommitted: true },
          );
        }
        diagnostics?.setPhase?.('download');
        try {
          downloaded = await downloadImage(selected.url, freshToken, {
            asset: selected, quality: normalizedRequest.quality, signal,
            timeoutMs: computeDownloadBudget(),
            maxBytes,
            ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
          });
        } catch (retryErr) {
          if (retryErr?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH') {
            reject(
              'GENERATED_IMAGE_DOWNLOAD_FAILED',
              'Image was generated, but Google rejected OAuth authorization on download retry.',
              502,
              { generationCommitted: true },
            );
          }
          throw ensureCommittedError(retryErr);
        }
      } else if (isDownloadAuth) {
        reject(
          'GENERATED_IMAGE_DOWNLOAD_FAILED',
          'Image was generated, but Google rejected OAuth authorization while downloading the image.',
          502,
          { generationCommitted: true },
        );
      } else {
        throw ensureCommittedError(err);
      }
    }

    diagnostics?.recordImageDimensions?.(selected, downloaded);
    return {
      created: generated.created,
      model: generated.model,
      attribution: generated.attribution,
      modelDisplayName: generated.modelDisplayName,
      images: [
        {
          data: downloaded.data,
          mimeType: downloaded.mimeType,
          width: downloaded.width,
          height: downloaded.height,
          ...(downloaded.downloadSource ? { downloadSource: downloaded.downloadSource } : {}),
          ...(selected.imageId ? { imageId: selected.imageId } : {}),
          ...(selected.generator ? { generator: selected.generator } : {}),
        },
      ],
    };
  } catch (err) {
    throw ensureCommittedError(err);
  }
}
