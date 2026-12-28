import crypto from 'node:crypto';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { createOpenCodeAutoCleanup } from './fetch-cleanup.js';

export const MAX_ACCOUNT_TIER_ENTRIES = 64;
export const ACCOUNT_TIER_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_USAGE_CACHE_TTL_MS = 30_000;
export const MAX_USAGE_CACHE_ENTRIES = 32;
export const MAX_ACCOUNT_RUNTIMES = 32;
export const MAX_VERIFIED_ROTATIONS = 64;
export const VERIFIED_ROTATION_TTL_MS = 10 * 60 * 1000;

export function hashAccountIdentity(prefix, value) {
  if (typeof value !== 'string' || !value) return null;
  return `${prefix}:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

export function accountKeyFromRefresh(refresh) {
  return hashAccountIdentity('refresh', refresh);
}

export function accountKeyFromAuth(auth) {
  if (!auth || auth.type !== 'oauth') return null;
  if (typeof auth.refresh === 'string' && auth.refresh) {
    return accountKeyFromRefresh(auth.refresh);
  }
  if (typeof auth.access === 'string' && auth.access) {
    return hashAccountIdentity('access', auth.access);
  }
  return null;
}

function touchLru(map, key, value, maxEntries, onEvict = null) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    const oldestVal = map.get(oldestKey);
    map.delete(oldestKey);
    onEvict?.(oldestVal, oldestKey);
  }
  map.set(key, value);
}

function abortReasonError(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' });
}

function cloneUsageWindows(windows) {
  return Array.isArray(windows) ? windows.map((w) => ({ ...w })) : [];
}

function createSharedFlight(map, key, waiter, runFn) {
  const flight = {
    controller: new AbortController(),
    waiters: new Set([waiter]),
    abortedAll: false,
    settled: false,
    promise: null,
  };
  map.set(key, flight);
  flight.onAllAborted = () => {
    if (map.get(key) === flight) map.delete(key);
  };
  flight.promise = (async () => {
    try {
      return await runFn(flight);
    } finally {
      flight.settled = true;
      if (map.get(key) === flight) map.delete(key);
    }
  })();
  flight.promise.catch(() => {});
  return flight;
}

function waitForSharedFlight(flight, waiter, signal) {
  if (!signal) {
    return flight.promise.finally(() => {
      flight.waiters.delete(waiter);
    });
  }
  return new Promise((resolve, reject) => {
    const detachAndAbortIfLast = () => {
      flight.waiters.delete(waiter);
      if (!flight.settled && !flight.abortedAll && flight.waiters.size === 0) {
        flight.abortedAll = true;
        flight.onAllAborted?.();
        flight.controller.abort(signal.reason || abortReasonError(signal));
      }
      reject(abortReasonError(signal));
    };
    if (signal.aborted) {
      detachAndAbortIfLast();
      return;
    }
    const onAbort = () => detachAndAbortIfLast();
    signal.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        flight.waiters.delete(waiter);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        flight.waiters.delete(waiter);
        reject(err);
      },
    );
  });
}

export function createAccountStateRegistry({
  env = process.env,
  autoDeleteConversations = undefined,
  openTurn = undefined,
  deleteConversation = undefined,
  now = Date.now,
  tierTtlMs = ACCOUNT_TIER_TTL_MS,
  maxTierEntries = MAX_ACCOUNT_TIER_ENTRIES,
  usageCacheTtlMs = DEFAULT_USAGE_CACHE_TTL_MS,
  maxUsageCacheEntries = MAX_USAGE_CACHE_ENTRIES,
  maxRuntimes = MAX_ACCOUNT_RUNTIMES,
  rotationTtlMs = VERIFIED_ROTATION_TTL_MS,
  maxRotations = MAX_VERIFIED_ROTATIONS,
} = {}) {
  const tierCache = new Map();
  // Legacy fallback ONLY for no-context callers (older OpenCode calling provider.models(provider)
  // without passing { auth }). Never read when context supplies an auth property.
  let legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
  const runtimes = new Map();
  // Bounded verified same-account refresh-token rotation lineage (oldKey -> { nextKey, recordedAt })
  // so existing loaders observing a persisted refresh rotation preserve the migrated runtime.
  const verifiedRotations = new Map();
  // Plugin-scoped single-flight tier probe registry shared across loader(), provider.models(), and auth.usage().
  const inflightTierProbes = new Map();
  // Per-account GetUsageInfo single-flight registry + bounded 30s RAM snapshot cache + monotonic generation guard.
  const usageCache = new Map();
  const inflightUsageReads = new Map();
  const usageGenerations = new Map();
  const maxUsageGenerations = Math.max(maxTierEntries, maxUsageCacheEntries * 2);
  let nextUsageGeneration = 1;
  let floorUsageGeneration = 1;
  let nextRuntimeSeq = 0;

  function getUsageGeneration(key) {
    if (!key) return floorUsageGeneration;
    const recorded = usageGenerations.get(key);
    if (recorded !== undefined) {
      usageGenerations.delete(key);
      usageGenerations.set(key, recorded);
      return Math.max(floorUsageGeneration, recorded);
    }
    touchLru(usageGenerations, key, floorUsageGeneration, maxUsageGenerations, (evictedGen) => {
      if (evictedGen > floorUsageGeneration) floorUsageGeneration = evictedGen;
    });
    return floorUsageGeneration;
  }

  function bumpUsageGeneration(key) {
    if (!key) return ++nextUsageGeneration;
    const nextGen = ++nextUsageGeneration;
    touchLru(usageGenerations, key, nextGen, maxUsageGenerations, (evictedGen) => {
      if (evictedGen > floorUsageGeneration) floorUsageGeneration = evictedGen;
    });
    return nextGen;
  }

  function clearAccountUsage(key) {
    if (!key) return;
    bumpUsageGeneration(key);
    usageCache.delete(key);
    inflightUsageReads.delete(key);
  }

  function clearAllUsage() {
    floorUsageGeneration = ++nextUsageGeneration;
    usageCache.clear();
    inflightUsageReads.clear();
  }

  function getCachedUsage(key) {
    if (!key || usageCacheTtlMs <= 0) return null;
    const entry = usageCache.get(key);
    if (!entry) return null;
    if (entry.generation !== getUsageGeneration(key) || now() - entry.updatedAt >= usageCacheTtlMs) {
      usageCache.delete(key);
      return null;
    }
    usageCache.delete(key);
    usageCache.set(key, entry);
    return cloneUsageWindows(entry.windows);
  }

  function readAccountUsage(key, fetchFn, { asked = false, signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortReasonError(signal));
    if (!key) return Promise.resolve().then(() => fetchFn(signal)).then(cloneUsageWindows);
    if (!asked) {
      const cached = getCachedUsage(key);
      if (cached !== null) return Promise.resolve(cached);
    }
    const targetGen = asked ? bumpUsageGeneration(key) : getUsageGeneration(key);
    if (asked) usageCache.delete(key);

    const waiter = {};
    let flight = !asked ? inflightUsageReads.get(key) : null;
    if (!flight || flight.abortedAll || flight.settled || flight.generation !== targetGen) {
      flight = createSharedFlight(inflightUsageReads, key, waiter, async (created) => {
        const normalized = cloneUsageWindows(await fetchFn(created.controller.signal));
        if (!created.abortedAll && usageCacheTtlMs > 0 && getUsageGeneration(key) === targetGen) {
          touchLru(usageCache, key, { windows: normalized, updatedAt: now(), generation: targetGen }, maxUsageCacheEntries);
        }
        return normalized;
      });
      flight.generation = targetGen;
    } else {
      flight.waiters.add(waiter);
    }
    return waitForSharedFlight(flight, waiter, signal).then(cloneUsageWindows);
  }

  function getCachedTier(key) {
    if (!key) return null;
    const entry = tierCache.get(key);
    if (!entry) return null;
    if (now() - entry.updatedAt >= tierTtlMs) {
      tierCache.delete(key);
      return null;
    }
    tierCache.delete(key);
    tierCache.set(key, entry);
    return entry.tier;
  }

  function setAccountTier(key, tier, { updateLegacy = true } = {}) {
    if (!key || typeof tier !== 'string' || !tier || tier === 'unknown') return;
    const updatedAt = now();
    touchLru(tierCache, key, { tier, updatedAt }, maxTierEntries);
    if (updateLegacy) {
      legacyFallbackTier = { key, tier, updatedAt };
    }
  }

  function promoteCachedTierToLegacy(key) {
    if (!key) return;
    const entry = tierCache.get(key);
    if (!entry || entry.tier === 'unknown' || now() - entry.updatedAt >= tierTtlMs) return;
    legacyFallbackTier = { key, tier: entry.tier, updatedAt: entry.updatedAt };
  }

  function clearAccountTier(key) {
    if (!key) return;
    tierCache.delete(key);
    inflightTierProbes.delete(key);
    clearAccountUsage(key);
    if (legacyFallbackTier.key === key) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
    }
  }

  function clearLegacyTierIfMatches(key = null) {
    if (key === null || legacyFallbackTier.key === key) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
    }
  }

  function clearLegacyAccountState() {
    const prevKey = legacyFallbackTier.key;
    legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
    if (prevKey) clearAccountTier(prevKey);
    clearAllUsage();
  }

  function getLegacyTier() {
    if (!legacyFallbackTier.key || legacyFallbackTier.tier === 'unknown') return 'unknown';
    if (now() - legacyFallbackTier.updatedAt >= tierTtlMs) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
      return 'unknown';
    }
    return legacyFallbackTier.tier;
  }

  function probeTierSingleFlight(key, probeFn, { updateLegacy = false, signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortReasonError(signal));
    if (!key) return probeFn(signal);
    const waiter = { updateLegacy: Boolean(updateLegacy) };
    let flight = inflightTierProbes.get(key);
    if (!flight || flight.abortedAll || flight.settled) {
      flight = createSharedFlight(inflightTierProbes, key, waiter, async (created) => {
        const tier = await probeFn(created.controller.signal);
        if (
          !created.abortedAll &&
          inflightTierProbes.get(key) === created &&
          typeof tier === 'string' &&
          tier &&
          tier !== 'unknown'
        ) {
          setAccountTier(key, tier, { updateLegacy: [...created.waiters].some((w) => w.updateLegacy) });
        }
        return tier;
      });
    } else {
      flight.waiters.add(waiter);
    }
    return waitForSharedFlight(flight, waiter, signal);
  }

  function recordVerifiedRotation(oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) return;
    touchLru(verifiedRotations, oldKey, { nextKey: newKey, recordedAt: now() }, maxRotations);
  }

  function isVerifiedRotation(oldKey, targetKey) {
    if (!oldKey || !targetKey || oldKey === targetKey) return false;
    let cursor = oldKey;
    const visited = new Set([cursor]);
    for (let hop = 0; hop < 4; hop++) {
      const entry = verifiedRotations.get(cursor);
      if (!entry) return false;
      if (now() - entry.recordedAt >= rotationTtlMs) {
        verifiedRotations.delete(cursor);
        return false;
      }
      if (entry.nextKey === targetKey) return true;
      if (visited.has(entry.nextKey)) return false;
      visited.add(entry.nextKey);
      cursor = entry.nextKey;
    }
    return false;
  }

  function clearRotationsForKey(key) {
    if (!key) return;
    verifiedRotations.delete(key);
    for (const [k, entry] of verifiedRotations.entries()) {
      if (entry.nextKey === key) verifiedRotations.delete(k);
    }
  }

  function createRuntime(accountKey) {
    const id = `rt${++nextRuntimeSeq}_${String(accountKey || 'ephemeral').slice(-10)}`;
    const clientInstanceId = crypto.randomUUID();
    let continuationCache = null;
    let revoked = false;
    const cleanup = createOpenCodeAutoCleanup({
      env,
      ...(autoDeleteConversations !== undefined ? { autoDeleteConversations } : {}),
      ...(openTurn ? { openTurn } : {}),
      ...(deleteConversation !== undefined ? { deleteConversation } : {}),
      getContinuationCache: () => (revoked ? null : continuationCache),
    });
    const blobCache = createImageBlobCache({ now });
    const runtime = {
      id,
      clientInstanceId,
      accountKey,
      autoCleanup: cleanup.autoCleanup,
      blobCache,
      isActive() {
        return !revoked;
      },
      getCachedUsage() {
        return revoked ? null : getCachedUsage(runtime.accountKey);
      },
      get continuationCache() {
        return revoked ? null : continuationCache;
      },
      ensureContinuationCache() {
        if (revoked) return null;
        if (!continuationCache) {
          continuationCache = cleanup.createContinuationCache();
        }
        return continuationCache;
      },
      clearPrefixCache: cleanup.clearPrefixCache,
      dispose() {
        if (revoked) return;
        revoked = true;
        cleanup.clearPrefixCache();
        blobCache.clear();
      },
    };
    return runtime;
  }

  function getOrCreateRuntime(key) {
    if (!key) return createRuntime('ephemeral');
    const existing = runtimes.get(key);
    if (existing && existing.isActive()) {
      runtimes.delete(key);
      runtimes.set(key, existing);
      return existing;
    }
    if (existing) runtimes.delete(key);
    const created = createRuntime(key);
    touchLru(runtimes, key, created, maxRuntimes, (evicted, evictedKey) => {
      if (evictedKey) clearAccountUsage(evictedKey);
      try { evicted?.dispose?.(); } catch {}
    });
    return created;
  }

  function rekeyRuntime(oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) return;
    clearAccountUsage(oldKey);
    clearAccountUsage(newKey);
    const existing = runtimes.get(oldKey);
    if (!existing || !existing.isActive()) return;
    runtimes.delete(oldKey);
    existing.accountKey = newKey;
    const displaced = runtimes.get(newKey);
    if (displaced && displaced !== existing) {
      try { displaced.dispose(); } catch {}
    }
    touchLru(runtimes, newKey, existing, maxRuntimes, (evicted, evictedKey) => {
      if (evictedKey) clearAccountUsage(evictedKey);
      try { evicted?.dispose?.(); } catch {}
    });
  }

  function evictRuntime(key, expectedRuntime = null) {
    if (expectedRuntime && !key) {
      try { expectedRuntime.dispose(); } catch {}
      return;
    }
    if (!key) return;
    clearAccountUsage(key);
    clearRotationsForKey(key);
    const existing = runtimes.get(key);
    if (expectedRuntime && existing !== expectedRuntime) {
      try { expectedRuntime.dispose(); } catch {}
      return;
    }
    if (existing) {
      runtimes.delete(key);
      try { existing.dispose(); } catch {}
    } else if (expectedRuntime) {
      try { expectedRuntime.dispose(); } catch {}
    }
  }

  return {
    getCachedTier,
    setAccountTier,
    promoteCachedTierToLegacy,
    clearAccountTier,
    clearLegacyTierIfMatches,
    clearLegacyAccountState,
    getLegacyTier,
    probeTierSingleFlight,
    getCachedUsage,
    readAccountUsage,
    clearAccountUsage,
    clearAllUsage,
    recordVerifiedRotation,
    isVerifiedRotation,
    getOrCreateRuntime,
    rekeyRuntime,
    evictRuntime,
  };
}
