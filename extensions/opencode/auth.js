import crypto from 'node:crypto';
import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.mjs';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.mjs';
import { fetchGoogleUsageInfo as defaultFetchGoogleQuota } from '../../src/gateway/quota-transport.mjs';
import {
  decodeUsageInfo as defaultDecodeQuotaUsage,
  quotaFailureCode,
  sortQuotaUsageRows,
} from '../../src/gateway/quota.mjs';
import { parseOptInBooleanEnv, parseOptOutBooleanEnv } from '../../src/gateway/continuation-turn.mjs';
import { resolveOAuthConfig, computeExpiresAtMs } from '../pi/auth.js';
import { PROVIDER_ID, VIRTUAL_BASE_URL } from './models.js';
import { createOpenCodeAutoCleanup, createOpenCodeFetch, DEFAULT_OPENCODE_TIMEOUT_MS } from './fetch.js';
import { PROVIDER_ICON } from './icon.js';

const SUBSCRIPTION_PLAN_LABELS = Object.freeze({
  free: 'Free',
  plus: 'AI Plus',
  pro: 'AI Pro',
  ultra: 'AI Ultra',
  ultra_neon: 'Ultra/Neon',
});

// Single source of truth for the Gemini History privacy disclosure. User-facing only:
// never sent to the model, never an AI-callable tool, never triggers an account/history lookup.
export const GEMINI_HISTORY_PRIVACY_URL = 'https://myactivity.google.com/product/gemini';
export const GEMINI_HISTORY_PRIVACY_NOTICE =
  'Privacy notice: explicit Gemini models (Neon, Helium, Carbon) require Gemini History ON and run as ordinary Google Gemini chats, so prompts, source code, file contents, and tool results may be saved in your Google account. Use a dedicated Google account for coding agents. Turning Gemini History off at https://myactivity.google.com/product/gemini causes Google to force Auto model selection for explicit models. Only Auto / mode-6 requests use temporary chat. This plugin never changes your Google account settings.';

const MAX_NOTIFIED_PRIVACY_IDENTITIES = 64;

function isRetryableQuotaAuthError(error) {
  if (error?.code !== 'QUOTA_AUTH_REJECTED') return false;
  const ev = error?.quotaEvidence;
  if (ev && (ev.httpStatus !== null || ev.grpcStatus !== null)) {
    return ev.httpStatus === 401 || ev.grpcStatus === 16;
  }
  return error?.status === 401;
}

function awaitWithSignal(promise, signal) {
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

async function readAuthStore(getAuth) {
  try {
    return await getAuth();
  } catch {
    throw Object.assign(new Error('OpenCode OAuth credential store is unavailable.'), {
      code: 'AUTH_STORE_UNAVAILABLE',
      status: 500,
    });
  }
}

export function resolveOpenCodeAcceptTerms(env = process.env) {
  const raw = typeof env?.GEMINI_OPENCODE_ACCEPT_TERMS === 'string'
    ? env.GEMINI_OPENCODE_ACCEPT_TERMS.trim().toLowerCase()
    : '';
  return raw !== '0' && raw !== 'false';
}

export function resolveOpenCodeStreamThoughts(env = process.env) {
  return parseOptInBooleanEnv(env?.GEMINI_OPENCODE_STREAM_THOUGHTS);
}

export function resolveOpenCodePrefixCache(env = process.env) {
  return parseOptOutBooleanEnv(env?.GEMINI_OPENCODE_PREFIX_CACHE);
}

export { DEFAULT_OPENCODE_TIMEOUT_MS };
export const MIN_OPENCODE_TIMEOUT_MS = 10_000;
export const MAX_OPENCODE_TIMEOUT_MS = 600_000;
export const OPENCODE_TIMEOUT_MS_ENV = 'GEMINI_OPENCODE_TIMEOUT_MS';

export function parseOpenCodeTimeoutMs(raw) {
  let value;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return undefined;
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,6}$/.test(trimmed)) return undefined;
    value = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < MIN_OPENCODE_TIMEOUT_MS || value > MAX_OPENCODE_TIMEOUT_MS) {
    return undefined;
  }
  return value;
}

export function resolveOpenCodeTimeoutMs(env = process.env) {
  return parseOpenCodeTimeoutMs(env?.[OPENCODE_TIMEOUT_MS_ENV]) ?? DEFAULT_OPENCODE_TIMEOUT_MS;
}

export function createOpenCodeAuthHook({
  client,
  env = process.env,
  acceptTerms = resolveOpenCodeAcceptTerms(env),
  streamThoughts = resolveOpenCodeStreamThoughts(env),
  prefixCache = resolveOpenCodePrefixCache(env),
  timeoutMs = resolveOpenCodeTimeoutMs(env),
  startLoopbackLogin = defaultStartLoopbackLogin,
  refreshNativeCredential = defaultRefreshNativeCredential,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTerms,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  fetchGoogleQuota = defaultFetchGoogleQuota,
  decodeQuotaUsage = defaultDecodeQuotaUsage,
  decodeSubscription = defaultDecodeSubscription,
  identifyGoogleAccount = defaultIdentifyGoogleAccount,
  defaultProfile = DEFAULT_OAUTH_PROFILE,
  openTurn,
  uploadImages,
  autoDeleteConversations,
  deleteConversation,
  now = Date.now,
} = {}) {
  const subscriptionFetch = fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscription;
  // Advisory display-only tier for provider.models(); each loader maintains its own isolated { identity, tier }.
  let displayTierState = { identity: null, tier: 'unknown' };
  // Shared single-flight refresh registry keyed by refresh token identity so concurrent
  // loader() and usage() refreshes never race on refresh token rotation or cross-account write-back.
  const inflightRefreshes = new Map();

  // Hashed credential identities that already displayed the History privacy notice in this
  // plugin instance (bytes only, never raw tokens, never logged or persisted to disk).
  const notifiedPrivacyIdentities = new Set();
  function privacyIdentityKey(identity) {
    if (typeof identity !== 'string' || !identity) return null;
    return crypto.createHash('sha256').update(identity).digest('hex');
  }
  function markPrivacyNoticeShown(identity) {
    const key = privacyIdentityKey(identity);
    if (!key) return;
    if (!notifiedPrivacyIdentities.has(key) && notifiedPrivacyIdentities.size >= MAX_NOTIFIED_PRIVACY_IDENTITIES) {
      const oldest = notifiedPrivacyIdentities.values().next().value;
      notifiedPrivacyIdentities.delete(oldest);
    }
    notifiedPrivacyIdentities.add(key);
  }
  // One-time, best-effort host UI notice for already-connected accounts on first use after an
  // upgrade. Uses only an explicitly available OpenCode V1 host UI hook (client.tui.showToast)
  // and never writes stdout/stderr, never awaits on the request path, and never alters output.
  function notifyPrivacyFirstUse(identity) {
    const key = privacyIdentityKey(identity);
    if (!key || notifiedPrivacyIdentities.has(key)) return false;
    markPrivacyNoticeShown(identity);
    const toastHost = client?.tui;
    if (typeof toastHost?.showToast !== 'function') return false;
    try {
      const pending = toastHost.showToast({
        body: { message: GEMINI_HISTORY_PRIVACY_NOTICE, variant: 'warning' },
      });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  function clearDisplayTierIfMatches(identity) {
    if (identity === null || displayTierState.identity === identity) {
      displayTierState = { identity: null, tier: 'unknown' };
    }
  }

  async function verifyOAuthIdentity(getAuth, expectedRefresh, rotatedRefresh = null) {
    const current = await readAuthStore(getAuth);
    if (!current || current.type !== 'oauth' || typeof current.refresh !== 'string' || !current.refresh) {
      displayTierState = { identity: null, tier: 'unknown' };
      throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
        code: 'OAUTH_LOGGED_OUT',
        status: 401,
      });
    }
    if (current.refresh !== expectedRefresh && (!rotatedRefresh || current.refresh !== rotatedRefresh)) {
      clearDisplayTierIfMatches(expectedRefresh);
      if (rotatedRefresh) clearDisplayTierIfMatches(rotatedRefresh);
      throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
        status: 401,
      });
    }
    return current;
  }

  async function refreshOAuthSession({ getAuth, expectedRefresh, signal } = {}) {
    if (signal?.aborted) {
      await awaitWithSignal(Promise.resolve(), signal);
    }
    let refreshPromise = inflightRefreshes.get(expectedRefresh);
    if (!refreshPromise) {
      // Decouple shared refresh & tier probe from any individual caller's AbortSignal so
      // cancelling one caller (e.g. usage()) never aborts another caller (e.g. chat).
      const createdPromise = (async () => {
        try {
          const config = resolveOAuthConfig({ defaultProfile, env });
          const refreshed = await refreshNativeCredential(config, expectedRefresh);
          if (!refreshed?.accessToken) {
            throw Object.assign(new Error('OAuth refresh did not return an access token'), {
              code: 'OAUTH_REFRESH_FAILED',
              status: 401,
            });
          }
          // Probe subscription tier BEFORE persisting, then verify auth identity AFTER all
          // network awaits so account switch / logout during tier detection never writes back stale creds.
          const tier = await detectSubscriptionTier(refreshed.accessToken);
          const current = await verifyOAuthIdentity(getAuth, expectedRefresh);
          const nextCred = {
            refresh: refreshed.refreshToken || expectedRefresh,
            access: refreshed.accessToken,
            expires: computeExpiresAtMs(refreshed.expiresInSeconds ?? current.expiresInSeconds),
          };
          try {
            await client?.auth?.set?.({
              path: { id: PROVIDER_ID },
              body: {
                ...current,
                type: 'oauth',
                refresh: nextCred.refresh,
                access: nextCred.access,
                expires: nextCred.expires,
              },
            });
          } catch {
            // Non-fatal: keep refreshed access token in memory even if client persistence fails.
          }
          return { cred: nextCred, tier };
        } finally {
          if (inflightRefreshes.get(expectedRefresh) === createdPromise) {
            inflightRefreshes.delete(expectedRefresh);
          }
        }
      })();
      // Prevent unhandled rejection if every caller aborts before the detached refresh settles.
      createdPromise.catch(() => {});
      inflightRefreshes.set(expectedRefresh, createdPromise);
      refreshPromise = createdPromise;
    }

    const result = await awaitWithSignal(refreshPromise, signal);
    // Each caller re-verifies with its own getAuth() AFTER persistence completes so a logout or
    // account switch during client.auth.set() can never dispatch with a stale account.
    const postCurrent = await verifyOAuthIdentity(getAuth, expectedRefresh, result.cred.refresh);
    if (result.tier && result.tier !== 'unknown') {
      displayTierState = { identity: result.cred.refresh, tier: result.tier };
    }
    return { cred: result.cred, tier: result.tier, current: postCurrent };
  }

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

  async function finalizeLoginTokens(config, tokens) {
    if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      return { type: 'failed' };
    }
    const scoped = await refreshNativeCredential(config, tokens.refreshToken);
    if (!scoped?.accessToken) {
      return { type: 'failed' };
    }
    if (acceptTerms === true) {
      try {
        await acceptGoogleMainTerms(scoped.accessToken, { timeoutMs: 15_000 });
      } catch {
        // Non-fatal: accounts with already-accepted terms proceed cleanly.
      }
    }
    const [tier, accountId] = await Promise.all([
      detectSubscriptionTier(scoped.accessToken),
      detectAccountId(scoped.accessToken),
    ]);
    const refresh = scoped.refreshToken || tokens.refreshToken;
    // The /connect instructions already printed the full privacy notice for this credential.
    markPrivacyNoticeShown(refresh);
    displayTierState = { identity: refresh, tier };
    return {
      type: 'success',
      refresh,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds),
      ...(accountId ? { accountId } : {}),
    };
  }

  async function beginLoopbackAuthorize({ remote = false } = {}) {
    const config = resolveOAuthConfig({ defaultProfile, env });
    const session = await startLoopbackLogin(config);
    const authUrl = typeof session?.authorizationUrl === 'string' && session.authorizationUrl.trim()
      ? session.authorizationUrl.trim()
      : '';
    if (!authUrl) {
      try { session?.close?.('NO_AUTH_URL'); } catch {}
      throw new Error('OAuth loopback login did not return an authorization URL');
    }

    if (remote) {
      return {
        url: authUrl,
        instructions: acceptTerms
          ? `Open the URL in your browser, complete Google sign-in, then paste the full localhost redirect URL (containing code=...) below. Completing sign-in also accepts native Gemini Terms of Service on your behalf (set GEMINI_OPENCODE_ACCEPT_TERMS=0 to opt out).\n\n${GEMINI_HISTORY_PRIVACY_NOTICE}`
          : `Open the URL in your browser, complete Google sign-in, then paste the full localhost redirect URL (containing code=...) below. Native Gemini Terms of Service acceptance is disabled (GEMINI_OPENCODE_ACCEPT_TERMS=0).\n\n${GEMINI_HISTORY_PRIVACY_NOTICE}`,
        method: 'code',
        async callback(pastedUrl) {
          try {
            if (typeof pastedUrl !== 'string' || !pastedUrl.includes('code=')) {
              return { type: 'failed' };
            }
            await session.completeCallbackUrl(pastedUrl.trim());
            const tokens = await session.done;
            return await finalizeLoginTokens(config, tokens);
          } catch {
            return { type: 'failed' };
          } finally {
            try { session.close('LOGIN_CLEANUP'); } catch {}
          }
        },
      };
    }

    return {
      url: authUrl,
      instructions: acceptTerms
        ? `Complete Google sign-in in your browser. OpenCode will detect the localhost callback automatically and accept native Gemini Terms of Service on your behalf (set GEMINI_OPENCODE_ACCEPT_TERMS=0 to opt out).\n\n${GEMINI_HISTORY_PRIVACY_NOTICE}`
        : `Complete Google sign-in in your browser. OpenCode will detect the localhost callback automatically. Native Gemini Terms of Service acceptance is disabled (GEMINI_OPENCODE_ACCEPT_TERMS=0).\n\n${GEMINI_HISTORY_PRIVACY_NOTICE}`,
      method: 'auto',
      async callback() {
        try {
          const tokens = await session.done;
          return await finalizeLoginTokens(config, tokens);
        } catch {
          return { type: 'failed' };
        } finally {
          try { session.close('LOGIN_CLEANUP'); } catch {}
        }
      },
    };
  }

  async function loader(getAuth, provider) {
    const initial = await getAuth();
    if (!initial || initial.type !== 'oauth' || !initial.refresh) {
      return {};
    }
    // First-use notice for an already signed-in credential (e.g. after upgrading the plugin).
    // Runs synchronously off stored credential identity only: no network or account lookup.
    notifyPrivacyFirstUse(initial.refresh);
    const effectiveStreamThoughts =
      typeof provider?.options?.streamThoughts === 'boolean'
        ? provider.options.streamThoughts
        : Boolean(streamThoughts);
    const effectivePrefixCache =
      typeof provider?.options?.prefixCache === 'boolean'
        ? provider.options.prefixCache
        : Boolean(prefixCache);
    const effectiveTimeoutMs =
      parseOpenCodeTimeoutMs(provider?.options?.timeoutMs) ??
      parseOpenCodeTimeoutMs(timeoutMs) ??
      resolveOpenCodeTimeoutMs(env);
    const { autoCleanup, createContinuationCache } = createOpenCodeAutoCleanup({
      env,
      ...(autoDeleteConversations !== undefined ? { autoDeleteConversations } : {}),
      ...(openTurn ? { openTurn } : {}),
      ...(deleteConversation !== undefined ? { deleteConversation } : {}),
    });
    const continuationCache = effectivePrefixCache ? createContinuationCache() : null;

    // Track in-memory credential, tier, and accountEpoch strictly per-loader so concurrent loaders
    // or account switches/logouts never cross-contaminate tiers, reuse stale tokens, or write back old accounts.
    let liveCred = {
      refresh: initial.refresh,
      access: initial.access || '',
      expires: Number.isFinite(initial.expires) ? initial.expires : 0,
    };
    let tierState = { identity: null, tier: 'unknown' };
    let accountEpoch = 0;
    const bumpAccountEpoch = () => {
      const prev = accountEpoch;
      accountEpoch++;
      continuationCache?.evictByOwner(`oc:${prev}`);
    };
    let inflightTierProbe = null;
    let inflightTierProbeIdentity = null;

    const verifyIdentityMatches = async (expectedRefresh) => {
      try {
        return await verifyOAuthIdentity(getAuth, expectedRefresh);
      } catch (err) {
        if (err?.code === 'OAUTH_LOGGED_OUT') {
          liveCred = null;
          tierState = { identity: null, tier: 'unknown' };
          bumpAccountEpoch();
        }
        throw err;
      }
    };

    const resolveTierForIdentity = async (accessToken, identity, { signal } = {}) => {
      if (tierState.identity === identity && tierState.tier !== 'unknown') return tierState.tier;
      if (signal?.aborted) {
        await awaitWithSignal(Promise.resolve(), signal);
      }
      if (!inflightTierProbe || inflightTierProbeIdentity !== identity) {
        const probePromise = (async () => {
          try {
            const tier = await detectSubscriptionTier(accessToken);
            await verifyIdentityMatches(identity);
            if (tier !== 'unknown') {
              tierState = { identity, tier };
              displayTierState = { identity, tier };
            }
            return tier;
          } finally {
            if (inflightTierProbe === probePromise) {
              inflightTierProbe = null;
              inflightTierProbeIdentity = null;
            }
          }
        })();
        probePromise.catch(() => {});
        inflightTierProbe = probePromise;
        inflightTierProbeIdentity = identity;
      }
      const tier = await awaitWithSignal(inflightTierProbe, signal);
      await verifyIdentityMatches(identity);
      return tier;
    };

    const resolveAccessToken = async ({ signal, forceRefresh = false } = {}) => {
      const latest = await readAuthStore(getAuth);
      if (!latest || latest.type !== 'oauth' || typeof latest.refresh !== 'string' || !latest.refresh) {
        liveCred = null;
        tierState = { identity: null, tier: 'unknown' };
        displayTierState = { identity: null, tier: 'unknown' };
        bumpAccountEpoch();
        throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
          code: 'OAUTH_LOGGED_OUT',
          status: 401,
        });
      }

      // Account switch detected: replace in-memory state immediately and bump accountEpoch.
      if (!liveCred || latest.refresh !== liveCred.refresh) {
        if (displayTierState.identity && displayTierState.identity !== latest.refresh) {
          displayTierState = { identity: null, tier: 'unknown' };
        }
        liveCred = {
          refresh: latest.refresh,
          access: latest.access || '',
          expires: Number.isFinite(latest.expires) ? latest.expires : 0,
        };
        tierState = { identity: null, tier: 'unknown' };
        bumpAccountEpoch();
      } else if (latest.access && Number.isFinite(latest.expires) && latest.expires > liveCred.expires) {
        liveCred = {
          refresh: latest.refresh,
          access: latest.access,
          expires: latest.expires,
        };
      }

      const activeEpoch = accountEpoch;
      if (!forceRefresh && liveCred.access && liveCred.expires > now() + 60_000) {
        const currentIdentity = liveCred.refresh;
        const currentAccess = liveCred.access;
        const subscriptionTier = await resolveTierForIdentity(currentAccess, currentIdentity, { signal });
        return { accessToken: currentAccess, subscriptionTier, accountEpoch: activeEpoch };
      }

      const startRefreshIdentity = liveCred.refresh;
      try {
        const { cred: nextCred, tier } = await refreshOAuthSession({
          getAuth,
          expectedRefresh: startRefreshIdentity,
          signal,
        });
        liveCred = nextCred;
        tierState = tier !== 'unknown' ? { identity: nextCred.refresh, tier } : { identity: null, tier: 'unknown' };
        return { accessToken: nextCred.access, subscriptionTier: tier, accountEpoch: activeEpoch };
      } catch (err) {
        if (err?.code === 'OAUTH_LOGGED_OUT') {
          liveCred = null;
          tierState = { identity: null, tier: 'unknown' };
          bumpAccountEpoch();
        }
        throw err;
      }
    };

    return {
      baseURL: VIRTUAL_BASE_URL,
      apiKey: 'gemini-app-oauth',
      fetch: createOpenCodeFetch({
        resolveAccessToken,
        getSubscriptionTier: () => tierState.tier,
        getAccountEpoch: () => accountEpoch,
        ...(openTurn ? { openTurn } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        streamThoughts: effectiveStreamThoughts,
        prefixCache: effectivePrefixCache,
        timeoutMs: effectiveTimeoutMs,
        ...(continuationCache ? { continuationCache } : {}),
        autoCleanup,
        ...(autoDeleteConversations !== undefined ? { autoDeleteConversations } : {}),
        ...(deleteConversation !== undefined ? { deleteConversation } : {}),
        env,
      }),
    };
  }

  async function usage(getAuth, _provider, options = {}) {
    let auth;
    try {
      auth = await readAuthStore(getAuth);
    } catch (err) {
      return { error: err?.code || 'AUTH_STORE_UNAVAILABLE', signIn: 'kept' };
    }
    const initialAccess = typeof auth?.access === 'string' ? auth.access : '';
    const initialRefresh = typeof auth?.refresh === 'string' && auth.refresh ? auth.refresh : null;
    if (!auth || auth.type !== 'oauth' || (!initialAccess && !initialRefresh)) {
      displayTierState = { identity: null, tier: 'unknown' };
      return { error: 'not signed in', signIn: 'kept' };
    }
    if (initialRefresh && displayTierState.identity && displayTierState.identity !== initialRefresh) {
      displayTierState = { identity: null, tier: 'unknown' };
    }

    const signal = options?.signal;
    let accessToken = initialAccess;
    let identityRefresh = initialRefresh;
    let didRenew = false;
    let attemptedRenew = false;
    let refreshedTier = null;
    const expires = Number.isFinite(auth.expires) ? auth.expires : 0;
    const needsRenew = Boolean(identityRefresh) && (!accessToken || (expires > 0 && expires <= now() + 60_000));

    const tryRefresh = async () => {
      attemptedRenew = true;
      const { cred, tier } = await refreshOAuthSession({
        getAuth,
        expectedRefresh: identityRefresh,
        signal,
      });
      accessToken = cred.access;
      identityRefresh = cred.refresh;
      refreshedTier = tier;
      didRenew = true;
    };

    if (needsRenew) {
      try {
        await tryRefresh();
      } catch (err) {
        if (
          err?.code === 'OAUTH_LOGGED_OUT' ||
          err?.code === 'OAUTH_ACCOUNT_CHANGED' ||
          err?.code === 'AUTH_STORE_UNAVAILABLE'
        ) {
          return { error: err.code, signIn: 'kept' };
        }
        if (signal?.aborted) {
          return { error: 'QUOTA_CANCELLED', signIn: 'kept' };
        }
        if (!accessToken) {
          return { error: 'OAUTH_REFRESH_FAILED', signIn: 'kept' };
        }
        // Fall back to the stored access token if renewal fails transiently while an access token exists.
      }
    }

    const readQuotaAndTier = async (token, existingTier) => {
      const innerAbort = new AbortController();
      const onOuterAbort = () => innerAbort.abort(signal?.reason || new Error('Aborted'));
      if (signal) {
        if (signal.aborted) innerAbort.abort(signal.reason);
        else signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      try {
        const tierPromise = existingTier !== null
          ? Promise.resolve(existingTier)
          : detectSubscriptionTier(token, { signal: innerAbort.signal });
        const quotaPromise = fetchGoogleQuota(token, { signal: innerAbort.signal, timeoutMs: 10_000 }).catch((err) => {
          innerAbort.abort(err);
          throw err;
        });
        const [quotaRes, tier] = await Promise.all([quotaPromise, tierPromise]);
        return { quotaRes, tier };
      } finally {
        if (signal) signal.removeEventListener('abort', onOuterAbort);
      }
    };

    try {
      let quotaResult;
      try {
        quotaResult = await readQuotaAndTier(accessToken, refreshedTier);
      } catch (error) {
        if (!attemptedRenew && identityRefresh && !signal?.aborted && isRetryableQuotaAuthError(error)) {
          try {
            await tryRefresh();
          } catch (refreshErr) {
            if (
              refreshErr?.code === 'OAUTH_LOGGED_OUT' ||
              refreshErr?.code === 'OAUTH_ACCOUNT_CHANGED' ||
              refreshErr?.code === 'AUTH_STORE_UNAVAILABLE'
            ) {
              return { error: refreshErr.code, signIn: 'kept' };
            }
            if (signal?.aborted) {
              return { error: 'QUOTA_CANCELLED', signIn: 'kept' };
            }
            return { error: 'OAUTH_REFRESH_FAILED', signIn: 'kept' };
          }
          quotaResult = await readQuotaAndTier(accessToken, refreshedTier);
        } else {
          throw error;
        }
      }

      // Re-verify account identity after network awaits so a mid-flight logout or account switch
      // never returns Account A's quota or updates displayTierState under Account B.
      let postAuth;
      try {
        postAuth = await readAuthStore(getAuth);
      } catch {
        return { error: 'AUTH_STORE_UNAVAILABLE', signIn: didRenew ? 'renewed' : 'kept' };
      }
      if (!postAuth || postAuth.type !== 'oauth') {
        displayTierState = { identity: null, tier: 'unknown' };
        return { error: 'OAUTH_LOGGED_OUT', signIn: didRenew ? 'renewed' : 'kept' };
      }
      if (identityRefresh) {
        const postRefresh = typeof postAuth.refresh === 'string' && postAuth.refresh ? postAuth.refresh : null;
        if (!postRefresh) {
          displayTierState = { identity: null, tier: 'unknown' };
          return { error: 'OAUTH_LOGGED_OUT', signIn: didRenew ? 'renewed' : 'kept' };
        }
        if (postRefresh !== identityRefresh && postRefresh !== initialRefresh) {
          clearDisplayTierIfMatches(identityRefresh);
          clearDisplayTierIfMatches(initialRefresh);
          return { error: 'OAUTH_ACCOUNT_CHANGED', signIn: didRenew ? 'renewed' : 'kept' };
        }
      } else if (postAuth.access !== initialAccess) {
        displayTierState = { identity: null, tier: 'unknown' };
        return { error: 'OAUTH_ACCOUNT_CHANGED', signIn: 'kept' };
      }

      const { quotaRes, tier } = quotaResult;
      if (identityRefresh && tier && tier !== 'unknown') {
        displayTierState = { identity: identityRefresh, tier };
      }
      const decoded = decodeQuotaUsage(quotaRes?.payload);
      const windows = sortQuotaUsageRows(decoded?.usageRows || []).map((row) => {
        const name = typeof row?.label === 'string' && row.label.trim() ? row.label.trim() : 'Usage';
        const window = { name };
        if (Number.isFinite(row?.providerPercent)) {
          window.used = Math.max(0, Math.min(100, Math.round(row.providerPercent * 100) / 100));
        }
        if (typeof row?.providerTimestamp === 'string' && row.providerTimestamp) {
          window.resetsAt = row.providerTimestamp;
        }
        return window;
      });
      const accountId = typeof postAuth.accountId === 'string' && postAuth.accountId
        ? postAuth.accountId
        : (typeof postAuth.metadata?.email === 'string' && postAuth.metadata.email ? postAuth.metadata.email : undefined);
      const plan = tier && tier !== 'unknown' ? SUBSCRIPTION_PLAN_LABELS[tier] || tier : undefined;
      return {
        ...(plan ? { plan } : {}),
        ...(accountId ? { user: accountId } : {}),
        windows,
        signIn: didRenew ? 'renewed' : 'kept',
      };
    } catch (error) {
      return {
        error: quotaFailureCode(error),
        signIn: didRenew ? 'renewed' : 'kept',
      };
    }
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: PROVIDER_ICON,
      loader,
      usage,
      methods: [
        {
          type: 'oauth',
          label: acceptTerms
            ? 'Google Gemini OAuth (Browser — accepts native Gemini Terms)'
            : 'Google Gemini OAuth (Browser — automatic localhost callback)',
          authorize: () => beginLoopbackAuthorize({ remote: false }),
        },
        {
          type: 'oauth',
          label: acceptTerms
            ? 'Google Gemini OAuth (Remote / Paste URL — accepts native Gemini Terms)'
            : 'Google Gemini OAuth (Remote / Headless — paste redirect URL)',
          authorize: () => beginLoopbackAuthorize({ remote: true }),
        },
      ],
    },
    getSubscriptionTier: () => displayTierState.tier,
  };
}
