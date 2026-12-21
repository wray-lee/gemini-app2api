import crypto from 'node:crypto';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { NativeDirectProvider as DefaultNativeDirectProvider } from '../../src/native-provider.mjs';
import { TOOL_ERRORS, automaticRecoveryKind as defaultAutomaticRecoveryKind } from '../../src/gateway/automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from '../../src/gateway/output-recovery.mjs';
import { ContinuationCache } from '../../src/gateway/continuation-cache.mjs';
import {
  PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
  createContinuationTurn,
  parseOptInBooleanEnv,
  parseOptOutBooleanEnv,
} from '../../src/gateway/continuation-turn.mjs';
import { deleteNativeConversation as defaultDeleteNativeConversation } from '../../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.mjs';
import { CANONICAL_PROMPT_CHARS, FREE_TIER_MODELS, normalizeChatRequest } from '../../src/openai-contract.mjs';
import { buildChatPayload as defaultBuildChatPayload } from './transcript.js';
import { estimateUsage as defaultEstimateUsage, measurePromptImagePayload } from '../../src/openai-usage.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';

const PREFIX_BYTES = 2048;
const AUTH_RESOLVE_TIMEOUT_MS = 30_000;
const PRESERVED_AUTH_ERROR_CODES = new Set([
  'OAUTH_ACCOUNT_CHANGED',
  'OAUTH_LOGGED_OUT',
  'OAUTH_REFRESH_FAILED',
  'ACCOUNT_LOGIN_REQUIRED',
  'NATIVE_PERMISSION_OR_AUTH',
  'NATIVE_TURN_ABORTED',
  'NATIVE_TURN_TIMEOUT',
  'REQUEST_CANCELLED',
]);

const ALLOWED_RECOVERY_KINDS = new Set([
  'transport',
  'tool_protocol',
  'structured_output',
  'incomplete_response',
  'provider_soft_error',
  'empty_response',
]);

const GENERIC_PROTOCOL_MESSAGES = new Set([
  'Native response failed verification',
  'Unsupported or invalid request',
]);

function formatFriendlyError(error, isAborted, modelId) {
  if (isAborted) return 'Request was aborted';
  if (
    error?.status === 429 ||
    error?.code === 'NATIVE_RATE_LIMITED' ||
    error?.code === 'NATIVE_QUOTA_EXHAUSTED' ||
    error?.code === 'NATIVE_QUOTA_INSUFFICIENT'
  ) {
    return 'Google Gemini quota exhausted for this account. Please wait for your usage window to reset or try gemini-helium.';
  }
  if (
    error?.status === 413 ||
    error?.code === 'PROMPT_TOO_LARGE' ||
    error?.code === 'REQUEST_TOO_LARGE'
  ) {
    return '413 request_too_large: Prompt exceeds the context window.';
  }
  if (
    error?.status === 401 ||
    error?.status === 403 ||
    error?.code === 'NATIVE_PERMISSION_OR_AUTH' ||
    error?.code === 'ACCOUNT_LOGIN_REQUIRED' ||
    error?.code === 'OAUTH_REFRESH_FAILED' ||
    error?.code === 'INVALID_TOKEN' ||
    error?.code === 'NATIVE_CREDENTIAL_REQUIRED'
  ) {
    return `Google Gemini authentication expired or permission denied${error?.code ? ` (${error.code})` : ''}. Please run /login gemini-app to sign in again.`;
  }
  const upstreamMessage = extractSafeUpstreamMessage(error, { singleLine: true }) ?? '';
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : '';
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    if (/terms of service|tos_not_accepted/i.test(upstreamMessage)) {
      return `Google Gemini Terms of Service not accepted [NATIVE_PRECONDITION_REQUIRED]: ${upstreamMessage} — Accept Terms of Service at https://gemini.google.com or run /login gemini-app again.`;
    }
    if (/requires_advanced|mismatched_bard_mode|invalid_bard_mode/i.test(upstreamMessage)) {
      return `Selected model (${modelId || 'requested mode'}) requires a paid Google AI subscription [NATIVE_PRECONDITION_REQUIRED]: ${upstreamMessage} — Switch to ${FREE_TIER_MODELS.join(' or ')} (or run /login gemini-app to refresh available models).`;
    }
    return `Native response failed verification: [NATIVE_PRECONDITION_REQUIRED]${upstreamMessage ? ` — ${upstreamMessage}` : ''}. Free Gemini accounts only support ${FREE_TIER_MODELS.join(' and ')} (switch to ${FREE_TIER_MODELS[0]} or run /login gemini-app; if new to Gemini, ensure Terms of Service are accepted at https://gemini.google.com).`;
  }
  if (code === 'MODEL_DOWNGRADE_REJECTED') {
    const alt = modelId && modelId !== 'gemini-helium' && modelId !== 'gemini-auto'
      ? 'try gemini-helium, or '
      : '';
    return `Requested model (${modelId || 'selected model'}) was downgraded or is unavailable for this account [MODEL_DOWNGRADE_REJECTED]. Ensure Gemini History is enabled at https://myactivity.google.com/product/gemini (Google forces Auto when History is off), ${alt}switch to gemini-auto (works with History off and on Free accounts).`;
  }
  const param = typeof error?.param === 'string' && error.param.length > 0 ? ` (param: ${error.param})` : '';
  const message = typeof error?.message === 'string' && error.message.length > 0 ? error.message : '';
  if (code && (!message || GENERIC_PROTOCOL_MESSAGES.has(message))) {
    return `${message ? `${message}: ` : ''}[${code}]${param}${upstreamMessage ? ` — ${upstreamMessage}` : ''}`;
  }
  if (code && !message.includes(code)) {
    return `[${code}] ${message}${param}${upstreamMessage ? ` — ${upstreamMessage}` : ''}`;
  }
  return message ? `${message}${param}${upstreamMessage ? ` — ${upstreamMessage}` : ''}` : code || 'Unknown error';
}

function hasTrailingHighSurrogate(str) {
  if (!str || typeof str !== 'string') return false;
  const code = str.charCodeAt(str.length - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

function splitCompleteCodePoints(str) {
  if (!str) return { ready: '', trailing: '' };
  if (hasTrailingHighSurrogate(str)) {
    const head = str.slice(0, -1);
    return {
      ready: head.isWellFormed() ? head : head.toWellFormed(),
      trailing: str.slice(-1),
    };
  }
  return {
    ready: str.isWellFormed() ? str : str.toWellFormed(),
    trailing: '',
  };
}

function contentChars(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    return content.reduce((n, p) => n + (typeof p?.text === 'string' ? p.text.length : 0), 0);
  }
  return 0;
}

class DefaultAssistantMessageEventStream {
  #queue = [];
  #waiting = [];
  #done = false;
  #startedAt = Date.now();
  #startedAtMonotonic = performance.now();
  #finalResultPromise;
  #resolveFinalResult;

  constructor() {
    this.#finalResultPromise = new Promise((resolve) => {
      this.#resolveFinalResult = resolve;
    });
  }

  #time(message) {
    if (
      this.#done ||
      !message ||
      typeof message !== 'object' ||
      message.durationMs !== undefined ||
      message.timestamp < this.#startedAt
    ) {
      return;
    }
    message.durationMs = Math.max(0, Math.round(performance.now() - this.#startedAtMonotonic));
  }

  push(event) {
    if (this.#done) return;
    if (event?.type === 'done') {
      this.#time(event.message);
      this.#done = true;
      this.#resolveFinalResult(event.message);
    } else if (event?.type === 'error') {
      this.#time(event.error);
      this.#done = true;
      this.#resolveFinalResult(event.error);
    }
    const waiter = this.#waiting.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.#queue.push(event);
    }
  }

  end(result) {
    if (result !== undefined) {
      this.#time(result);
      this.#done = true;
      this.#resolveFinalResult(result);
    } else {
      this.#done = true;
    }
    while (this.#waiting.length > 0) {
      const waiter = this.#waiting.shift();
      waiter({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.#queue.length > 0) {
        yield this.#queue.shift();
      } else if (this.#done) {
        return;
      } else {
        const next = await new Promise((resolve) => this.#waiting.push(resolve));
        if (next.done) return;
        yield next.value;
      }
    }
  }

  result() {
    return this.#finalResultPromise;
  }
}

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

export function defaultCreateAssistantMessageEventStream() {
  return new DefaultAssistantMessageEventStream();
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
  let ownedContinuationCache = null;
  const tokenHmacSecret = crypto.randomBytes(32);
  const seenAccountIds = new Set();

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

  const getContinuationCache = () => {
    if (providedContinuationCache) return providedContinuationCache;
    if (!ownedContinuationCache) {
      ownedContinuationCache = new ContinuationCache({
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

  const hmacTokenIdentity = (token) =>
    `pi-tok:${crypto.createHmac('sha256', tokenHmacSecret).update(token).digest('hex')}`;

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

      let started = false;
      let localCallbackFailed = false;
      let textBuffer = '';
      let pendingSurrogate = '';
      let pendingThinkingSurrogate = '';
      let publishedBytes = 0;
      let publishedThoughtBytes = 0;
      let toolCallCount = 0;
      let textBlock = null;
      let thinkingBlock = null;
      let observedThinking = null;
      let hasToolCalls = false;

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

      function ensureThinkingBlock() {
        if (!thinkingBlock) {
          thinkingBlock = { type: 'thinking', thinking: '' };
          partial.content.push(thinkingBlock);
          const contentIndex = partial.content.length - 1;
          stream.push({ type: 'thinking_start', contentIndex, partial });
        }
        return thinkingBlock;
      }

      function emitRawThinking(delta) {
        if (!delta) return;
        const block = ensureThinkingBlock();
        block.thinking += delta;
        publishedThoughtBytes += Buffer.byteLength(delta, 'utf8');
        const contentIndex = partial.content.indexOf(block);
        stream.push({
          type: 'thinking_delta',
          contentIndex,
          delta,
          partial,
        });
      }

      function endThinkingBlock({ flushPending = true } = {}) {
        if (pendingThinkingSurrogate) {
          pendingThinkingSurrogate = '';
          if (flushPending) {
            emitRawThinking('\uFFFD');
          }
        }
        if (thinkingBlock) {
          const contentIndex = partial.content.indexOf(thinkingBlock);
          if (contentIndex !== -1) {
            stream.push({
              type: 'thinking_end',
              contentIndex,
              content: thinkingBlock.thinking,
              partial,
            });
          }
          thinkingBlock = null;
        }
      }

      function emitThinking(delta) {
        if (!delta) return;
        endTextBlock({ flushPending: true });
        const combined = pendingThinkingSurrogate + delta;
        const { ready, trailing } = splitCompleteCodePoints(combined);
        pendingThinkingSurrogate = trailing;
        if (ready) {
          emitRawThinking(ready);
        }
      }

      function ensureTextBlock() {
        if (!textBlock) {
          textBlock = { type: 'text', text: '' };
          partial.content.push(textBlock);
          const contentIndex = partial.content.length - 1;
          stream.push({ type: 'text_start', contentIndex, partial });
        }
        return textBlock;
      }

      function emitRawText(delta) {
        if (!delta) return;
        const block = ensureTextBlock();
        block.text += delta;
        publishedBytes += Buffer.byteLength(delta, 'utf8');
        const contentIndex = partial.content.indexOf(block);
        stream.push({
          type: 'text_delta',
          contentIndex,
          delta,
          partial,
        });
      }

      function endTextBlock({ flushPending = true } = {}) {
        if (pendingSurrogate) {
          pendingSurrogate = '';
          if (flushPending) {
            emitRawText('\uFFFD');
          }
        }
        if (textBlock) {
          const contentIndex = partial.content.indexOf(textBlock);
          if (contentIndex !== -1) {
            stream.push({
              type: 'text_end',
              contentIndex,
              content: textBlock.text,
              partial,
            });
          }
          textBlock = null;
        }
      }

      function emitText(delta) {
        if (!delta) return;
        endThinkingBlock({ flushPending: true });
        const combined = pendingSurrogate + delta;
        const { ready, trailing } = splitCompleteCodePoints(combined);
        pendingSurrogate = trailing;
        if (ready) {
          emitRawText(ready);
        }
      }

      async function startOutput({ flushAll = false } = {}) {
        if (!started) {
          try {
            await options?.onResponse?.({ status: 200, headers: {} }, model);
          } catch (cbErr) {
            localCallbackFailed = true;
            throw cbErr;
          }
          started = true;
          stream.push({ type: 'start', partial });
        }
        if (textBuffer.length > 0) {
          const toFlush = textBuffer;
          textBuffer = '';
          emitText(toFlush);
        }
        if (flushAll && pendingSurrogate) {
          pendingSurrogate = '';
          emitRawText('\uFFFD');
        }
      }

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
      const makeSweepTokenGetter = (snap) => (targetAccountId) => {
        if (!snap || targetAccountId !== snap.accountId) return null;
        if (typeof snap.isCurrent === 'function' && !snap.isCurrent()) return null;
        return snap.token || null;
      };

      const getOutputCommitState = () => ({
        publishedBytes: started ? publishedBytes : 0,
        toolCallCount: started ? toolCallCount : 0,
        streamCommitted: started,
      });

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
        }));
        promptChars = Array.isArray(body?.messages)
          ? body.messages.reduce((n, m) => n + contentChars(m?.content), 0)
          : 0;
        ({ imageCount } = measurePromptImagePayload(body));

        let canonical = null;
        if (requestPrefixCacheEnabled) {
          canonical = normalizeChatRequest(body, {
            allowAutoModel: true,
            ...(imageCache?.size ? { _imageCache: imageCache } : {}),
          });
        }

        const resolveBoundedCredentialSnapshot = async () => {
          const reqSignal = options?.signal;
          if (reqSignal?.aborted) {
            throw Object.assign(new Error('Request aborted'), { code: 'NATIVE_TURN_ABORTED', status: 499 });
          }
          let timer = null;
          let onAbort = null;
          const rawPromise = (async () => {
            if (typeof resolveAccessToken === 'function') {
              const resolved = await resolveAccessToken({
                signal: reqSignal,
                apiKey: options?.apiKey,
                model,
              });
              const token = typeof resolved === 'string'
                ? resolved
                : typeof resolved?.accessToken === 'string'
                  ? resolved.accessToken
                  : '';
              if (!token) {
                throw Object.assign(
                  new Error(`No access token for provider ${model.provider}. Sign in with OAuth first.`),
                  { code: 'ACCOUNT_LOGIN_REQUIRED', status: 401 },
                );
              }
              const explicitId =
                resolved && typeof resolved === 'object' && typeof resolved.accountId === 'string' && resolved.accountId
                  ? resolved.accountId
                  : null;
              const isCurrent =
                resolved && typeof resolved === 'object' && typeof resolved.isCurrent === 'function'
                  ? resolved.isCurrent
                  : null;
              const derivedId =
                explicitId ||
                (typeof resolveCredentialIdentity === 'function' ? resolveCredentialIdentity(token) : null);
              const tokenScopedIdentity =
                Boolean(resolved && typeof resolved === 'object' && resolved.tokenScopedIdentity === true) || !derivedId;
              const accountId =
                derivedId ||
                (requestPrefixCacheEnabled || isAutoDeleteEnabled() ? hmacTokenIdentity(token) : 'pi-session');
              return { token, accountId, isCurrent, tokenScopedIdentity };
            }
            const token = options.apiKey;
            const derivedId =
              typeof resolveCredentialIdentity === 'function' ? resolveCredentialIdentity(token) : null;
            const accountId =
              derivedId ||
              (requestPrefixCacheEnabled || isAutoDeleteEnabled() ? hmacTokenIdentity(token) : 'pi-session');
            return { token, accountId, isCurrent: null, tokenScopedIdentity: !derivedId };
          })();
          rawPromise.catch(() => {});

          const guardPromise = new Promise((_, reject) => {
            onAbort = () => {
              reject(Object.assign(new Error('Request aborted'), { code: 'NATIVE_TURN_ABORTED', status: 499 }));
            };
            if (reqSignal) reqSignal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => {
              reject(Object.assign(new Error('Credential resolution timed out.'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 }));
            }, AUTH_RESOLVE_TIMEOUT_MS);
            timer.unref?.();
          });

          try {
            return await Promise.race([rawPromise, guardPromise]);
          } catch (err) {
            if (reqSignal?.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError') {
              throw Object.assign(new Error('Request aborted'), { code: 'NATIVE_TURN_ABORTED', status: 499 });
            }
            if (PRESERVED_AUTH_ERROR_CODES.has(err?.code)) throw err;
            throw Object.assign(
              new Error(`Authentication failed for provider ${model.provider}. Run /login ${model.provider} to sign in again.`),
              { code: 'OAUTH_REFRESH_FAILED', status: 401 },
            );
          } finally {
            if (timer) clearTimeout(timer);
            if (reqSignal && onAbort) reqSignal.removeEventListener('abort', onAbort);
          }
        };

        let currentDispatchToken = null;
        let activeSnapshotIsCurrent = null;
        const authManager = {
          getValidAccessToken: async () => {
            if (currentDispatchToken !== null) {
              const token = currentDispatchToken;
              currentDispatchToken = null;
              return token;
            }
            if (typeof resolveAccessToken === 'function') {
              const resolved = await resolveAccessToken({
                signal: options?.signal,
                apiKey: options?.apiKey,
                model,
              });
              const token = typeof resolved === 'string'
                ? resolved
                : typeof resolved?.accessToken === 'string'
                  ? resolved.accessToken
                  : '';
              if (!token) {
                throw new Error(
                  `No access token for provider ${model.provider}. Sign in with OAuth first.`,
                );
              }
              return token;
            }
            return options.apiKey;
          },
        };
        const provider = new NativeDirectProvider(authManager, {
          openTurn,
          blobCache: sharedBlobCache,
          modelAlias: model.id,
          allowAutoModel: true,
        });

        const resetPreOutputBuffer = () => {
          textBuffer = '';
          pendingSurrogate = '';
          pendingThinkingSurrogate = '';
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
        let pinnedIsCurrent = null;
        let pinnedStableAccountId = null;

        const assertPinnedIdentityBeforeResolve = () => {
          if (pinnedIsCurrent && !pinnedIsCurrent()) {
            throw Object.assign(
              new Error('Credential identity changed before request retry.'),
              { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 },
            );
          }
        };

        const bindOrVerifyPinnedIdentity = (snap) => {
          assertPinnedIdentityBeforeResolve();
          if (pinnedStableAccountId && !snap.tokenScopedIdentity && snap.accountId !== pinnedStableAccountId) {
            throw Object.assign(
              new Error('Credential identity changed before request retry.'),
              { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 },
            );
          }
          if (!pinnedIsCurrent && snap.isCurrent) {
            pinnedIsCurrent = snap.isCurrent;
          }
          if (!pinnedStableAccountId && !snap.tokenScopedIdentity && snap.accountId) {
            pinnedStableAccountId = snap.accountId;
          }
        };

        while (true) {
          try {
            const onDelta = async (event) => {
              try {
                await options?.onProviderStreamEvent?.(event, model);
              } catch (cbErr) {
                localCallbackFailed = true;
                throw cbErr;
              }
              if (!event || typeof event !== 'object') return;

              if (event.reset) {
                if (!started) {
                  textBuffer = '';
                  pendingSurrogate = '';
                  pendingThinkingSurrogate = '';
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
                await startOutput({ flushAll: false });
                emitThinking(event.reasoning_content);
              }

              if (typeof event.content === 'string' && event.content.length > 0) {
                if (started) {
                  emitText(event.content);
                } else {
                  textBuffer += event.content;
                  const { ready } = splitCompleteCodePoints(textBuffer);
                  if (Buffer.byteLength(ready, 'utf8') >= PREFIX_BYTES) {
                    await startOutput({ flushAll: false });
                  }
                }
              }

              if (event.call) {
                await startOutput({ flushAll: true });
                endThinkingBlock();
                endTextBlock();
                hasToolCalls = true;
                toolCallCount++;

                const originalName = codec.decodeToolName(event.call.function.name);
                const originalId = codec.decodeToolCallId(event.call.id);
                let parsedArgs = {};
                try {
                  parsedArgs = JSON.parse(event.call.function.arguments);
                } catch {
                  parsedArgs = {};
                }

                const toolBlock = {
                  type: 'toolCall',
                  id: originalId,
                  name: originalName,
                  arguments: parsedArgs,
                };
                partial.content.push(toolBlock);
                const contentIndex = partial.content.length - 1;
                stream.push({ type: 'toolcall_start', contentIndex, partial });

                const argsDelta = event.call.function.arguments || '{}';
                stream.push({ type: 'toolcall_delta', contentIndex, delta: argsDelta, partial });
                publishedBytes += Buffer.byteLength(JSON.stringify(event.call), 'utf8');

                stream.push({ type: 'toolcall_end', contentIndex, toolCall: toolBlock, partial });
              }
            };

            let turnResult;
            if (requestPrefixCacheEnabled && canonical) {
              // Resolve ONE bounded credential snapshot per physical dispatch (with OpenClaw assertCurrent)
              // and bind both lease selection and wire dispatch to that exact snapshot (no TOCTOU).
              assertPinnedIdentityBeforeResolve();
              const snapshot = await resolveBoundedCredentialSnapshot();
              bindOrVerifyPinnedIdentity(snapshot);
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
                    isReplayBlocked: () => started || localCallbackFailed,
                    discard: resetPreOutputBuffer,
                  },
                });
              }
              currentDispatchToken = snapshot.token;
              try {
                turnResult = await continuationTurn.runAttempt({
                  accountId: snapshot.accountId,
                  recoveryCode,
                  recoveryReason,
                  onFallback: async ({ accountId: prevAccountId }) => {
                    // Re-resolve fresh credentials before fallback replay and fail closed
                    // if the credential identity changed so prompts never replay across accounts.
                    assertPinnedIdentityBeforeResolve();
                    const fallbackSnap = await resolveBoundedCredentialSnapshot();
                    bindOrVerifyPinnedIdentity(fallbackSnap);
                    if (fallbackSnap.accountId !== prevAccountId) {
                      throw Object.assign(
                        new Error('Credential identity changed before continuation fallback.'),
                        { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 },
                      );
                    }
                    activeSnapshotIsCurrent = fallbackSnap.isCurrent;
                    latestCredentialSnapshot = fallbackSnap;
                    if (fallbackSnap.accountId) seenAccountIds.add(fallbackSnap.accountId);
                    currentDispatchToken = fallbackSnap.token;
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
                          getOutputCommitState,
                          ...(imageCache?.size ? { imageCache } : {}),
                          ...(wireOptions.wireMessages ? { wireMessages: wireOptions.wireMessages } : {}),
                          ...(wireOptions.continuation ? { continuation: wireOptions.continuation } : {}),
                          captureContinuation: wireOptions.captureContinuation,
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
                currentDispatchToken = null;
              }
            } else {
              assertPinnedIdentityBeforeResolve();
              const snapshot = await resolveBoundedCredentialSnapshot();
              bindOrVerifyPinnedIdentity(snapshot);
              activeSnapshotIsCurrent = snapshot.isCurrent;
              latestCredentialSnapshot = snapshot;
              if (snapshot.accountId) seenAccountIds.add(snapshot.accountId);
              void autoCleanup.triggerSweep({ getAccessToken: makeSweepTokenGetter(snapshot) });
              currentDispatchToken = typeof snapshot.token === 'string' && snapshot.token ? snapshot.token : null;
              try {
                turnResult = await provider.runTurn(snapshot.accountId || 'pi-session', body, onDelta, {
                  incrementalOutput: true,
                  includeThoughts,
                  deferToolCalls: true,
                  signal: options?.signal,
                  recoveryCode,
                  recoveryReason,
                  getOutputCommitState,
                  ...(imageCache?.size ? { imageCache } : {}),
                });
                recordTurnConversation(turnResult);
              } catch (dispatchErr) {
                recordTurnErrorConversation(dispatchErr);
                throw dispatchErr;
              } finally {
                currentDispatchToken = null;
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
                publishedBytes,
                callCount: toolCallCount,
                hasVisibleText: publishedBytes > 0 || textBuffer.trim().length > 0,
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
              !started &&
              !localCallbackFailed &&
              !options?.signal?.aborted &&
              turnError?.code !== 'NATIVE_TURN_ABORTED' &&
              turnError?.code !== 'REQUEST_CANCELLED'
            ) {
              const kind = automaticRecoveryKind(turnError, model.id, { allowAutoModel: true });
              const maxRetries = kind === 'tool_protocol' || kind === 'structured_output' ? 2 : 1;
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

        await startOutput({ flushAll: true });
        endThinkingBlock();
        endTextBlock();

        const useCanonicalPromptChars =
          continuationTurn?.active &&
          continuationTurn.status !== 'bypass' &&
          Number.isFinite(canonical?.[CANONICAL_PROMPT_CHARS]) &&
          canonical[CANONICAL_PROMPT_CHARS] > 0;
        const effectivePromptChars = useCanonicalPromptChars
          ? canonical[CANONICAL_PROMPT_CHARS]
          : promptChars;
        const cachedPromptChars = continuationTurn?.cachedPromptChars ?? 0;
        const est = estimateUsage({
          promptChars: effectivePromptChars,
          imageCount,
          outputBytes: publishedBytes + publishedThoughtBytes,
          cachedPromptChars,
        });
        const cacheRead = est.prompt_tokens_details?.cached_tokens ?? 0;
        const uncachedInput = Math.max(0, est.prompt_tokens - cacheRead);
        partial.usage = {
          input: uncachedInput,
          output: est.completion_tokens,
          cacheRead,
          cacheWrite: 0,
          totalTokens: est.total_tokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        if (observedThinking !== null && observedThinking !== undefined) {
          partial.providerThinkingLevel = String(observedThinking);
        }
        partial.stopReason = hasToolCalls ? 'toolUse' : 'stop';
        stream.push({ type: 'done', reason: partial.stopReason, message: partial });
        stream.end();
        if (continuationTurn && cleanTurnResult && !salvaged && !options?.signal?.aborted) {
          continuationTurn.commit(cleanTurnResult, { incomplete: Boolean(cleanTurnResult.incomplete) });
        }
        if (cleanTurnResult?.continuationHandle?.conversationId) {
          observedConversations.add(cleanTurnResult.continuationHandle.conversationId);
        }
      } catch (error) {
        endThinkingBlock({ flushPending: started });
        endTextBlock({ flushPending: started });
        const isAborted =
          options?.signal?.aborted ||
          error?.code === 'NATIVE_TURN_ABORTED' ||
          error?.code === 'REQUEST_CANCELLED';
        const stopReason = isAborted ? 'aborted' : 'error';
        if (publishedBytes > 0 || publishedThoughtBytes > 0 || promptChars > 0 || imageCount > 0) {
          const est = estimateUsage({ promptChars, imageCount, outputBytes: publishedBytes + publishedThoughtBytes });
          partial.usage = {
            input: est.prompt_tokens,
            output: est.completion_tokens,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: est.total_tokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          };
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
