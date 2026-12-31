import crypto from 'node:crypto';
import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import {
  automaticRecoveryKind as defaultAutomaticRecoveryKind,
  maxAutomaticRecoveryRetries,
  resolveMaxRecoveryRetriesEnv,
} from '../../src/gateway/automatic-recovery.mjs';
import {
  PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
  continuationProviderOptions,
  createContinuationTurn,
} from '../../src/gateway/continuation-turn.mjs';
import { measurePromptImagePayload } from '../../src/openai-usage.mjs';
import {
  CANONICAL_PROMPT_CHARS,
  freeTierEffectiveModel,
  ignoresThinkingInput,
  normalizeChatRequest,
  resolveDefaultThinkingLevelEnv,
} from '../../src/openai-contract.mjs';
import { normalizeOpenCodeModelId } from './models.js';
import { normalizeMediaParts } from './media.js';
import {
  applyReasoningEffortInput,
  buildJsonCompletionResponse,
  getRequestHeader,
  getRequestSignal,
  getRequestUrl,
  jsonErrorResponse,
  measurePromptChars,
  readRequestJson,
  resolveQuotaRetryAfterSeconds,
} from './fetch-http.js';
import {
  clearAllGeminiConversations,
  createOpenCodeAutoCleanup,
  resolveOpenCodeAutoDeleteConversations,
} from './fetch-cleanup.js';
import {
  DEFAULT_SSE_HIGH_WATER_BYTES,
  DEFAULT_SSE_MAX_BUFFERED_BYTES,
  DEFAULT_SSE_PREFIX_BUFFER_BYTES,
  MAX_SSE_PREFIX_BUFFER_BYTES,
  OPENCODE_SSE_PREFIX_BUFFER_BYTES_ENV,
  KEEPALIVE_INTERVAL_MS,
  parseOpenCodeSsePrefixBufferBytes,
  resolveOpenCodeSsePrefixBufferBytes,
  createOpenCodeSseResponse,
} from './fetch-sse.js';

export const DEFAULT_OPENCODE_TIMEOUT_MS = 300_000;
const DEFAULT_TIMEOUT_MS = DEFAULT_OPENCODE_TIMEOUT_MS;

export {
  DEFAULT_SSE_PREFIX_BUFFER_BYTES,
  MAX_SSE_PREFIX_BUFFER_BYTES,
  OPENCODE_SSE_PREFIX_BUFFER_BYTES_ENV,
  parseOpenCodeSsePrefixBufferBytes,
  resolveOpenCodeSsePrefixBufferBytes,
  resolveOpenCodeAutoDeleteConversations,
  createOpenCodeAutoCleanup,
  clearAllGeminiConversations,
};

export function createOpenCodeFetch({
  resolveAccessToken,
  getSubscriptionTier = () => 'unknown',
  getAccountEpoch = null,
  getActiveRuntime = null,
  getClientInstanceId = null,
  getCachedUsage = null,
  now = Date.now,
  openTurn = defaultOpenDirectTurn,
  uploadImages,
  automaticRecoveryKind = defaultAutomaticRecoveryKind,
  fallbackFetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  keepaliveMs = KEEPALIVE_INTERVAL_MS,
  sseHighWaterBytes = DEFAULT_SSE_HIGH_WATER_BYTES,
  sseMaxBufferedBytes = DEFAULT_SSE_MAX_BUFFERED_BYTES,
  ssePrefixBufferBytes = undefined,
  streamThoughts = false,
  prefixCache = true,
  defaultReasoningEffort = undefined,
  maxRecoveryRetries = undefined,
  continuationCache: providedContinuationCache = null,
  blobCache: providedBlobCache = null,
  autoDeleteConversations = undefined,
  deleteConversation = undefined,
  autoCleanup: providedAutoCleanup = null,
  env = process.env,
} = {}) {
  if (typeof resolveAccessToken !== 'function') {
    throw new TypeError('resolveAccessToken is required');
  }
  const blobCache = providedBlobCache || createImageBlobCache();
  const effectiveOpenTurn =
    openTurn === defaultOpenDirectTurn
      ? (token, turnOpts) => defaultOpenDirectTurn(token, turnOpts, { env })
      : openTurn;
  const prefixCacheEnabled = Boolean(prefixCache);
  const effectiveDefaultThinkingLevel = resolveDefaultThinkingLevelEnv(env, defaultReasoningEffort);
  const effectiveMaxRecoveryRetries = resolveMaxRecoveryRetriesEnv(env, maxRecoveryRetries);
  const effectiveSsePrefixBufferBytes = resolveOpenCodeSsePrefixBufferBytes(env, ssePrefixBufferBytes);
  let continuationCache = providedContinuationCache;
  const managedCleanup = providedAutoCleanup
    ? null
    : createOpenCodeAutoCleanup({
        env,
        autoDeleteConversations,
        openTurn,
        deleteConversation,
        getContinuationCache: () => continuationCache,
      });
  const autoCleanup = providedAutoCleanup || managedCleanup.autoCleanup;
  if (prefixCacheEnabled && !continuationCache) {
    continuationCache = managedCleanup.createContinuationCache();
  }
  const tokenHmacSecret = crypto.randomBytes(32);
  let lastEpochOwner = null;

  const makeSweepTokenGetter = (credSnap) => (targetAccountId) => {
    if (!credSnap || targetAccountId !== credSnap.owner) return null;
    if (credSnap.runtime && !credSnap.runtime.isActive()) return null;
    if (typeof credSnap.isCurrent === 'function' && !credSnap.isCurrent()) return null;
    return credSnap.token || null;
  };

  const reconcileObservedConversations = (observedConversations, credSnap) => {
    if (!credSnap) return;
    const rt = credSnap.runtime || null;
    if (rt && !rt.isActive()) return;
    if (typeof credSnap.isCurrent === 'function' && !credSnap.isCurrent()) return;
    const targetCache = rt ? rt.continuationCache : continuationCache;
    const targetCleanup = rt ? rt.autoCleanup : autoCleanup;
    for (const convId of observedConversations) {
      if (targetCache?.hasActiveConversation(credSnap.owner, convId)) {
        targetCleanup.remove(credSnap.owner, convId);
      } else {
        targetCleanup.enqueue(credSnap.owner, convId);
      }
    }
    void targetCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(credSnap) });
  };

  const clearPrefixCache = (accountId = null) => {
    const dynamicRt = typeof getActiveRuntime === 'function' ? getActiveRuntime() : null;
    if (dynamicRt) {
      return dynamicRt.clearPrefixCache(accountId);
    }
    if (managedCleanup) {
      return managedCleanup.clearPrefixCache(accountId);
    }
    if (typeof accountId === 'string' && accountId) {
      const removed = continuationCache?.evictByAccount(accountId) ?? 0;
      autoCleanup.removeAccount(accountId);
      return removed;
    }
    return continuationCache?.clear() ?? 0;
  };

  const resolveOpaqueOwner = (token, epoch, runtime = null) => {
    if (runtime?.id) {
      return `oc:${runtime.id}:${epoch ?? 0}`;
    }
    if (epoch !== undefined && epoch !== null) {
      const owner = `oc:${epoch}`;
      if (lastEpochOwner && lastEpochOwner !== owner) {
        continuationCache?.evictByOwner(lastEpochOwner);
      }
      lastEpochOwner = owner;
      managedCleanup?.seenAccountIds.add(owner);
      return owner;
    }
    const digest = crypto.createHmac('sha256', tokenHmacSecret).update(token).digest('hex');
    const owner = `oc-tok:${digest}`;
    managedCleanup?.seenAccountIds.add(owner);
    return owner;
  };

  async function runWithRetry({
    rawBody,
    requestedModel,
    magpieEffort = '',
    signal,
    onDelta,
    onAttemptReset,
    getOutputCommitState,
    onModelResolved,
    onContinuationTurn,
    onObservedConversation,
    onResolvedCredential,
    onProviderAttempt,
  }) {
    let attempts = 0;
    let providerAttempts = 0;
    let recoveryCode;
    let recoveryReason;
    let authRefreshed = false;
    let pinnedAccountEpoch;
    let pinnedRuntime = null;
    let continuationTurn = null;
    let activeCanonical = null;
    let activeCanonicalModel = null;
    let activeCanonicalAuto = null;
    let activeOwner = null;

    const isCommitted = () => {
      const commitState = getOutputCommitState();
      return (
        commitState.publishedBytes > 0 ||
        commitState.toolCallCount > 0 ||
        commitState.streamCommitted === true
      );
    };

    const resolveVerifiedCredential = async ({ forceRefresh = false } = {}) => {
      let currentToken;
      let currentTier;
      let currentEpoch;
      let currentRuntime = null;
      try {
        const resolved = await resolveAccessToken({ signal, forceRefresh });
        if (typeof resolved === 'string') {
          currentToken = resolved;
          currentTier = getSubscriptionTier();
        } else {
          currentToken = resolved?.accessToken;
          currentTier = resolved?.subscriptionTier ?? getSubscriptionTier();
          currentEpoch = resolved?.accountEpoch;
          currentRuntime = resolved?.runtime ?? null;
        }
        if (typeof currentToken !== 'string' || !currentToken) {
          throw Object.assign(new Error('OAuth did not return a valid access token'), {
            code: 'OAUTH_REFRESH_FAILED',
            status: 401,
          });
        }
        // Pin retries and continuation fallbacks strictly to the original request's account runtime & epoch
        // so switching accounts or revoking a runtime never replays Account A's prompt to Account B.
        if (currentRuntime && !currentRuntime.isActive()) {
          throw Object.assign(new Error('Google Gemini account runtime was revoked; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        if (pinnedRuntime === null) {
          pinnedRuntime = currentRuntime;
        } else if (currentRuntime !== pinnedRuntime || !pinnedRuntime.isActive()) {
          throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        if (pinnedAccountEpoch === undefined) {
          pinnedAccountEpoch = currentEpoch;
        } else if (currentEpoch !== undefined && currentEpoch !== pinnedAccountEpoch) {
          if (lastEpochOwner) continuationCache?.evictByOwner(lastEpochOwner);
          throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        if (
          typeof getAccountEpoch === 'function' &&
          pinnedAccountEpoch !== undefined &&
          getAccountEpoch() !== pinnedAccountEpoch
        ) {
          if (lastEpochOwner) continuationCache?.evictByOwner(lastEpochOwner);
          throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
      } catch (err) {
        if (err?.code === 'OAUTH_LOGGED_OUT' || err?.code === 'OAUTH_ACCOUNT_CHANGED') {
          if (lastEpochOwner) {
            continuationCache?.evictByOwner(lastEpochOwner);
            lastEpochOwner = null;
          }
        }
        if (err?.code === 'REQUEST_DEADLINE' || signal?.reason?.code === 'REQUEST_DEADLINE') {
          throw Object.assign(new Error('Gemini turn timed out during auth.'), {
            code: 'NATIVE_TURN_TIMEOUT',
            status: 504,
          });
        }
        if (signal?.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError') {
          throw Object.assign(new Error('Request aborted'), {
            code: 'NATIVE_TURN_ABORTED',
            status: 499,
          });
        }
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 401;
        throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), {
          code: typeof err?.code === 'string' && err.code ? err.code : 'OAUTH_REFRESH_FAILED',
          status,
        });
      }
      // Free accounts may select only the free-tier models; anything else resolves to Auto.
      const effectiveModel = currentTier === 'free' ? freeTierEffectiveModel(requestedModel) : requestedModel;
      const isAuto = effectiveModel === 'gemini-auto';
      return { currentToken, currentTier, currentEpoch, currentRuntime, effectiveModel, isAuto };
    };

    const recordTurnConversation = (turnObj) => {
      const convId = turnObj?.conversationId ?? turnObj?.continuationHandle?.conversationId ?? null;
      if (convId) onObservedConversation?.(convId);
    };
    const recordTurnErrorConversation = (turnErr) => {
      const convId = turnErr?.conversationId ?? turnErr?.partialResult?.conversationId ?? null;
      if (convId) onObservedConversation?.(convId);
    };

    try {
      while (true) {
        let { currentToken, currentEpoch, currentRuntime, effectiveModel, isAuto } = await resolveVerifiedCredential({
          forceRefresh: authRefreshed,
        });

        // Compute effective model & gemini-auto AFTER resolving the active account's token and tier.
        const payload = { ...rawBody, model: effectiveModel };
        // Models without a caller-facing thinking control ignore caller thinking hints entirely:
        // skip effort normalization/validation (conflicting or unknown values are ignored, not rejected)
        // and strip every thinking field before canonicalization.
        if (ignoresThinkingInput(effectiveModel, { nativeTool: Boolean(payload.native_search || payload.native_youtube) })) {
          delete payload.thinking_level;
          delete payload.reasoning_effort;
          delete payload.reasoningEffort;
          delete payload.reasoning;
        } else {
          applyReasoningEffortInput(payload, magpieEffort);
        }
        onModelResolved?.(effectiveModel);

        const activeRt = currentRuntime || pinnedRuntime;
        const activeCache = activeRt
          ? (prefixCacheEnabled ? activeRt.ensureContinuationCache() : null)
          : continuationCache;
        const activeBlobCache = activeRt ? activeRt.blobCache : blobCache;
        const activeCleanup = activeRt ? activeRt.autoCleanup : autoCleanup;

        const resolvedOwner = resolveOpaqueOwner(currentToken, currentEpoch, activeRt);
        const isCredStillCurrent = () =>
          (!activeRt || activeRt.isActive()) &&
          (typeof getAccountEpoch !== 'function' ||
            pinnedAccountEpoch === undefined ||
            getAccountEpoch() === pinnedAccountEpoch);
        const credSnap = {
          token: currentToken,
          owner: resolvedOwner,
          isCurrent: isCredStillCurrent,
          runtime: activeRt,
        };
        onResolvedCredential?.(credSnap);
        void activeCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(credSnap) });

        let owner = resolvedOwner;
        if (activeCache) {
          if (
            !continuationTurn ||
            activeOwner !== owner ||
            activeCanonicalModel !== effectiveModel ||
            activeCanonicalAuto !== isAuto
          ) {
            continuationTurn?.dispose();
            activeCanonical = normalizeChatRequest(payload, {
              allowAutoModel: isAuto,
              defaultThinkingLevel: effectiveDefaultThinkingLevel,
            });
            activeCanonicalModel = effectiveModel;
            activeCanonicalAuto = isAuto;
            activeOwner = owner;
            continuationTurn = createContinuationTurn({
              cache: activeCache,
              enabled: true,
              isEnabled: () => prefixCacheEnabled && isCredStillCurrent(),
              canonical: activeCanonical,
              owner,
              partition: '',
              availableAccountIds: new Set([owner]),
              signal,
              fallbackCodes: PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
              delivery: {
                isReplayBlocked: () => isCommitted(),
                discard: () => {
                  onAttemptReset?.();
                },
              },
            });
            onContinuationTurn?.(continuationTurn, activeCanonical?.[CANONICAL_PROMPT_CHARS] ?? null);
          }
        }

        const resolvedClientInstanceId =
          activeRt?.clientInstanceId ??
          (typeof getClientInstanceId === 'function' ? getClientInstanceId() : null);
        const provider = new NativeDirectProvider(
          { getValidAccessToken: async () => currentToken },
          {
            openTurn: effectiveOpenTurn,
            ...(uploadImages ? { uploadImages } : {}),
            blobCache: activeBlobCache,
            ...(resolvedClientInstanceId ? { clientInstanceId: resolvedClientInstanceId } : {}),
            modelAlias: payload.model,
            allowAutoModel: isAuto,
            timeoutMs,
          },
        );

        try {
          let result;
          if (continuationTurn) {
            result = await continuationTurn.runAttempt({
              accountId: owner,
              recoveryCode,
              recoveryReason,
              onFallback: async ({ accountId: prevOwner }) => {
                // Re-resolve credentials before fallback replay so logout, account switches,
                // runtime revocation, or tier/model changes fail closed instead of replaying stale state.
                const next = await resolveVerifiedCredential({ forceRefresh: false });
                const nextOwner = resolveOpaqueOwner(next.currentToken, next.currentEpoch, next.currentRuntime || pinnedRuntime);
                if (
                  nextOwner !== prevOwner ||
                  next.effectiveModel !== effectiveModel ||
                  next.isAuto !== isAuto ||
                  (pinnedRuntime && (!pinnedRuntime.isActive() || next.currentRuntime !== pinnedRuntime))
                ) {
                  throw Object.assign(
                    new Error('Google Gemini account or model state changed before continuation fallback.'),
                    { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 },
                  );
                }
                currentToken = next.currentToken;
                onResolvedCredential?.({
                  token: currentToken,
                  owner: nextOwner,
                  isCurrent: isCredStillCurrent,
                  runtime: next.currentRuntime || pinnedRuntime,
                });
                return { accountId: nextOwner, canSeed: true };
              },
              dispatch: async (wireOptions) => {
                providerAttempts++;
                onProviderAttempt?.(providerAttempts);
                try {
                  const turnResult = await provider.runTurn(owner, activeCanonical, onDelta, {
                    preNormalized: true,
                    incrementalOutput: Boolean(payload.stream),
                    holdSoftErrorPrefix: Boolean(payload.stream),
                    includeThoughts: Boolean(streamThoughts),
                    deferToolCalls: true,
                    rejectParallelCallSalvage: true,
                    signal,
                    recoveryCode,
                    recoveryReason,
                    getOutputCommitState,
                    timeoutMs,
                    ...continuationProviderOptions(wireOptions),
                  });
                  recordTurnConversation(turnResult);
                  return turnResult;
                } catch (dispatchErr) {
                  recordTurnErrorConversation(dispatchErr);
                  throw dispatchErr;
                }
              },
            });
          } else {
            providerAttempts++;
            onProviderAttempt?.(providerAttempts);
            try {
              result = await provider.runTurn('opencode-session', payload, onDelta, {
                incrementalOutput: Boolean(payload.stream),
                holdSoftErrorPrefix: Boolean(payload.stream),
                includeThoughts: Boolean(streamThoughts),
                deferToolCalls: true,
                rejectParallelCallSalvage: true,
                defaultThinkingLevel: effectiveDefaultThinkingLevel,
                signal,
                recoveryCode,
                recoveryReason,
                getOutputCommitState,
                timeoutMs,
              });
              recordTurnConversation(result);
            } catch (dispatchErr) {
              recordTurnErrorConversation(dispatchErr);
              throw dispatchErr;
            }
          }
          return {
            result,
            continuationTurn,
            canonicalPromptChars: activeCanonical?.[CANONICAL_PROMPT_CHARS] ?? null,
            providerAttempts,
          };
        } catch (err) {
          if (err?.code === 'NATIVE_TURN_TIMEOUT' && err.nativeEvidence?.phase) {
            err.message = `Gemini turn timed out during ${err.nativeEvidence.phase}.`;
          }
          if (err?.code === 'NATIVE_QUOTA_EXHAUSTED') {
            const cachedUsageWindows =
              typeof credSnap?.runtime?.getCachedUsage === 'function'
                ? credSnap.runtime.getCachedUsage()
                : typeof getCachedUsage === 'function' && credSnap?.isCurrent?.() !== false
                  ? getCachedUsage()
                  : null;
            err.retryAfterSeconds = resolveQuotaRetryAfterSeconds(err, {
              effectiveModel: payload.model,
              cachedUsageWindows,
              nowMs: now(),
            });
          }
          const committed = isCommitted();
          if (!committed && !signal?.aborted) {
            if ((err?.code === 'NATIVE_PERMISSION_OR_AUTH' || err?.code === 'NATIVE_AUTH_REJECTED') && !authRefreshed) {
              authRefreshed = true;
              onAttemptReset?.();
              continue;
            }
            const kind = automaticRecoveryKind(err, payload.model, { allowAutoModel: isAuto });
            const maxRetries = maxAutomaticRecoveryRetries(kind, effectiveMaxRecoveryRetries);
            if (kind && kind !== 'quota' && attempts < maxRetries) {
              attempts++;
              recoveryCode = err.code;
              recoveryReason = err.toolProtocolReason ?? err.nativeEvidence?.toolProtocolReason ?? null;
              onAttemptReset?.();
              continue;
            }
            if (kind && kind !== 'quota' && kind !== 'transport' && attempts >= maxRetries) {
              err.recoveryExhausted = true;
            }
          }
          throw err;
        }
      }
    } catch (err) {
      continuationTurn?.dispose();
      if (err && typeof err === 'object' && providerAttempts > 0) {
        err.providerAttempts = providerAttempts;
      }
      throw err;
    }
  }

  const openCodeGeminiFetch = async function openCodeGeminiFetch(input, init = {}) {
    const rawUrl = getRequestUrl(input);
    let pathname = '';
    try {
      pathname = new URL(rawUrl).pathname;
    } catch {
      return fallbackFetch(input, init);
    }

    if (!pathname.endsWith('/chat/completions')) {
      return fallbackFetch(input, init);
    }

    const callerSignal = getRequestSignal(input, init);
    let rawBody;
    const magpieEffort = getRequestHeader(input, init, 'x-magpie-effort');
    try {
      rawBody = await readRequestJson(input, init);
      normalizeMediaParts(rawBody);
    } catch (err) {
      return jsonErrorResponse(Object.assign(err, {
        code: err?.code || 'INVALID_JSON',
        status: err?.status || 400,
      }));
    }

    const requestedModel = normalizeOpenCodeModelId(rawBody?.model);

    const stream = Boolean(rawBody?.stream);
    const includeUsage = Boolean(rawBody?.stream_options?.include_usage);
    const promptChars = measurePromptChars(rawBody || {});
    const { imageCount } = measurePromptImagePayload(rawBody || {});
    const created = Math.floor(Date.now() / 1000);
    const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;

    const resolveEffectivePromptChars = (turn, canonicalChars) => (
      turn?.active &&
      turn.status !== 'bypass' &&
      Number.isFinite(canonicalChars) &&
      canonicalChars > 0
        ? canonicalChars
        : promptChars
    );

    if (!stream) {
      let effectiveModel = requestedModel;
      let activeTurn = null;
      const observedConversations = new Set();
      let latestCred = null;
      const jsonAbort = new AbortController();
      const onCallerAbort = () => jsonAbort.abort(callerSignal?.reason ?? new Error('Request aborted'));
      if (callerSignal?.aborted) {
        onCallerAbort();
      } else {
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      }
      let jsonDeadlineTimer = null;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        jsonDeadlineTimer = setTimeout(() => {
          jsonAbort.abort(Object.assign(new Error('OpenCode request timeout'), { code: 'REQUEST_DEADLINE', status: 504 }));
        }, timeoutMs);
        jsonDeadlineTimer.unref?.();
      }
      try {
        const { result, continuationTurn, canonicalPromptChars, providerAttempts } = await runWithRetry({
          rawBody,
          requestedModel,
          magpieEffort,
          signal: jsonAbort.signal,
          onDelta: () => {},
          getOutputCommitState: () => ({ publishedBytes: 0, toolCallCount: 0, streamCommitted: false }),
          onModelResolved: (m) => { effectiveModel = m; },
          onContinuationTurn: (t) => { activeTurn = t; },
          onObservedConversation: (convId) => { observedConversations.add(convId); },
          onResolvedCredential: (credSnap) => { latestCred = credSnap; },
        });
        activeTurn = continuationTurn;
        if (result?.continuationHandle?.conversationId) {
          observedConversations.add(result.continuationHandle.conversationId);
        }
        const response = buildJsonCompletionResponse({
          result,
          completionId,
          created,
          effectiveModel,
          effectivePromptChars: resolveEffectivePromptChars(continuationTurn, canonicalPromptChars),
          imageCount,
          continuationTurn,
          providerAttempts,
        });
        continuationTurn?.commit(result, { incomplete: Boolean(result.incomplete) });
        return response;
      } catch (err) {
        if (jsonAbort.signal.reason?.code === 'REQUEST_DEADLINE') {
          return jsonErrorResponse(Object.assign(new Error(err?.message || 'OpenCode request timeout'), {
            code: 'NATIVE_TURN_TIMEOUT',
            status: 504,
            ...(Number.isSafeInteger(err?.providerAttempts) && err.providerAttempts > 0
              ? { providerAttempts: err.providerAttempts }
              : {}),
          }));
        }
        return jsonErrorResponse(err);
      } finally {
        if (jsonDeadlineTimer) clearTimeout(jsonDeadlineTimer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        activeTurn?.dispose();
        reconcileObservedConversations(observedConversations, latestCred);
      }
    }

    return await createOpenCodeSseResponse({
      runWithRetry,
      rawBody,
      requestedModel,
      magpieEffort,
      callerSignal,
      timeoutMs,
      keepaliveMs,
      sseHighWaterBytes,
      sseMaxBufferedBytes,
      ssePrefixBufferBytes: effectiveSsePrefixBufferBytes,
      streamThoughts,
      includeUsage,
      promptChars,
      imageCount,
      created,
      completionId,
      resolveEffectivePromptChars,
      reconcileObservedConversations,
    });
  };

  openCodeGeminiFetch.clearPrefixCache = clearPrefixCache;
  openCodeGeminiFetch.getAutoCleanupSnapshot = () => {
    const dynamicRt = typeof getActiveRuntime === 'function' ? getActiveRuntime() : null;
    return (dynamicRt ? dynamicRt.autoCleanup : autoCleanup).snapshot();
  };
  openCodeGeminiFetch.clearAllConversations = (opts = {}) =>
    clearAllGeminiConversations({
      getAccessToken: async () => {
        const resolved = await resolveAccessToken({});
        return typeof resolved === 'string' ? resolved : resolved?.accessToken;
      },
      continuationCache: (typeof getActiveRuntime === 'function' ? getActiveRuntime()?.continuationCache : null) || continuationCache,
      clearPrefixCache,
      ...opts,
    });

  return openCodeGeminiFetch;
}
