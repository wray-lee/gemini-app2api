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
import { fault } from './oauth-client-defaults.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.mjs';
import { uploadNativeImages as defaultUploadNativeImages } from './image-upload.mjs';
import { deleteNativeConversation as defaultDeleteNativeConversation } from './native-conversation-cleanup.mjs';
import { downloadGeneratedImage } from './native-image-generation.mjs';
import {
  DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  DEFAULT_VIDEO_POLL_INTERVAL_MS,
  MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS,
  applyVideoBlockState,
  ensureCommittedError,
  reject,
  throwVideoBlockError,
} from './native-video-contract.mjs';
import {
  downloadGeneratedGif,
  downloadGeneratedVideo,
  validateGeneratedGifUrl,
  validateGeneratedVideoUrl,
} from './native-video-download.mjs';
import { pollNativeVideoTurn } from './native-video-poll.mjs';
import { startNativeVideoGeneration } from './native-video-start.mjs';

export {
  MAX_VIDEO_GEN_PROMPT_BYTES,
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  MAX_VIDEO_GEN_REFERENCE_VIDEOS,
  MAX_GENERATED_VIDEO_BYTES,
  MAX_HTTP_JSON_VIDEO_BYTES,
  MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
  MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES,
  MAX_VIDEO_POLL_RESPONSE_BYTES,
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  DEFAULT_VIDEO_POLL_INTERVAL_MS,
  DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
  MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS,
  VIDEO_GEN_ASPECT_RATIOS,
  VIDEO_GEN_FORMATS,
  VIDEO_GEN_MODEL_SPECS,
  SUPPORTED_VIDEO_GEN_MODELS,
  resolveVideoGenModelSpec,
  normalizeVideoAspectRatio,
  normalizeVideoFormat,
  normalizeReferenceVideos,
  sanitizeVideoFilename,
  normalizeVideoGenerationRequest,
} from './native-video-contract.mjs';

export {
  validateGeneratedVideoUrl,
  validateGeneratedGifUrl,
  downloadGeneratedGif,
  downloadGeneratedVideo,
} from './native-video-download.mjs';

export { pollNativeVideoTurn } from './native-video-poll.mjs';

export { startNativeVideoGeneration } from './native-video-start.mjs';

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
    clientInstanceId = null,
    clientType = null,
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
  const effectiveClientInstanceId =
    typeof clientInstanceId === 'string' && clientInstanceId.trim()
      ? clientInstanceId.trim()
      : crypto.randomUUID();
  const effectiveClientType =
    Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? clientType : null;
  let activeToken = accessToken;
  let createdConversationId = null;

  let started;
  try {
    started = await startNativeVideoGeneration(activeToken, normalizedRequest, {
      signal,
      deadlineAt: effectiveDeadlineAt,
      timeoutMs,
      clientInstanceId: effectiveClientInstanceId,
      ...(effectiveClientType !== null ? { clientType: effectiveClientType } : {}),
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
      const pollClientInstanceId = effectiveClientInstanceId;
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
              clientInstanceId: pollClientInstanceId,
            },
            {
              signal,
              timeoutMs: Math.min(30_000, rem),
              ...(effectiveClientType !== null ? { clientType: effectiveClientType } : {}),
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
        ...(effectiveClientType !== null ? { clientType: effectiveClientType } : {}),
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
            ...(effectiveClientType !== null ? { clientType: effectiveClientType } : {}),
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
