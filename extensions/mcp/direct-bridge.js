import http from 'node:http';
import crypto from 'node:crypto';
import {
  CANONICAL_BUILT,
  CANONICAL_IMAGE_COUNT,
  CANONICAL_PROMPT_CHARS,
  FREE_TIER_MODELS,
  MODEL_SPECS,
  NATIVE_MODELS,
  freeTierEffectiveModel,
  ignoresThinkingInput,
  normalizeChatRequest,
  normalizeResponsesRequest,
  resolveDefaultThinkingLevelEnv,
} from '../../src/openai-contract.mjs';
import { RESPONSE_TOOL_IDENTITIES } from '../../src/responses-tool-namespaces.mjs';
import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { deleteNativeConversation as defaultDeleteNativeConversation } from '../../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.mjs';
import {
  ContinuationCache,
  resolvePrefixCacheTtlEnv,
} from '../../src/gateway/continuation-cache.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import {
  createDirectBridgeQuotaController,
  formatDirectBridgeQuotaMessage,
} from './direct-bridge-quota.js';
import {
  GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
  continuationProviderOptions,
  createContinuationTurn,
  parseOptOutBooleanEnv,
} from '../../src/gateway/continuation-turn.mjs';
import { createResponseDelivery } from '../../src/gateway/response-delivery.mjs';
import {
  formatUnsupportedNativeToolGuidance,
  isUnsupportedNativeToolCode,
} from '../../src/gateway/native-tool-guidance.mjs';
import { isModelExcludedForTier } from '../../src/gateway/subscription.mjs';
import { fault } from '../../src/gateway/oauth-client-defaults.mjs';
import {
  DIRECT_BRIDGE_SERVICE_ID,
  computeDirectBridgeHealthProof,
} from './direct-bridge-config.js';

const KNOWN_TIERS = new Set(['plus', 'pro', 'ultra', 'ultra_neon']);
const AUTH_RETRY_CODES = new Set([
  'NATIVE_PERMISSION_OR_AUTH',
  'NATIVE_AUTH_REJECTED',
  'NATIVE_PERMISSION_REJECTED',
]);
const AUTH_STATUS_401_CODES = new Set([
  'AUTHENTICATION_REQUIRED',
  'MCP_AUTH_REQUIRED',
  'OAUTH_LOGGED_OUT',
  'ACCOUNT_LOGIN_REQUIRED',
  'OAUTH_REFRESH_FAILED',
  'OAUTH_ACCOUNT_CHANGED',
]);

export function resolveDirectBridgeModels(subscriptionTier) {
  if (subscriptionTier === 'free') return [...FREE_TIER_MODELS];
  if (KNOWN_TIERS.has(subscriptionTier)) {
    return NATIVE_MODELS.filter((m) => !isModelExcludedForTier(m, subscriptionTier));
  }
  return ['gemini-neon', 'gemini-helium', 'gemini-auto'];
}

function hasDuplicateHostHeader(rawHeaders) {
  if (!Array.isArray(rawHeaders)) return false;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (typeof rawHeaders[i] === 'string' && rawHeaders[i].toLowerCase() === 'host') {
      if (++count > 1) return true;
    }
  }
  return false;
}

function isAllowedHost(req, port) {
  if (hasDuplicateHostHeader(req.rawHeaders)) return false;
  const raw = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  return raw === `127.0.0.1:${port}` || raw === `localhost:${port}` || raw === `[::1]:${port}`;
}

function hasValidBearerAuth(req, expectedApiKey) {
  const raw = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  if (!match || !expectedApiKey) return false;
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedApiKey, 'utf8');
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

function sendJson(res, status, payload, extraHeaders = null) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(payload));
}

function sendOpenAiError(res, status, code, message, type, param = null, extraHeaders = null) {
  sendJson(res, status, { error: { message, type, param, code } }, extraHeaders);
}

function toOpenAiError(err, nowMs = Date.now()) {
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(err.code) ? err.code : 'INTERNAL_ERROR';
  const unsupportedNativeTool = isUnsupportedNativeToolCode(code);
  const hardQuotaExhausted = code === 'NATIVE_QUOTA_EXHAUSTED';
  const transientQuota = code === 'NATIVE_QUOTA_INSUFFICIENT';
  const status = unsupportedNativeTool
    ? 422
    : AUTH_STATUS_401_CODES.has(code)
      ? 401
      : Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599
        ? err.status
        : 502;
  const type =
    status === 401
      ? 'authentication_error'
      : status === 403
        ? 'permission_error'
        : status === 429
          ? 'rate_limit_error'
          : status < 500
            ? 'invalid_request_error'
            : 'server_error';
  const param = typeof err?.param === 'string' ? err.param : null;
  const message = unsupportedNativeTool
    ? `[${code}] ${formatUnsupportedNativeToolGuidance('direct_bridge', {
        nativeToolTurn: err?.nativeToolTurn === true,
        reportReason: code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' ? err?.nativeToolReportReason : null,
      })}`
    : hardQuotaExhausted || transientQuota
      ? formatDirectBridgeQuotaMessage(code, {
          model: err?.quotaModel,
          resetAtIso: err?.quotaResetAt,
          nowMs,
        })
      : typeof err?.publicMessage === 'string' && err.publicMessage
        ? err.publicMessage
        : status < 500 && typeof err?.message === 'string' && err.message
          ? err.message
          : code;
  const headerMap = {};
  if (unsupportedNativeTool || status === 413 || err?.generationCommitted === true || hardQuotaExhausted) {
    headerMap['X-Should-Retry'] = 'false';
  }
  if (Number.isFinite(err?.retryAfterSeconds) && err.retryAfterSeconds > 0) {
    headerMap['Retry-After'] = String(Math.max(1, Math.ceil(err.retryAfterSeconds)));
  }
  const headers = Object.keys(headerMap).length ? headerMap : null;
  return {
    status,
    headers,
    body: {
      error: {
        message,
        type,
        param,
        code,
        ...(unsupportedNativeTool ? { terminal: true, retryable: false, client_action: 'stop_turn' } : {}),
      },
    },
  };
}

function readJsonBody(req, maxBodyBytes, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason : fault('REQUEST_CANCELLED', 499);
      req.on('error', () => {});
      try { req.destroy(reason); } catch {}
      reject(reason);
      return;
    }
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      req.resume();
      reject(Object.assign(new Error('Request body exceeds maximum size'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
      return;
    }

    let settled = false;
    const chunks = [];
    let total = 0;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onStreamAborted);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason : fault('REQUEST_CANCELLED', 499);
      finishReject(reason);
      req.on('error', () => {});
      try { req.destroy(reason); } catch {}
    };

    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        cleanup();
        req.resume();
        settled = true;
        reject(Object.assign(new Error('Request body exceeds maximum size'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { code: 'INVALID_JSON', status: 400 }));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(Object.assign(new Error('Request body must be a JSON object'), { code: 'INVALID_JSON', status: 400 }));
        return;
      }
      resolve(parsed);
    };

    const onError = (err) => {
      finishReject(signal?.aborted && signal.reason instanceof Error ? signal.reason : err);
    };

    const onStreamAborted = () => {
      finishReject(signal?.aborted && signal.reason instanceof Error ? signal.reason : fault('REQUEST_CANCELLED', 499));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onStreamAborted);
  });
}

function resolveEffectiveModel(requestedModel, confirmedTier) {
  if (confirmedTier === 'free') return freeTierEffectiveModel(requestedModel);
  if (isModelExcludedForTier(requestedModel, confirmedTier)) {
    throw fault('MODEL_REQUIRES_PAID_PLAN', 400);
  }
  return requestedModel;
}

function applyEffectiveModelForCred(canonical, requestedModel, cred) {
  const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
  const effectiveModel =
    !canonical.native_search && !canonical.native_youtube
      ? resolveEffectiveModel(requestedModel, confirmedTier)
      : requestedModel;
  canonical.model = effectiveModel;
  if (ignoresThinkingInput(canonical.model, { nativeTool: Boolean(canonical.native_search || canonical.native_youtube) })) {
    canonical.thinking_level = null;
    delete canonical.reasoning_effort;
    if (canonical.reasoning) {
      const { effort: _e, ...restR } = canonical.reasoning;
      if (Object.keys(restR).length) canonical.reasoning = restR;
      else delete canonical.reasoning;
    }
  }
  return effectiveModel;
}

function normalizeAbortError(reason) {
  const code = reason?.code;
  if (code === 'REQUEST_DEADLINE' || code === 'NATIVE_TURN_TIMEOUT') {
    return fault('NATIVE_TURN_TIMEOUT', 504);
  }
  if (code === 'SERVER_SHUTDOWN') {
    return fault('SERVER_SHUTDOWN', 503);
  }
  if (code === 'CLIENT_DISCONNECTED' || code === 'REQUEST_CANCELLED') {
    return fault('REQUEST_CANCELLED', 499);
  }
  return null;
}

export function createDirectOpenAiBridge({
  authManager,
  config,
  env = process.env,
  version,
  maxConcurrent = 4,
  requestTimeoutMs = 180_000,
  maxBodyBytes = 32 * 1024 * 1024,
  allowRemoteImages = false,
  openTurn = defaultOpenDirectTurn,
  uploadImages,
  deleteConversation,
  fetchGoogleUsageInfo,
  decodeUsageInfo = defaultDecodeUsageInfo,
  now = Date.now,
  defaultQuotaCooldownMs = 60_000,
  maxQuotaCooldownMs = 15 * 60_000,
  quotaUsageProbeIntervalMs = 60_000,
  authRejectedCooldownMs = 10 * 60_000,
  keepaliveHeadersDelayMs = 45_000,
  isBusy = null,
  onTurnStart = null,
  onTurnEnd = null,
} = {}) {
  let actualPort = null;
  let closing = false;
  let activeTurns = 0;
  let lastAccountEpoch = null;

  const inflightControllers = new Set();
  const inFlightTasks = new Set();
  const activeTurnConvIds = new Set();
  const imageBlobCache = createImageBlobCache();

  const effectiveFetchUsage =
    fetchGoogleUsageInfo !== undefined
      ? fetchGoogleUsageInfo
      : openTurn === defaultOpenDirectTurn
        ? defaultFetchGoogleUsageInfo
        : null;

  const quotaController = createDirectBridgeQuotaController({
    fetchGoogleUsageInfo: effectiveFetchUsage,
    decodeUsageInfo,
    now,
    defaultQuotaCooldownMs,
    maxQuotaCooldownMs,
    quotaUsageProbeIntervalMs,
    authRejectedCooldownMs,
  });

  const prefixCacheTtl = resolvePrefixCacheTtlEnv(env);
  const defaultThinkingLevel = resolveDefaultThinkingLevelEnv(env);
  const autoDeleteConversations = parseOptOutBooleanEnv(env?.GEMINI_AUTO_DELETE_CONVERSATIONS);
  const effectiveDeleteConversation =
    deleteConversation ??
    (openTurn === defaultOpenDirectTurn ? defaultDeleteNativeConversation : async () => ({ ok: true }));

  const getAutoCleanupAccessToken = async (accountId) => {
    try {
      const match = /^epoch:(\d+)$/.exec(String(accountId || ''));
      const expectedAccountEpoch = match ? Number(match[1]) : undefined;
      const c = await authManager.getValidCredential(
        expectedAccountEpoch !== undefined ? { expectedAccountEpoch } : {},
      );
      return typeof c?.access === 'string' && c.access ? c.access : null;
    } catch {
      return null;
    }
  };

  let continuationCache;
  const conversationAutoCleanup = createConversationAutoCleanup({
    enabled: autoDeleteConversations,
    deleteConversation: effectiveDeleteConversation,
    isActiveConvId: (accId, convId) =>
      continuationCache.hasActiveConversation(accId, convId) || activeTurnConvIds.has(`${accId}:${convId}`),
  });
  continuationCache = new ContinuationCache({
    ...prefixCacheTtl,
    onRetire: ({ accountId, conversationId }) => {
      if (accountId && conversationId) conversationAutoCleanup.enqueue(accountId, conversationId);
    },
  });

  const accountIdForCred = (cred) =>
    Number.isSafeInteger(cred?.accountEpoch) ? `epoch:${cred.accountEpoch}` : 'default';

  const triggerAutoCleanupSweep = () => {
    if (!autoDeleteConversations || closing) return;
    try {
      void conversationAutoCleanup.triggerSweep({ getAccessToken: getAutoCleanupAccessToken }).catch(() => {});
    } catch {}
  };

  async function handleTurn(req, res, route) {
    if (closing) {
      return sendOpenAiError(res, 503, 'SERVER_SHUTDOWN', 'Bridge is shutting down', 'server_error');
    }
    if (typeof isBusy === 'function' && isBusy()) {
      return sendOpenAiError(
        res,
        409,
        'CONVERSATIONS_BUSY',
        'Cannot start turn while conversation cleanup is in progress',
        'invalid_request_error',
      );
    }
    if (activeTurns >= maxConcurrent) {
      return sendOpenAiError(res, 429, 'GATEWAY_BUSY', 'Bridge is busy; too many concurrent turns', 'rate_limit_error');
    }
    activeTurns++;
    let turnStarted = false;
    if (typeof onTurnStart === 'function') {
      try {
        onTurnStart();
        turnStarted = true;
      } catch (err) {
        activeTurns--;
        const mapped = toOpenAiError(err);
        return sendJson(res, mapped.status, mapped.body);
      }
    }
    let resolveInFlight;
    const inFlightPromise = new Promise((r) => { resolveInFlight = r; });
    inFlightTasks.add(inFlightPromise);

    const controller = new AbortController();
    inflightControllers.add(controller);
    const timeoutTimer = setTimeout(() => controller.abort(fault('REQUEST_DEADLINE', 504)), requestTimeoutMs + 1000);
    timeoutTimer.unref?.();

    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault('CLIENT_DISCONNECTED', 499));
    };
    req.once('aborted', disconnect);
    res.once('close', disconnect);
    if (req.aborted || res.destroyed) disconnect();

    let delivery = null;
    let continuationTurn = null;
    let currentAccountId = null;
    let currentAccessToken = null;
    let currentModel = null;
    const observedTurnConversations = [];

    try {
      const body = await readJsonBody(req, maxBodyBytes, controller.signal);
      const canonical =
        route === 'responses'
          ? normalizeResponsesRequest(body, { includePrompts: false, defaultThinkingLevel }).body
          : normalizeChatRequest(body, { defaultThinkingLevel });

      if (
        !allowRemoteImages &&
        canonical.messages.some(
          (msg) =>
            Array.isArray(msg.content) &&
            msg.content.some((part) => part.type === 'image_url' && /^https?:/i.test(part.image_url?.url ?? '')),
        )
      ) {
        throw Object.assign(new Error('Remote image URLs are disabled on local bridge'), {
          code: 'REMOTE_IMAGES_DISABLED',
          status: 403,
        });
      }
      if (canonical.native_youtube) {
        throw Object.assign(new Error('Native YouTube is disabled on local bridge'), {
          code: 'NATIVE_YOUTUBE_DISABLED',
          status: 403,
        });
      }

      let cred = await authManager.getValidCredential({ signal: controller.signal });
      if (Number.isSafeInteger(cred.accountEpoch)) {
        if (lastAccountEpoch !== null && lastAccountEpoch !== cred.accountEpoch) {
          const oldAccountId = `epoch:${lastAccountEpoch}`;
          continuationCache.evictByAccount(oldAccountId);
          quotaController.evictAccount(oldAccountId);
        }
        lastAccountEpoch = cred.accountEpoch;
      }

      const requestedModel = canonical.model;
      applyEffectiveModelForCred(canonical, requestedModel, cred);

      const accountId = accountIdForCred(cred);
      currentAccountId = accountId;
      currentAccessToken = cred.access;
      currentModel = canonical.model;

      quotaController.assertAvailable(accountId, canonical.model);
      const outputStreaming = body.stream === true;
      const partition =
        (typeof req.headers['x-session-id'] === 'string' && req.headers['x-session-id']) ||
        (typeof canonical.prompt_cache_key === 'string' && canonical.prompt_cache_key) ||
        '';

      delivery = createResponseDelivery(res, {
        route,
        stream: outputStreaming,
        model: canonical.model,
        thinkingLevel: canonical.thinking_level,
        reasoningEffort: canonical.reasoning_effort ?? canonical.reasoning?.effort,
        ignoredTokenParameters: ['max_tokens', 'max_completion_tokens'].filter((k) => canonical[k] !== undefined),
        includeUsage: body.stream_options?.include_usage === true,
        parallelToolCalls: canonical.parallel_tool_calls ?? true,
        responseToolIdentities: canonical[RESPONSE_TOOL_IDENTITIES],
        promptChars: canonical[CANONICAL_PROMPT_CHARS] ?? 0,
        imageCount: canonical[CANONICAL_IMAGE_COUNT] ?? 0,
        deferEmptyStart: !canonical.native_search && !canonical.native_youtube,
        signal: controller.signal,
        writeTimeoutMs: Math.min(requestTimeoutMs, 30_000),
        keepaliveHeadersDelayMs: route === 'chat' ? keepaliveHeadersDelayMs : 0,
        errorSurface: 'direct_bridge',
      });

      continuationTurn = createContinuationTurn({
        cache: continuationCache,
        enabled: true,
        canonical,
        owner: config.bridgeId || 'direct-bridge',
        partition,
        availableAccountIds: new Set([accountId]),
        signal: controller.signal,
        fallbackCodes: GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
        delivery: {
          isReplayBlocked: (err) => delivery.attemptDisposition(err).replayBlocked,
          discard: () => delivery.discard(),
          setCachedPromptChars: (chars, images) => delivery.setCachedPromptChars(chars, images),
          onStatusChange: (nextStatus) => {
            if (!res.headersSent && nextStatus) {
              res.setHeader('X-Gemini-Prefix-Cache', nextStatus);
              if (nextStatus !== 'bypass') res.removeHeader?.('X-Gemini-Prefix-Cache-Reason');
            }
          },
        },
      });

      const runAttemptWithAccess = async (accessToken) => {
        quotaController.assertAvailable(accountId, canonical.model);
        const provider = new NativeDirectProvider(
          { getValidAccessToken: async () => accessToken },
          {
            openTurn,
            ...(uploadImages ? { uploadImages } : {}),
            ...(deleteConversation ? { deleteConversation } : {}),
            nativeToolRunner: runNativeToolTurn,
            blobCache: imageBlobCache,
            ...(typeof authManager.getClientInstanceId === 'function' ? { clientInstanceId: authManager.getClientInstanceId() } : {}),
            timeoutMs: requestTimeoutMs,
          },
        );
        return await continuationTurn.runAttempt({
          accountId,
          onBeforeDispatch: ({ status: cacheStatus, bypassReason }) => {
            if (!res.headersSent) {
              if (cacheStatus) res.setHeader('X-Gemini-Prefix-Cache', cacheStatus);
              if (cacheStatus === 'bypass' && bypassReason) {
                res.setHeader('X-Gemini-Prefix-Cache-Reason', bypassReason);
              } else {
                res.removeHeader?.('X-Gemini-Prefix-Cache-Reason');
              }
            }
          },
          dispatch: async (wireOptions) => {
            const expectedConvId = wireOptions.continuation?.expectedConvId;
            const inFlightConvKey = expectedConvId ? `${accountId}:${expectedConvId}` : null;
            if (inFlightConvKey) activeTurnConvIds.add(inFlightConvKey);
            try {
              const turnResult = await provider.runTurn(accountId, canonical, (ev) => delivery.accept(ev), {
                timeoutMs: requestTimeoutMs,
                preNormalized: true,
                incrementalOutput: true,
                deferToolCalls: true,
                outputMode: outputStreaming ? 'stream' : 'buffered',
                getOutputCommitState: delivery.outputCommitState,
                signal: controller.signal,
                ...continuationProviderOptions(wireOptions),
              });
              if (turnResult?.conversationId) {
                observedTurnConversations.push({ accountId, conversationId: turnResult.conversationId });
              }
              return turnResult;
            } catch (turnErr) {
              if (turnErr?.conversationId) {
                observedTurnConversations.push({ accountId, conversationId: turnErr.conversationId });
              }
              throw turnErr;
            } finally {
              if (inFlightConvKey) activeTurnConvIds.delete(inFlightConvKey);
            }
          },
        });
      };

      let result;
      try {
        result = await runAttemptWithAccess(cred.access);
      } catch (err) {
        const committed = delivery.attemptDisposition(err).replayBlocked;
        if (!committed && AUTH_RETRY_CODES.has(err?.code) && !controller.signal.aborted) {
          delivery.discard();
          cred = await authManager.getValidCredential({
            forceRefresh: true,
            signal: controller.signal,
            ...(cred.accountEpoch !== undefined ? { expectedAccountEpoch: cred.accountEpoch } : {}),
          });
          applyEffectiveModelForCred(canonical, requestedModel, cred);
          currentAccessToken = cred.access;
          currentModel = canonical.model;
          result = await runAttemptWithAccess(cred.access);
        } else {
          throw err;
        }
      }

      if (controller.signal.aborted) {
        throw normalizeAbortError(controller.signal.reason) ?? fault('REQUEST_CANCELLED', 499);
      }
      if (!res.headersSent && continuationTurn.status) {
        res.setHeader('X-Gemini-Prefix-Cache', continuationTurn.status);
        if (continuationTurn.status === 'bypass' && continuationTurn.bypassReason) {
          res.setHeader('X-Gemini-Prefix-Cache-Reason', continuationTurn.bypassReason);
        } else {
          res.removeHeader?.('X-Gemini-Prefix-Cache-Reason');
        }
      }
      await delivery.complete(result);
      continuationTurn.commit(result, { incomplete: false });
    } catch (err) {
      const abortErr = controller.signal.aborted ? normalizeAbortError(controller.signal.reason) : null;
      if (abortErr) {
        if (err?.nativeEvidence !== undefined) abortErr.nativeEvidence = err.nativeEvidence;
        if (err?.partialResult !== undefined) abortErr.partialResult = err.partialResult;
        err = abortErr;
      }
      if (err?.code === 'SERVER_SHUTDOWN' && !res.headersSent) {
        res.setHeader('Retry-After', '2');
      }
      // Record hard-quota cooldown & format friendly error BEFORE delivery.interrupt()
      // so zero-output SSE keepalive (`comments_only`) turns also install cooldown and
      // emit a terminal non-retryable SSE error instead of encouraging retry storms.
      const zeroModelOutput = !delivery || (!delivery.started && !delivery.hasContent);
      if (
        err?.code === 'NATIVE_QUOTA_EXHAUSTED' &&
        !err.fromLocalCooldown &&
        zeroModelOutput &&
        !controller.signal.aborted &&
        currentAccountId &&
        currentModel
      ) {
        const outcome = await quotaController.observeExhaustion({
          accountId: currentAccountId,
          accessToken: currentAccessToken,
          model: currentModel,
          quotaObservation: err.quotaObservation ?? null,
          signal: controller.signal,
        });
        err.quotaModel = currentModel;
        err.quotaResetAt = outcome.resetAtIso;
        err.retryAfterSeconds = outcome.retryAfterSeconds;
        err.publicMessage = formatDirectBridgeQuotaMessage('NATIVE_QUOTA_EXHAUSTED', {
          model: currentModel,
          resetAtIso: outcome.resetAtIso,
          nowMs: now(),
        });
      } else if (err?.code === 'NATIVE_QUOTA_INSUFFICIENT' && zeroModelOutput && !controller.signal.aborted) {
        err.quotaModel = currentModel;
        err.retryAfterSeconds = 5;
        err.publicMessage = formatDirectBridgeQuotaMessage('NATIVE_QUOTA_INSUFFICIENT', {
          model: currentModel,
          nowMs: now(),
        });
      }
      if (delivery) {
        try {
          if (await delivery.interrupt(err)) return;
        } catch (interruptErr) {
          err = interruptErr;
        }
      }
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      res.removeHeader?.('X-Gemini-Prefix-Cache');
      res.removeHeader?.('X-Gemini-Prefix-Cache-Reason');
      const mapped = toOpenAiError(err, now());
      sendJson(res, mapped.status, mapped.body, mapped.headers);
    } finally {
      activeTurns--;
      if (turnStarted) {
        try { onTurnEnd?.(); } catch {}
      }
      continuationTurn?.dispose();
      for (const item of observedTurnConversations) {
        if (
          item.accountId &&
          item.conversationId &&
          !continuationCache.hasActiveConversation(item.accountId, item.conversationId) &&
          !activeTurnConvIds.has(`${item.accountId}:${item.conversationId}`)
        ) {
          conversationAutoCleanup.enqueue(item.accountId, item.conversationId);
        }
      }
      triggerAutoCleanupSweep();
      clearTimeout(timeoutTimer);
      req.off('aborted', disconnect);
      res.off('close', disconnect);
      delivery?.close();
      inflightControllers.delete(controller);
      inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }

  const server = http.createServer((req, res) => {
    try {
      if (closing) {
        return sendOpenAiError(res, 503, 'SERVER_SHUTDOWN', 'Bridge is shutting down', 'server_error');
      }
      if (Object.hasOwn(req.headers, 'origin')) {
        return sendOpenAiError(
          res,
          403,
          'ORIGIN_NOT_ALLOWED',
          'Browser origins are not allowed on local bridge',
          'permission_error',
        );
      }
      const expectedPort = actualPort ?? config.port;
      if (!isAllowedHost(req, expectedPort)) {
        return sendOpenAiError(res, 403, 'INVALID_HOST', 'Invalid Host header', 'permission_error');
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        return sendOpenAiError(res, 400, 'INVALID_REQUEST', 'Invalid request URL', 'invalid_request_error');
      }
      const { pathname } = parsedUrl;

      const hasAuthHeader = typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
      if (pathname === '/health' && req.method === 'GET' && !hasAuthHeader) {
        const nonce = parsedUrl.searchParams.get('nonce');
        if (typeof nonce === 'string' && /^[0-9a-f]{16,64}$/.test(nonce)) {
          return sendJson(res, 200, {
            ok: true,
            service: DIRECT_BRIDGE_SERVICE_ID,
            proof: computeDirectBridgeHealthProof({
              apiKey: config.apiKey,
              bridgeId: config.bridgeId,
              authStoreId: config.authStoreId || null,
              nonce,
            }),
          });
        }
      }

      if (!hasValidBearerAuth(req, config.apiKey)) {
        return sendOpenAiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required', 'authentication_error');
      }

      if (pathname === '/health' && req.method === 'GET') {
        const st = authManager.status();
        const confirmedTier = st.subscriptionRpc === 'GetUserStatus' ? st.subscriptionTier || 'unknown' : 'unknown';
        const routableModels = resolveDirectBridgeModels(confirmedTier);
        return sendJson(res, 200, {
          ok: true,
          service: DIRECT_BRIDGE_SERVICE_ID,
          version: version || null,
          signedIn: Boolean(st.signedIn),
          subscriptionTier: confirmedTier,
          routableModels,
        });
      }

      if (pathname === '/v1/models' && req.method === 'GET') {
        const st = authManager.status();
        const confirmedTier = st.subscriptionRpc === 'GetUserStatus' ? st.subscriptionTier || 'unknown' : 'unknown';
        const routableModels = resolveDirectBridgeModels(confirmedTier);
        return sendJson(res, 200, {
          object: 'list',
          data: routableModels.map((id) => ({
            id,
            object: 'model',
            created: 0,
            owned_by: 'gemini-app2api',
            ...(MODEL_SPECS[id]?.advertiseContextWindow ? { context_window: MODEL_SPECS[id].contextWindow } : {}),
          })),
        });
      }

      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        void handleTurn(req, res, 'chat').catch(() => {
          sendOpenAiError(res, 500, 'INTERNAL_ERROR', 'Internal server error', 'server_error');
        });
        return;
      }

      if (pathname === '/v1/responses' && req.method === 'POST') {
        void handleTurn(req, res, 'responses').catch(() => {
          sendOpenAiError(res, 500, 'INTERNAL_ERROR', 'Internal server error', 'server_error');
        });
        return;
      }

      return sendOpenAiError(res, 404, 'NOT_FOUND', 'Not found', 'invalid_request_error');
    } catch {
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      sendOpenAiError(res, 500, 'INTERNAL_ERROR', 'Internal server error', 'server_error');
    }
  });

  function getInfo() {
    const port = actualPort ?? config.port;
    return {
      running: Boolean(server.listening && !closing && actualPort !== null),
      url: `http://127.0.0.1:${port}`,
      port,
      bridgeId: config.bridgeId,
    };
  }

  async function start() {
    if (server.listening && actualPort !== null) return getInfo();
    closing = false;
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ host: '127.0.0.1', port: config.port });
    });
    return {
      url: `http://127.0.0.1:${actualPort}`,
      port: actualPort,
      bridgeId: config.bridgeId,
    };
  }

  async function stop() {
    closing = true;
    for (const c of inflightControllers) c.abort(fault('SERVER_SHUTDOWN', 503));
    if (server.listening) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 1500);
        timer.unref?.();
        server.closeIdleConnections?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    actualPort = null;
    await Promise.allSettled([...inFlightTasks]);
    continuationCache.clear();
    quotaController.close();
    await conversationAutoCleanup.flush({
      getAccessToken: getAutoCleanupAccessToken,
      timeoutMs: 1500,
    }).catch(() => {});
  }

  return { start, stop, getInfo };
}
