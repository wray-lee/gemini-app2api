import fs from 'node:fs';
import path from 'node:path';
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
import { resolveOAuthConfig, computeExpiresAtMs } from '../pi/auth.js';
import {
  DEFAULT_MCP_HOME_DIRNAME,
  DEFAULT_AUTH_FILENAME,
  MCP_AUTH_OWNER,
  resolveAuthFilePath,
  normalizeAccountEmail,
  normalizeTermsReceipt,
  withAuthFileLock,
  readStoredCredential,
  readManagedFileIdentity,
  updatePinnedCredentialInPlace,
  writeStoredCredential,
  clearStoredCredential,
} from './auth-store.js';
import { createAccountOps } from './auth-account-ops.js';
import { createLoginFlowController } from './auth-login.js';

export {
  DEFAULT_MCP_HOME_DIRNAME,
  DEFAULT_AUTH_FILENAME,
  resolveAuthFilePath,
  readStoredCredential,
  writeStoredCredential,
  clearStoredCredential,
};

export function createMcpAuthManager({
  authPath,
  env = process.env,
  owner = MCP_AUTH_OWNER,
  authPathEnv = 'GEMINI_MCP_AUTH_PATH',
  homeEnv = 'GEMINI_MCP_HOME',
  defaultHomeDirname = DEFAULT_MCP_HOME_DIRNAME,
  loginCommand = 'npx mcp-gemini-app login',
  startLoopbackLogin = defaultStartLoopbackLogin,
  refreshNativeCredential = defaultRefreshNativeCredential,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTerms,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  identifyGoogleAccount,
  defaultProfile = DEFAULT_OAUTH_PROFILE,
  now = Date.now,
} = {}) {
  const subscriptionFetch = fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscription;
  const accountIdentifier =
    identifyGoogleAccount ??
    (fetchGoogleSubscription || fetchGoogleUsageInfo ? null : defaultIdentifyGoogleAccount);
  const resolvedAuthPath = authPath
    ? path.resolve(authPath)
    : resolveAuthFilePath(env, { authPathEnv, homeEnv, defaultHomeDirname });
  const ownerOpts = { expectedOwner: owner, authPathEnv };
  let inflightRefresh = null;
  let inflightIdentity = null;
  let inflightGen = -1;
  let authGeneration = 0;
  let accountEpoch = 0;
  let clientInstanceId = crypto.randomUUID();
  let lastSeenDiskRefresh = null;

  function bumpAccountEpoch() {
    accountEpoch++;
    clientInstanceId = crypto.randomUUID();
  }
  // Separate external file identity (diskRefresh) from live in-memory rotated credential.
  let memoryExternalState = null;
  let externalEmailCache = { diskRefresh: null, email: null };
  let externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
  let externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };

  function resetExternalCaches() {
    memoryExternalState = null;
    externalEmailCache = { diskRefresh: null, email: null };
    externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
    externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
  }

  function patchMemoryExternalCred(diskRefresh, patch) {
    if (memoryExternalState && memoryExternalState.diskRefresh === diskRefresh) {
      memoryExternalState = { ...memoryExternalState, cred: { ...memoryExternalState.cred, ...patch } };
    }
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

  async function detectAccountEmail(accessToken, { signal } = {}) {
    if (typeof accountIdentifier !== 'function' || !accessToken) return null;
    try {
      const identity = await accountIdentifier({ accessToken }, { signal, timeoutMs: 5000 });
      return normalizeAccountEmail(identity?.email);
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
  }

  function loadCredential() {
    const stored = readStoredCredential(resolvedAuthPath, ownerOpts);
    if (!stored) {
      if (lastSeenDiskRefresh !== null) {
        bumpAccountEpoch();
        lastSeenDiskRefresh = null;
        accountOps.resetEmailBackfillAttempted();
      }
      resetExternalCaches();
      return null;
    }
    if (lastSeenDiskRefresh !== stored.refresh) {
      if (lastSeenDiskRefresh !== null) {
        bumpAccountEpoch();
        resetExternalCaches();
        accountOps.resetEmailBackfillAttempted();
      }
      loginController.clearTerminalLoginFlow();
    }
    lastSeenDiskRefresh = stored.refresh;
    const extMatch = stored.readOnlyExternal;
    const cachedExternalEmail =
      extMatch && externalEmailCache.diskRefresh === stored.refresh ? externalEmailCache.email : null;
    const cachedExternalTerms =
      extMatch && externalTermsCache.diskRefresh === stored.refresh && externalTermsCache.termsAcceptedAt
        ? {
            termsAcceptedAt: externalTermsCache.termsAcceptedAt,
            ...(externalTermsCache.termsVersion !== null ? { termsVersion: externalTermsCache.termsVersion } : {}),
          }
        : {};
    const cachedExternalSub =
      extMatch &&
      externalSubscriptionCache.diskRefresh === stored.refresh &&
      externalSubscriptionCache.subscriptionRpc === 'GetUserStatus' &&
      externalSubscriptionCache.subscriptionTier &&
      externalSubscriptionCache.subscriptionTier !== 'unknown'
        ? { subscriptionTier: externalSubscriptionCache.subscriptionTier, subscriptionRpc: 'GetUserStatus' }
        : null;
    // Always prefer our in-memory refreshed/rotated credential for this external disk identity,
    // even if its access expiry is equal or shorter than the stale file entry.
    const base =
      extMatch && memoryExternalState && memoryExternalState.diskRefresh === stored.refresh
        ? memoryExternalState.cred
        : stored;
    const resolvedEmail = base.accountEmail || stored.accountEmail || cachedExternalEmail;
    const mergedTerms = normalizeTermsReceipt(
      base.termsAcceptedAt ? base : (stored.termsAcceptedAt ? stored : cachedExternalTerms),
    );
    return {
      ...base,
      ...(cachedExternalSub ? cachedExternalSub : {}),
      ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
      ...mergedTerms,
      diskRefresh: stored.refresh,
      accountEpoch,
    };
  }

  async function refreshCredential(credential, { signal } = {}) {
    if (!credential?.refresh) {
      throw Object.assign(
        new Error(`Not signed in to Google Gemini. Run \`${loginCommand}\` in your terminal first.`),
        { code: 'MCP_AUTH_REQUIRED' },
      );
    }
    const startRefresh = credential.refresh;
    const startDiskRefresh = credential.diskRefresh || credential.refresh;
    const startGen = authGeneration;
    const startEpoch = credential.accountEpoch ?? accountEpoch;
    if (inflightRefresh && inflightIdentity === startDiskRefresh && inflightGen === startGen) {
      return inflightRefresh;
    }
    const refreshPromise = (async () => {
      // Pin the original MCP-owned file inode BEFORE starting any network wait so a concurrent
      // login (rename to a new inode) or logout (unlink) during refresh can never be overwritten.
      let pinnedFd = null;
      let pinnedStat = null;
      if (!credential.readOnlyExternal) {
        try {
          pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          pinnedStat = fs.fstatSync(pinnedFd);
          if (!pinnedStat.isFile()) {
            throw Object.assign(new Error(`Credential path is not a regular file: ${resolvedAuthPath}`), {
              code: 'UNSAFE_AUTH_PATH',
            });
          }
        } catch (err) {
          if (pinnedFd !== null) {
            try { fs.closeSync(pinnedFd); } catch {}
            pinnedFd = null;
          }
          if (err?.code === 'ENOENT') {
            throw Object.assign(new Error('Google Gemini session was signed out before token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          throw err;
        }
      }
      try {
        const config = resolveOAuthConfig({ defaultProfile, env });
        const refreshed = await refreshNativeCredential(config, startRefresh, { signal });
        if (!refreshed?.accessToken) {
          throw Object.assign(new Error('OAuth refresh did not return an access token'), {
            code: 'OAUTH_REFRESH_FAILED',
          });
        }
        const [subscriptionTier, detectedEmail] = await Promise.all([
          detectSubscriptionTier(refreshed.accessToken, { signal }),
          credential.accountEmail ? Promise.resolve(null) : detectAccountEmail(refreshed.accessToken, { signal }),
        ]);
        const commitExternalRefresh = () => {
          const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
          if (authGeneration !== startGen || !currentStored) {
            throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          if (currentStored.refresh !== startDiskRefresh) {
            bumpAccountEpoch();
            lastSeenDiskRefresh = currentStored.refresh;
            memoryExternalState = null;
            externalEmailCache = { diskRefresh: null, email: null };
            accountOps.resetEmailBackfillAttempted();
            throw Object.assign(new Error('Google Gemini account changed during token refresh; retry request.'), {
              code: 'OAUTH_ACCOUNT_CHANGED',
            });
          }
          const verifiedPrior =
            (credential.subscriptionRpc === 'GetUserStatus' ? credential.subscriptionTier : null) ||
            (currentStored.subscriptionRpc === 'GetUserStatus' ? currentStored.subscriptionTier : null);
          const resolvedTier = subscriptionTier !== 'unknown' ? subscriptionTier : (verifiedPrior || 'unknown');
          const resolvedEmail =
            detectedEmail ||
            normalizeAccountEmail(credential.accountEmail) ||
            normalizeAccountEmail(currentStored.accountEmail);
          const preservedTerms = normalizeTermsReceipt(
            credential.termsAcceptedAt ? credential : currentStored,
          );
          if (resolvedEmail) {
            externalEmailCache = { diskRefresh: startDiskRefresh, email: resolvedEmail };
          }
          const next = {
            type: 'oauth',
            refresh: refreshed.refreshToken || startRefresh,
            access: refreshed.accessToken,
            expires: computeExpiresAtMs(refreshed.expiresInSeconds),
            subscriptionTier: resolvedTier,
            ...(resolvedTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
            ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
            ...preservedTerms,
            readOnlyExternal: true,
          };
          // Never write or create lockfiles next to an external/read-only auth file.
          memoryExternalState = { diskRefresh: startDiskRefresh, cred: next };
          return { ...next, diskRefresh: startDiskRefresh, accountEpoch: startEpoch };
        };
        // External/unmanaged auth files may live on read-only mounts; never create a .lock file beside them.
        if (credential.readOnlyExternal) {
          return commitExternalRefresh();
        }
        // Cross-process serialized AND pre-refresh inode-pinned compare-and-update for owned auth files.
        return withAuthFileLock(resolvedAuthPath, () => {
          if (authGeneration !== startGen) {
            throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          let next;
          try {
            next = updatePinnedCredentialInPlace(
              resolvedAuthPath,
              pinnedFd,
              pinnedStat,
              startDiskRefresh,
              (currentRaw) => {
                const verifiedPrior = currentRaw.subscriptionRpc === 'GetUserStatus' ? currentRaw.subscriptionTier : null;
                const resolvedTier = subscriptionTier !== 'unknown' ? subscriptionTier : (verifiedPrior || 'unknown');
                const resolvedEmail =
                  detectedEmail ||
                  normalizeAccountEmail(currentRaw.accountEmail) ||
                  normalizeAccountEmail(credential.accountEmail);
                const preservedTerms = normalizeTermsReceipt(
                  currentRaw.termsAcceptedAt ? currentRaw : credential,
                );
                return {
                  type: 'oauth',
                  refresh: refreshed.refreshToken || startRefresh,
                  access: refreshed.accessToken,
                  expires: computeExpiresAtMs(refreshed.expiresInSeconds),
                  subscriptionTier: resolvedTier,
                  ...(resolvedTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
                  ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
                  ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
                  ...preservedTerms,
                  readOnlyExternal: false,
                };
              },
              ownerOpts,
            );
          } catch (err) {
            if (err?.code === 'OAUTH_ACCOUNT_CHANGED') {
              const latest = readStoredCredential(resolvedAuthPath, ownerOpts);
              bumpAccountEpoch();
              lastSeenDiskRefresh = latest?.refresh ?? null;
              resetExternalCaches();
              accountOps.resetEmailBackfillAttempted();
            }
            throw err;
          }
          lastSeenDiskRefresh = next.refresh;
          return { ...next, diskRefresh: next.refresh, accountEpoch: startEpoch };
        });
      } finally {
        if (pinnedFd !== null) {
          try { fs.closeSync(pinnedFd); } catch {}
        }
      }
    })();
    inflightRefresh = refreshPromise;
    inflightIdentity = startDiskRefresh;
    inflightGen = startGen;
    try {
      return await refreshPromise;
    } finally {
      if (inflightRefresh === refreshPromise) {
        inflightRefresh = null;
        inflightIdentity = null;
        inflightGen = -1;
      }
    }
  }

  async function getValidCredential({ signal, forceRefresh = false, expectedAccountEpoch } = {}) {
    const stored = loadCredential();
    if (!stored) {
      throw Object.assign(
        new Error(
          `Not signed in to Google Gemini. Open the Gemini App panel (or call \`gemini_account\` with \`action: "login"\`), or run \`${loginCommand}\` in your terminal.`,
        ),
        { code: expectedAccountEpoch !== undefined ? 'OAUTH_LOGGED_OUT' : 'MCP_AUTH_REQUIRED' },
      );
    }
    if (expectedAccountEpoch !== undefined && stored.accountEpoch !== expectedAccountEpoch) {
      throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    if (!forceRefresh && stored.access && stored.expires > now() + 60_000) {
      return stored;
    }
    return refreshCredential(stored, { signal });
  }

  async function finalizeOAuthTokens(
    tokens,
    { config, acceptTerms = false, signal, output = null, assertStillActive = null, expectedIdentity = null } = {},
  ) {
    assertStillActive?.();
    if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      throw Object.assign(new Error('Google OAuth login did not return a refresh token'), {
        code: 'OAUTH_LOGIN_FAILED',
      });
    }
    output?.write('Exchanging scoped Gemini access token…\n');
    const scoped = await refreshNativeCredential(config, tokens.refreshToken, { signal });
    assertStillActive?.();
    if (!scoped?.accessToken) {
      throw Object.assign(new Error('OAuth scoped token exchange did not return an access token'), {
        code: 'OAUTH_REFRESH_FAILED',
      });
    }
    let termsReceipt = {};
    if (acceptTerms === true) {
      output?.write('Submitting explicit Gemini terms acceptance…\n');
      try {
        const res = await acceptGoogleMainTerms(scoped.accessToken, { signal, timeoutMs: 15_000 });
        termsReceipt = normalizeTermsReceipt({
          termsAcceptedAt: res?.acceptedAt || new Date(now()).toISOString(),
          termsVersion: res?.version ?? res?.legacyVersion ?? null,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        // Non-fatal: accounts with already-accepted terms continue normally; user can retry in panel.
      }
      assertStillActive?.();
    }
    output?.write('Checking subscription tier…\n');
    const [subscriptionTier, accountEmail] = await Promise.all([
      detectSubscriptionTier(scoped.accessToken, { signal }),
      detectAccountEmail(scoped.accessToken, { signal }),
    ]);
    assertStillActive?.();
    const credential = {
      type: 'oauth',
      refresh: scoped.refreshToken || tokens.refreshToken,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds),
      subscriptionTier,
      ...(subscriptionTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      loginId: crypto.randomBytes(12).toString('hex'),
      ...termsReceipt,
    };
    writeStoredCredential(resolvedAuthPath, credential, { ...ownerOpts, expectedIdentity });
    authGeneration++;
    bumpAccountEpoch();
    accountOps.resetEmailBackfillAttempted();
    resetExternalCaches();
    lastSeenDiskRefresh = credential.refresh;
    return {
      authPath: resolvedAuthPath,
      subscriptionTier,
      accountEmail,
      termsAccepted: Boolean(termsReceipt.termsAcceptedAt),
      ...(termsReceipt.termsVersion !== null && termsReceipt.termsVersion !== undefined ? { termsVersion: termsReceipt.termsVersion } : {}),
      expires: credential.expires,
    };
  }

  function logout({ expectedAccountEpoch } = {}) {
    let expectedIdentity = null;
    if (expectedAccountEpoch !== undefined) {
      if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
        throw Object.assign(new Error('Invalid expected account snapshot for sign-out.'), {
          code: 'INVALID_ACCOUNT_SNAPSHOT',
        });
      }
      const current = loadCredential();
      if (!current) {
        throw Object.assign(new Error('Google Gemini session is already signed out.'), {
          code: 'OAUTH_LOGGED_OUT',
        });
      }
      if (current.accountEpoch !== expectedAccountEpoch) {
        throw Object.assign(new Error('Active Google account changed before sign-out completed.'), {
          code: 'OAUTH_ACCOUNT_CHANGED',
        });
      }
      if (current.readOnlyExternal) {
        throw Object.assign(new Error('Cannot sign out of a read-only external auth file.'), {
          code: 'REFUSE_DELETE_EXTERNAL_AUTH',
        });
      }
      expectedIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    }
    let removed;
    try {
      removed = clearStoredCredential(resolvedAuthPath, { ...ownerOpts, expectedIdentity });
    } catch (err) {
      if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
        loadCredential();
      }
      throw err;
    }
    loginController.resetLoginFlow('LOGIN_CANCELLED');
    authGeneration++;
    bumpAccountEpoch();
    accountOps.resetEmailBackfillAttempted();
    lastSeenDiskRefresh = null;
    resetExternalCaches();
    return removed;
  }

  function status({ includeLoginUrl = false } = {}) {
    const stored = loadCredential();
    const { pendingLogin, lastLoginOutcome } = loginController.getStatusSnapshots({ includeLoginUrl });
    return {
      mode: 'oauth',
      authPath: resolvedAuthPath,
      signedIn: Boolean(stored),
      readOnlyExternal: Boolean(stored?.readOnlyExternal),
      accountEpoch,
      accountEmail: stored?.accountEmail ?? null,
      termsAccepted: Boolean(stored?.termsAcceptedAt),
      termsVersion: stored?.termsVersion ?? null,
      termsAcceptedAt: stored?.termsAcceptedAt ?? null,
      subscriptionTier: stored?.subscriptionTier ?? 'unknown',
      subscriptionRpc: stored?.subscriptionRpc ?? null,
      accessTokenValid: Boolean(stored?.access && stored.expires > now() + 60_000),
      expiresAt: stored?.expires ? new Date(stored.expires).toISOString() : null,
      pendingLogin,
      lastLoginOutcome,
    };
  }

  const accountOps = createAccountOps({
    resolvedAuthPath,
    ownerOpts,
    accountIdentifier,
    acceptGoogleMainTerms,
    now,
    loadCredential,
    getValidCredential,
    detectAccountEmail,
    getAuthGeneration: () => authGeneration,
    setExternalEmailCache: (diskRefresh, email) => {
      externalEmailCache = { diskRefresh, email };
      patchMemoryExternalCred(diskRefresh, { accountEmail: email });
    },
    setExternalSubscriptionCache: (diskRefresh, tier) => {
      externalSubscriptionCache = { diskRefresh, subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' };
      patchMemoryExternalCred(diskRefresh, { subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' });
    },
    setExternalTermsCache: (diskRefresh, receipt) => {
      externalTermsCache = { diskRefresh, termsAcceptedAt: receipt.termsAcceptedAt || null, termsVersion: receipt.termsVersion ?? null };
      patchMemoryExternalCred(diskRefresh, receipt);
    },
  });

  const loginController = createLoginFlowController({
    resolvedAuthPath,
    ownerOpts,
    getOAuthConfig: () => resolveOAuthConfig({ defaultProfile, env }),
    startLoopbackLogin,
    finalizeOAuthTokens,
    getAuthGeneration: () => authGeneration,
    now,
  });

  return {
    authPath: resolvedAuthPath,
    getClientInstanceId: () => clientInstanceId,
    loadCredential,
    refreshCredential,
    getValidCredential,
    ensureAccountEmail: accountOps.ensureAccountEmail,
    recordVerifiedSubscription: accountOps.recordVerifiedSubscription,
    acceptTermsNow: accountOps.acceptTermsNow,
    login: loginController.login,
    beginLogin: loginController.beginLogin,
    getLoginFlow: loginController.getLoginFlow,
    completeLoginCallback: loginController.completeLoginCallback,
    cancelLogin: loginController.cancelLogin,
    logout,
    dispose: loginController.dispose,
    status,
  };
}
