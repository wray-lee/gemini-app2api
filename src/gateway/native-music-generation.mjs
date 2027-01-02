/** Single-source native Gemini App (Lyria 3.5 / KALLO) music generation runner.
 * Used by Gateway POST /v1/music/generations (+ /mcp), standalone mcp-gemini-app,
 * and gemini-app-cli. Uses temporaryChat: true (no visible chat history),
 * strict origin allowlist (contribution.usercontent.google.com/download +
 * lh3.googleusercontent.com/gg-dl/ for cover art), redirect: 'error' (never leaks
 * OAuth Bearer token), separated generation vs download retry boundaries
 * (`generationCommitted`), and bounded media-container magic-byte validation.
 */
import { parse } from '../../native-wire/protobuf.mjs';
import {
  decodeClientGenerateResponseFields,
} from '../../native-wire/robin-current.mjs';
import { decodeGeneratedMusicDetailed } from '../../native-wire/robin-assets.mjs';
import { PROMPT_MAX_BYTES } from '../openai-contract.mjs';
import { fault } from './oauth-client-defaults.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.mjs';
import { sanitizeUpstreamMessage } from './native-evidence.mjs';
import {
  downloadContributionMedia,
  validateContributionDownloadUrl,
} from './contribution-media-download.mjs';
import {
  classifyNativeTurnEnd,
  downloadGeneratedImage,
  extractClientGeneratePayload,
  extractModelDisplayName,
} from './native-image-generation.mjs';
import {
  autoMediaModel, checkMediaTools,
  consumeNativeMediaTurn,
  DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
} from './native-media-turn.mjs';

export const MAX_MUSIC_GEN_PROMPT_BYTES = 32 * 1024;
export const MAX_GENERATED_MUSIC_AUDIO_BYTES = 30 * 1024 * 1024;
export const MAX_GENERATED_MUSIC_VIDEO_BYTES = 50 * 1024 * 1024;
// Sized so Base64 expansion (~4/3) + JSON-RPC envelope + optional cover stay under the
// 8 MiB `bin/gemini-gateway mcp` stdio bridge response limit.
export const MAX_HTTP_MCP_INLINE_MUSIC_BYTES = 5 * 1024 * 1024;
export const MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export const DEFAULT_MUSIC_GEN_TIMEOUT_MS = 180_000;
export const DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS = 60_000;
export const MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS = 15_000;

export const MUSIC_GEN_FORMATS = Object.freeze(['mp3', 'mp4']);
export const MUSIC_GEN_FORMAT_TO_MIME = Object.freeze({
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
});

export const MUSIC_GEN_MODEL_SPECS = Object.freeze({
  lyria: autoMediaModel('lyria', 'gemini-helium'),
  'lyria-3.5': autoMediaModel('lyria-3.5', 'gemini-helium'),
  'gemini-auto': autoMediaModel('gemini-auto', 'gemini-auto'),
});

export const SUPPORTED_MUSIC_GEN_MODELS = Object.freeze(Object.keys(MUSIC_GEN_MODEL_SPECS));

const MUSIC_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:generated_music_content|music_generation_content)\/[^\s]+/gi;
const SAFE_MUSIC_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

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

export function resolveMusicGenModelSpec(rawModel = 'lyria', { allowAutoModel = false } = {}) {
  const supported = allowAutoModel
    ? SUPPORTED_MUSIC_GEN_MODELS
    : SUPPORTED_MUSIC_GEN_MODELS.filter((id) => id !== 'gemini-auto');
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    reject('UNSUPPORTED_MODEL', `Unsupported music generation model. Supported: ${supported.join(', ')}`);
  }
  const key = rawModel.trim().toLowerCase();
  if (!Object.hasOwn(MUSIC_GEN_MODEL_SPECS, key) || (!allowAutoModel && key === 'gemini-auto')) {
    reject('UNSUPPORTED_MODEL', `Unsupported music generation model "${rawModel.trim()}". Supported: ${supported.join(', ')}`);
  }
  return MUSIC_GEN_MODEL_SPECS[key];
}

export function normalizeMusicGenFormat(rawFormat = 'mp3') {
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') return 'mp3';
  if (typeof rawFormat !== 'string') {
    reject('UNSUPPORTED_MUSIC_FORMAT', `\`format\` must be one of: ${MUSIC_GEN_FORMATS.join(', ')}.`);
  }
  const normalized = rawFormat.trim().toLowerCase();
  if (!MUSIC_GEN_FORMATS.includes(normalized)) {
    reject('UNSUPPORTED_MUSIC_FORMAT', `Unsupported \`format\` "${rawFormat.trim()}". Supported: ${MUSIC_GEN_FORMATS.join(', ')}.`);
  }
  return normalized;
}

export function sanitizeMusicFilename(rawName, format = 'mp3') {
  const ext = format === 'mp4' ? 'mp4' : 'mp3';
  if (typeof rawName !== 'string' || !rawName.trim()) return `gemini-music.${ext}`;
  const base = rawName.trim().replace(/^.*[\\/]/, '');
  if (!SAFE_MUSIC_FILENAME_RE.test(base) || base.includes('..')) {
    return `gemini-music.${ext}`;
  }
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

export function normalizeMusicGenerationRequest(
  body,
  {
    maxPromptBytes = MAX_MUSIC_GEN_PROMPT_BYTES,
    defaultModel = 'lyria',
    allowAutoModel = false,
  } = {},
) {
  if (!isPlainObject(body)) {
    reject('INVALID_REQUEST', 'Request body must be a JSON object.');
  }
  const allowedKeys = new Set(['prompt', 'model', 'format', 'include_cover']);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      reject('UNSUPPORTED_PARAMETER', `Unsupported parameter "${key}" for music generation.`);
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
      `Music generation prompt (${promptBytes} bytes) exceeds maximum (${effectiveMaxPromptBytes} bytes).`,
      413,
    );
  }

  const rawModel = body.model === undefined || body.model === null ? defaultModel : body.model;
  const modelSpec = resolveMusicGenModelSpec(rawModel, { allowAutoModel });
  const format = normalizeMusicGenFormat(body.format);
  let includeCover = false;
  if (body.include_cover !== undefined && body.include_cover !== null) {
    if (typeof body.include_cover !== 'boolean') {
      reject('INVALID_REQUEST', '`include_cover` must be a boolean.');
    }
    includeCover = body.include_cover;
  }

  return {
    prompt,
    model: modelSpec.id,
    modelSpec,
    format,
    mimeType: MUSIC_GEN_FORMAT_TO_MIME[format],
    includeCover,
  };
}

function ensureCommittedError(err) {
  if (err && typeof err === 'object') {
    err.generationCommitted = true;
    return err;
  }
  const wrapped = fault('GENERATED_MUSIC_DOWNLOAD_FAILED', 502);
  wrapped.publicMessage = 'Music was generated, but post-generation processing failed.';
  wrapped.generationCommitted = true;
  return wrapped;
}

export function validateGeneratedMusicUrl(rawUrl) {
  return validateContributionDownloadUrl(rawUrl, {
    errorCode: 'UNSAFE_GENERATED_MUSIC_URL',
    mediaLabel: 'music',
  });
}

export async function downloadGeneratedMusic(
  rawUrl,
  accessToken,
  {
    format = 'mp3',
    signal,
    timeoutMs = DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS,
    maxBytes,
    fetchImpl = fetch,
  } = {},
) {
  const normalizedFormat = normalizeMusicGenFormat(format);
  const expectedMimeType = MUSIC_GEN_FORMAT_TO_MIME[normalizedFormat];
  const effectiveMaxBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0
    ? maxBytes
    : normalizedFormat === 'mp4'
      ? MAX_GENERATED_MUSIC_VIDEO_BYTES
      : MAX_GENERATED_MUSIC_AUDIO_BYTES;

  const { data, mimeType } = await downloadContributionMedia(rawUrl, accessToken, {
    expectedMimeType,
    maxBytes: effectiveMaxBytes,
    timeoutMs,
    signal,
    fetchImpl,
    mediaLabel: 'music',
    itemLabel: `${normalizedFormat} music track`,
    codes: {
      unsafeUrl: 'UNSAFE_GENERATED_MUSIC_URL',
      auth: 'GENERATED_MUSIC_DOWNLOAD_AUTH',
      failed: 'GENERATED_MUSIC_DOWNLOAD_FAILED',
      badMime: 'UNSUPPORTED_MUSIC_FORMAT',
      tooLarge: 'GENERATED_MUSIC_TOO_LARGE',
      invalidBytes: 'GENERATED_MUSIC_INVALID_BYTES',
      timeout: 'GENERATED_MUSIC_DOWNLOAD_TIMEOUT',
    },
  });
  return {
    data,
    format: normalizedFormat,
    mimeType,
  };
}

/** Phase 1: Run the native ProcessQuery Lyria music-generation turn.
 * Once track evidence appears, upstream generation is committed and MUST NOT be replayed.
 */
export async function generateNativeMusicAsset(
  accessToken,
  normalizedRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_MUSIC_GEN_TIMEOUT_MS,
    clientInstanceId = null,
    clientType = null,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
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
    reject('REQUEST_CANCELLED', 'Music generation was cancelled.', 499);
  }
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = () => Math.floor(effectiveDeadlineAt - now());
  if (remainingMs() <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Music generation deadline expired before starting.', 504);
  }

  diagnostics?.setPhase?.('open');
  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(accessToken, {
    messages: [{ role: 'user', content: normalizedRequest.prompt }],
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: 'music_generation',
    ...(clientInstanceId ? { clientInstanceId } : {}),
    ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
    timeoutMs: Math.max(1, Math.min(remainingMs(), 600_000)),
    signal,
    onHeaders: () => diagnostics?.recordHeaders?.(),
  });

  let latestTracks = [];
  let latestText = '';
  let attribution = null;
  let modelDisplayName = null;
  let hadMalformedFrame = false;
  let committed = false;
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
      mediaLabel: 'music',
      postCompleteGraceMs,
      postAssetIdleMs,
      diagnostics,
      onCommit: markCommitted,
      onFrame: (frameBytes) => {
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
        const detailed = decodeGeneratedMusicDetailed(fields);
        checkMediaTools(fields, 'music_generation', markCommitted, detailed.tracks.length > 0 || latestTracks.length > 0);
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
        if (detailed.malformed) hadMalformedFrame = true;
        if (detailed.tracks.length > 0) {
          latestTracks = detailed.tracks;
        }
        const requestedFormat = normalizedRequest.format;
        const hasRequestedTrack = latestTracks.some((t) =>
          requestedFormat === 'mp4' ? Boolean(t.videoUrl) : Boolean(t.audioUrl),
        );
        const cleanedText = latestText.replace(MUSIC_PLACEHOLDER_RE, '').trim();
        const assetSignature = hasRequestedTrack
          ? latestTracks.map((t) => `${t.audioUrl || ''}|${t.videoUrl || ''}|${t.coverUrl || ''}`).join('\n')
          : null;
        return {
          hasAsset: hasRequestedTrack,
          assetSignature,
          ...(sawTextField ? { hasTerminalText: cleanedText.length > 0 } : {}),
          hasEvidence: detailed.hasGeneratedTrackEvidence === true || detailed.tracks.length > 0,
          modelCompleted,
          malformed: hadMalformedFrame,
        };
      },
    });
  } catch (err) {
    if (committed) {
      throw ensureCommittedError(err);
    }
    throw err;
  }

  if (turnResult.exitReason === 'wire_end') {
    const terminalError = classifyNativeTurnEnd(turnResult.endEvent, { signal, mediaLabel: 'music' });
    if (terminalError) {
      if (committed) {
        terminalError.generationCommitted = true;
      }
      throw terminalError;
    }
  } else if (signal?.aborted) {
    const cancelErr = fault('REQUEST_CANCELLED', 499);
    cancelErr.publicMessage = 'Music generation request was cancelled.';
    throw committed ? ensureCommittedError(cancelErr) : cancelErr;
  }

  if (!latestTracks.length) {
    if (hadMalformedFrame) {
      reject(
        'NATIVE_MUSIC_RESPONSE_INVALID',
        'Upstream Gemini response contained a malformed music-generation protobuf payload.',
        502,
        committed ? { generationCommitted: true } : null,
      );
    }
    const cleanedText = sanitizeUpstreamMessage(
      latestText.replace(MUSIC_PLACEHOLDER_RE, '').trim(),
    );
    const reason = cleanedText
      ? `Gemini did not produce music: ${cleanedText}`
      : 'Gemini completed the turn without producing a generated music track.';
    reject(
      'MUSIC_GENERATION_NO_TRACK',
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
    tracks: latestTracks,
    exitReason: turnResult.exitReason,
    wireEnded: turnResult.wireEnded,
  };
}

/** Orchestrates Phase 1 (generation) and Phase 2 (same-account download with optional
 * download-only OAuth refresh retry so a committed generation is never replayed).
 */
export async function runNativeMusicGeneration(
  accessToken,
  normalizedRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_MUSIC_GEN_TIMEOUT_MS,
    downloadTimeoutMs = DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS,
    coverTimeoutMs = MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    maxBytes,
    clientInstanceId = null,
    clientType = null,
    refreshAccessToken,
    openTurn = defaultOpenDirectTurn,
    downloadMusic = downloadGeneratedMusic,
    downloadCover = downloadGeneratedImage,
    onGenerationCommitted,
    diagnostics,
    now = Date.now,
  } = {},
) {
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const generated = await generateNativeMusicAsset(accessToken, normalizedRequest, {
    signal,
    deadlineAt: effectiveDeadlineAt,
    timeoutMs,
    clientInstanceId,
    clientType,
    postCompleteGraceMs,
    postAssetIdleMs,
    openTurn,
    onGenerationCommitted,
    diagnostics,
    now,
  });

  // Phase 2 is strictly post-commit: once Phase 1 resolved, NO error may ever escape
  // without `generationCommitted: true`.
  try {
    const format = normalizedRequest.format;
    const selected = generated.tracks.find((track) => (format === 'mp4' ? Boolean(track.videoUrl) : Boolean(track.audioUrl)));
    if (!selected) {
      reject(
        'MUSIC_FORMAT_UNAVAILABLE',
        `Gemini generated a track, but did not return a downloadable ${format} stream.`,
        502,
        { generationCommitted: true },
      );
    }
    const mediaUrl = format === 'mp4' ? selected.videoUrl : selected.audioUrl;
    const rawFilename = format === 'mp4' ? selected.videoFilename : selected.audioFilename;

    const computeDownloadBudget = () => {
      const left = Math.floor(effectiveDeadlineAt - now());
      if (left <= 0) {
        reject('GENERATED_MUSIC_DOWNLOAD_TIMEOUT', 'Music generation deadline expired before download completed.', 504, {
          generationCommitted: true,
        });
      }
      return Math.max(1, Math.min(left, downloadTimeoutMs));
    };

    let activeToken = accessToken;
    let refreshedOnce = false;
    const refreshDownloadTokenOnce = async () => {
      if (refreshedOnce || typeof refreshAccessToken !== 'function' || signal?.aborted) {
        return null;
      }
      refreshedOnce = true;
      diagnostics?.setPhase?.('download_auth_refresh');
      try {
        const fresh = await refreshAccessToken();
        if (typeof fresh === 'string' && fresh && !/\s/.test(fresh)) {
          activeToken = fresh;
          return fresh;
        }
        return null;
      } catch (refreshErr) {
        if (signal?.aborted || refreshErr?.code === 'NATIVE_TURN_TIMEOUT' || refreshErr?.code === 'REQUEST_CANCELLED') {
          throw ensureCommittedError(refreshErr);
        }
        return null;
      }
    };

    diagnostics?.setPhase?.('download');
    let downloaded;
    try {
      downloaded = await downloadMusic(mediaUrl, activeToken, {
        format,
        signal,
        timeoutMs: computeDownloadBudget(),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
      });
    } catch (err) {
      const isDownloadAuth =
        err?.code === 'GENERATED_MUSIC_DOWNLOAD_AUTH' ||
        (err?.code === 'NATIVE_PERMISSION_OR_AUTH' && err?.generationCommitted === true);
      if (isDownloadAuth) {
        const freshToken = await refreshDownloadTokenOnce();
        if (!freshToken) {
          reject(
            'GENERATED_MUSIC_DOWNLOAD_FAILED',
            'Music was generated, but OAuth authorization for download failed.',
            502,
            { generationCommitted: true },
          );
        }
        diagnostics?.setPhase?.('download');
        try {
          downloaded = await downloadMusic(mediaUrl, freshToken, {
            format,
            signal,
            timeoutMs: computeDownloadBudget(),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
          });
        } catch (retryErr) {
          if (retryErr?.code === 'GENERATED_MUSIC_DOWNLOAD_AUTH') {
            reject(
              'GENERATED_MUSIC_DOWNLOAD_FAILED',
              'Music was generated, but Google rejected OAuth authorization on download retry.',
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

    // Optional cover art uses a strictly bounded supplemental budget so slow cover downloads
    // never consume the full deadline or discard an already-downloaded music track.
    let cover = null;
    const coverRemaining = Math.floor(effectiveDeadlineAt - now());
    if (normalizedRequest.includeCover && selected.coverUrl && !signal?.aborted && coverRemaining > 500) {
      const supplementalBudget = Math.max(500, Math.min(coverTimeoutMs, Math.floor(coverRemaining / 2)));
      const attemptCover = async (token) => {
        const coverAbort = new AbortController();
        const coverTimer = setTimeout(() => coverAbort.abort(), supplementalBudget);
        const onParentAbort = () => coverAbort.abort();
        if (signal) {
          if (signal.aborted) coverAbort.abort();
          else signal.addEventListener('abort', onParentAbort, { once: true });
        }
        try {
          return await downloadCover(selected.coverUrl, token, {
            signal: coverAbort.signal,
            timeoutMs: supplementalBudget,
            ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
          });
        } finally {
          clearTimeout(coverTimer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      };
      try {
        cover = await attemptCover(activeToken);
      } catch (coverErr) {
        const isCoverAuth =
          coverErr?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH' ||
          (coverErr?.code === 'NATIVE_PERMISSION_OR_AUTH' && coverErr?.generationCommitted === true);
        if (isCoverAuth && !signal?.aborted) {
          const freshToken = await refreshDownloadTokenOnce();
          if (freshToken && !signal?.aborted) {
            try {
              cover = await attemptCover(freshToken);
            } catch {
              cover = null;
            }
          }
        }
        // Best-effort cover download: never discard a committed music track if cover art fails.
      }
    }

    return {
      created: generated.created,
      model: generated.model,
      attribution: generated.attribution,
      modelDisplayName: generated.modelDisplayName,
      tracks: [
        {
          data: downloaded.data,
          format: downloaded.format,
          mimeType: downloaded.mimeType,
          filename: sanitizeMusicFilename(rawFilename, downloaded.format),
          ...(Number.isSafeInteger(selected.durationMs) && selected.durationMs > 0
            ? { durationMs: selected.durationMs }
            : {}),
          ...(cover
            ? {
                cover: {
                  data: cover.data,
                  mimeType: cover.mimeType,
                  width: cover.width,
                  height: cover.height,
                },
              }
            : {}),
        },
      ],
    };
  } catch (err) {
    throw ensureCommittedError(err);
  }
}
