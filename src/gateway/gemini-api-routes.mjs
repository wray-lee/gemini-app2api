import { CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from "../openai-contract.mjs";
import {
  GEMINI_REQUEST_META,
  buildGeminiModelDescriptor,
  listGeminiModelDescriptors,
  resolveGeminiApiModel,
} from "../gemini-api-contract.mjs";
import { estimateUsage } from "../openai-usage.mjs";
import { buildContinuationPlan } from "./continuation-cache.mjs";
import { fault } from "./state.mjs";
import { resolveSessionIdentity } from "./request-identity.mjs";
import {
  errorResponseHeaders,
  geminiErrorPayload,
  json,
  readJson,
} from "./http-utils.mjs";

/** Enforce route-specific query parameter allowlists across /v1beta/models*.
 * `key` is permitted on all /v1beta/models* endpoints; `pageSize` & `pageToken`
 * only on GET /v1beta/models; `alt=sse` or `alt=json` only on :generateContent / :streamGenerateContent. */
export function assertAllowedGeminiQuery(url, { allowPaging = false, allowAlt = false } = {}) {
  let streamFormat = "json";
  for (const [param, val] of url.searchParams.entries()) {
    if (param === "key") continue;
    if (allowPaging && (param === "pageSize" || param === "pageToken")) continue;
    if (allowAlt && param === "alt") {
      if (url.searchParams.getAll("alt").length !== 1 || (val !== "sse" && val !== "json")) {
        throw fault("UNSUPPORTED_QUERY_PARAMETER", 400);
      }
      streamFormat = val;
      continue;
    }
    throw fault("UNSUPPORTED_QUERY_PARAMETER", 400);
  }
  return { streamFormat };
}

export function parseGeminiModelEndpoint(pathname) {
  if (pathname === "/v1beta/models") return { kind: "list", rawModel: null, action: null };
  if (!pathname.startsWith("/v1beta/models/")) return null;
  const rest = pathname.slice("/v1beta/models/".length);
  if (!rest) return null;
  const colonIdx = rest.indexOf(":");
  const modelPart = colonIdx >= 0 ? rest.slice(0, colonIdx) : rest;
  const action = colonIdx >= 0 ? rest.slice(colonIdx + 1) : null;
  if (!modelPart || (action !== null && (!action || action.includes("/") || action.includes(":")))) return null;
  // Allow optional encoded or literal `models/<id>` inside `{model}`, reject multi-segment paths.
  let decodedModel;
  try {
    decodedModel = decodeURIComponent(modelPart);
  } catch {
    return null;
  }
  const normalizedSegment = decodedModel.startsWith("models/") ? decodedModel.slice(7) : decodedModel;
  if (!normalizedSegment || normalizedSegment.includes("/")) return null;
  return { kind: action === null ? "get" : "action", rawModel: decodedModel, action };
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

function paginateModels(allModels, url) {
  const rawSize = url.searchParams.get("pageSize");
  const rawToken = url.searchParams.get("pageToken");
  if (url.searchParams.getAll("pageSize").length > 1 || url.searchParams.getAll("pageToken").length > 1) {
    throw fault("UNSUPPORTED_QUERY_PARAMETER", 400);
  }
  let pageSize = allModels.length;
  if (rawSize !== null && rawSize !== "") {
    if (!/^[1-9]\d{0,3}$/.test(rawSize)) throw fault("INVALID_PAGE_SIZE", 400, "pageSize");
    pageSize = Number(rawSize);
  }
  let offset = 0;
  if (rawToken !== null && rawToken !== "") {
    if (!/^\d+$/.test(rawToken)) throw fault("INVALID_PAGE_TOKEN", 400, "pageToken");
    offset = Number(rawToken);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > allModels.length) {
      throw fault("INVALID_PAGE_TOKEN", 400, "pageToken");
    }
  }
  const models = allModels.slice(offset, offset + pageSize);
  const nextOffset = offset + pageSize;
  return nextOffset < allModels.length
    ? { models, nextPageToken: String(nextOffset) }
    : { models };
}

export function createGeminiRouteHandler({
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
  return async function handleGeminiRoute(req, res, { p, url, bodyBudget }) {
    const owner = security.geminiApiOwner(req, url);
    const parsed = parseGeminiModelEndpoint(p);
    if (!parsed) throw fault("UNSUPPORTED_ENDPOINT", 404);

    if (parsed.kind === "list") {
      if (req.method !== "GET") throw fault("UNSUPPORTED_ENDPOINT", 404);
      assertAllowedGeminiQuery(url, { allowPaging: true });
      return json(res, paginateModels(listGeminiModelDescriptors(), url));
    }

    if (parsed.kind === "get") {
      if (req.method !== "GET") throw fault("UNSUPPORTED_ENDPOINT", 404);
      assertAllowedGeminiQuery(url);
      const { canonicalModel } = resolveGeminiApiModel(parsed.rawModel, { notFoundStatus: 404 });
      return json(res, buildGeminiModelDescriptor(canonicalModel));
    }

    if (req.method !== "POST") throw fault("UNSUPPORTED_ENDPOINT", 404);

    if (parsed.action === "countTokens") {
      assertAllowedGeminiQuery(url);
      resolveSessionIdentity(req.headers, null);
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);
      Object.defineProperty(body, GEMINI_REQUEST_META, {
        value: Object.freeze({ pathModel: parsed.rawModel, stream: false, streamFormat: "json" }),
        enumerable: false,
      });
      const canonical = normalizeGatewayBody("gemini_count_tokens", body, settings);
      if (settings.allowRemoteImages !== true && hasRemoteImageUrl(canonical)) {
        throw fault("REMOTE_IMAGES_DISABLED", 403);
      }
      const usage = estimateUsage({
        promptChars: canonical[CANONICAL_PROMPT_CHARS] ?? 0,
        imageCount: canonical[CANONICAL_IMAGE_COUNT] ?? 0,
        outputBytes: 0,
      });
      return json(res, { totalTokens: usage.prompt_tokens });
    }

    if (parsed.action === "generateContent" || parsed.action === "streamGenerateContent") {
      const { streamFormat } = assertAllowedGeminiQuery(url, { allowAlt: true });
      const isStream = parsed.action === "streamGenerateContent";
      void conversationAutoCleanup.triggerSweep({ getAccessToken: getAccountAccessToken });
      const settings = store.settings();
      const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
      if (req.aborted || res.destroyed) return;
      assertPromptByteLimit(body);

      Object.defineProperty(body, GEMINI_REQUEST_META, {
        value: Object.freeze({
          pathModel: parsed.rawModel,
          stream: isStream,
          streamFormat: isStream ? streamFormat : "json",
        }),
        enumerable: false,
      });
      if (!Object.hasOwn(body, "stream")) {
        Object.defineProperty(body, "stream", { value: isStream, enumerable: false });
      }

      const route = "gemini";
      const targetInfo = resolveGeminiApiModel(parsed.rawModel);
      const resumptionRoute = `gemini:${targetInfo.responseModel}:${isStream ? streamFormat : "unary"}`;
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
                geminiErrorPayload(error, errStatus),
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
        resumption.has({ owner, sessionId: explicitIdentity.sessionId, route: resumptionRoute, body, bodyScope })
      ) {
        return await resumption.run(
          { req, res, owner, sessionId: explicitIdentity.sessionId, route: resumptionRoute, body, bodyScope },
          (input, output) => runResumableLeader(input, output, { owner, route }),
        );
      }

      const rawBodyBytes = body.__promptBytes ?? 0;
      if (
        state.getActive() >= settings.maxConcurrent &&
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
        ? () => resumption.has({ owner, sessionId: identity.sessionId, route: resumptionRoute, body, bodyScope })
        : null;

      if (canAttachFollower?.()) {
        return await resumption.run(
          { req, res, owner, sessionId: identity.sessionId, route: resumptionRoute, body, bodyScope },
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
            { req, res, owner, sessionId: identity.sessionId, route: resumptionRoute, body, bodyScope },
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
            { req, res, owner, sessionId: identity.sessionId, route: resumptionRoute, body, bodyScope },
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
