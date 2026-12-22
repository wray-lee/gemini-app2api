import fs from 'node:fs';
import { termsFailureCode } from '../../src/gateway/terms.mjs';
import {
  normalizeAccountEmail,
  normalizeTermsReceipt,
  readStoredCredential,
  updatePinnedCredentialInPlace,
  withAuthFileLock,
} from './auth-store.js';

export function createAccountOps({
  resolvedAuthPath,
  ownerOpts,
  accountIdentifier,
  acceptGoogleMainTerms,
  now,
  loadCredential,
  getValidCredential,
  detectAccountEmail,
  getAuthGeneration,
  setExternalEmailCache,
  setExternalSubscriptionCache,
  setExternalTermsCache,
}) {
  let inflightEmailBackfill = null;
  let inflightEmailIdentity = null;
  let inflightEmailGen = -1;
  let emailBackfillAttemptedEpoch = -1;

  function resetEmailBackfillAttempted() {
    emailBackfillAttemptedEpoch = -1;
  }

  async function ensureAccountEmail({ signal, force = false } = {}) {
    const stored = loadCredential();
    if (!stored) return null;
    if (stored.accountEmail) return stored.accountEmail;
    if (typeof accountIdentifier !== 'function') return null;
    if (!force && emailBackfillAttemptedEpoch === stored.accountEpoch) return null;
    const startDiskRefresh = stored.diskRefresh || stored.refresh;
    const startGen = getAuthGeneration();
    const startEpoch = stored.accountEpoch;
    if (inflightEmailBackfill && inflightEmailIdentity === startDiskRefresh && inflightEmailGen === startGen) {
      return inflightEmailBackfill;
    }
    const promise = (async () => {
      let pinnedFd = null;
      let pinnedStat = null;
      if (!stored.readOnlyExternal) {
        try {
          pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          pinnedStat = fs.fstatSync(pinnedFd);
          if (!pinnedStat.isFile()) {
            fs.closeSync(pinnedFd);
            pinnedFd = null;
            return null;
          }
        } catch {
          if (pinnedFd !== null) {
            try { fs.closeSync(pinnedFd); } catch {}
            pinnedFd = null;
          }
          return null;
        }
      }
      try {
        const cred = await getValidCredential({ signal, expectedAccountEpoch: startEpoch });
        if (cred.accountEmail) return cred.accountEmail;
        const email = await detectAccountEmail(cred.access, { signal });
        if (getAuthGeneration() !== startGen) return null;
        emailBackfillAttemptedEpoch = startEpoch;
        if (!email) return null;
        if (cred.readOnlyExternal) {
          const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
          if (currentStored && currentStored.refresh === startDiskRefresh) {
            setExternalEmailCache(startDiskRefresh, email);
          }
          return email;
        }
        try {
          withAuthFileLock(resolvedAuthPath, () => {
            if (getAuthGeneration() !== startGen) return;
            updatePinnedCredentialInPlace(
              resolvedAuthPath,
              pinnedFd,
              pinnedStat,
              cred.refresh,
              (currentRaw) => ({
                type: 'oauth',
                refresh: currentRaw.refresh.trim(),
                access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
                expires: Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
                subscriptionTier: typeof currentRaw.subscriptionTier === 'string' && currentRaw.subscriptionTier ? currentRaw.subscriptionTier : 'unknown',
                ...(currentRaw.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
                ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
                accountEmail: email,
                ...normalizeTermsReceipt(currentRaw),
                readOnlyExternal: false,
              }),
              ownerOpts,
            );
          });
        } catch {
          // Concurrent login/logout/refresh changed the file; skip backfill cleanly.
        }
        return email;
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      } finally {
        if (pinnedFd !== null) {
          try { fs.closeSync(pinnedFd); } catch {}
        }
      }
    })();
    inflightEmailBackfill = promise;
    inflightEmailIdentity = startDiskRefresh;
    inflightEmailGen = startGen;
    try {
      return await promise;
    } finally {
      if (inflightEmailBackfill === promise) {
        inflightEmailBackfill = null;
        inflightEmailIdentity = null;
        inflightEmailGen = -1;
      }
    }
  }

  function recordVerifiedSubscription(tier, { expectedAccountEpoch } = {}) {
    const normalizedTier = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
    if (!normalizedTier || normalizedTier === 'unknown') return false;
    const stored = loadCredential();
    if (!stored) return false;
    if (expectedAccountEpoch !== undefined && stored.accountEpoch !== expectedAccountEpoch) {
      return false;
    }
    if (stored.subscriptionRpc === 'GetUserStatus' && stored.subscriptionTier === normalizedTier) {
      return true;
    }
    const startDiskRefresh = stored.diskRefresh || stored.refresh;
    const startGen = getAuthGeneration();
    if (stored.readOnlyExternal) {
      const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
      if (!currentStored || currentStored.refresh !== startDiskRefresh) return false;
      setExternalSubscriptionCache(startDiskRefresh, normalizedTier);
      return true;
    }
    let pinnedFd = null;
    let pinnedStat = null;
    try {
      pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
      pinnedStat = fs.fstatSync(pinnedFd);
      if (!pinnedStat.isFile()) return false;
      withAuthFileLock(resolvedAuthPath, () => {
        if (getAuthGeneration() !== startGen) return;
        updatePinnedCredentialInPlace(
          resolvedAuthPath,
          pinnedFd,
          pinnedStat,
          stored.refresh,
          (currentRaw) => ({
            type: 'oauth',
            refresh: currentRaw.refresh.trim(),
            access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
            expires: Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
            subscriptionTier: normalizedTier,
            subscriptionRpc: 'GetUserStatus',
            ...(normalizeAccountEmail(currentRaw.accountEmail) ? { accountEmail: normalizeAccountEmail(currentRaw.accountEmail) } : {}),
            ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
            ...normalizeTermsReceipt(currentRaw),
            readOnlyExternal: false,
          }),
          ownerOpts,
        );
      });
      return true;
    } catch {
      return false;
    } finally {
      if (pinnedFd !== null) {
        try { fs.closeSync(pinnedFd); } catch {}
      }
    }
  }

  async function acceptTermsNow({ signal, expectedAccountEpoch } = {}) {
    if (
      expectedAccountEpoch !== undefined &&
      (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0)
    ) {
      throw Object.assign(new Error('Invalid expected account snapshot for Terms of Service confirmation.'), {
        code: 'INVALID_TOS_CONSENT',
      });
    }
    const initial = await getValidCredential({ signal, expectedAccountEpoch });
    const startGen = getAuthGeneration();
    const startEpoch = initial.accountEpoch;
    const startDiskRefresh = initial.diskRefresh || initial.refresh;
    let pinnedFd = null;
    let pinnedStat = null;
    if (!initial.readOnlyExternal) {
      try {
        pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
        pinnedStat = fs.fstatSync(pinnedFd);
        if (!pinnedStat.isFile()) {
          fs.closeSync(pinnedFd);
          pinnedFd = null;
        }
      } catch {
        if (pinnedFd !== null) {
          try { fs.closeSync(pinnedFd); } catch {}
          pinnedFd = null;
        }
      }
    }
    const assertAccountStillMatches = () => {
      const latest = loadCredential();
      if (getAuthGeneration() !== startGen || !latest || latest.accountEpoch !== startEpoch) {
        throw Object.assign(
          new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
          { code: !latest ? 'OAUTH_LOGGED_OUT' : 'OAUTH_ACCOUNT_CHANGED' },
        );
      }
      if (!initial.readOnlyExternal && pinnedStat !== null) {
        let currentStat;
        try {
          currentStat = fs.lstatSync(resolvedAuthPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            throw Object.assign(new Error('Google Gemini session was signed out before Terms of Service acceptance completed.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          throw err;
        }
        if (!currentStat.isFile() || currentStat.dev !== pinnedStat.dev || currentStat.ino !== pinnedStat.ino) {
          throw Object.assign(
            new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
            { code: 'OAUTH_ACCOUNT_CHANGED' },
          );
        }
      }
    };
    const submitTerms = async (accessToken) => {
      try {
        return await acceptGoogleMainTerms(accessToken, {
          signal,
          timeoutMs: 15_000,
          beforeAccept: assertAccountStillMatches,
        });
      } catch (err) {
        if (
          signal?.aborted ||
          err?.code === 'TOS_CANCELLED' ||
          err?.code === 'OAUTH_ACCOUNT_CHANGED' ||
          err?.code === 'OAUTH_LOGGED_OUT'
        ) {
          throw err;
        }
        const safeCode = termsFailureCode(err);
        const ev = err?.termsEvidence ?? null;
        const detailParts = [];
        if (ev?.operation) detailParts.push(`during ${ev.operation}`);
        if (Number.isSafeInteger(ev?.rstCode) && ev.rstCode > 0) detailParts.push(`rstCode=${ev.rstCode}`);
        const detail = detailParts.length ? ` (${safeCode}, ${detailParts.join(', ')})` : ` (${safeCode})`;
        throw Object.assign(
          new Error(`Could not submit Gemini Terms of Service acceptance${detail}. Your Google sign-in is still active; if Gemini already works with this account, no action is needed.`),
          {
            code: safeCode,
            ...(ev ? { termsEvidence: ev } : {}),
            cause: err,
          },
        );
      }
    };
    try {
      let cred = initial;
      let result;
      try {
        result = await submitTerms(cred.access);
      } catch (err) {
        if (err?.code === 'TOS_AUTH_REJECTED' && !signal?.aborted) {
          cred = await getValidCredential({ signal, forceRefresh: true, expectedAccountEpoch: startEpoch });
          result = await submitTerms(cred.access);
        } else {
          throw err;
        }
      }
      const latestBeforeCommit = loadCredential();
      if (getAuthGeneration() !== startGen || !latestBeforeCommit || latestBeforeCommit.accountEpoch !== startEpoch) {
        throw Object.assign(
          new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
          { code: 'OAUTH_ACCOUNT_CHANGED' },
        );
      }
      const receipt = normalizeTermsReceipt({
        termsAcceptedAt: result?.acceptedAt || new Date(now()).toISOString(),
        termsVersion: result?.version ?? result?.legacyVersion ?? null,
      });
      if (cred.readOnlyExternal) {
        setExternalTermsCache(startDiskRefresh, receipt);
      } else if (pinnedFd !== null && pinnedStat !== null) {
        withAuthFileLock(resolvedAuthPath, () => {
          if (getAuthGeneration() !== startGen) {
            throw Object.assign(new Error('Google Gemini account changed during Terms of Service acceptance.'), {
              code: 'OAUTH_ACCOUNT_CHANGED',
            });
          }
          updatePinnedCredentialInPlace(
            resolvedAuthPath,
            pinnedFd,
            pinnedStat,
            cred.refresh,
            (currentRaw) => ({
              type: 'oauth',
              refresh: currentRaw.refresh.trim(),
              access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
              expires: Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
              subscriptionTier: typeof currentRaw.subscriptionTier === 'string' && currentRaw.subscriptionTier ? currentRaw.subscriptionTier : 'unknown',
              ...(currentRaw.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
              ...(normalizeAccountEmail(currentRaw.accountEmail) ? { accountEmail: normalizeAccountEmail(currentRaw.accountEmail) } : {}),
              ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
              ...receipt,
              readOnlyExternal: false,
            }),
            ownerOpts,
          );
        });
      }
      return {
        status: 'accepted',
        version: receipt.termsVersion ?? null,
        acceptedAt: receipt.termsAcceptedAt ?? null,
      };
    } finally {
      if (pinnedFd !== null) {
        try { fs.closeSync(pinnedFd); } catch {}
      }
    }
  }

  return {
    ensureAccountEmail,
    recordVerifiedSubscription,
    acceptTermsNow,
    resetEmailBackfillAttempted,
  };
}
