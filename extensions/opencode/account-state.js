import crypto from 'node:crypto';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { createOpenCodeAutoCleanup } from './fetch-cleanup.js';

export const MAX_ACCOUNT_TIER_ENTRIES = 64;
export const ACCOUNT_TIER_TTL_MS = 10 * 60 * 1000;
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

export function createAccountStateRegistry({
  env = process.env,
  autoDeleteConversations = undefined,
  openTurn = undefined,
  deleteConversation = undefined,
  now = Date.now,
  tierTtlMs = ACCOUNT_TIER_TTL_MS,
  maxTierEntries = MAX_ACCOUNT_TIER_ENTRIES,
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
  // Plugin-scoped single-flight tier probe registry shared across loader() and provider.models().
  const inflightTierProbes = new Map();
  let nextRuntimeSeq = 0;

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

  function clearAccountTier(key) {
    if (!key) return;
    tierCache.delete(key);
    if (legacyFallbackTier.key === key) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
    }
  }

  function clearLegacyTierIfMatches(key = null) {
    if (key === null || legacyFallbackTier.key === key) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
    }
  }

  function getLegacyTier() {
    if (!legacyFallbackTier.key || legacyFallbackTier.tier === 'unknown') return 'unknown';
    if (now() - legacyFallbackTier.updatedAt >= tierTtlMs) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
      return 'unknown';
    }
    return legacyFallbackTier.tier;
  }

  function probeTierSingleFlight(key, probeFn, { updateLegacy = false } = {}) {
    if (!key) return probeFn();
    let pending = inflightTierProbes.get(key);
    if (!pending) {
      const created = (async () => {
        try {
          const tier = await probeFn();
          if (typeof tier === 'string' && tier && tier !== 'unknown') {
            setAccountTier(key, tier, { updateLegacy });
          }
          return tier;
        } finally {
          if (inflightTierProbes.get(key) === created) {
            inflightTierProbes.delete(key);
          }
        }
      })();
      created.catch(() => {});
      inflightTierProbes.set(key, created);
      pending = created;
    }
    return pending;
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
    touchLru(runtimes, key, created, maxRuntimes, (evicted) => {
      try { evicted?.dispose?.(); } catch {}
    });
    return created;
  }

  function rekeyRuntime(oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) return;
    const existing = runtimes.get(oldKey);
    if (!existing || !existing.isActive()) return;
    runtimes.delete(oldKey);
    existing.accountKey = newKey;
    const displaced = runtimes.get(newKey);
    if (displaced && displaced !== existing) {
      try { displaced.dispose(); } catch {}
    }
    touchLru(runtimes, newKey, existing, maxRuntimes, (evicted) => {
      try { evicted?.dispose?.(); } catch {}
    });
  }

  function evictRuntime(key, expectedRuntime = null) {
    if (expectedRuntime && !key) {
      try { expectedRuntime.dispose(); } catch {}
      return;
    }
    if (!key) return;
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
    clearAccountTier,
    clearLegacyTierIfMatches,
    getLegacyTier,
    probeTierSingleFlight,
    recordVerifiedRotation,
    isVerifiedRotation,
    getOrCreateRuntime,
    rekeyRuntime,
    evictRuntime,
  };
}
