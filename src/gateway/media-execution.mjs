import crypto from "node:crypto";
import { fault } from "./state.mjs";
import { errorPayload, effectiveImageGenMaxRefs, effectiveMaxImages, effectiveVideoGenMaxRefs } from "./http-utils.mjs";
import {
  normalizeImageGenerationRequest,
  resolveImageQualityRouting,
  runNativeImageGeneration,
  MAX_IMAGE_GEN_PROMPT_BYTES,
} from "./native-image-generation.mjs";
import {
  createMediaDiagnostics,
  formatMediaTimeoutMessage,
} from "./native-media-turn.mjs";
import {
  normalizeMusicGenerationRequest,
  runNativeMusicGeneration,
  MAX_MUSIC_GEN_PROMPT_BYTES,
} from "./native-music-generation.mjs";
import {
  normalizeVideoGenerationRequest,
  runNativeVideoGeneration,
  MAX_VIDEO_GEN_PROMPT_BYTES,
} from "./native-video-generation.mjs";

function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason || fault("REQUEST_CANCELLED", 499));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason || fault("REQUEST_CANCELLED", 499));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function createMediaExecutor({
  store,
  accounts,
  provider,
  pool,
  openTurn,
  uploadImages,
  downloadGeneratedImage,
  downloadGeneratedMusic,
  downloadGeneratedVideo,
  pollVideoTurn,
  videoPollIntervalMs,
  effectiveDeleteConversation,
  assertPromptByteLimit,
  slotControls,
  state,
}) {
  const { acquireTurnSlot, releaseTurnSlot } = slotControls;

  async function executeCommittedNativeMedia(
    req,
    res,
    {
      owner = "api",
      mcp = false,
      signal: outerSignal = null,
      httpPath,
      mediaLabel = "media",
      model,
      routingModel,
      excludeConfirmedFree = false,
      requireConfirmedHighResImageTier = false,
      preferTierOrder = undefined,
      imageCount = 0,
      runAccount,
    },
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (state.getActive() >= settings.maxConcurrent) throw fault("GATEWAY_BUSY", 429);

    acquireTurnSlot();
    state.incTotalRequests();
    let resolveInFlight;
    const inFlightPromise = new Promise((r) => {
      resolveInFlight = r;
    });
    state.inFlightTasks.add(inFlightPromise);
    const controller = new AbortController();
    state.controllers.add(controller);
    const deadlineAt = Date.now() + settings.timeoutMs;
    const timer = setTimeout(
      () => controller.abort(fault("NATIVE_TURN_TIMEOUT", 504)),
      settings.timeoutMs,
    );
    const onOuterAbort = () => controller.abort(outerSignal.reason || fault("REQUEST_CANCELLED", 499));
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault("CLIENT_DISCONNECTED", 499));
    };
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    if (req.aborted || res.destroyed) disconnect();

    const id = "req_" + crypto.randomUUID().replace(/-/g, "");
    const at = Date.now();
    let accountId = null;
    let status = 200;
    let errorCode = null;
    let providerAttempts = 0;
    let generationCommitted = false;
    let lastDiagnostics = null;
    const onGenerationCommitted = () => {
      generationCommitted = true;
    };
    if (!mcp && !res.headersSent) {
      res.setHeader("X-Request-ID", id);
    }

    try {
      const output = await pool.run(
        {
          owner,
          signal: controller.signal,
          model: routingModel,
          deadlineAt,
          ...(excludeConfirmedFree ? { excludeConfirmedFree: true } : {}),
          ...(requireConfirmedHighResImageTier ? { requireConfirmedHighResImageTier: true } : {}),
          ...(preferTierOrder !== undefined ? { preferTierOrder } : {}),
        },
        async (acc, { skipImageUpscale = false }) => {
          accountId = acc;
          providerAttempts++;
          let attemptCommitted = false;
          const onAttemptCommitted = () => {
            attemptCommitted = true;
            onGenerationCommitted();
          };
          const attemptDiagnostics = createMediaDiagnostics();
          lastDiagnostics = attemptDiagnostics;
          attemptDiagnostics.setPhase("auth");
          try {
            const accessToken = await awaitWithAbort(
              accounts.getValidAccessToken(acc),
              controller.signal,
            );
            return await runAccount({
              acc,
              skipImageUpscale,
              accessToken,
              signal: controller.signal,
              deadlineAt,
              onGenerationCommitted: onAttemptCommitted,
              diagnostics: attemptDiagnostics,
            });
          } catch (attemptErr) {
            if (attemptErr?.code === "NATIVE_QUOTA_EXHAUSTED" && attemptErr?.generationCommitted === false) {
              generationCommitted = false;
              attemptCommitted = false;
            } else if ((attemptCommitted || generationCommitted) && attemptErr && typeof attemptErr === "object") {
              generationCommitted = true;
              attemptErr.generationCommitted = true;
            }
            if (attemptErr && typeof attemptErr === "object" && !attemptErr.mediaDiagnostics) {
              attemptErr.mediaDiagnostics = attemptDiagnostics.snapshot();
            }
            throw attemptErr;
          }
        },
      );
      // If the runner already produced a complete result (e.g. optional cover timed out
      // right as the overall deadline elapsed), deliver it unless the client disconnected,
      // the server is shutting down, or an outer caller explicitly cancelled.
      if (controller.signal.aborted) {
        const reasonCode = controller.signal.reason?.code;
        if (
          reasonCode === "CLIENT_DISCONNECTED" ||
          reasonCode === "SERVER_SHUTDOWN" ||
          outerSignal?.aborted
        ) {
          const cancelErr = fault(reasonCode || "REQUEST_CANCELLED", reasonCode === "SERVER_SHUTDOWN" ? 503 : 499);
          if (generationCommitted) cancelErr.generationCommitted = true;
          throw cancelErr;
        }
      }
      return output.result;
    } catch (error) {
      if (error?.generationCommitted === true) {
        generationCommitted = true;
      }
      const diagSnapshot = error?.mediaDiagnostics || lastDiagnostics?.snapshot?.() || null;
      if (diagSnapshot && generationCommitted) {
        diagSnapshot.generationCommitted = true;
      }
      if (controller.signal.reason?.code === "NATIVE_TURN_TIMEOUT") {
        const genericCancelOrTimeout =
          !error?.code ||
          error.code === "REQUEST_CANCELLED" ||
          error.code === "NATIVE_IMAGE_UPLOAD_CANCELLED" ||
          error.code === "NATIVE_TRANSPORT_TIMEOUT" ||
          error.code === "NATIVE_TURN_TIMEOUT";
        if (genericCancelOrTimeout) {
          const timeoutErr = fault("NATIVE_TURN_TIMEOUT", 504);
          timeoutErr.publicMessage = error?.publicMessage || formatMediaTimeoutMessage(mediaLabel, diagSnapshot);
          if (diagSnapshot) timeoutErr.mediaDiagnostics = diagSnapshot;
          error = timeoutErr;
        }
      } else if (controller.signal.reason?.code === "SERVER_SHUTDOWN") {
        error = fault("SERVER_SHUTDOWN", 503);
      }
      if (generationCommitted && error && typeof error === "object") {
        error.generationCommitted = true;
      }
      status =
        Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
          ? error.status
          : 502;
      errorCode = errorPayload(error).error.code;
      state.incTotalErrors();
      throw error;
    } finally {
      releaseTurnSlot();
      state.controllers.delete(controller);
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
      req.off("aborted", disconnect);
      res.off("close", disconnect);
      const finalDiag = lastDiagnostics?.snapshot?.() || null;
      if (finalDiag && generationCommitted) finalDiag.generationCommitted = true;
      state.requests.unshift({
        id,
        at,
        path: mcp ? "/mcp" : httpPath,
        model,
        accountId,
        status,
        durationMs: Math.max(0, Date.now() - at),
        errorCode,
        ...(controller.signal.aborted
          ? {
              cancellationSource:
                controller.signal.reason?.code === "NATIVE_TURN_TIMEOUT"
                  ? "request_deadline"
                  : controller.signal.reason?.code === "SERVER_SHUTDOWN"
                    ? "server_shutdown"
                    : "client_disconnect",
            }
          : {}),
        providerAttempts,
        imageCount,
        ...(finalDiag ? { mediaDiagnostics: finalDiag } : {}),
      });
      state.requests.length = Math.min(200, state.requests.length);
      state.inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }

  async function executeImageGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null } = {},
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
      : MAX_IMAGE_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeImageGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveImageGenMaxRefs(settings),
    });
    const qualityRouting = resolveImageQualityRouting(normalized.quality);
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/images/generations",
      mediaLabel: "image",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      requireConfirmedHighResImageTier: qualityRouting.requireConfirmedHighResImageTier,
      preferTierOrder: qualityRouting.preferTierOrder,
      imageCount: normalized.images.length,
      runAccount: ({ acc, skipImageUpscale, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeImageGeneration(accessToken, skipImageUpscale ? { ...normalized, quality: 'standard' } : normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          accountId: acc,
          blobCache: provider.blobCache ?? null,
          clientInstanceId: accounts.getClientInstanceId?.(acc) ?? null,
          clientType: typeof accounts.clientTypeFor === "function" ? accounts.clientTypeFor(acc) : null,
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn,
          downloadImage: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }

  async function executeMusicGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null, maxBytes } = {},
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
      : MAX_MUSIC_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeMusicGenerationRequest(body, { maxPromptBytes });
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/music/generations",
      mediaLabel: "music",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      preferTierOrder: "lowest_first",
      imageCount: 0,
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) =>
        runNativeMusicGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          clientInstanceId: accounts.getClientInstanceId?.(acc) ?? null,
          clientType: typeof accounts.clientTypeFor === "function" ? accounts.clientTypeFor(acc) : null,
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          openTurn,
          downloadMusic: downloadGeneratedMusic,
          downloadCover: downloadGeneratedImage,
          onGenerationCommitted,
          diagnostics,
        }),
    });
  }

  async function executeVideoGeneration(
    req,
    res,
    body,
    { owner = "api", mcp = false, signal: outerSignal = null, normalized: preNormalized = null, maxBytes } = {},
  ) {
    if (state.isClosing()) throw fault("SERVER_SHUTDOWN", 503);
    const settings = store.settings();
    if (!preNormalized && body) assertPromptByteLimit(body);
    const maxPromptBytes = settings.maxPromptBytes > 0
      ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
      : MAX_VIDEO_GEN_PROMPT_BYTES;
    const normalized = preNormalized ?? normalizeVideoGenerationRequest(body, {
      maxPromptBytes,
      maxReferenceImages: effectiveVideoGenMaxRefs(settings),
      maxTotalAttachments: effectiveMaxImages(settings),
    });
    return await executeCommittedNativeMedia(req, res, {
      owner,
      mcp,
      signal: outerSignal,
      httpPath: "/v1/videos/generations",
      mediaLabel: "video",
      model: normalized.model,
      routingModel: normalized.modelSpec.routingModel,
      excludeConfirmedFree: true,
      preferTierOrder: "lowest_first",
      imageCount: normalized.images.length + (normalized.videos?.length ?? 0),
      runAccount: ({ acc, accessToken, signal, deadlineAt, onGenerationCommitted, diagnostics }) => {
        diagnostics?.setPhase?.("generating");
        return runNativeVideoGeneration(accessToken, normalized, {
          signal,
          deadlineAt,
          timeoutMs: Math.max(1000, deadlineAt - Date.now()),
          ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          clientInstanceId: accounts.getClientInstanceId?.(acc) ?? null,
          clientType: typeof accounts.clientTypeFor === "function" ? accounts.clientTypeFor(acc) : null,
          refreshAccessToken: () =>
            awaitWithAbort(accounts.getValidAccessToken(acc, { forceRefresh: true }), signal),
          ...(uploadImages ? { uploadImages } : {}),
          openTurn,
          pollTurn: pollVideoTurn,
          downloadVideo: downloadGeneratedVideo,
          downloadThumbnail: downloadGeneratedImage,
          deleteConversation: effectiveDeleteConversation,
          onGenerationCommitted,
        });
      },
    });
  }

  return { executeImageGeneration, executeMusicGeneration, executeVideoGeneration };
}
