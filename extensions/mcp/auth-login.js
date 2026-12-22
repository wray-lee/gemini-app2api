import crypto from 'node:crypto';
import readline from 'node:readline';
import {
  assertWritableManagedAuthFile,
  readManagedFileIdentity,
} from './auth-store.js';

export const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;

export const SAFE_LOGIN_ERROR_MESSAGES = Object.freeze({
  LOGIN_DECLINED: 'Google sign-in was declined.',
  LOGIN_CANCELLED: 'Google sign-in was cancelled.',
  OAUTH_FLOW_EXPIRED: 'Sign-in link expired after 5 minutes. Start a new sign-in to continue.',
  OAUTH_FLOW_NOT_PENDING: 'No active sign-in flow matches that request. Start a new sign-in first.',
  INVALID_CALLBACK_URL: 'Invalid localhost redirect URL. Paste the full redirect URL containing code and state.',
  INVALID_LOGIN_STATE: 'Redirect URL state did not match this sign-in session.',
  LOGIN_ALREADY_USED: 'This sign-in flow has already been completed.',
  OAUTH_LISTENER_UNAVAILABLE: 'Could not bind localhost OAuth callback listener.',
  OAUTH_TIMEOUT: 'Timed out contacting Google to complete sign-in. Check your network or proxy settings (set HTTPS_PROXY or enable TUN mode on Windows) and try again.',
  OAUTH_PROXY_ERROR: 'Could not reach Google through the configured proxy during sign-in. Check your proxy settings and try again.',
  OAUTH_NETWORK_ERROR: 'Network error contacting Google during sign-in. Check your network or proxy settings (set HTTPS_PROXY or enable TUN mode on Windows) and try again.',
  OAUTH_INVALID_RESPONSE: 'Received an invalid response from Google during sign-in. Try signing in again.',
  OAUTH_REJECTED: 'Google rejected the sign-in token exchange. Start a new sign-in and try again.',
  invalid_grant: 'The sign-in authorization code expired or was already used. Start a new sign-in and try again.',
  invalid_scope: 'Google did not grant the required Gemini scope. Start a new sign-in and try again.',
  access_denied: 'Google sign-in access was denied.',
  OAUTH_REFRESH_FAILED: 'Could not exchange a scoped Gemini access token. Try signing in again.',
  UNSAFE_AUTH_OVERWRITE: 'Cannot overwrite an external or read-only credential file.',
  OAUTH_ACCOUNT_CHANGED: 'Another session updated the signed-in Google account while this sign-in was pending. Review the active account and retry if needed.',
  OAUTH_LOGGED_OUT: 'The Google account was signed out while this sign-in was pending. Start a new sign-in to continue.',
  OAUTH_LOGIN_FAILED: 'Google OAuth sign-in failed. Try signing in again.',
});

export function sanitizeLoginError(err, fallbackCode = 'OAUTH_LOGIN_FAILED') {
  const rawCode = typeof err?.code === 'string' && err.code ? err.code : '';
  const code = Object.hasOwn(SAFE_LOGIN_ERROR_MESSAGES, rawCode) ? rawCode : fallbackCode;
  return { code, message: SAFE_LOGIN_ERROR_MESSAGES[code] || SAFE_LOGIN_ERROR_MESSAGES.OAUTH_LOGIN_FAILED };
}

export function createLoginFlowController({
  resolvedAuthPath,
  ownerOpts,
  getOAuthConfig,
  startLoopbackLogin,
  finalizeOAuthTokens,
  getAuthGeneration,
  now,
}) {
  let activeLoginFlow = null;
  let disposed = false;

  function snapshotLoginFlow(flow, { includeUrl = false } = {}) {
    if (!flow) return null;
    return {
      flowId: flow.flowId,
      state: flow.state,
      ...(includeUrl && flow.state === 'pending' && flow.authorizationUrl ? { authorizationUrl: flow.authorizationUrl } : {}),
      acceptTerms: flow.acceptTerms,
      startedAt: new Date(flow.startedAt).toISOString(),
      expiresAt: new Date(flow.expiresAt).toISOString(),
      ...(flow.subscriptionTier ? { subscriptionTier: flow.subscriptionTier } : {}),
      ...(flow.errorCode ? { errorCode: flow.errorCode } : {}),
      ...(flow.errorMessage ? { errorMessage: flow.errorMessage } : {}),
    };
  }

  function terminateLoginFlow(flow, nextState, reason = 'LOGIN_CANCELLED', errorInfo = null) {
    if (!flow) return null;
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    const isActive = flow.state === 'starting' || flow.state === 'pending' || flow.state === 'finalizing';
    if (isActive) {
      flow.state = nextState;
      flow.authorizationUrl = null;
      if (errorInfo) {
        flow.errorCode = errorInfo.code;
        flow.errorMessage = errorInfo.message;
      } else if (nextState === 'expired') {
        flow.errorCode = 'OAUTH_FLOW_EXPIRED';
        flow.errorMessage = SAFE_LOGIN_ERROR_MESSAGES.OAUTH_FLOW_EXPIRED;
      }
      try { flow.abortController.abort(Object.assign(new Error(reason), { code: reason })); } catch {}
      try { flow.session?.close(reason); } catch {}
    }
    flow.session = null;
    return snapshotLoginFlow(flow);
  }

  function closePendingLoginFlow(reason = 'LOGIN_CANCELLED') {
    const flow = activeLoginFlow;
    if (!flow) return null;
    const targetState = reason === 'OAUTH_FLOW_EXPIRED' ? 'expired' : 'cancelled';
    return terminateLoginFlow(flow, targetState, reason);
  }

  function clearTerminalLoginFlow() {
    if (
      activeLoginFlow &&
      (activeLoginFlow.state === 'failed' || activeLoginFlow.state === 'expired' || activeLoginFlow.state === 'cancelled')
    ) {
      activeLoginFlow = null;
    }
  }

  function resetLoginFlow(reason = 'LOGIN_CANCELLED') {
    closePendingLoginFlow(reason);
    activeLoginFlow = null;
  }

  function getStatusSnapshots({ includeLoginUrl = false } = {}) {
    const pendingLogin =
      activeLoginFlow && (activeLoginFlow.state === 'pending' || activeLoginFlow.state === 'finalizing')
        ? snapshotLoginFlow(activeLoginFlow, { includeUrl: includeLoginUrl })
        : null;
    const lastLoginOutcome =
      activeLoginFlow &&
      (activeLoginFlow.state === 'failed' || activeLoginFlow.state === 'expired' || activeLoginFlow.state === 'cancelled')
        ? snapshotLoginFlow(activeLoginFlow, { includeUrl: false })
        : null;
    return { pendingLogin, lastLoginOutcome };
  }

  async function beginLogin({ acceptTerms = false } = {}) {
    if (disposed) {
      throw Object.assign(new Error('Auth manager is shutting down.'), { code: 'LOGIN_CANCELLED' });
    }
    assertWritableManagedAuthFile(resolvedAuthPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', ownerOpts);
    const startFileIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    closePendingLoginFlow('LOGIN_SUPERSEDED');

    const config = getOAuthConfig();
    const startedAt = now();
    const startGen = getAuthGeneration();
    const flow = {
      flowId: crypto.randomBytes(12).toString('hex'),
      state: 'starting',
      authorizationUrl: null,
      acceptTerms: acceptTerms === true,
      startedAt,
      expiresAt: startedAt + PENDING_LOGIN_TTL_MS,
      startGen,
      subscriptionTier: null,
      errorCode: null,
      errorMessage: null,
      abortController: new AbortController(),
      session: null,
      timer: null,
      completion: null,
    };
    // Synchronously reserve ownership BEFORE awaiting listener startup so concurrent calls or dispose() never leak a listener.
    activeLoginFlow = flow;

    let session;
    try {
      session = await startLoopbackLogin(config, { signal: flow.abortController.signal });
    } catch (err) {
      const safe = sanitizeLoginError(err, 'OAUTH_LISTENER_UNAVAILABLE');
      terminateLoginFlow(flow, 'failed', safe.code, safe);
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }

    // Re-check ownership after async startup: dispose(), logout(), cancelLogin(), or a newer beginLogin() may have superseded us.
    if (disposed || activeLoginFlow !== flow || flow.state !== 'starting' || flow.abortController.signal.aborted) {
      try { session?.close('LOGIN_SUPERSEDED'); } catch {}
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.LOGIN_CANCELLED), { code: 'LOGIN_CANCELLED' });
    }

    const authUrl = typeof session?.authorizationUrl === 'string' && session.authorizationUrl.trim()
      ? session.authorizationUrl.trim()
      : '';
    if (!authUrl) {
      try { session?.close('INVALID_LOGIN_URL'); } catch {}
      const safe = sanitizeLoginError(null, 'OAUTH_LOGIN_FAILED');
      terminateLoginFlow(flow, 'failed', safe.code, safe);
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }

    flow.session = session;
    flow.authorizationUrl = authUrl;
    flow.state = 'pending';

    flow.timer = setTimeout(() => {
      if (activeLoginFlow === flow && (flow.state === 'pending' || flow.state === 'finalizing')) {
        terminateLoginFlow(flow, 'expired', 'OAUTH_FLOW_EXPIRED');
      }
    }, PENDING_LOGIN_TTL_MS);
    flow.timer.unref?.();

    const assertStillActive = () => {
      if (
        disposed ||
        activeLoginFlow !== flow ||
        flow.abortController.signal.aborted ||
        (flow.state !== 'pending' && flow.state !== 'finalizing') ||
        getAuthGeneration() !== startGen ||
        now() >= flow.expiresAt
      ) {
        throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.LOGIN_CANCELLED), { code: 'LOGIN_CANCELLED' });
      }
    };

    flow.completion = Promise.resolve()
      .then(() => session.done)
      .then(async (tokens) => {
        assertStillActive();
        flow.state = 'finalizing';
        flow.authorizationUrl = null;
        const result = await finalizeOAuthTokens(tokens, {
          config,
          acceptTerms: flow.acceptTerms,
          signal: flow.abortController.signal,
          assertStillActive,
          expectedIdentity: startFileIdentity,
        });
        if (activeLoginFlow === flow && flow.state === 'finalizing' && !flow.abortController.signal.aborted) {
          flow.state = 'completed';
          flow.subscriptionTier = result.subscriptionTier;
        }
      })
      .catch((err) => {
        if (flow.state !== 'pending' && flow.state !== 'finalizing') return;
        const safe = sanitizeLoginError(err, 'OAUTH_LOGIN_FAILED');
        terminateLoginFlow(flow, safe.code === 'LOGIN_CANCELLED' ? 'cancelled' : 'failed', safe.code, safe);
      })
      .finally(() => {
        if (flow.timer) {
          clearTimeout(flow.timer);
          flow.timer = null;
        }
        try { flow.session?.close('LOGIN_CLEANUP'); } catch {}
        flow.session = null;
      });

    return snapshotLoginFlow(flow, { includeUrl: true });
  }

  function getLoginFlow(flowId, { includeUrl = false } = {}) {
    if (!activeLoginFlow) return null;
    if (flowId && activeLoginFlow.flowId !== flowId) return null;
    return snapshotLoginFlow(activeLoginFlow, { includeUrl });
  }

  async function completeLoginCallback(flowId, callbackUrl) {
    const flow = activeLoginFlow;
    if (!flow || (flowId && flow.flowId !== flowId)) {
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.OAUTH_FLOW_NOT_PENDING), {
        code: 'OAUTH_FLOW_NOT_PENDING',
      });
    }
    if (flow.state !== 'pending' || !flow.session) {
      const code = flow.state === 'expired' ? 'OAUTH_FLOW_EXPIRED' : 'OAUTH_FLOW_NOT_PENDING';
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES[code]), { code });
    }
    const raw = typeof callbackUrl === 'string' ? callbackUrl.trim() : '';
    if (!raw || raw.length > 8192) {
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.INVALID_CALLBACK_URL), {
        code: 'INVALID_CALLBACK_URL',
      });
    }
    try {
      await flow.session.completeCallbackUrl(raw);
    } catch (err) {
      const safe = sanitizeLoginError(err, 'OAUTH_LOGIN_FAILED');
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }
    await flow.completion;
    return snapshotLoginFlow(flow);
  }

  function cancelLogin(flowId) {
    if (!activeLoginFlow) return null;
    if (flowId && activeLoginFlow.flowId !== flowId) return null;
    return closePendingLoginFlow('LOGIN_CANCELLED');
  }

  async function login({ remote = false, acceptTerms = true, signal, output = process.stderr, input = process.stdin } = {}) {
    // Fail fast before browser login if authPath points to an unmanaged or external file.
    assertWritableManagedAuthFile(resolvedAuthPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', ownerOpts);
    const startFileIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    closePendingLoginFlow('LOGIN_SUPERSEDED');

    const config = getOAuthConfig();
    const session = await startLoopbackLogin(config, { signal });
    let closed = false;
    const closeSession = (reason = 'LOGIN_CANCELLED') => {
      if (closed) return;
      closed = true;
      try { session.close(reason); } catch {}
    };
    const onAbort = () => closeSession('LOGIN_CANCELLED');
    signal?.addEventListener('abort', onAbort, { once: true });

    let rl = null;
    try {
      const authUrl = typeof session?.authorizationUrl === 'string' && session.authorizationUrl.trim()
        ? session.authorizationUrl.trim()
        : '';
      if (!authUrl) {
        throw new Error('OAuth loopback login did not return an authorization URL');
      }
      output.write('\nGoogle Gemini OAuth Sign-In\n');
      output.write('Open this URL in your browser to sign in:\n\n');
      output.write(`  ${authUrl}\n\n`);
      if (acceptTerms === true) {
        output.write('Completing sign-in also accepts native Gemini Terms of Service on your behalf (pass --no-accept-terms to opt out).\n\n');
      } else {
        output.write('Native Gemini Terms of Service acceptance is disabled (--no-accept-terms).\n\n');
      }
      if (remote) {
        output.write('After signing in, copy the full localhost redirect URL from your browser address bar and paste it below:\n');
        rl = readline.createInterface({ input, output });
        const pasted = await new Promise((resolve, reject) => {
          const onLine = (line) => resolve(line.trim());
          const onClose = () => reject(new Error('LOGIN_CANCELLED'));
          rl.once('line', onLine);
          rl.once('close', onClose);
          signal?.addEventListener('abort', () => reject(new Error('LOGIN_CANCELLED')), { once: true });
        });
        if (!pasted || !pasted.includes('code=')) {
          throw new Error('Expected the full localhost redirect URL containing code=');
        }
        await session.completeCallbackUrl(pasted);
      } else {
        output.write('Waiting for Google OAuth callback on localhost… (Press Ctrl-C to cancel)\n');
      }

      const tokens = await session.done;
      return await finalizeOAuthTokens(tokens, {
        config,
        acceptTerms,
        signal,
        output,
        expectedIdentity: startFileIdentity,
      });
    } finally {
      rl?.close();
      signal?.removeEventListener('abort', onAbort);
      closeSession('LOGIN_CLEANUP');
    }
  }

  function dispose() {
    disposed = true;
    closePendingLoginFlow('SERVER_SHUTDOWN');
  }

  return {
    beginLogin,
    getLoginFlow,
    completeLoginCallback,
    cancelLogin,
    closePendingLoginFlow,
    clearTerminalLoginFlow,
    resetLoginFlow,
    getStatusSnapshots,
    login,
    dispose,
  };
}
