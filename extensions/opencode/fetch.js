import crypto from 'node:crypto';
import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { TOOL_ERRORS, automaticRecoveryKind as defaultAutomaticRecoveryKind } from '../../src/gateway/automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from '../../src/gateway/output-recovery.mjs';
import { ContinuationCache } from '../../src/gateway/continuation-cache.mjs';
import {
  PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
  createContinuationTurn,
  parseOptOutBooleanEnv,
} from '../../src/gateway/continuation-turn.mjs';
import {
  clearAllNativeConversations as defaultClearAllNativeConversations,
  deleteNativeConversation as defaultDeleteNativeConversation,
} from '../../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.mjs';
import { measurePromptImagePayload, estimateUsage } from '../../src/openai-usage.mjs';
import {
  CANONICAL_PROMPT_CHARS,
  REASONING_EFFORT_LEVELS,
  freeTierEffectiveModel,
  ignoresThinkingInput,
  normalizeChatRequest,
  toChatAnnotations,
} from '../../src/openai-contract.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import { normalizeOpenCodeModelId } from './models.js';
import { normalizeMediaParts } from './media.js';

const KEEPALIVE_INTERVAL_MS = 15_000;
export const DEFAULT_OPENCODE_TIMEOUT_MS = 300_000;
const DEFAULT_TIMEOUT_MS = DEFAULT_OPENCODE_TIMEOUT_MS;
const DEFAULT_SSE_HIGH_WATER_BYTES = 256 * 1024;
const DEFAULT_SSE_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

const NON_RETRYABLE_ERROR_CODES = new Set([
  'NATIVE_PRECONDITION_REQUIRED',
  'MODEL_DOWNGRADE_REJECTED',
  'NATIVE_RESPONSE_REFUSED',
  'NATIVE_ASYNC_RESPONSE_UNSUPPORTED',
  'NATIVE_DEEP_THINK_UNSUPPORTED',
  'OAUTH_LOGGED_OUT',
  'OAUTH_REFRESH_FAILED',
  'OAUTH_ACCOUNT_CHANGED',
]);

function jsonErrorResponse(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'UPSTREAM_ERROR';
  // Standalone OpenCode bridge maps deterministic precondition failures to 412 so AI SDK does not
  // waste retries on 5xx; shared gateway /v1/* keeps its documented 502 contract unchanged.
  const status = code === 'NATIVE_PRECONDITION_REQUIRED'
    ? 412
    : Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
      ? error.status
      : code === 'NATIVE_PERMISSION_OR_AUTH' ||
          code === 'OAUTH_REFRESH_FAILED' ||
          code === 'OAUTH_LOGGED_OUT' ||
          code === 'OAUTH_ACCOUNT_CHANGED'
        ? 401
        : code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'NATIVE_QUOTA_INSUFFICIENT'
          ? 429
          : 502;
  const type = status === 429
    ? 'rate_limit_error'
    : status === 401 || status === 403
      ? 'authentication_error'
      : status >= 500
        ? 'server_error'
        : 'invalid_request_error';
  const upstreamMessage = extractSafeUpstreamMessage(error, { singleLine: true });
  const message = code === 'NATIVE_PRECONDITION_REQUIRED'
    ? `[${code}] Google rejected this request as a precondition failure${upstreamMessage ? ` (upstream: ${upstreamMessage})` : ''}. Try gemini-app/gemini-auto to check whether an explicit model mode is restricted, or if native Gemini Terms of Service have not been accepted, run /connect again (with GEMINI_OPENCODE_ACCEPT_TERMS unset or 1) or accept terms in the official Gemini mobile app.`
    : code === 'MODEL_DOWNGRADE_REJECTED'
      ? `[${code}] Google downgraded the requested model to Auto${upstreamMessage ? ` (upstream: ${upstreamMessage})` : ''}. Ensure Gemini History is enabled at https://myactivity.google.com/product/gemini (Google forces Auto when History is off), check account plan eligibility, or switch to gemini-app/gemini-auto.`
      : upstreamMessage
        ? `${code} (upstream: ${upstreamMessage})`
        : error?.message || code;
  const headers = { 'content-type': 'application/json' };
  if (status === 413 || NON_RETRYABLE_ERROR_CODES.has(code)) {
    headers['x-should-retry'] = 'false';
  }
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code,
        param: error?.param ?? null,
      },
    }),
    {
      status,
      headers,
    },
  );
}

function measurePromptChars(payload) {
  if (!Array.isArray(payload?.messages)) return 0;
  let total = 0;
  for (const m of payload.messages) {
    if (typeof m?.content === 'string') total += m.content.length;
    else if (Array.isArray(m?.content)) {
      for (const p of m.content) {
        if (typeof p?.text === 'string') total += p.text.length;
      }
    }
    if (Array.isArray(m?.tool_calls)) {
      total += JSON.stringify(m.tool_calls).length;
    }
  }
  if (Array.isArray(payload?.tools) && payload.tools.length) {
    total += JSON.stringify(payload.tools).length;
  }
  return total;
}

async function readRequestJson(input, init) {
  if (typeof init?.body === 'string') return JSON.parse(init.body);
  if (init?.body instanceof Uint8Array) return JSON.parse(Buffer.from(init.body).toString('utf8'));
  if (init?.body instanceof ArrayBuffer) return JSON.parse(Buffer.from(init.body).toString('utf8'));
  if (input instanceof Request) return await input.clone().json();
  throw Object.assign(new Error('Expected JSON request body'), { code: 'INVALID_JSON', status: 400 });
}

function getRequestUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

function getRequestSignal(input, init) {
  return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}

function getRequestHeader(input, init, name) {
  const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (!headers) return '';
  try {
    return String(new Headers(headers).get(name) ?? '').trim();
  } catch {
    return '';
  }
}

// Map Magpie's selected variant effort (x-magpie-effort) and OpenCode's variant
// option casing into the canonical reasoning_effort field this plugin accepts.
function applyReasoningEffortInput(rawBody, magpieEffort) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return rawBody;

  if (Object.hasOwn(rawBody, 'reasoningEffort')) {
    const rawCamel = rawBody.reasoningEffort;
    delete rawBody.reasoningEffort;
    if (rawCamel !== undefined) {
      const camelEffort =
        typeof rawCamel === 'string' && rawCamel.length <= 32 ? rawCamel.trim().toLowerCase() : rawCamel;
      if (rawBody.reasoning_effort === undefined) {
        rawBody.reasoning_effort = camelEffort;
      } else {
        const existing =
          typeof rawBody.reasoning_effort === 'string' && rawBody.reasoning_effort.length <= 32
            ? rawBody.reasoning_effort.trim().toLowerCase()
            : rawBody.reasoning_effort;
        if (existing !== camelEffort) {
          throw Object.assign(new Error('Conflicting reasoning_effort and reasoningEffort values'), {
            code: 'CONFLICTING_THINKING_SETTINGS',
            status: 400,
            param: 'reasoning_effort',
          });
        }
        rawBody.reasoning_effort = existing;
      }
    }
  }

  const effort = typeof magpieEffort === 'string' ? magpieEffort.trim().toLowerCase() : '';
  if (effort) {
    if (!Object.hasOwn(REASONING_EFFORT_LEVELS, effort)) {
      throw Object.assign(new Error('Invalid reasoning effort'), {
        code: 'INVALID_REASONING_EFFORT',
        status: 400,
        param: 'reasoning_effort',
      });
    }
    if (
      rawBody.reasoning_effort === undefined ||
      (typeof rawBody.reasoning_effort === 'string' && rawBody.reasoning_effort.length <= 32)
    ) {
      rawBody.reasoning_effort = effort;
    }
    if (rawBody.reasoning && typeof rawBody.reasoning === 'object' && !Array.isArray(rawBody.reasoning)) {
      if (
        rawBody.reasoning.effort === undefined ||
        (typeof rawBody.reasoning.effort === 'string' && rawBody.reasoning.effort.length <= 32)
      ) {
        rawBody.reasoning = { ...rawBody.reasoning, effort };
      }
    }
    // Only clear valid synchronous thinking_level values (0, 1, 2, 4 per openai-contract.mjs);
    // leave invalid values (including 3 / Deep Think) intact so core thinkingSettings() rejects them.
    if (
      rawBody.thinking_level === 0 ||
      rawBody.thinking_level === 1 ||
      rawBody.thinking_level === 2 ||
      rawBody.thinking_level === 4
    ) {
      delete rawBody.thinking_level;
    }
  }

  return rawBody;
}

export function resolveOpenCodeAutoDeleteConversations(env = process.env) {
  return parseOptOutBooleanEnv(env?.GEMINI_AUTO_DELETE_CONVERSATIONS);
}

export function createOpenCodeAutoCleanup({
  env = process.env,
  autoDeleteConversations = undefined,
  openTurn = defaultOpenDirectTurn,
  deleteConversation = undefined,
  getContinuationCache = () => null,
} = {}) {
  const isEnabled = () =>
    autoDeleteConversations !== undefined
      ? Boolean(autoDeleteConversations)
      : resolveOpenCodeAutoDeleteConversations(env);
  const effectiveDeleteConversation =
    deleteConversation ??
    (openTurn === defaultOpenDirectTurn ? defaultDeleteNativeConversation : async () => ({ ok: true }));
  const seenAccountIds = new Set();

  let ownedCache = null;
  const resolveCache = () => getContinuationCache() || ownedCache;

  const autoCleanup = createConversationAutoCleanup({
    enabled: true,
    isEnabled,
    deleteConversation: effectiveDeleteConversation,
    isActiveConvId: (accountId, convId) => Boolean(resolveCache()?.hasActiveConversation(accountId, convId)),
  });

  const createContinuationCache = (options = {}) => {
    ownedCache = new ContinuationCache({
      ...options,
      onRetire: (ev) => {
        if (ev?.accountId) seenAccountIds.add(ev.accountId);
        autoCleanup.enqueue(ev?.accountId, ev?.conversationId);
        options?.onRetire?.(ev);
      },
    });
    return ownedCache;
  };

  const clearPrefixCache = (accountId = null) => {
    const cache = resolveCache();
    if (typeof accountId === 'string' && accountId) {
      const removed = cache?.evictByAccount(accountId) ?? 0;
      autoCleanup.removeAccount(accountId);
      return removed;
    }
    const removed = cache?.clear() ?? 0;
    for (const id of seenAccountIds) {
      autoCleanup.removeAccount(id);
    }
    seenAccountIds.clear();
    return removed;
  };

  return {
    autoCleanup,
    seenAccountIds,
    isEnabled,
    createContinuationCache,
    clearPrefixCache,
  };
}

export async function clearAllGeminiConversations({
  getAccessToken,
  accessToken,
  continuationCache = null,
  clearPrefixCache = null,
  excludeIds = null,
  concurrency = 3,
  delayMs = 150,
  maxPages = 50,
  maxConversations = 5000,
  signal,
  timeoutMs = 10000,
  connect,
  clearAll = defaultClearAllNativeConversations,
} = {}) {
  const effectiveGetAccessToken =
    typeof getAccessToken === 'function'
      ? getAccessToken
      : typeof accessToken === 'string' && accessToken
        ? async () => accessToken
        : null;

  if (typeof clearPrefixCache === 'function') {
    clearPrefixCache();
  } else if (continuationCache && typeof continuationCache.clear === 'function') {
    continuationCache.clear();
  }

  return await clearAll({
    getAccessToken: effectiveGetAccessToken,
    excludeIds,
    concurrency,
    delayMs,
    maxPages,
    maxConversations,
    signal,
    timeoutMs,
    ...(connect ? { connect } : {}),
  });
}

export function createOpenCodeFetch({
  resolveAccessToken,
  getSubscriptionTier = () => 'unknown',
  getAccountEpoch = null,
  openTurn = defaultOpenDirectTurn,
  uploadImages,
  automaticRecoveryKind = defaultAutomaticRecoveryKind,
  fallbackFetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  keepaliveMs = KEEPALIVE_INTERVAL_MS,
  sseHighWaterBytes = DEFAULT_SSE_HIGH_WATER_BYTES,
  sseMaxBufferedBytes = DEFAULT_SSE_MAX_BUFFERED_BYTES,
  streamThoughts = false,
  prefixCache = true,
  continuationCache: providedContinuationCache = null,
  autoDeleteConversations = undefined,
  deleteConversation = undefined,
  autoCleanup: providedAutoCleanup = null,
  env = process.env,
} = {}) {
  if (typeof resolveAccessToken !== 'function') {
    throw new TypeError('resolveAccessToken is required');
  }
  const blobCache = createImageBlobCache();
  const prefixCacheEnabled = Boolean(prefixCache);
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
    if (typeof credSnap.isCurrent === 'function' && !credSnap.isCurrent()) return null;
    return credSnap.token || null;
  };

  const reconcileObservedConversations = (observedConversations, credSnap) => {
    if (!credSnap) return;
    for (const convId of observedConversations) {
      if (continuationCache?.hasActiveConversation(credSnap.owner, convId)) {
        autoCleanup.remove(credSnap.owner, convId);
      } else {
        autoCleanup.enqueue(credSnap.owner, convId);
      }
    }
    void autoCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(credSnap) });
  };

  const clearPrefixCache = (accountId = null) => {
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

  const resolveOpaqueOwner = (token, epoch) => {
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
    getOutputCommitState,
    onModelResolved,
    onContinuationTurn,
    onObservedConversation,
    onResolvedCredential,
  }) {
    let attempts = 0;
    let recoveryCode;
    let recoveryReason;
    let authRefreshed = false;
    let pinnedAccountEpoch;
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
      try {
        const resolved = await resolveAccessToken({ signal, forceRefresh });
        if (typeof resolved === 'string') {
          currentToken = resolved;
          currentTier = getSubscriptionTier();
        } else {
          currentToken = resolved?.accessToken;
          currentTier = resolved?.subscriptionTier ?? getSubscriptionTier();
          currentEpoch = resolved?.accountEpoch;
        }
        if (typeof currentToken !== 'string' || !currentToken) {
          throw Object.assign(new Error('OAuth did not return a valid access token'), {
            code: 'OAUTH_REFRESH_FAILED',
            status: 401,
          });
        }
        // Pin retries and continuation fallbacks strictly to the original request's account epoch
        // so switching accounts never replays Account A's prompt to Account B or reuses revoked credentials.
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
      return { currentToken, currentTier, currentEpoch, effectiveModel, isAuto };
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
        let { currentToken, currentEpoch, effectiveModel, isAuto } = await resolveVerifiedCredential({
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

        const resolvedOwner = resolveOpaqueOwner(currentToken, currentEpoch);
        const isCredStillCurrent = () =>
          typeof getAccountEpoch !== 'function' ||
          pinnedAccountEpoch === undefined ||
          getAccountEpoch() === pinnedAccountEpoch;
        const credSnap = { token: currentToken, owner: resolvedOwner, isCurrent: isCredStillCurrent };
        onResolvedCredential?.(credSnap);
        void autoCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(credSnap) });

        let owner = resolvedOwner;
        if (continuationCache) {
          if (
            !continuationTurn ||
            activeOwner !== owner ||
            activeCanonicalModel !== effectiveModel ||
            activeCanonicalAuto !== isAuto
          ) {
            continuationTurn?.dispose();
            activeCanonical = normalizeChatRequest(payload, { allowAutoModel: isAuto });
            activeCanonicalModel = effectiveModel;
            activeCanonicalAuto = isAuto;
            activeOwner = owner;
            continuationTurn = createContinuationTurn({
              cache: continuationCache,
              enabled: true,
              isEnabled: () =>
                prefixCacheEnabled &&
                (typeof getAccountEpoch !== 'function' ||
                  pinnedAccountEpoch === undefined ||
                  getAccountEpoch() === pinnedAccountEpoch),
              canonical: activeCanonical,
              owner,
              partition: '',
              availableAccountIds: new Set([owner]),
              signal,
              fallbackCodes: PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
              delivery: {
                isReplayBlocked: () => isCommitted(),
                discard: () => {},
              },
            });
            onContinuationTurn?.(continuationTurn, activeCanonical?.[CANONICAL_PROMPT_CHARS] ?? null);
          }
        }

        const provider = new NativeDirectProvider(
          { getValidAccessToken: async () => currentToken },
          {
            openTurn,
            ...(uploadImages ? { uploadImages } : {}),
            blobCache,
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
                // or tier/model changes fail closed instead of replaying with a stale token.
                const next = await resolveVerifiedCredential({ forceRefresh: false });
                const nextOwner = resolveOpaqueOwner(next.currentToken, next.currentEpoch);
                if (
                  nextOwner !== prevOwner ||
                  next.effectiveModel !== effectiveModel ||
                  next.isAuto !== isAuto
                ) {
                  throw Object.assign(
                    new Error('Google Gemini account or model state changed before continuation fallback.'),
                    { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 },
                  );
                }
                currentToken = next.currentToken;
                onResolvedCredential?.({ token: currentToken, owner: nextOwner, isCurrent: isCredStillCurrent });
                return { accountId: nextOwner, canSeed: true };
              },
              dispatch: async (wireOptions) => {
                try {
                  const turnResult = await provider.runTurn(owner, activeCanonical, onDelta, {
                    preNormalized: true,
                    incrementalOutput: Boolean(payload.stream),
                    includeThoughts: Boolean(streamThoughts),
                    deferToolCalls: true,
                    signal,
                    recoveryCode,
                    recoveryReason,
                    getOutputCommitState,
                    timeoutMs,
                    ...(wireOptions.wireMessages ? { wireMessages: wireOptions.wireMessages } : {}),
                    ...(wireOptions.continuation ? { continuation: wireOptions.continuation } : {}),
                    captureContinuation: wireOptions.captureContinuation,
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
            try {
              result = await provider.runTurn('opencode-session', payload, onDelta, {
                incrementalOutput: Boolean(payload.stream),
                includeThoughts: Boolean(streamThoughts),
                deferToolCalls: true,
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
          };
        } catch (err) {
          if (err?.code === 'NATIVE_TURN_TIMEOUT' && err.nativeEvidence?.phase) {
            err.message = `Gemini turn timed out during ${err.nativeEvidence.phase}.`;
          }
          const committed = isCommitted();
          if (!committed && !signal?.aborted) {
            if ((err?.code === 'NATIVE_PERMISSION_OR_AUTH' || err?.code === 'NATIVE_AUTH_REJECTED') && !authRefreshed) {
              authRefreshed = true;
              continue;
            }
            const kind = automaticRecoveryKind(err, payload.model, { allowAutoModel: isAuto });
            const maxRetries = kind === 'tool_protocol' || kind === 'structured_output' ? 2 : 1;
            if (kind && kind !== 'quota' && attempts < maxRetries) {
              attempts++;
              recoveryCode = err.code;
              recoveryReason = err.toolProtocolReason ?? err.nativeEvidence?.toolProtocolReason ?? null;
              continue;
            }
          }
          throw err;
        }
      }
    } catch (err) {
      continuationTurn?.dispose();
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
    let effectiveModel = requestedModel;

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
        const { result, continuationTurn, canonicalPromptChars } = await runWithRetry({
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
        const outputBytes = Buffer.byteLength(
          (result.reasoning_content || '') +
            (result.content || '') +
            (result.calls?.length ? JSON.stringify(result.calls) : ''),
          'utf8',
        );
        const effectivePromptChars = resolveEffectivePromptChars(continuationTurn, canonicalPromptChars);
        const usage = estimateUsage({
          promptChars: effectivePromptChars,
          imageCount,
          outputBytes,
          cachedPromptChars: continuationTurn?.cachedPromptChars ?? 0,
        });
        const finishReason = result.incomplete ? null : result.calls?.length ? 'tool_calls' : 'stop';
        const message = {
          role: 'assistant',
          content: result.calls?.length && !result.content ? null : (result.content || ''),
          ...(typeof result.reasoning_content === 'string' && result.reasoning_content.length > 0
            ? { reasoning_content: result.reasoning_content }
            : {}),
          ...(result.calls?.length ? { tool_calls: result.calls } : {}),
          ...(result.annotations?.length ? { annotations: toChatAnnotations(result.annotations) } : {}),
        };
        const headers = { 'content-type': 'application/json' };
        if (continuationTurn?.status) {
          headers['x-gemini-prefix-cache'] = continuationTurn.status;
          if (continuationTurn.status === 'bypass' && continuationTurn.bypassReason) {
            headers['x-gemini-prefix-cache-reason'] = continuationTurn.bypassReason;
          }
        }
        const responseBody = JSON.stringify({
          id: result.id || completionId,
          object: 'chat.completion',
          created,
          model: result.model || effectiveModel,
          ...(result.incomplete ? { status: 'incomplete', incomplete_details: result.incompleteDetails ?? { reason: 'interrupted' } } : {}),
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage,
        });
        continuationTurn?.commit(result, { incomplete: Boolean(result.incomplete) });
        return new Response(responseBody, { status: 200, headers });
      } catch (err) {
        if (jsonAbort.signal.reason?.code === 'REQUEST_DEADLINE') {
          return jsonErrorResponse(Object.assign(new Error(err?.message || 'OpenCode request timeout'), {
            code: 'NATIVE_TURN_TIMEOUT',
            status: 504,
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

    // Streaming SSE response: defer HTTP 200 headers until first verified output (or completion)
    // so pre-output validation / auth / upstream errors return genuine 4xx/5xx JSON responses,
    // and link ReadableStream.cancel() to abort the underlying Google HTTP/2 turn.
    const encoder = new TextEncoder();
    const streamAbort = new AbortController();
    const onCallerAbort = () => streamAbort.abort(callerSignal?.reason || new Error('Aborted'));
    if (callerSignal) {
      if (callerSignal.aborted) streamAbort.abort(callerSignal.reason);
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let resolveStart;
    let rejectStart;
    let startSettled = false;
    const startGate = new Promise((resolve, reject) => {
      resolveStart = () => {
        if (!startSettled) {
          startSettled = true;
          resolve();
        }
      };
      rejectStart = (err) => {
        if (!startSettled) {
          startSettled = true;
          reject(err);
        }
      };
    });

    const highWaterBytes = Number.isSafeInteger(sseHighWaterBytes) && sseHighWaterBytes > 0
      ? sseHighWaterBytes
      : DEFAULT_SSE_HIGH_WATER_BYTES;
    const maxBufferedBytes = Number.isSafeInteger(sseMaxBufferedBytes) && sseMaxBufferedBytes >= highWaterBytes
      ? sseMaxBufferedBytes
      : Math.max(DEFAULT_SSE_MAX_BUFFERED_BYTES, highWaterBytes);

    const pendingChunks = [];
    let pendingHead = 0;
    let pendingBytes = 0;
    let streamController = null;
    let streamReady = false;
    let streamEnded = false;
    let streamClosed = false;
    let streamError = null;
    let drainWaiters = [];
    let publishedBytes = 0;
    let publishedThoughtBytes = 0;
    let toolCallCount = 0;
    let sentRole = false;
    let emittedAny = false;
    let keepaliveTimer = null;
    let deadlineTimer = null;

    const currentQueuedBytes = () => {
      const ctrlQueued = streamController
        ? Math.max(0, highWaterBytes - (streamController.desiredSize ?? highWaterBytes))
        : 0;
      return pendingBytes + ctrlQueued;
    };

    const wakeDrainWaiters = () => {
      if (!drainWaiters.length) return;
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    };

    const cleanup = () => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
      streamAbort.signal.removeEventListener('abort', wakeDrainWaiters);
    };
    streamAbort.signal.addEventListener('abort', wakeDrainWaiters, { once: true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      deadlineTimer = setTimeout(() => {
        streamAbort.abort(
          Object.assign(new Error('OpenCode stream timeout'), { code: 'REQUEST_DEADLINE', status: 504 }),
        );
      }, timeoutMs);
      deadlineTimer.unref?.();
    }

    const abortSlowConsumer = (err) => {
      if (!streamClosed) {
        streamClosed = true;
        streamError = err;
        pendingChunks.length = 0;
        pendingHead = 0;
        pendingBytes = 0;
        cleanup();
        if (streamController) {
          try {
            streamController.error(err);
          } catch {}
        }
        streamAbort.abort(err);
      }
      wakeDrainWaiters();
    };

    const flushPending = () => {
      while (
        streamController &&
        !streamClosed &&
        pendingHead < pendingChunks.length &&
        (streamController.desiredSize ?? 1) > 0
      ) {
        const chunk = pendingChunks[pendingHead];
        pendingChunks[pendingHead++] = undefined;
        pendingBytes = Math.max(0, pendingBytes - chunk.byteLength);
        try {
          streamController.enqueue(chunk);
        } catch {
          streamClosed = true;
          pendingChunks.length = 0;
          pendingHead = 0;
          pendingBytes = 0;
          cleanup();
          streamAbort.abort(new Error('Stream consumer closed'));
          break;
        }
      }
      if (pendingHead >= pendingChunks.length) {
        pendingChunks.length = 0;
        pendingHead = 0;
      } else if (pendingHead > 64 && pendingHead * 2 >= pendingChunks.length) {
        pendingChunks.splice(0, pendingHead);
        pendingHead = 0;
      }
      if (streamEnded && !streamClosed && streamController && pendingHead >= pendingChunks.length) {
        streamClosed = true;
        try {
          streamController.close();
        } catch {}
      }
      if (streamClosed || currentQueuedBytes() < highWaterBytes) {
        wakeDrainWaiters();
      }
    };

    const waitForDrain = () => {
      if (streamClosed || !streamReady || streamAbort.signal.aborted || currentQueuedBytes() < highWaterBytes) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        drainWaiters.push(resolve);
      });
    };

    const pushSse = (text, { keepalive = false } = {}) => {
      if (streamClosed) return Promise.resolve();
      if (keepalive && currentQueuedBytes() > 0) {
        // Coalesce/skip keepalive comments when data or a prior keepalive is already buffered.
        return Promise.resolve();
      }
      const bytes = encoder.encode(text);
      if (!keepalive && currentQueuedBytes() + bytes.byteLength > maxBufferedBytes) {
        const err = Object.assign(
          new Error(`SSE consumer buffer exceeded ${maxBufferedBytes} byte limit`),
          { code: 'SLOW_CONSUMER_BUFFER_LIMIT', status: 503 },
        );
        abortSlowConsumer(err);
        throw err;
      }
      if (streamController && pendingHead >= pendingChunks.length && (streamController.desiredSize ?? 1) > 0) {
        try {
          streamController.enqueue(bytes);
        } catch {
          streamClosed = true;
          cleanup();
          streamAbort.abort(new Error('Stream consumer closed'));
          wakeDrainWaiters();
          return Promise.resolve();
        }
      } else {
        pendingChunks.push(bytes);
        pendingBytes += bytes.byteLength;
        if (streamController) flushPending();
      }
      return keepalive ? Promise.resolve() : waitForDrain();
    };

    const finishSse = () => {
      cleanup();
      streamEnded = true;
      if (streamController) {
        flushPending();
      }
      wakeDrainWaiters();
    };

    const sendDeltaChunk = (delta, finishReason = null, extra = {}) => {
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(includeUsage ? { usage: null } : {}),
        ...extra,
      };
      return pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const sendUsageChunk = (usage) => {
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [],
        usage,
      };
      return pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const ensureRoleSent = () => {
      if (!sentRole) {
        sendDeltaChunk({ role: 'assistant' }, null);
        sentRole = true;
        resolveStart();
        if (keepaliveMs > 0 && !keepaliveTimer) {
          keepaliveTimer = setInterval(() => {
            pushSse(': keepalive\n\n', { keepalive: true });
          }, keepaliveMs);
          keepaliveTimer.unref?.();
        }
      }
    };

    let activeStreamContinuationTurn = null;
    let effectiveStreamPromptChars = promptChars;
    const observedStreamConversations = new Set();
    let latestStreamCred = null;

    (async () => {
      try {
        const { result, continuationTurn, canonicalPromptChars } = await runWithRetry({
          rawBody,
          requestedModel,
          magpieEffort,
          signal: streamAbort.signal,
          getOutputCommitState: () => ({ publishedBytes, toolCallCount, streamCommitted: sentRole }),
          onModelResolved: (m) => { effectiveModel = m; },
          onContinuationTurn: (t, canonicalChars) => {
            activeStreamContinuationTurn = t;
            effectiveStreamPromptChars = resolveEffectivePromptChars(t, canonicalChars);
          },
          onObservedConversation: (convId) => { observedStreamConversations.add(convId); },
          onResolvedCredential: (credSnap) => { latestStreamCred = credSnap; },
          onDelta: async (ev) => {
            if (!ev || typeof ev !== 'object') return;
            if (ev.reset) {
              if (!emittedAny && !sentRole) return;
              throw Object.assign(
                new Error('Upstream stream reset after output already started'),
                { code: 'NON_MONOTONIC_NATIVE_RESPONSE' },
              );
            }
            if (streamThoughts && typeof ev.reasoning_content === 'string' && ev.reasoning_content.length > 0) {
              ensureRoleSent();
              emittedAny = true;
              publishedThoughtBytes += Buffer.byteLength(ev.reasoning_content, 'utf8');
              await sendDeltaChunk({ reasoning_content: ev.reasoning_content }, null);
            }
            if (typeof ev.content === 'string' && ev.content.length > 0) {
              ensureRoleSent();
              emittedAny = true;
              publishedBytes += Buffer.byteLength(ev.content, 'utf8');
              await sendDeltaChunk({ content: ev.content }, null);
            }
            if (ev.call) {
              ensureRoleSent();
              emittedAny = true;
              const index = toolCallCount++;
              publishedBytes += Buffer.byteLength(JSON.stringify(ev.call), 'utf8');
              await sendDeltaChunk({ tool_calls: [{ index, ...ev.call }] }, null);
            }
          },
        });
        activeStreamContinuationTurn = continuationTurn;
        effectiveStreamPromptChars = resolveEffectivePromptChars(continuationTurn, canonicalPromptChars);

        ensureRoleSent();
        const finishReason = toolCallCount > 0 || result.calls?.length ? 'tool_calls' : 'stop';
        const annotations = result.annotations?.length ? toChatAnnotations(result.annotations) : null;
        await sendDeltaChunk(annotations ? { annotations } : {}, finishReason);
        if (includeUsage) {
          const usage = estimateUsage({
            promptChars: effectiveStreamPromptChars,
            imageCount,
            outputBytes: publishedBytes + publishedThoughtBytes,
            cachedPromptChars: continuationTurn?.cachedPromptChars ?? 0,
          });
          await sendUsageChunk(usage);
        }
        await pushSse('data: [DONE]\n\n');
        if (!streamClosed && !streamError && !streamAbort.signal.aborted && !result.incomplete) {
          continuationTurn?.commit(result, { incomplete: false });
        }
        if (result?.continuationHandle?.conversationId) {
          observedStreamConversations.add(result.continuationHandle.conversationId);
        }
      } catch (err) {
        if (!startSettled) {
          rejectStart(streamError || err);
          cleanup();
          streamEnded = true;
          streamClosed = true;
          wakeDrainWaiters();
          return;
        }
        if (streamClosed || err?.code === 'SLOW_CONSUMER_BUFFER_LIMIT') {
          return;
        }
        try {
          const isClientAborted =
            Boolean(callerSignal?.aborted) ||
            (streamAbort.signal.aborted === true && streamAbort.signal.reason?.code !== 'REQUEST_DEADLINE');
          if (
            canCompleteInterruptedOutput({
              error: err,
              publishedBytes,
              callCount: toolCallCount,
              hasVisibleText: publishedBytes > 0,
              aborted: isClientAborted,
              allowPrefixPartialOnTransport: false,
              salvageToolErrors: true,
              toolErrors: TOOL_ERRORS,
            })
          ) {
            await sendDeltaChunk({}, toolCallCount > 0 ? 'tool_calls' : 'stop', { incomplete: true });
            if (includeUsage) {
              const usage = estimateUsage({
                promptChars: effectiveStreamPromptChars,
                imageCount,
                outputBytes: publishedBytes + publishedThoughtBytes,
                cachedPromptChars: activeStreamContinuationTurn?.cachedPromptChars ?? 0,
              });
              await sendUsageChunk(usage);
            }
            await pushSse('data: [DONE]\n\n');
          } else {
            const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
            const errCode = err?.code || 'UPSTREAM_ERROR';
            await pushSse(
              `data: ${JSON.stringify({
                error: {
                  code: errCode,
                  message: upstreamMessage
                    ? `${errCode} (upstream: ${upstreamMessage})`
                    : err?.message || 'Generation failed',
                },
                incomplete: true,
              })}\n\n`,
            );
            await pushSse('data: [DONE]\n\n');
          }
        } catch {
          // Slow consumer overflow or closed stream already transitioned streamController/streamAbort.
        }
      } finally {
        activeStreamContinuationTurn?.dispose();
        reconcileObservedConversations(observedStreamConversations, latestStreamCred);
        finishSse();
      }
    })();

    try {
      await startGate;
    } catch (err) {
      return jsonErrorResponse(err);
    }

    const sseStream = new ReadableStream(
      {
        start(controller) {
          streamController = controller;
          streamReady = true;
          if (streamError) {
            try {
              controller.error(streamError);
            } catch {}
            return;
          }
          flushPending();
        },
        pull() {
          flushPending();
        },
        cancel(reason) {
          streamClosed = true;
          pendingChunks.length = 0;
          pendingHead = 0;
          pendingBytes = 0;
          cleanup();
          streamAbort.abort(reason instanceof Error ? reason : new Error('Stream cancelled by consumer'));
          wakeDrainWaiters();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: highWaterBytes }),
    );

    const sseHeaders = {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    };
    if (activeStreamContinuationTurn?.status) {
      sseHeaders['x-gemini-prefix-cache'] = activeStreamContinuationTurn.status;
      if (activeStreamContinuationTurn.status === 'bypass' && activeStreamContinuationTurn.bypassReason) {
        sseHeaders['x-gemini-prefix-cache-reason'] = activeStreamContinuationTurn.bypassReason;
      }
    }

    return new Response(sseStream, {
      status: 200,
      headers: sseHeaders,
    });
  };

  openCodeGeminiFetch.clearPrefixCache = clearPrefixCache;
  openCodeGeminiFetch.getAutoCleanupSnapshot = () => autoCleanup.snapshot();
  openCodeGeminiFetch.clearAllConversations = (opts = {}) =>
    clearAllGeminiConversations({
      getAccessToken: async () => {
        const resolved = await resolveAccessToken({});
        return typeof resolved === 'string' ? resolved : resolved?.accessToken;
      },
      continuationCache,
      clearPrefixCache,
      ...opts,
    });

  return openCodeGeminiFetch;
}
