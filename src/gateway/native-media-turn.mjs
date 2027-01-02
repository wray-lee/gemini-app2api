/** Shared native Robin ProcessQuery stream lifecycle & phase diagnostics
 * for direct media generation turns (Nano Banana images & Lyria music).
 *
 * Mirrors NativeDirectProvider's completion/idle discipline without coupling
 * to text-splitter/tool-call logic or Veo's async GetConversationTurn polling:
 * - Single pending iterator.next() (never polls concurrently)
 * - Short post-complete grace after model `completed=true` (field 9 == 1)
 *   once downloadable asset(s) or cleaned non-placeholder refusal text exist
 * - Conservative post-asset idle watchdog reset ONLY by meaningful asset changes
 *   (repeated/duplicate/heartbeat frames never extend idle indefinitely)
 * - Records explicit exitReason ('wire_end' | 'complete_grace' | 'asset_idle')
 *   instead of forging grpcStatus=0
 * - Emits safe numeric/enum phase diagnostics (zero prompt/image/URL/account data)
 */
import { fault } from './oauth-client-defaults.mjs';
import { inspectNativeToolReports } from '../../native-wire/robin-current.mjs';

// The public image/music alias selects the product and pool tier, not a chat model.
export function autoMediaModel(id, routingModel) {
  return Object.freeze({ id, routingModel, modeCategory: null, thinkingLevel: null, smartModelSelection: true });
}

// Stop before releasing any media or terminal text. A rejected generation may
// already have consumed quota, so never replay it on a different account.
export function checkMediaTools(fields, mode, markCommitted, hasAsset = false) {
  let reportReason = 'unexpected_tool';
  try {
    const reports = inspectNativeToolReports(fields, mode, 256, {
      hasImage: mode === 'image_generation' && hasAsset,
      hasAsset,
    });
    const hasField7 = fields.some(f => f.number === 7);
    if (!hasField7 && !reports.unexpected) {
      // Provisional data_analysis_tool progress commits this image attempt and
      // requires a validated generated image (never return analysis text as refusal).
      const requiresImage = mode === 'image_generation' && reports.events.some(e => e.toolId === 'data_analysis_tool');
      if (requiresImage) markCommitted();
      return requiresImage;
    }
    reportReason = hasField7 || reports.unexpectedToolInvocations > 0 ? 'unexpected_tool' : 'unverified_report';
  } catch (err) {
    // Malformed or over-limit tool evidence is not a valid asset.
    reportReason = err?.code === 'NATIVE_TOOL_STATUS_LIMIT' ? 'report_limit' : 'invalid_report';
  }
  markCommitted();
  throw Object.assign(fault('UNSUPPORTED_NATIVE_TOOL_REPORT', 502), {
    nativeToolTurn: true,
    nativeToolReportReason: reportReason,
  });
}

export const DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS = 2_000;
export const DEFAULT_MEDIA_POST_ASSET_IDLE_MS = 15_000;

const IDLE_TIMEOUT_SENTINEL = Symbol('MEDIA_IDLE_TIMEOUT');

const ALLOWED_PHASES = new Set([
  'init',
  'auth',
  'upload',
  'open',
  'pre_frame',
  'generating',
  'post_asset',
  'post_complete',
  'download',
  'download_auth_refresh',
]);

function validateIdleWindow(value, fallback, name) {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 600_000) {
    throw new TypeError(`Invalid ${name}`);
  }
  return value;
}

/** Safe, non-sensitive timing and phase tracker for native media generation attempts. */
export function createMediaDiagnostics({ now = Date.now } = {}) {
  const startedAt = now();
  let phase = 'init';
  let uploadStartedAt = null;
  let uploadMs = null;
  let headersMs = null;
  let firstFrameMs = null;
  let firstAssetMs = null;
  let modelCompletedMs = null;
  let frameCount = 0;
  let modelCompleted = false;
  let wireEnded = false;
  let exitReason = null;
  let generationCommitted = false;
  let imageDimensions = null;

  const elapsed = () => Math.max(0, Math.round(now() - startedAt));

  return {
    setPhase(next) {
      if (ALLOWED_PHASES.has(next)) phase = next;
    },
    startUpload() {
      phase = 'upload';
      uploadStartedAt = now();
    },
    finishUpload() {
      if (uploadStartedAt !== null) {
        uploadMs = Math.max(0, Math.round(now() - uploadStartedAt));
      }
    },
    recordHeaders() {
      if (headersMs === null) headersMs = elapsed();
      if (phase === 'open') phase = 'pre_frame';
    },
    recordFrame() {
      frameCount++;
      if (firstFrameMs === null) firstFrameMs = elapsed();
      if (phase === 'open' || phase === 'pre_frame') phase = 'generating';
    },
    recordAsset() {
      if (firstAssetMs === null) firstAssetMs = elapsed();
      if (phase !== 'post_complete' && phase !== 'download' && phase !== 'download_auth_refresh') {
        phase = 'post_asset';
      }
    },
    recordImageDimensions(asset, downloaded) {
      // Copy numbers only, never an asset, image URL, prompt, or image ID.
      const size = value => {
        const w = value?.width, h = value?.height;
        return [w, h].every(n => Number.isInteger(n) && n > 0 && n <= 65535) ? [w, h] : null;
      };
      imageDimensions = {
        reported: size(asset.imageSize), display: size(asset.displaySize),
        download: size(asset.downloadSize), request: size(asset), delivered: size(downloaded),
        distinctDownloadUrl: asset.distinctDownloadUrl === true,
      };
    },
    recordModelCompleted() {
      if (!modelCompleted) {
        modelCompleted = true;
        modelCompletedMs = elapsed();
      }
      if (phase !== 'download' && phase !== 'download_auth_refresh') {
        phase = 'post_complete';
      }
    },
    recordWireEnd() {
      wireEnded = true;
    },
    recordExitReason(reason) {
      exitReason = reason;
    },
    markCommitted() {
      generationCommitted = true;
    },
    snapshot() {
      return {
        phase,
        elapsedMs: elapsed(),
        ...(uploadMs !== null ? { uploadMs } : {}),
        ...(headersMs !== null ? { headersMs } : {}),
        ...(firstFrameMs !== null ? { firstFrameMs } : {}),
        ...(firstAssetMs !== null ? { firstAssetMs } : {}),
        ...(modelCompletedMs !== null ? { modelCompletedMs } : {}),
        frameCount,
        modelCompleted,
        wireEnded,
        ...(exitReason ? { exitReason } : {}),
        ...(imageDimensions ? { imageDimensions } : {}),
        generationCommitted,
      };
    },
  };
}

/** Build a descriptive, non-sensitive publicMessage for a deadline timeout using phase diagnostics. */
export function formatMediaTimeoutMessage(mediaLabel, diag) {
  const label = mediaLabel || 'media';
  const labelCap = label.charAt(0).toUpperCase() + label.slice(1);
  const elapsedSec = diag && Number.isFinite(diag.elapsedMs)
    ? `${(diag.elapsedMs / 1000).toFixed(1)}s`
    : null;
  const timingSuffix = elapsedSec ? ` after ${elapsedSec}` : '';
  const committedNote = diag?.generationCommitted
    ? ' Generation was committed; do not retry automatically.'
    : '';
  switch (diag?.phase) {
    case 'auth':
      return `${labelCap} generation timed out while refreshing OAuth credentials${timingSuffix}.`;
    case 'upload':
      return `${labelCap} generation timed out while uploading reference image(s)${timingSuffix}.`;
    case 'open':
      return `${labelCap} generation timed out waiting for upstream response headers${timingSuffix}.`;
    case 'pre_frame':
      return `${labelCap} generation timed out waiting for the first upstream response frame${timingSuffix}.`;
    case 'generating': {
      const framesNote = Number.isInteger(diag.frameCount) && diag.frameCount > 0
        ? ` (${diag.frameCount} frame${diag.frameCount === 1 ? '' : 's'} received)`
        : '';
      return `${labelCap} generation timed out waiting for upstream ${label} output${timingSuffix}${framesNote}.${committedNote}`;
    }
    case 'post_asset':
    case 'post_complete':
      return `${labelCap} generation timed out waiting for upstream stream completion after receiving output${timingSuffix}.${committedNote}`;
    case 'download':
    case 'download_auth_refresh':
      return `${labelCap} generation timed out while downloading the generated ${label}${timingSuffix}.${committedNote}`;
    default:
      return `${labelCap} generation timed out${timingSuffix}.${committedNote}`;
  }
}

/** Pure idle deadline selector for consumeNativeMediaTurn(). */
export function selectMediaIdleDeadline(
  {
    modelCompleted,
    modelCompletedAt,
    hasAsset,
    hasTerminalText,
    lastAssetProgressAt,
    postCompleteGraceMs,
    postAssetIdleMs,
  },
  nowMs,
) {
  if (modelCompleted && (hasAsset || hasTerminalText)) {
    if (postCompleteGraceMs === null) return { kind: null, ms: null };
    const elapsed = modelCompletedAt !== null && modelCompletedAt !== undefined
      ? Math.max(0, nowMs - modelCompletedAt)
      : 0;
    return { kind: 'complete_grace', ms: Math.max(0, postCompleteGraceMs - elapsed) };
  }
  if (hasAsset) {
    if (postAssetIdleMs === null) return { kind: null, ms: null };
    const elapsed = lastAssetProgressAt !== null && lastAssetProgressAt !== undefined
      ? Math.max(0, nowMs - lastAssetProgressAt)
      : 0;
    return { kind: 'asset_idle', ms: Math.max(0, postAssetIdleMs - elapsed) };
  }
  return { kind: null, ms: null };
}

/** Consume a direct ProcessQuery media turn with bounded post-complete grace and
 * conservative post-asset idle recovery.
 */
export async function consumeNativeMediaTurn(
  turn,
  {
    signal,
    deadlineAt,
    now = Date.now,
    mediaLabel = 'media',
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    onFrame,
    onCommit,
    diagnostics,
  } = {},
) {
  if (!turn || !turn.events || typeof turn.events[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('turn.events async iterator is required');
  }
  if (typeof onFrame !== 'function') {
    throw new TypeError('onFrame callback is required');
  }
  const graceMs = validateIdleWindow(postCompleteGraceMs, DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS, 'postCompleteGraceMs');
  const assetIdleMs = validateIdleWindow(postAssetIdleMs, DEFAULT_MEDIA_POST_ASSET_IDLE_MS, 'postAssetIdleMs');

  const iterator = turn.events[Symbol.asyncIterator]();
  let committed = false;
  let hasAsset = false;
  let hasTerminalText = false;
  let lastAssetSignature = null;
  let lastAssetProgressAt = null;
  let modelCompleted = false;
  let modelCompletedAt = null;
  let endEvent = null;
  let wireEnded = false;
  let exitReason = 'wire_end';

  const triggerCommit = () => {
    if (committed) return;
    committed = true;
    diagnostics?.markCommitted?.();
    if (typeof onCommit === 'function') {
      try { onCommit(); } catch {}
    }
  };

  const raceNext = async () => {
    const nowMs = now();
    const { kind: idleKind, ms: idleMs } = selectMediaIdleDeadline(
      {
        modelCompleted,
        modelCompletedAt,
        hasAsset,
        hasTerminalText,
        lastAssetProgressAt,
        postCompleteGraceMs: graceMs,
        postAssetIdleMs: assetIdleMs,
      },
      nowMs,
    );
    const remainingHardMs = Number.isFinite(deadlineAt) ? Math.max(0, Math.floor(deadlineAt - nowMs)) : null;

    let waitKind = null;
    let waitMs = null;
    if (idleKind !== null && idleMs !== null) {
      if (remainingHardMs === null || idleMs <= remainingHardMs) {
        waitKind = idleKind;
        waitMs = idleMs;
      } else {
        waitKind = 'hard_deadline';
        waitMs = remainingHardMs;
      }
    } else if (remainingHardMs !== null) {
      waitKind = 'hard_deadline';
      waitMs = remainingHardMs;
    }

    const nextPromise = iterator.next();
    if (waitKind === null && !signal) {
      return await nextPromise;
    }
    // Suppress unhandled rejection if a timer or abort wins before turn.cancel() settles nextPromise.
    nextPromise.catch(() => {});

    let timer = null;
    let onAbort = null;
    try {
      return await Promise.race([
        nextPromise,
        new Promise((resolve, reject) => {
          if (signal) {
            if (signal.aborted) {
              reject(fault('REQUEST_CANCELLED', 499));
              return;
            }
            onAbort = () => reject(fault('REQUEST_CANCELLED', 499));
            signal.addEventListener('abort', onAbort, { once: true });
          }
          if (waitKind !== null) {
            timer = setTimeout(() => {
              resolve({ [IDLE_TIMEOUT_SENTINEL]: waitKind });
            }, waitMs);
          }
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  };

  try {
    for (;;) {
      const item = await raceNext();
      if (item && item[IDLE_TIMEOUT_SENTINEL]) {
        const kind = item[IDLE_TIMEOUT_SENTINEL];
        if (kind === 'hard_deadline') {
          const diagSnap = diagnostics?.snapshot?.() ?? null;
          if (diagSnap && committed) diagSnap.generationCommitted = true;
          const err = fault('NATIVE_TURN_TIMEOUT', 504);
          err.publicMessage = formatMediaTimeoutMessage(mediaLabel, diagSnap);
          if (diagSnap) err.mediaDiagnostics = diagSnap;
          if (committed) err.generationCommitted = true;
          throw err;
        }
        exitReason = kind;
        wireEnded = false;
        diagnostics?.recordExitReason?.(exitReason);
        try { turn.cancel?.(); } catch {}
        break;
      }
      if (item.done) break;
      const ev = item.value;
      if (ev.type === 'headers') {
        diagnostics?.recordHeaders?.();
        continue;
      }
      if (ev.type === 'frame') {
        diagnostics?.recordFrame?.();
        const state = onFrame(ev.bytes) || {};
        if (state.hasEvidence || state.hasAsset) {
          triggerCommit();
        }
        if (state.hasAsset) {
          const sig = typeof state.assetSignature === 'string' && state.assetSignature.length
            ? state.assetSignature
            : '__asset__';
          if (!hasAsset || sig !== lastAssetSignature) {
            const becameReady = !hasAsset && !hasTerminalText;
            hasAsset = true;
            lastAssetSignature = sig;
            lastAssetProgressAt = now();
            if (modelCompleted && becameReady) {
              modelCompletedAt = lastAssetProgressAt;
            }
            diagnostics?.recordAsset?.();
          }
        }
        if (typeof state.hasTerminalText === 'boolean') {
          const wasReady = hasAsset || hasTerminalText;
          hasTerminalText = state.hasTerminalText;
          if (modelCompleted && !wasReady && hasTerminalText) {
            modelCompletedAt = now();
          }
        }
        if (state.modelCompleted && !modelCompleted) {
          modelCompleted = true;
          modelCompletedAt = now();
          diagnostics?.recordModelCompleted?.();
        }
      } else if (ev.type === 'end') {
        endEvent = ev;
        wireEnded = true;
        diagnostics?.recordWireEnd?.();
      }
    }
  } finally {
    try { turn.cancel?.(); } catch {}
  }

  if (exitReason === 'wire_end') {
    diagnostics?.recordExitReason?.('wire_end');
  }

  return {
    endEvent,
    wireEnded,
    exitReason,
    committed,
    modelCompleted,
  };
}
