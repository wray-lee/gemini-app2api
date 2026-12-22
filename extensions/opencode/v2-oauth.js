import crypto from 'node:crypto';
import { refreshNativeCredential as defaultRefreshNativeCredential } from '../../native-wire/oauth-loopback.mjs';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.mjs';
import { resolveOAuthConfig } from '../pi/auth.js';
import { PROVIDER_ID } from './models.js';

export function computeExpiresAtMs(expiresInSeconds, now = Date.now) {
  const ttlSeconds = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 3600;
  return Math.max(0, Math.floor(now() + Math.max(60, ttlSeconds - 300) * 1000));
}

export function connectionKey(connection) {
  if (!connection || typeof connection !== 'object') return null;
  const type = typeof connection.type === 'string' ? connection.type : '';
  const id = typeof connection.id === 'string' ? connection.id : '';
  if (!type && !id) return null;
  return `${type}:${id}`;
}

export function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' }),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function verifiedMetaTier(metadata) {
  return metadata?.tierRpc === 'GetUserStatus' && typeof metadata?.tier === 'string' && metadata.tier
    ? metadata.tier
    : null;
}

export function createOpenCodeV2CredentialManager({
  ctx,
  eventSignal,
  continuationCache = null,
  env = process.env,
  acceptTerms = true,
  oauthMethodId = 'google-gemini-oauth',
  defaultProfile = DEFAULT_OAUTH_PROFILE,
  refreshNativeCredential = defaultRefreshNativeCredential,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTerms,
  subscriptionFetch = defaultFetchGoogleSubscription,
  decodeSubscription = defaultDecodeSubscription,
  identifyGoogleAccount = defaultIdentifyGoogleAccount,
  now = Date.now,
}) {
  let activeTier = 'unknown';
  let appliedModelTier = 'unknown';
  let accountEpoch = 0;
  let clientInstanceId = crypto.randomUUID();
  let switchGeneration = 0;
  let currentConnKey = null;
  let currentIdentity = null;
  let forcedCred = null;
  let tierState = { identity: null, tier: 'unknown' };
  let inflightForceRefresh = null;
  let inflightForceRefreshIdentity = null;
  let inflightTierProbe = null;
  let inflightTierProbeIdentity = null;
  let setupReady = false;
  let modelReloadNeeded = false;

  const bumpAccountEpoch = () => {
    const prev = accountEpoch;
    accountEpoch++;
    clientInstanceId = crypto.randomUUID();
    continuationCache?.evictByOwner(`oc:${prev}`);
  };

  async function detectSubscriptionTier(accessToken, { signal } = {}) {
    try {
      const { payload } = await subscriptionFetch(accessToken, { signal, timeoutMs: 8000 });
      const sub = decodeSubscription(payload);
      return typeof sub?.tier === 'string' && sub.tier ? sub.tier : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async function detectAccountId(accessToken) {
    try {
      const identity = await identifyGoogleAccount({ accessToken }, { timeoutMs: 8000 });
      return typeof identity?.email === 'string' && identity.email ? identity.email : undefined;
    } catch {
      return undefined;
    }
  }

  // Pure credential builder — NEVER mutates activeTier/tierState directly, because the login or
  // refreshed credential may belong to a secondary saved account or precede credential.switched.
  async function finalizeOAuthCredential(config, tokens, previousMetadata = {}, { signal } = {}) {
    const throwIfAborted = () => {
      if (signal?.aborted) {
        throw (signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('Google OAuth login cancelled'), { code: 'LOGIN_CANCELLED' }));
      }
    };
    throwIfAborted();
    if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      throw new Error('Google OAuth login did not return a refresh token');
    }
    const scoped = await refreshNativeCredential(config, tokens.refreshToken, ...(signal ? [{ signal }] : []));
    throwIfAborted();
    if (!scoped?.accessToken) {
      throw new Error('Google OAuth token exchange did not return an access token');
    }
    if (acceptTerms === true) {
      try {
        await acceptGoogleMainTerms(scoped.accessToken, { ...(signal ? { signal } : {}), timeoutMs: 15_000 });
      } catch (err) {
        if (signal?.aborted) throw err;
        // Non-fatal: accounts with already-accepted terms proceed cleanly.
      }
      throwIfAborted();
    }
    const [tier, accountId] = await Promise.all([
      detectSubscriptionTier(scoped.accessToken, ...(signal ? [{ signal }] : [])),
      detectAccountId(scoped.accessToken),
    ]);
    throwIfAborted();
    const refresh = scoped.refreshToken || tokens.refreshToken;
    const priorTier = verifiedMetaTier(previousMetadata);
    const resolvedTier = tier !== 'unknown' ? tier : (priorTier || 'unknown');
    const resolvedEmail = accountId || (typeof previousMetadata?.email === 'string' ? previousMetadata.email : undefined);
    const metadata = {
      ...(resolvedEmail ? { email: resolvedEmail } : {}),
      ...(resolvedTier !== 'unknown' ? { tier: resolvedTier, tierRpc: 'GetUserStatus' } : {}),
    };
    return {
      type: 'oauth',
      methodID: oauthMethodId,
      refresh,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds, now),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };
  }

  async function refreshOAuthCredential(credential) {
    const config = resolveOAuthConfig({ defaultProfile, env });
    const refreshed = await refreshNativeCredential(config, credential.refresh, { signal: eventSignal });
    if (!refreshed?.accessToken) {
      throw new Error('OAuth refresh did not return an access token');
    }
    const [tier, accountId] = await Promise.all([
      detectSubscriptionTier(refreshed.accessToken, { signal: eventSignal }),
      detectAccountId(refreshed.accessToken),
    ]);
    const priorTier = verifiedMetaTier(credential?.metadata);
    const resolvedTier = tier !== 'unknown' ? tier : (priorTier || 'unknown');
    const resolvedEmail = accountId || (typeof credential?.metadata?.email === 'string' ? credential.metadata.email : undefined);
    const { tier: _oldTier, tierRpc: _oldRpc, ...restMeta } =
      credential?.metadata && typeof credential.metadata === 'object' ? credential.metadata : {};
    const metadata = {
      ...restMeta,
      ...(resolvedEmail ? { email: resolvedEmail } : {}),
      ...(resolvedTier !== 'unknown' ? { tier: resolvedTier, tierRpc: 'GetUserStatus' } : {}),
    };
    const nextRefresh = refreshed.refreshToken || credential.refresh;
    // Do NOT mutate activeTier/tierState here: credential may be a secondary account.
    return {
      type: 'oauth',
      methodID: credential.methodID || oauthMethodId,
      refresh: nextRefresh,
      access: refreshed.accessToken,
      expires: computeExpiresAtMs(refreshed.expiresInSeconds, now),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };
  }

  // Atomically read active() + resolve(connection), then verify that neither the active connection ID
  // nor switchGeneration changed while resolve() was awaiting.
  async function resolveActiveOAuthSnapshot() {
    const startGen = switchGeneration;
    const connection = await ctx?.integration?.connection?.active?.(PROVIDER_ID);
    if (!connection) {
      if (switchGeneration !== startGen) return { stale: true };
      return { stale: false, connKey: null, cred: null, startGen };
    }
    const connKey = connectionKey(connection);
    const cred = await ctx?.integration?.connection?.resolve?.(connection);
    if (switchGeneration !== startGen) {
      return { stale: true };
    }
    const verifyConn = await ctx?.integration?.connection?.active?.(PROVIDER_ID);
    if (switchGeneration !== startGen || connectionKey(verifyConn) !== connKey) {
      return { stale: true };
    }
    if (!cred || cred.type !== 'oauth' || typeof cred.refresh !== 'string' || !cred.refresh) {
      return { stale: false, connKey, cred: null, startGen };
    }
    return { stale: false, connKey, cred, startGen };
  }

  async function reloadModelsIfTierDiverged() {
    if (eventSignal.aborted) return;
    if (!setupReady) {
      modelReloadNeeded = true;
      return;
    }
    if (activeTier === appliedModelTier) return;
    const targetTier = activeTier;
    await ctx?.model?.reload?.()?.catch?.(() => {});
    // If ctx.model.reload() doesn't re-run transform synchronously (e.g. minimal mocks), mark applied.
    if (activeTier === targetTier) {
      appliedModelTier = targetTier;
    }
  }

  async function updateTierFromActiveConnection({ reloadModels = false } = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (eventSignal.aborted) return;
      let snap;
      try {
        snap = await resolveActiveOAuthSnapshot();
      } catch {
        return;
      }
      if (snap.stale) continue;

      if (snap.cred) {
        if (snap.cred.refresh !== currentIdentity || snap.connKey !== currentConnKey) {
          currentConnKey = snap.connKey;
          currentIdentity = snap.cred.refresh;
          forcedCred = null;
          tierState = { identity: null, tier: 'unknown' };
          bumpAccountEpoch();
        }
        const metaTier = verifiedMetaTier(snap.cred.metadata);
        if (metaTier) {
          activeTier = metaTier;
          tierState = { identity: snap.cred.refresh, tier: metaTier };
        } else if (tierState.identity === snap.cred.refresh) {
          activeTier = tierState.tier;
        } else {
          activeTier = 'unknown';
        }
      } else {
        if (currentIdentity !== null || currentConnKey !== null) {
          currentConnKey = null;
          currentIdentity = null;
          forcedCred = null;
          tierState = { identity: null, tier: 'unknown' };
          bumpAccountEpoch();
        }
        activeTier = 'unknown';
      }

      if (reloadModels) {
        await reloadModelsIfTierDiverged();
      }
      return;
    }
  }

  async function resolveTierForIdentity(accessToken, identity, connKey, metaTier, { signal } = {}) {
    if (typeof metaTier === 'string' && metaTier && metaTier !== 'unknown') {
      if (currentIdentity === identity && currentConnKey === connKey) {
        tierState = { identity, tier: metaTier };
        activeTier = metaTier;
        void reloadModelsIfTierDiverged();
      }
      return metaTier;
    }
    if (tierState.identity === identity && tierState.tier !== 'unknown') {
      return tierState.tier;
    }
    if (!inflightTierProbe || inflightTierProbeIdentity !== identity) {
      const startGen = switchGeneration;
      const startEpoch = accountEpoch;
      // Shared tier probe is decoupled from any single caller's signal (bound only to plugin unload).
      const probePromise = (async () => {
        const tier = await detectSubscriptionTier(accessToken, { signal: eventSignal });
        const snap = await resolveActiveOAuthSnapshot();
        if (
          snap.stale ||
          !snap.cred ||
          snap.cred.refresh !== identity ||
          snap.connKey !== connKey ||
          switchGeneration !== startGen ||
          accountEpoch !== startEpoch
        ) {
          throw Object.assign(new Error('Google Gemini OAuth account changed during tier detection; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        // Never permanently cache transient 'unknown' failures so future turns can re-probe.
        if (tier !== 'unknown') {
          tierState = { identity, tier };
          activeTier = tier;
          void reloadModelsIfTierDiverged();
        }
        return tier;
      })();
      probePromise.catch(() => {});
      inflightTierProbe = probePromise;
      inflightTierProbeIdentity = identity;
      probePromise.finally(() => {
        if (inflightTierProbe === probePromise) {
          inflightTierProbe = null;
          inflightTierProbeIdentity = null;
        }
      });
    }
    return awaitWithSignal(inflightTierProbe, signal);
  }

  async function resolveAccessToken({ signal, forceRefresh = false } = {}) {
    const snap = await resolveActiveOAuthSnapshot();
    if (snap.stale) {
      throw Object.assign(new Error('Google Gemini OAuth account changed while resolving credentials; retry request.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
        status: 401,
      });
    }
    const { cred, connKey } = snap;
    if (!cred) {
      if (currentIdentity !== null || currentConnKey !== null) {
        currentConnKey = null;
        currentIdentity = null;
        forcedCred = null;
        tierState = { identity: null, tier: 'unknown' };
        bumpAccountEpoch();
      }
      activeTier = 'unknown';
      throw Object.assign(new Error('Google Gemini OAuth session is signed out. Connect Google Gemini in OpenCode to sign in.'), {
        code: 'OAUTH_LOGGED_OUT',
        status: 401,
      });
    }

    if (cred.refresh !== currentIdentity || connKey !== currentConnKey) {
      currentConnKey = connKey;
      currentIdentity = cred.refresh;
      forcedCred = null;
      tierState = { identity: null, tier: 'unknown' };
      bumpAccountEpoch();
    }
    const activeEpoch = accountEpoch;
    const startGen = switchGeneration;
    const metaTier = verifiedMetaTier(cred.metadata);

    if (!forceRefresh) {
      const useForced =
        forcedCred &&
        forcedCred.identity === cred.refresh &&
        forcedCred.connKey === connKey &&
        forcedCred.expires > now() + 60_000 &&
        (!Number.isFinite(cred.expires) || forcedCred.expires >= cred.expires);
      const candidateAccess = useForced ? forcedCred.access : cred.access;
      const candidateExpires = useForced ? forcedCred.expires : cred.expires;
      if (
        typeof candidateAccess === 'string' &&
        candidateAccess &&
        (!Number.isFinite(candidateExpires) || candidateExpires > now() + 60_000)
      ) {
        const subscriptionTier = await resolveTierForIdentity(candidateAccess, cred.refresh, connKey, metaTier, { signal });
        if (switchGeneration !== startGen || accountEpoch !== activeEpoch) {
          throw Object.assign(new Error('Google Gemini OAuth account changed before request dispatch; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        return { accessToken: candidateAccess, subscriptionTier, accountEpoch: activeEpoch };
      }
    }

    const startIdentity = cred.refresh;
    if (!inflightForceRefresh || inflightForceRefreshIdentity !== startIdentity) {
      const refreshTokenToUse =
        forcedCred && forcedCred.identity === startIdentity && forcedCred.connKey === connKey && forcedCred.rotatedRefresh
          ? forcedCred.rotatedRefresh
          : startIdentity;
      // Shared force-refresh is decoupled from any single caller's signal (bound only to plugin unload).
      const refreshPromise = (async () => {
        const config = resolveOAuthConfig({ defaultProfile, env });
        const refreshed = await refreshNativeCredential(config, refreshTokenToUse, { signal: eventSignal });
        if (!refreshed?.accessToken) {
          throw Object.assign(new Error('OAuth refresh did not return an access token'), {
            code: 'OAUTH_REFRESH_FAILED',
            status: 401,
          });
        }
        const subscriptionTier = await resolveTierForIdentity(
          refreshed.accessToken,
          startIdentity,
          connKey,
          metaTier,
          { signal: eventSignal },
        );
        // Re-verify active connection + generation + epoch AFTER all network awaits before mutating forcedCred.
        const latestSnap = await resolveActiveOAuthSnapshot();
        if (latestSnap.stale || switchGeneration !== startGen || accountEpoch !== activeEpoch) {
          throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        if (!latestSnap.cred) {
          throw Object.assign(new Error('Google Gemini OAuth session is signed out.'), {
            code: 'OAUTH_LOGGED_OUT',
            status: 401,
          });
        }
        if (latestSnap.cred.refresh !== startIdentity || latestSnap.connKey !== connKey) {
          throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        const expires = computeExpiresAtMs(refreshed.expiresInSeconds, now);
        forcedCred = {
          identity: startIdentity,
          connKey,
          access: refreshed.accessToken,
          expires,
          ...(refreshed.refreshToken && refreshed.refreshToken !== startIdentity
            ? { rotatedRefresh: refreshed.refreshToken }
            : {}),
        };
        return { accessToken: refreshed.accessToken, subscriptionTier, accountEpoch: activeEpoch };
      })();
      refreshPromise.catch(() => {});
      inflightForceRefresh = refreshPromise;
      inflightForceRefreshIdentity = startIdentity;
      refreshPromise.finally(() => {
        if (inflightForceRefresh === refreshPromise) {
          inflightForceRefresh = null;
          inflightForceRefreshIdentity = null;
        }
      });
    }
    return awaitWithSignal(inflightForceRefresh, signal);
  }

  return {
    getActiveTier: () => activeTier,
    getAccountEpoch: () => accountEpoch,
    getClientInstanceId: () => clientInstanceId,
    bumpSwitchGeneration: () => {
      switchGeneration++;
    },
    markModelTierApplied: () => {
      appliedModelTier = activeTier;
      return activeTier;
    },
    markSetupReady: async () => {
      setupReady = true;
      if (modelReloadNeeded || activeTier !== appliedModelTier) {
        modelReloadNeeded = false;
        await reloadModelsIfTierDiverged();
      }
    },
    detectSubscriptionTier,
    detectAccountId,
    finalizeOAuthCredential,
    refreshOAuthCredential,
    resolveActiveOAuthSnapshot,
    reloadModelsIfTierDiverged,
    updateTierFromActiveConnection,
    resolveTierForIdentity,
    resolveAccessToken,
  };
}
