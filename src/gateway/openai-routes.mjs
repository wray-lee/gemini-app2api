import * as protocol from "../native-provider.mjs";
import { buildContinuationPlan } from "./continuation-cache.mjs";
import { fault } from "./state.mjs";
import { resolveSessionIdentity } from "./request-identity.mjs";
import {
  errorPayload,
  errorResponseHeaders,
  json,
  readJson,
  effectiveImageGenMaxRefs,
  effectiveMaxImages,
  effectiveVideoGenMaxRefs,
} from "./http-utils.mjs";
import {
  normalizeImageGenerationRequest,
  resolveImageQualityRouting,
  MAX_IMAGE_GEN_PROMPT_BYTES,
} from "./native-image-generation.mjs";
import {
  normalizeMusicGenerationRequest,
  MAX_MUSIC_GEN_PROMPT_BYTES,
} from "./native-music-generation.mjs";
import {
  normalizeVideoGenerationRequest,
  MAX_VIDEO_GEN_PROMPT_BYTES,
  MAX_HTTP_JSON_VIDEO_BYTES,
} from "./native-video-generation.mjs";

export function createOpenAiRouteHandler({
  store,
  security,
  pool,
  admission,
  resumption,
  continuationCache,
  conversationAutoCleanup,
  getAccountAccessToken,
  allowAutomaticRecovery = false,
  getAllowAutomaticRecovery = null,
  assertPromptByteLimit,
  normalizeGatewayBody,
  execute,
  executeImageGeneration,
  executeMusicGeneration,
  executeVideoGeneration,
  state,
}) {
  return async function handleOpenAiRoute(req, res, { p, url, bodyBudget }) {
    const owner = security.apiOwner(req);
    if (url.search) throw fault("UNSUPPORTED_QUERY_PARAMETER");
    if (p === "/v1/models" && req.method === "GET") {
      return json(res, {
        object: "list",
        data: protocol.NATIVE_MODELS.map((id) => {
          const spec = protocol.MODEL_SPECS[id];
          return {
            id,
            object: "model",
            created: 0,
            owned_by: "google",
            // Advisory gateway budget, not a measured upstream token limit.
            ...(spec?.advertiseContextWindow
              ? { context_window: spec.contextWindow }
              : {}),
          };
        }),
      });
    }
    if (
      req.method === "POST" &&
      ["/v1/chat/completions", "/v1/responses"].includes(p)
    ) {
      void conversationAutoCleanup.triggerSweep({ getAccessToken: getAccountAccessToken });
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);
      const route = p.endsWith('responses') ? 'responses' : 'chat';
      const autoRecoveryActive = typeof getAllowAutomaticRecovery === "function" ? getAllowAutomaticRecovery() === true : Boolean(allowAutomaticRecovery);
      const bodyScope = autoRecoveryActive ? resumption.scopeBody(body) : null;
      // Check resumption followers before rejecting busy slots, and reject new
      // overloaded requests before expensive schema/image normalization.
      const explicitIdentity = resolveSessionIdentity(req.headers, null);
      const runResumableLeader = (input, output, opts) => {
        const releaseLeaderBody = bodyBudget.transfer();
        return (async () => {
          try { await execute(input, output, body, opts); }
          catch (error) {
            if (output.headersSent) { output.incomplete = true; output.end(); }
            else {
              output.discard();
              const errStatus = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
              json(output, errorPayload(error), errStatus, errorResponseHeaders(error, errStatus));
            }
          }
          finally { releaseLeaderBody(); }
        })();
      };
      if (body?.native_youtube === true && settings.nativeYoutubeEnabled !== true) {
        throw fault("NATIVE_YOUTUBE_DISABLED", 403);
      }
      if (
        autoRecoveryActive &&
        resumption.size > 0 &&
        explicitIdentity.sessionId !== undefined &&
        resumption.has({ owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope })
      ) {
        return await resumption.run({ req, res, owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope }, (input, output) =>
          runResumableLeader(input, output, { owner, route }));
      }
      const maybePiResumptionFollower =
        autoRecoveryActive &&
        resumption.size > 0 &&
        explicitIdentity.sessionId === undefined &&
        typeof body.prompt_cache_key === 'string' &&
        body.prompt_cache_key.length > 0 &&
        resumption.hasBodyCandidate({ owner, route, body, bodyScope });
      const rawBodyBytes = body.__promptBytes ?? 0;
      if (
        state.getActive() >= settings.maxConcurrent &&
        !maybePiResumptionFollower &&
        (!admission.enabled() || !admission.canAcceptMore(rawBodyBytes))
      ) {
        throw fault("GATEWAY_BUSY", 429);
      }
      const canonical = normalizeGatewayBody(route, body, settings);
      if (settings.allowRemoteImages !== true && canonical.messages.some(message =>
        Array.isArray(message.content) && message.content.some(part =>
          part.type === "image_url" && /^https?:/i.test(part.image_url.url)))) {
        throw fault("REMOTE_IMAGES_DISABLED", 403);
      }
      if (canonical.native_youtube && settings.nativeYoutubeEnabled !== true) {
        throw fault("NATIVE_YOUTUBE_DISABLED", 403);
      }
      const identity = explicitIdentity.sessionId !== undefined
        ? explicitIdentity
        : resolveSessionIdentity(req.headers, canonical);
      const isResumable = autoRecoveryActive && identity.sessionId !== undefined;
      const canAttachFollower = isResumable
        ? () => resumption.has({ owner, sessionId: identity.sessionId, route, body, bodyScope })
        : null;
      if (canAttachFollower?.()) {
        return await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) =>
          runResumableLeader(input, output, { owner, route, canonical, identity }));
      }
      const preContinuationPlan = settings.prefixCacheEnabled === true
        ? buildContinuationPlan(canonical)
        : null;
      let admissionGrant = null;
      if (admission.enabled()) {
        const baseHint = pool.selectionHintFor(owner, identity.sessionId, canonical.model);
        const cachedAccountId = preContinuationPlan?.canHit
          ? continuationCache.peekAccountId(owner, identity.sessionId || "", preContinuationPlan.prefixHash)
          : null;
        // The cursor's account is the only one that can serve this turn as a delta, so
        // it must outrank the session hint here; the non-queued path already prefers the
        // lease account over session affinity (pool.run preferredAccountId). Keep the
        // session affinity as the pool's second preference so an unavailable cursor
        // account degrades to the sticky session account, not straight to tier / rotation.
        const selectionHint = cachedAccountId
          ? { ...baseHint, preferredAccountId: cachedAccountId, fallbackPreferredAccountId: baseHint?.preferredAccountId ?? null }
          : baseHint;
        admissionGrant = await admission.acquire({
          owner,
          model: canonical.model,
          selectionHint,
          rawBytes: rawBodyBytes,
          req,
          res,
          maxWaitMs: settings.timeoutMs,
          canAttachFollower,
        });
        // Either woken immediately as a follower (zero slots taken) OR an identical
        // resumable leader started while we waited -> attach cleanly without a slot.
        if (admissionGrant.attachedFollower || canAttachFollower?.()) {
          admissionGrant.release();
          return await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) =>
            runResumableLeader(input, output, { owner, route, canonical, identity, continuationPlan: preContinuationPlan }));
        }
      } else if (state.getActive() >= settings.maxConcurrent) {
        throw fault("GATEWAY_BUSY", 429);
      }
      if (isResumable) {
        let adoptedByLeader = false;
        try {
          return await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) => {
            adoptedByLeader = true;
            // Now registered in `resumption`: immediately wake any identical queued
            // waiters so they attach as followers without waiting for another slot.
            admission.pump();
            return runResumableLeader(input, output, { owner, route, canonical, identity, admissionGrant, continuationPlan: preContinuationPlan });
          });
        } finally {
          if (!adoptedByLeader) admissionGrant?.release();
        }
      }
      return await execute(req, res, body, { owner, route, canonical, identity, admissionGrant, continuationPlan: preContinuationPlan });
    }
    if (req.method === "POST" && p === "/v1/images/generations") {
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);
      const maxPromptBytes = settings.maxPromptBytes > 0
        ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
        : MAX_IMAGE_GEN_PROMPT_BYTES;
      const normalized = normalizeImageGenerationRequest(body, {
        maxPromptBytes,
        maxReferenceImages: effectiveImageGenMaxRefs(settings),
      });
      const result = await executeImageGeneration(req, res, body, { owner, normalized });
      const qualityRouting = resolveImageQualityRouting(normalized.quality);
      return json(
        res,
        {
          created: result.created,
          data: result.images.map((img) => ({
            b64_json: img.data.toString("base64"),
            mime_type: img.mimeType,
            width: img.width,
            height: img.height,
          })),
          model: result.model,
          ...(result.attribution ? { attribution: result.attribution } : {}),
        },
        200,
        {
          "X-Gemini-Image-Quality": normalized.quality,
          "X-Gemini-Image-Quality-Routing": qualityRouting.routingLabel,
          ...(result.images[0]?.downloadSource ? { "X-Gemini-Image-Download": result.images[0].downloadSource } : {}),
        },
      );
    }
    if (req.method === "POST" && p === "/v1/music/generations") {
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);
      const maxPromptBytes = settings.maxPromptBytes > 0
        ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
        : MAX_MUSIC_GEN_PROMPT_BYTES;
      const normalized = normalizeMusicGenerationRequest(body, { maxPromptBytes });
      const result = await executeMusicGeneration(req, res, body, { owner, normalized });
      return json(res, {
        created: result.created,
        data: result.tracks.map((trk) => ({
          b64_json: trk.data.toString("base64"),
          format: trk.format,
          mime_type: trk.mimeType,
          filename: trk.filename,
          bytes: trk.data.length,
          ...(trk.durationMs ? { duration_ms: trk.durationMs } : {}),
          ...(trk.cover
            ? {
                cover_b64_json: trk.cover.data.toString("base64"),
                cover_mime_type: trk.cover.mimeType,
                cover_width: trk.cover.width,
                cover_height: trk.cover.height,
              }
            : {}),
        })),
        model: result.model,
        ...(result.attribution ? { attribution: result.attribution } : {}),
      });
    }
    if (req.method === "POST" && p === "/v1/videos/generations") {
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);
      const maxPromptBytes = settings.maxPromptBytes > 0
        ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
        : MAX_VIDEO_GEN_PROMPT_BYTES;
      const normalized = normalizeVideoGenerationRequest(body, {
        maxPromptBytes,
        maxReferenceImages: effectiveVideoGenMaxRefs(settings),
        maxTotalAttachments: effectiveMaxImages(settings),
      });
      const result = await executeVideoGeneration(req, res, body, {
        owner,
        normalized,
        maxBytes: MAX_HTTP_JSON_VIDEO_BYTES,
      });
      return json(res, {
        created: result.created,
        data: result.videos.map((vid) => ({
          b64_json: vid.data.toString("base64"),
          format: vid.format,
          aspect_ratio: vid.aspectRatio || normalized.aspectRatio,
          mime_type: vid.mimeType,
          filename: vid.filename,
          bytes: vid.data.length,
          ...(vid.width ? { width: vid.width } : {}),
          ...(vid.height ? { height: vid.height } : {}),
          ...(vid.durationMs ? { duration_ms: vid.durationMs } : {}),
          ...(vid.thumbnail
            ? {
                thumbnail_b64_json: vid.thumbnail.data.toString("base64"),
                thumbnail_mime_type: vid.thumbnail.mimeType,
                thumbnail_width: vid.thumbnail.width,
                thumbnail_height: vid.thumbnail.height,
              }
            : {}),
        })),
        model: result.model,
        ...(result.attribution ? { attribution: result.attribution } : {}),
      });
    }
    throw fault("UNSUPPORTED_ENDPOINT", 404);
  };
}
