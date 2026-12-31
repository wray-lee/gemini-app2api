import { CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from "../openai-contract.mjs";
import { estimateUsage } from "../openai-usage.mjs";
import { buildContinuationPlan } from "./continuation-cache.mjs";
import { fault } from "./state.mjs";
import { resolveSessionIdentity } from "./request-identity.mjs";
import {
  anthropicErrorPayload,
  errorResponseHeaders,
  json,
  readJson,
} from "./http-utils.mjs";

/** Claude Code & @anthropic-ai/sdk beta client send `?beta=true` on /v1/messages*;
 * reject all other query parameters while enforcing unsupported betas on body fields. */
export function assertAllowedAnthropicQuery(url) {
  if (!url.search) return;
  if (url.search === "?beta=true" || url.search === "?beta=false") return;
  throw fault("UNSUPPORTED_QUERY_PARAMETER");
}

function hasRemoteImageUrl(canonical) {
  return canonical.messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some(
        (part) => part.type === "image_url" && /^https?:/i.test(part.image_url.url),
      ),
  );
}

export function createAnthropicRouteHandler({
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
  state,
}) {
  return async function handleAnthropicRoute(req, res, { p, url, bodyBudget }) {
    const owner = security.anthropicApiOwner(req);
    assertAllowedAnthropicQuery(url);

    if (req.method === "POST" && p === "/v1/messages/count_tokens") {
      resolveSessionIdentity(req.headers, null);
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);
      const canonical = normalizeGatewayBody("anthropic_count_tokens", body, settings);
      if (settings.allowRemoteImages !== true && hasRemoteImageUrl(canonical)) {
        throw fault("REMOTE_IMAGES_DISABLED", 403);
      }
      const usage = estimateUsage({
        promptChars: canonical[CANONICAL_PROMPT_CHARS] ?? 0,
        imageCount: canonical[CANONICAL_IMAGE_COUNT] ?? 0,
        outputBytes: 0,
      });
      return json(res, { input_tokens: usage.prompt_tokens });
    }

    if (req.method === "POST" && p === "/v1/messages") {
      void conversationAutoCleanup.triggerSweep({ getAccessToken: getAccountAccessToken });
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);
      const route = "anthropic";
      const autoRecoveryActive = typeof getAllowAutomaticRecovery === "function" ? getAllowAutomaticRecovery() === true : Boolean(allowAutomaticRecovery);
      const bodyScope = autoRecoveryActive ? resumption.scopeBody(body) : null;
      const explicitIdentity = resolveSessionIdentity(req.headers, null);

      const runResumableLeader = (input, output, opts) => {
        const releaseLeaderBody = bodyBudget.transfer();
        return (async () => {
          try {
            await execute(input, output, body, opts);
          } catch (error) {
            if (output.headersSent) {
              output.incomplete = true;
              output.end();
            } else {
              output.discard();
              const errStatus =
                Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
                  ? error.status
                  : 500;
              json(
                output,
                anthropicErrorPayload(error, errStatus),
                errStatus,
                errorResponseHeaders(error, errStatus),
              );
            }
          } finally {
            releaseLeaderBody();
          }
        })();
      };

      if (
        autoRecoveryActive &&
        resumption.size > 0 &&
        explicitIdentity.sessionId !== undefined &&
        resumption.has({ owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope })
      ) {
        return await resumption.run(
          { req, res, owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope },
          (input, output) => runResumableLeader(input, output, { owner, route }),
        );
      }

      const maybeMetadataResumptionFollower =
        autoRecoveryActive &&
        resumption.size > 0 &&
        explicitIdentity.sessionId === undefined &&
        typeof body?.metadata?.user_id === "string" &&
        body.metadata.user_id.trim().length > 0 &&
        resumption.hasBodyCandidate({ owner, route, body, bodyScope });

      const rawBodyBytes = body.__promptBytes ?? 0;
      if (
        state.getActive() >= settings.maxConcurrent &&
        !maybeMetadataResumptionFollower &&
        (!admission.enabled() || !admission.canAcceptMore(rawBodyBytes))
      ) {
        throw fault("GATEWAY_BUSY", 429);
      }

      const canonical = normalizeGatewayBody(route, body, settings);
      if (settings.allowRemoteImages !== true && hasRemoteImageUrl(canonical)) {
        throw fault("REMOTE_IMAGES_DISABLED", 403);
      }

      const identity =
        explicitIdentity.sessionId !== undefined
          ? explicitIdentity
          : resolveSessionIdentity(req.headers, canonical);
      const isResumable = autoRecoveryActive && identity.sessionId !== undefined;
      const canAttachFollower = isResumable
        ? () => resumption.has({ owner, sessionId: identity.sessionId, route, body, bodyScope })
        : null;

      if (canAttachFollower?.()) {
        return await resumption.run(
          { req, res, owner, sessionId: identity.sessionId, route, body, bodyScope },
          (input, output) => runResumableLeader(input, output, { owner, route, canonical, identity }),
        );
      }

      const preContinuationPlan =
        settings.prefixCacheEnabled === true ? buildContinuationPlan(canonical) : null;
      let admissionGrant = null;
      if (admission.enabled()) {
        const baseHint = pool.selectionHintFor(owner, identity.sessionId, canonical.model);
        const cachedAccountId = preContinuationPlan?.canHit
          ? continuationCache.peekAccountId(owner, identity.sessionId || "", preContinuationPlan.prefixHash)
          : null;
        const selectionHint = cachedAccountId
          ? {
              ...baseHint,
              preferredAccountId: cachedAccountId,
              fallbackPreferredAccountId: baseHint?.preferredAccountId ?? null,
            }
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
        if (admissionGrant.attachedFollower || canAttachFollower?.()) {
          admissionGrant.release();
          return await resumption.run(
            { req, res, owner, sessionId: identity.sessionId, route, body, bodyScope },
            (input, output) =>
              runResumableLeader(input, output, {
                owner,
                route,
                canonical,
                identity,
                continuationPlan: preContinuationPlan,
              }),
          );
        }
      } else if (state.getActive() >= settings.maxConcurrent) {
        throw fault("GATEWAY_BUSY", 429);
      }

      if (isResumable) {
        let adoptedByLeader = false;
        try {
          return await resumption.run(
            { req, res, owner, sessionId: identity.sessionId, route, body, bodyScope },
            (input, output) => {
              adoptedByLeader = true;
              admission.pump();
              return runResumableLeader(input, output, {
                owner,
                route,
                canonical,
                identity,
                admissionGrant,
                continuationPlan: preContinuationPlan,
              });
            },
          );
        } finally {
          if (!adoptedByLeader) admissionGrant?.release();
        }
      }

      return await execute(req, res, body, {
        owner,
        route,
        canonical,
        identity,
        admissionGrant,
        continuationPlan: preContinuationPlan,
      });
    }

    throw fault("UNSUPPORTED_ENDPOINT", 404);
  };
}
