/** Contract constants, validation/normalization, and shared error/block helpers
 * for native Gemini App (Veo) video generation.
 */
import { PROMPT_MAX_BYTES } from '../openai-contract.mjs';
import { fault } from './oauth-client-defaults.mjs';
import { sanitizeUpstreamMessage } from './native-evidence.mjs';
import { normalizeReferenceImages } from './native-image-generation.mjs';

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

const SAFE_VIDEO_FILENAME_RE = /^[A-Za-z0-9._-]{1,120}$/;

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function reject(code, message, status = 400, extra = {}) {
  const err = fault(code, status);
  err.publicMessage = message;
  Object.assign(err, extra);
  throw err;
}

export function ensureCommittedError(err) {
  if (err && typeof err === 'object') {
    err.generationCommitted = true;
    return err;
  }
  const wrapped = fault('VIDEO_GENERATION_FAILED', 502);
  wrapped.publicMessage = String(err || 'Video generation failed after commit.');
  wrapped.generationCommitted = true;
  return wrapped;
}

/** Monotonic block state transition: a newer frame/poll's block replaces earlier block state,
 * and any video_error in a frame/poll takes precedence over video_available in that same frame/poll
 * (so a later terminal safety/quota error can never be masked by a stale available block).
 */
export function applyVideoBlockState(currentState, detailed, format = 'mp4') {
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

export function throwVideoBlockError(videoErr, { committed = true } = {}) {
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
