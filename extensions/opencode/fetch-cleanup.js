import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { ContinuationCache, resolvePrefixCacheTtlEnv } from '../../src/gateway/continuation-cache.mjs';
import { parseOptOutBooleanEnv } from '../../src/gateway/continuation-turn.mjs';
import {
  clearAllNativeConversations as defaultClearAllNativeConversations,
  deleteNativeConversation as defaultDeleteNativeConversation,
} from '../../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.mjs';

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

  const prefixCacheTtl = resolvePrefixCacheTtlEnv(env);
  const createContinuationCache = (options = {}) => {
    ownedCache = new ContinuationCache({
      ...prefixCacheTtl,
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
