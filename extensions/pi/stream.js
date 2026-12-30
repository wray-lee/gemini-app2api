import crypto from 'node:crypto';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { NativeDirectProvider as DefaultNativeDirectProvider } from '../../src/native-provider.mjs';
import {
  TOOL_ERRORS,
  automaticRecoveryKind as defaultAutomaticRecoveryKind,
  maxAutomaticRecoveryRetries,
  resolveMaxRecoveryRetriesEnv,
} from '../../src/gateway/automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from '../../src/gateway/output-recovery.mjs';
import { ContinuationCache, resolvePrefixCacheTtlEnv } from '../../src/gateway/continuation-cache.mjs';
import {
  PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
  continuationProviderOptions,
  createContinuationTurn,
  parseOptInBooleanEnv,
  parseOptOutBooleanEnv,
} from '../../src/gateway/continuation-turn.mjs';
import { deleteNativeConversation as defaultDeleteNativeConversation } from '../../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.mjs';
import {
  CANONICAL_PROMPT_CHARS,
  normalizeChatRequest,
  resolveDefaultThinkingLevelEnv,
} from '../../src/openai-contract.mjs';
import { buildChatPayload as defaultBuildChatPayload } from './transcript.js';
import { estimateUsage as defaultEstimateUsage, measurePromptImagePayload } from '../../src/openai-usage.mjs';
import {
  defaultCreateAssistantMessageEventStream,
  formatFriendlyError,
  formatPartialUsage,
  promptPayloadChars,
} from './stream-support.js';
import {
  createDispatchAuthManager,
  createIdentityPin,
  createTokenHmacSecret,
  hmacTokenIdentity,
  makeSweepTokenGetter,
  resolveBoundedCredentialSnapshot,
} from './stream-credentials.js';
import { createStreamBlockEmitter } from './stream-blocks.js';

export { defaultCreateAssistantMessageEventStream };

const PREFIX_BYTES = 2048;

const ALLOWED_RECOVERY_KINDS = new Set([
  'transport',
  'tool_protocol',
  'structured_output',
  'incomplete_response',
  'provider_soft_error',
  'empty_response',
]);

export function resolvePiStreamThoughts(env = process.env) {
  return parseOptInBooleanEnv(env?.GEMINI_PI_STREAM_THOUGHTS);
}

export function resolvePiPrefixCache(env = process.env) {
  return parseOptOutBooleanEnv(env?.GEMINI_PI_PREFIX_CACHE);
}

export function resolveAutoDeleteConversations(env = process.env) {
  return parseOptOutBooleanEnv(env?.GEMINI_AUTO_DELETE_CONVERSATIONS);
}

const livePiClearHandlers = new Set();

export function clearPiPrefixCache(target = null) {
  if (typeof target?.clearPiPrefixCache === 'function') {
    return target.clearPiPrefixCache();
  }
  if (typeof target?.clearPrefixCache === 'function') {
    return target.clearPrefixCache();
  }
  if (typeof target?.clear === 'function') {
    return target.clear();
  }
  let cleared = 0;
  for (const ref of [...livePiClearHandlers]) {
    const fn = ref.deref();
    if (!fn) {
      livePiClearHandlers.delete(ref);
      continue;
    }
    cleared += fn();
  }
  return cleared;
}

export function createGeminiStreamHandler({
  createAssistantMessageEventStream = defaultCreateAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  toToolDeclaration,
  openTurn = defaultOpenDirectTurn,
  NativeDirectProvider = DefaultNativeDirectProvider,
  automaticRecoveryKind = defaultAutomaticRecoveryKind,
  buildChatPayload = defaultBuildChatPayload,
  estimateUsage = defaultEstimateUsage,
  resolveAccessToken,
  resolveCredentialIdentity = null,
  streamThoughts,
  getStreamThoughts,
  prefixCache,
  getPrefixCache,
  defaultReasoningEffort = undefined,
  maxRecoveryRetries = undefined,
  continuationCache: providedContinuationCache = null,
  autoDeleteConversations,
  deleteConversation,
  autoCleanup: providedAutoCleanup = null,
  env = process.env,
} = {}) {
  if (typeof createAssistantMessageEventStream !== 'function') {
    throw new TypeError('createAssistantMessageEventStream is required');
  }
  const sharedBlobCache = createImageBlobCache();
  const effectiveDefaultThinkingLevel = resolveDefaultThinkingLevelEnv(env, defaultReasoningEffort);
  const effectiveMaxRecoveryRetries = resolveMaxRecoveryRetriesEnv(env, maxRecoveryRetries);
  let ownedContinuationCache = null;
  const tokenHmacSecret = createTokenHmacSecret();
  const seenAccountIds = new Set();
  const clientInstanceIdsByAccount = new Map();
  const getClientInstanceIdForAccount = (accountId) => {
    const key = typeof accountId === 'string' && accountId ? accountId : 'pi-session';
    let instanceId = clientInstanceIdsByAccount.get(key);
    if (instanceId) {
      clientInstanceIdsByAccount.delete(key);
      clientInstanceIdsByAccount.set(key, instanceId);
      return instanceId;
    }
    if (clientInstanceIdsByAccount.size >= 32) {
      clientInstanceIdsByAccount.delete(clientInstanceIdsByAccount.keys().next().value);
    }
    instanceId = crypto.randomUUID();
    clientInstanceIdsByAccount.set(key, instanceId);
    return instanceId;
  };

  const isAutoDeleteEnabled = () =>
    autoDeleteConversations !== undefined
      ? Boolean(autoDeleteConversations)
      : resolveAutoDeleteConversations(env);

  const effectiveDeleteConversation =
    deleteConversation ??
    (openTurn === defaultOpenDirectTurn ? defaultDeleteNativeConversation : async () => ({ ok: true }));

  const getActiveContinuationCache = () => providedContinuationCache || ownedContinuationCache;

  const autoCleanup =
    providedAutoCleanup ||
    createConversationAutoCleanup({
      enabled: true,
      isEnabled: isAutoDeleteEnabled,
      deleteConversation: effectiveDeleteConversation,
      isActiveConvId: (accountId, convId) =>
        Boolean(getActiveContinuationCache()?.hasActiveConversation(accountId, convId)),
    });

  const prefixCacheTtl = resolvePrefixCacheTtlEnv(env);
  const getContinuationCache = () => {
    if (providedContinuationCache) return providedContinuationCache;
    if (!ownedContinuationCache) {
      ownedContinuationCache = new ContinuationCache({
        ...prefixCacheTtl,
        onRetire: ({ accountId, conversationId }) => {
          if (accountId) seenAccountIds.add(accountId);
          autoCleanup.enqueue(accountId, conversationId);
        },
      });
    }
    return ownedContinuationCache;
  };

  const clearInstancePrefixCache = (accountId = null) => {
    const cache = getActiveContinuationCache();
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
  livePiClearHandlers.add(new WeakRef(clearInstancePrefixCache));

  const hashTokenIdentity = (token) => hmacTokenIdentity(tokenHmacSecret, token);

  function executeStream(model, context, options = {}, { simple = false } = {}) {
    const stream = createAssistantMessageEventStream();

    (async () => {
      const partial = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'pending',
        timestamp: Date.now(),
      };

      let observedThinking = null;

      const includeThoughts =
        options?.streamThoughts !== undefined
          ? Boolean(options.streamThoughts)
          : typeof getStreamThoughts === 'function'
            ? Boolean(getStreamThoughts())
            : streamThoughts !== undefined
              ? Boolean(streamThoughts)
              : resolvePiStreamThoughts(env);

      const isPrefixCacheEnabledNow = () => {
        if (options?.cacheRetention === 'none') return false;
        if (typeof getPrefixCache === 'function') return Boolean(getPrefixCache());
        if (prefixCache !== undefined) return Boolean(prefixCache);
        return resolvePiPrefixCache(env);
      };
      const requestPrefixCacheEnabled = isPrefixCacheEnabledNow();

      let promptChars = 0;
      let imageCount = 0;
      let continuationTurn = null;

      const blocks = createStreamBlockEmitter({
        partial,
        stream,
        model,
        onResponse: (response, resolvedModel) => options?.onResponse?.(response, resolvedModel),
        prefixBytes: PREFIX_BYTES,
      });

      const observedConversations = new Set();
      let latestCredentialSnapshot = null;
      const recordTurnConversation = (turnObj) => {
        const convId = turnObj?.conversationId ?? turnObj?.continuationHandle?.conversationId ?? null;
        if (convId) observedConversations.add(convId);
      };
      const recordTurnErrorConversation = (turnErr) => {
        const convId = turnErr?.conversationId ?? turnErr?.partialResult?.conversationId ?? null;
        if (convId) observedConversations.add(convId);
      };

      const { getOutputCommitState } = blocks;

      try {
        if (typeof resolveAccessToken !== 'function' && !options?.apiKey) {
          throw new Error(
            `No access token for provider ${model.provider}. Run /login gemini-app to sign in.`,
          );
        }

        let body;
        let codec;
        let imageCache;
        ({ payload: body, codec, imageCache } = await buildChatPayload(model, context, options, {
          getCurrentSystemPrompt,
          getCurrentTools,
          toToolDeclaration,
          simple,
          defaultThinkingLevel: effectiveDefaultThinkingLevel,
        }));
        promptChars = promptPayloadChars(body);
        ({ imageCount } = measurePromptImagePayload(body));

        let canonical = null;
        if (requestPrefixCacheEnabled) {
          canonical = normalizeChatRequest(body, {
            allowAutoModel: true,
            defaultThinkingLevel: effectiveDefaultThinkingLevel,
            ...(imageCache?.size ? { _imageCache: imageCache } : {}),
          });
        }

        const resolveSnapshot = () =>
          resolveBoundedCredentialSnapshot({
            resolveAccessToken,
            resolveCredentialIdentity,
            apiKey: options?.apiKey,
            signal: options?.signal,
            model,
            shouldHashTokenIdentity: () => requestPrefixCacheEnabled || isAutoDeleteEnabled(),
            hashTokenIdentity,
          });

        let activeSnapshotIsCurrent = null;
        const dispatchAuth = createDispatchAuthManager({
          resolveAccessToken,
          apiKey: options?.apiKey,
          signal: options?.signal,
          model,
        });
        const provider = new NativeDirectProvider(dispatchAuth.authManager, {
          openTurn,
          blobCache: sharedBlobCache,
          modelAlias: model.id,
          allowAutoModel: true,
        });

        const resetPreOutputBuffer = () => {
          blocks.resetPreOutputBuffer();
          observedThinking = null;
          delete partial.responseId;
        };

        const cachePartition =
          typeof options?.sessionId === 'string' && options.sessionId.trim()
            ? options.sessionId.trim()
            : '';

        let attempts = 0;
        let recoveryCode;
        let recoveryReason;
        let cleanTurnResult = null;
        let salvaged = false;
        const identityPin = createIdentityPin();

        while (true) {
          try {
            const onDelta = async (event) => {
              try {
                await options?.onProviderStreamEvent?.(event, model);
              } catch (cbErr) {
                blocks.markLocalCallbackFailed();
                throw cbErr;
              }
              if (!event || typeof event !== 'object') return;

              if (event.reset) {
                if (!blocks.started) {
                  blocks.resetPreOutputBuffer();
                  return;
                }
                throw Object.assign(
                  new Error('Upstream stream reset after output already started'),
                  { code: 'NON_MONOTONIC_NATIVE_RESPONSE' },
                );
              }

              if (event.response?.thinkingLevel !== undefined && event.response.thinkingLevel !== null) {
                observedThinking = event.response.thinkingLevel;
              }
              if (event.response?.id && !partial.responseId) {
                partial.responseId = event.response.id;
              }

              if (includeThoughts && typeof event.reasoning_content === 'string' && event.reasoning_content.length > 0) {
                await blocks.startOutput({ flushAll: false });
                blocks.emitThinking(event.reasoning_content);
              }

              if (typeof event.content === 'string' && event.content.length > 0) {
                if (blocks.started) {
                  blocks.emitText(event.content);
                } else if (blocks.bufferText(event.content)) {
                  await blocks.startOutput({ flushAll: false });
                }
              }

              if (event.call) {
                await blocks.startOutput({ flushAll: true });
                blocks.endThinkingBlock();
                blocks.endTextBlock();

                const originalName = codec.decodeToolName(event.call.function.name);
                const originalId = codec.decodeToolCallId(event.call.id);
                let parsedArgs = {};
                try {
                  parsedArgs = JSON.parse(event.call.function.arguments);
                } catch {
                  parsedArgs = {};
                }

                blocks.emitToolCall({
                  id: originalId,
                  name: originalName,
                  arguments: parsedArgs,
                  argsDelta: event.call.function.arguments || '{}',
                  rawBytes: Buffer.byteLength(JSON.stringify(event.call), 'utf8'),
                });
              }
            };

            let turnResult;
            if (requestPrefixCacheEnabled && canonical) {
              // Resolve ONE bounded credential snapshot per physical dispatch (with OpenClaw assertCurrent)
              // and bind both lease selection and wire dispatch to that exact snapshot (no TOCTOU).
              identityPin.assertBeforeResolve();
              const snapshot = await resolveSnapshot();
              identityPin.bindOrVerify(snapshot);
              activeSnapshotIsCurrent = snapshot.isCurrent;
              latestCredentialSnapshot = snapshot;
              if (snapshot.accountId) seenAccountIds.add(snapshot.accountId);
              void autoCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(snapshot) });
              if (!continuationTurn) {
                continuationTurn = createContinuationTurn({
                  cache: getContinuationCache(),
                  enabled: true,
                  isEnabled: () =>
                    isPrefixCacheEnabledNow() &&
                    (!activeSnapshotIsCurrent || activeSnapshotIsCurrent()),
                  canonical,
                  owner: snapshot.accountId,
                  partition: cachePartition,
                  availableAccountIds: new Set([snapshot.accountId]),
                  signal: options?.signal,
                  fallbackCodes: PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
                  delivery: {
                    isReplayBlocked: () => blocks.started || blocks.localCallbackFailed,
                    discard: resetPreOutputBuffer,
                  },
                });
              }
              dispatchAuth.setDispatchToken(snapshot.token);
              try {
                turnResult = await continuationTurn.runAttempt({
                  accountId: snapshot.accountId,
                  recoveryCode,
                  recoveryReason,
                  onFallback: async ({ accountId: prevAccountId }) => {
                    // Re-resolve fresh credentials before fallback replay and fail closed
                    // if the credential identity changed so prompts never replay across accounts.
                    identityPin.assertBeforeResolve();
                    const fallbackSnap = await resolveSnapshot();
                    identityPin.bindOrVerify(fallbackSnap);
                    if (fallbackSnap.accountId !== prevAccountId) {
                      throw Object.assign(
                        new Error('Credential identity changed before continuation fallback.'),
                        { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 },
                      );
                    }
                    activeSnapshotIsCurrent = fallbackSnap.isCurrent;
                    latestCredentialSnapshot = fallbackSnap;
                    if (fallbackSnap.accountId) seenAccountIds.add(fallbackSnap.accountId);
                    dispatchAuth.setDispatchToken(fallbackSnap.token);
                    return {
                      accountId: fallbackSnap.accountId,
                      canSeed: true,
                    };
                  },
                  dispatch: async (wireOptions) => {
                    try {
                      const res = await provider.runTurn(
                        snapshot.accountId,
                        canonical,
                        onDelta,
                        {
                          preNormalized: true,
                          incrementalOutput: true,
                          includeThoughts,
                          deferToolCalls: true,
                          signal: options?.signal,
                          recoveryCode,
                          recoveryReason,
                          clientInstanceId: getClientInstanceIdForAccount(snapshot.accountId),
                          getOutputCommitState,
                          ...(imageCache?.size ? { imageCache } : {}),
                          ...continuationProviderOptions(wireOptions),
                        },
                      );
                      recordTurnConversation(res);
                      return res;
                    } catch (dispatchErr) {
                      recordTurnErrorConversation(dispatchErr);
                      throw dispatchErr;
                    }
                  },
                });
              } finally {
                dispatchAuth.clearDispatchToken();
              }
            } else {
              identityPin.assertBeforeResolve();
              const snapshot = await resolveSnapshot();
              identityPin.bindOrVerify(snapshot);
              activeSnapshotIsCurrent = snapshot.isCurrent;
              latestCredentialSnapshot = snapshot;
              if (snapshot.accountId) seenAccountIds.add(snapshot.accountId);
              void autoCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(snapshot) });
              dispatchAuth.setDispatchToken(
                typeof snapshot.token === 'string' && snapshot.token ? snapshot.token : null,
              );
              try {
                turnResult = await provider.runTurn(snapshot.accountId || 'pi-session', body, onDelta, {
                  incrementalOutput: true,
                  includeThoughts,
                  deferToolCalls: true,
                  signal: options?.signal,
                  recoveryCode,
                  recoveryReason,
                  clientInstanceId: getClientInstanceIdForAccount(snapshot.accountId || 'pi-session'),
                  getOutputCommitState,
                  ...(imageCache?.size ? { imageCache } : {}),
                });
                recordTurnConversation(turnResult);
              } catch (dispatchErr) {
                recordTurnErrorConversation(dispatchErr);
                throw dispatchErr;
              } finally {
                dispatchAuth.clearDispatchToken();
              }
            }
            if (turnResult?.thinkingLevel !== undefined && turnResult.thinkingLevel !== null) {
              observedThinking = turnResult.thinkingLevel;
            }
            if (turnResult?.id && !partial.responseId) {
              partial.responseId = turnResult.id;
            }
            cleanTurnResult = turnResult;
            break;
          } catch (turnError) {
            if (
              canCompleteInterruptedOutput({
                error: turnError,
                publishedBytes: blocks.publishedBytes,
                callCount: blocks.toolCallCount,
                hasVisibleText: blocks.hasVisibleText,
                aborted: options?.signal?.aborted === true,
                allowPrefixPartialOnTransport: false,
                salvageToolErrors: true,
                toolErrors: TOOL_ERRORS,
              })
            ) {
              salvaged = true;
              break;
            }
            if (
              !blocks.started &&
              !blocks.localCallbackFailed &&
              !options?.signal?.aborted &&
              turnError?.code !== 'NATIVE_TURN_ABORTED' &&
              turnError?.code !== 'REQUEST_CANCELLED'
            ) {
              const kind = automaticRecoveryKind(turnError, model.id, { allowAutoModel: true });
              const maxRetries = maxAutomaticRecoveryRetries(kind, effectiveMaxRecoveryRetries);
              if (ALLOWED_RECOVERY_KINDS.has(kind) && attempts < maxRetries) {
                attempts++;
                recoveryCode = turnError.code;
                recoveryReason = turnError.toolProtocolReason ?? turnError.nativeEvidence?.toolProtocolReason ?? null;
                resetPreOutputBuffer();
                continue;
              }
            }
            throw turnError;
          }
        }

        await blocks.startOutput({ flushAll: true });
        blocks.endThinkingBlock();
        blocks.endTextBlock();

        const useCanonicalPromptChars =
          continuationTurn?.active &&
          continuationTurn.status !== 'bypass' &&
          Number.isFinite(canonical?.[CANONICAL_PROMPT_CHARS]) &&
          canonical[CANONICAL_PROMPT_CHARS] > 0;
        const effectivePromptChars = useCanonicalPromptChars
          ? canonical[CANONICAL_PROMPT_CHARS]
          : promptChars;
        const cachedPromptChars = continuationTurn?.cachedPromptChars ?? 0;
        const cachedImageCount = continuationTurn?.cachedImageCount ?? 0;
        const est = estimateUsage({
          promptChars: effectivePromptChars,
          imageCount,
          outputBytes: blocks.publishedBytes + blocks.publishedThoughtBytes,
          cachedPromptChars,
          cachedImageCount,
        });
        partial.usage = formatPartialUsage(est, { includeCacheRead: true });
        if (observedThinking !== null && observedThinking !== undefined) {
          partial.providerThinkingLevel = String(observedThinking);
        }
        partial.stopReason = blocks.hasToolCalls ? 'toolUse' : 'stop';
        stream.push({ type: 'done', reason: partial.stopReason, message: partial });
        stream.end();
        if (continuationTurn && cleanTurnResult && !salvaged && !options?.signal?.aborted) {
          continuationTurn.commit(cleanTurnResult, { incomplete: Boolean(cleanTurnResult.incomplete) });
        }
        if (cleanTurnResult?.continuationHandle?.conversationId) {
          observedConversations.add(cleanTurnResult.continuationHandle.conversationId);
        }
      } catch (error) {
        blocks.endThinkingBlock({ flushPending: blocks.started });
        blocks.endTextBlock({ flushPending: blocks.started });
        const isAborted =
          options?.signal?.aborted ||
          error?.code === 'NATIVE_TURN_ABORTED' ||
          error?.code === 'REQUEST_CANCELLED';
        const stopReason = isAborted ? 'aborted' : 'error';
        if (blocks.publishedBytes > 0 || blocks.publishedThoughtBytes > 0 || promptChars > 0 || imageCount > 0) {
          const est = estimateUsage({
            promptChars,
            imageCount,
            outputBytes: blocks.publishedBytes + blocks.publishedThoughtBytes,
          });
          partial.usage = formatPartialUsage(est);
        }
        partial.stopReason = stopReason;
        partial.errorMessage = formatFriendlyError(error, isAborted, model?.id);
        stream.push({ type: 'error', reason: stopReason, error: partial });
        stream.end();
      } finally {
        continuationTurn?.dispose();
        if (latestCredentialSnapshot) {
          const activeCache = getActiveContinuationCache();
          for (const convId of observedConversations) {
            if (activeCache?.hasActiveConversation(latestCredentialSnapshot.accountId, convId)) {
              autoCleanup.remove(latestCredentialSnapshot.accountId, convId);
            } else {
              autoCleanup.enqueue(latestCredentialSnapshot.accountId, convId);
            }
          }
          void autoCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(latestCredentialSnapshot) });
        }
      }
    })();

    return stream;
  }

  return {
    stream: (model, context, options) => executeStream(model, context, options, { simple: false }),
    streamSimple: (model, context, options) => executeStream(model, context, options, { simple: true }),
    clearPiPrefixCache: () => clearInstancePrefixCache(),
    clearAccountConversations: (accountId) => clearInstancePrefixCache(accountId),
    getAutoCleanupSnapshot: () => autoCleanup.snapshot(),
  };
}
