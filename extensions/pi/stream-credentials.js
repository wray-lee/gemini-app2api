import crypto from 'node:crypto';

export const AUTH_RESOLVE_TIMEOUT_MS = 30_000;

export const PRESERVED_AUTH_ERROR_CODES = new Set([
  'OAUTH_ACCOUNT_CHANGED',
  'OAUTH_LOGGED_OUT',
  'OAUTH_REFRESH_FAILED',
  'ACCOUNT_LOGIN_REQUIRED',
  'NATIVE_PERMISSION_OR_AUTH',
  'NATIVE_TURN_ABORTED',
  'NATIVE_TURN_TIMEOUT',
  'REQUEST_CANCELLED',
]);

export function createTokenHmacSecret() {
  return crypto.randomBytes(32);
}

export function hmacTokenIdentity(secret, token) {
  return `pi-tok:${crypto.createHmac('sha256', secret).update(token).digest('hex')}`;
}

export function makeSweepTokenGetter(snap) {
  return (targetAccountId) => {
    if (!snap || targetAccountId !== snap.accountId) return null;
    if (typeof snap.isCurrent === 'function' && !snap.isCurrent()) return null;
    return snap.token || null;
  };
}

export async function resolveBoundedCredentialSnapshot({
  resolveAccessToken,
  resolveCredentialIdentity,
  apiKey,
  signal: reqSignal,
  model,
  shouldHashTokenIdentity,
  hashTokenIdentity,
  timeoutMs = AUTH_RESOLVE_TIMEOUT_MS,
}) {
  if (reqSignal?.aborted) {
    throw Object.assign(new Error('Request aborted'), { code: 'NATIVE_TURN_ABORTED', status: 499 });
  }
  let timer = null;
  let onAbort = null;
  const rawPromise = (async () => {
    if (typeof resolveAccessToken === 'function') {
      const resolved = await resolveAccessToken({
        signal: reqSignal,
        apiKey,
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
        (shouldHashTokenIdentity() ? hashTokenIdentity(token) : 'pi-session');
      return { token, accountId, isCurrent, tokenScopedIdentity };
    }
    const token = apiKey;
    const derivedId =
      typeof resolveCredentialIdentity === 'function' ? resolveCredentialIdentity(token) : null;
    const accountId =
      derivedId ||
      (shouldHashTokenIdentity() ? hashTokenIdentity(token) : 'pi-session');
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
    }, timeoutMs);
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
}

export function createIdentityPin() {
  let pinnedIsCurrent = null;
  let pinnedStableAccountId = null;

  function assertBeforeResolve() {
    if (pinnedIsCurrent && !pinnedIsCurrent()) {
      throw Object.assign(
        new Error('Credential identity changed before request retry.'),
        { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 },
      );
    }
  }

  function bindOrVerify(snap) {
    assertBeforeResolve();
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
  }

  return {
    assertBeforeResolve,
    bindOrVerify,
  };
}

export function createDispatchAuthManager({ resolveAccessToken, apiKey, signal, model }) {
  let currentDispatchToken = null;
  return {
    setDispatchToken(token) {
      currentDispatchToken = token;
    },
    clearDispatchToken() {
      currentDispatchToken = null;
    },
    authManager: {
      getValidAccessToken: async () => {
        if (currentDispatchToken !== null) {
          const token = currentDispatchToken;
          currentDispatchToken = null;
          return token;
        }
        if (typeof resolveAccessToken === 'function') {
          const resolved = await resolveAccessToken({ signal, apiKey, model });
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
        return apiKey;
      },
    },
  };
}
