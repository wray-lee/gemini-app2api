/** Standard OAuth 2.0 loopback/PKCE primitives for Google account sign-in and refresh.
 * Zero preset client IDs, copied credentials, desktop-app IPC or account-store I/O.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { fetchWithProxy } from '../src/gateway/outbound-proxy.mjs';

const AUTH = 'https://accounts.google.com/o/oauth2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const NATIVE_TOKEN = 'https://www.googleapis.com/oauth2/v4/token';
function safeEqual(a, b) {
  const left = Buffer.from(a || ''), right = Buffer.from(b || '');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function validateConfig({ clientId, scopes, refreshScopes, redirectHost, listenHost, nativeLoopback }) {
  if (typeof clientId !== 'string' || !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('Invalid explicit OAuth client ID');
  if (!Array.isArray(scopes) || !scopes.length || scopes.some(scope => typeof scope !== 'string' || /\s/.test(scope))) throw new Error('Explicit scopes required');
  if (refreshScopes !== undefined && (!Array.isArray(refreshScopes) || !refreshScopes.length || refreshScopes.some(scope => typeof scope !== 'string' || /\s/.test(scope)))) throw new Error('Invalid explicit refresh scopes');
  if (redirectHost !== undefined && !['localhost','127.0.0.1'].includes(redirectHost)) throw new Error('Redirect must be loopback');
  if (listenHost !== undefined && !['127.0.0.1','0.0.0.0'].includes(listenHost)) throw new Error('Unsupported bind address');
  if (nativeLoopback !== undefined && typeof nativeLoopback !== 'boolean') throw new Error('Invalid native mode');
}
function classifyTokenFetchError(err, callerSignal, boundedSignal) {
  if (callerSignal?.aborted) {
    return Object.assign(new Error('OAuth token exchange aborted'), { name: 'AbortError', code: 'LOGIN_ABORTED' });
  }
  const msg = typeof err?.message === 'string' ? err.message : '';
  const causeCode = typeof err?.cause?.code === 'string' ? err.cause.code : typeof err?.code === 'string' ? err.code : '';
  if (
    err?.name === 'TimeoutError' ||
    (boundedSignal?.aborted && !callerSignal?.aborted) ||
    msg === 'PROXY_CONNECT_TIMEOUT' ||
    causeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    causeCode === 'ETIMEDOUT'
  ) {
    return Object.assign(new Error('OAuth token exchange timed out'), {
      code: 'OAUTH_TIMEOUT',
      httpStatus: 504,
    });
  }
  if (
    msg.startsWith('PROXY_CONNECT_') ||
    msg === 'PROXY_SOCKET_CLOSED' ||
    msg === 'PROXY_TUNNEL_CLOSED' ||
    msg === 'PROXY_TUNNEL_DESTROYED'
  ) {
    return Object.assign(new Error('OAuth token exchange failed via proxy'), {
      code: 'OAUTH_PROXY_ERROR',
      httpStatus: 502,
    });
  }
  return Object.assign(new Error('OAuth token exchange failed due to a network error'), {
    code: 'OAUTH_NETWORK_ERROR',
    httpStatus: 502,
  });
}

const ALLOWED_OAUTH_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope', 'access_denied']);
function boundedHttpStatus(status) {
  return Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function loopbackTokenFailureResponse(error) {
  const upstream = boundedHttpStatus(error?.upstreamHttpStatus);
  switch (error?.code) {
    case 'OAUTH_TIMEOUT':
      return {
        status: 504,
        body: 'Token exchange timed out; check your network or proxy settings (e.g. HTTPS_PROXY) and try again. No credentials were saved.',
      };
    case 'OAUTH_PROXY_ERROR':
      return {
        status: 502,
        body: 'Token exchange failed through the configured proxy; check your proxy settings and try again. No credentials were saved.',
      };
    case 'OAUTH_NETWORK_ERROR':
      return {
        status: 502,
        body: 'Could not reach Google to complete token exchange; check your network or proxy settings and try again. No credentials were saved.',
      };
    case 'OAUTH_INVALID_RESPONSE':
      return {
        status: 502,
        body: `Google returned an invalid token response${upstream !== null ? ` (HTTP ${upstream})` : ''}; no credentials were saved.`,
      };
    default: {
      const details = [];
      if (ALLOWED_OAUTH_ERRORS.has(error?.code)) details.push(error.code);
      if (upstream !== null) details.push(`HTTP ${upstream}`);
      const suffix = details.length ? ` (${details.join(', ')})` : '';
      return {
        status: 400,
        body: `Token exchange was rejected${suffix}; no credentials were saved.`,
      };
    }
  }
}

async function tokenRequest(body, config, { fetchImpl = fetchWithProxy, timeoutMs = 12_000, signal } = {}) {
  const boundedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(config.nativeLoopback ? NATIVE_TOKEN : TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, redirect: 'error', signal: boundedSignal });
  } catch (err) {
    throw classifyTokenFetchError(err, signal, boundedSignal);
  }
  const upstreamHttpStatus = boundedHttpStatus(response.status);
  let data;
  if (typeof response.text === 'function') {
    let rawText;
    try {
      rawText = await response.text();
    } catch (err) {
      throw classifyTokenFetchError(err, signal, boundedSignal);
    }
    try {
      data = JSON.parse(rawText);
    } catch {
      throw Object.assign(new Error(`OAuth token response invalid (HTTP ${response.status})`), {
        code: 'OAUTH_INVALID_RESPONSE',
        httpStatus: 502,
        ...(upstreamHttpStatus !== null ? { upstreamHttpStatus } : {}),
      });
    }
  } else {
    try {
      data = await response.json();
    } catch (err) {
      if (signal?.aborted || boundedSignal?.aborted || !(err instanceof SyntaxError)) {
        throw classifyTokenFetchError(err, signal, boundedSignal);
      }
      throw Object.assign(new Error(`OAuth token response invalid (HTTP ${response.status})`), {
        code: 'OAUTH_INVALID_RESPONSE',
        httpStatus: 502,
        ...(upstreamHttpStatus !== null ? { upstreamHttpStatus } : {}),
      });
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Object.assign(new Error(`OAuth token response invalid (HTTP ${response.status})`), {
      code: 'OAUTH_INVALID_RESPONSE',
      httpStatus: 502,
      ...(upstreamHttpStatus !== null ? { upstreamHttpStatus } : {}),
    });
  }
  if (response.ok && typeof data.access_token !== 'string' && typeof data.error !== 'string') {
    throw Object.assign(new Error(`OAuth token response invalid (HTTP ${response.status})`), {
      code: 'OAUTH_INVALID_RESPONSE',
      httpStatus: 502,
      ...(upstreamHttpStatus !== null ? { upstreamHttpStatus } : {}),
    });
  }
  if (!response.ok || typeof data.access_token !== 'string') {
    // Never echo token endpoint bodies: they can contain credentials or account data.
    const error = new Error(`OAuth exchange rejected (HTTP ${response.status})`);
    error.code = ALLOWED_OAUTH_ERRORS.has(data?.error) ? data.error : 'OAUTH_REJECTED';
    error.httpStatus = 400;
    if (upstreamHttpStatus !== null) error.upstreamHttpStatus = upstreamHttpStatus;
    throw error;
  }
  return { accessToken: data.access_token, refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
    expiresInSeconds: Number.isFinite(Number(data.expires_in)) ? Number(data.expires_in) : null,
    scope: typeof data.scope === 'string' ? data.scope : null };
}

export async function startLoopbackLogin(config, dependencies = {}) {
  validateConfig(config);
  const tokenController = new AbortController();
  const tokenDependencies = { ...dependencies, signal: dependencies.signal ? AbortSignal.any([dependencies.signal, tokenController.signal]) : tokenController.signal };
  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const callbackPath = config.nativeLoopback ? '/' : '/oauth/callback';
  let used = false, timer, resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // Avoid unhandled-rejection warnings if the user closes before awaiting done.
  done.catch(() => {});
  const server = http.createServer(async (req, res) => {
    let consumed = false;
    try {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== callbackPath) { res.writeHead(404); res.end(); return; }
      if (used || !safeEqual(url.searchParams.get('state'), state)) { res.writeHead(400); res.end('Invalid or expired login state.'); return; }
      // close() alone does not drain browser preconnects without an HTTP request.
      // Wait until the callback response is flushed before closing all owned peers.
      res.once('finish', () => server.closeAllConnections());
      const code = url.searchParams.get('code');
      if (url.searchParams.has('error') || !code) {
        used = consumed = true; res.writeHead(400); res.end('Login was not completed.');
        clearTimeout(timer); server.close(); rejectDone(Object.assign(new Error('User login not completed'), { code: 'LOGIN_DECLINED' })); return;
      }
      used = consumed = true;
      try {
        const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: config.clientId, redirect_uri: redirectUri, code, code_verifier: verifier });
        if (config.clientSecret) body.set('client_secret', config.clientSecret);
        const tokens = await tokenRequest(body, config, tokenDependencies);
        if (tokenController.signal.aborted) return;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Google sign-in complete</title><h1>Google sign-in completed</h1><p>Return to the application to finish the remaining setup. You can keep this tab open or close it manually.</p><p lang="zh-HK">Google 登入已完成。請返回管理台查看其餘設定結果；你可以保留或手動關閉此分頁。</p></html>');
        resolveDone(tokens);
      } catch (error) {
        if (!res.destroyed) {
          const failure = loopbackTokenFailureResponse(error);
          res.writeHead(failure.status, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(failure.body);
        }
        rejectDone(error);
      } finally { clearTimeout(timer); server.close(); }
    } catch {
      // Invalid requests must neither escape this async listener nor cancel
      // another request's valid, already-running credential exchange.
      if (!res.destroyed) {
        if (res.headersSent) res.destroy();
        else { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }); res.end('Invalid login request.'); }
      }
      if (consumed) {
        tokenController.abort(); clearTimeout(timer); server.close();
        rejectDone(Object.assign(new Error('Login callback failed.'), { code: 'LOGIN_CALLBACK_ERROR' }));
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject); server.listen(config.port ?? 0, config.listenHost ?? '127.0.0.1', resolve);
  });
  const redirectUri = `http://${config.redirectHost ?? '127.0.0.1'}:${server.address().port}${config.nativeLoopback ? '' : callbackPath}`;
  const url = new URL(AUTH);
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: redirectUri, response_type: 'code', scope: config.scopes.join(' '), access_type: 'offline', state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
  if (config.forceConsent) url.searchParams.set('prompt', 'consent');
  function close(code = 'LOGIN_CLOSED') {
    used = true; tokenController.abort(); clearTimeout(timer); server.closeAllConnections(); server.close();
    rejectDone(Object.assign(new Error('Login closed or timed out'), { code }));
  }
  async function completeCallbackUrl(rawInput) {
    if (typeof rawInput !== 'string' || !rawInput.length || rawInput.length > 4096) {
      throw Object.assign(new Error('Invalid callback URL'), { code: 'INVALID_CALLBACK_URL' });
    }
    let parsed;
    try {
      const trimmed = rawInput.trim();
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        parsed = new URL(trimmed);
      } else {
        const queryIndex = trimmed.indexOf('?');
        const query = queryIndex >= 0 ? trimmed.slice(queryIndex) : '?' + trimmed;
        parsed = new URL(query, 'http://127.0.0.1');
      }
    } catch {
      throw Object.assign(new Error('Invalid callback URL format'), { code: 'INVALID_CALLBACK_URL' });
    }
    if (used) {
      throw Object.assign(new Error('Login already completed or closed'), { code: 'LOGIN_ALREADY_USED' });
    }
    const paramState = parsed.searchParams.get('state');
    if (!safeEqual(paramState, state)) {
      throw Object.assign(new Error('Invalid or expired login state'), { code: 'INVALID_LOGIN_STATE' });
    }
    const code = parsed.searchParams.get('code');
    if (parsed.searchParams.has('error')) {
      used = true; clearTimeout(timer);
      try { server.closeAllConnections(); } catch {}
      server.close();
      const declError = Object.assign(new Error('User login not completed'), { code: 'LOGIN_DECLINED' });
      rejectDone(declError);
      throw declError;
    }
    if (!code) {
      throw Object.assign(new Error('Callback URL is missing authorization code'), { code: 'INVALID_CALLBACK_URL' });
    }
    used = true;
    try {
      const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: config.clientId, redirect_uri: redirectUri, code, code_verifier: verifier });
      if (config.clientSecret) body.set('client_secret', config.clientSecret);
      const tokens = await tokenRequest(body, config, tokenDependencies);
      if (tokenController.signal.aborted) throw Object.assign(new Error('Login aborted'), { code: 'LOGIN_ABORTED' });
      clearTimeout(timer);
      try { server.closeAllConnections(); } catch {} 
      server.close();
      resolveDone(tokens);
      return tokens;
    } catch (error) {
      clearTimeout(timer);
      try { server.closeAllConnections(); } catch {} 
      server.close();
      rejectDone(error);
      throw error;
    }
  }
  const abort = () => close();
  dependencies.signal?.addEventListener('abort', abort, { once: true });
  const cleanup = () => dependencies.signal?.removeEventListener('abort', abort);
  done.then(cleanup, cleanup);
  timer = setTimeout(() => close('LOGIN_TIMEOUT'), config.loginTimeoutMs ?? 10 * 60 * 1000);
  if (dependencies.signal?.aborted) close();
  return { authorizationUrl: url.href, redirectUri, done, close, completeCallbackUrl };
}

export async function refreshNativeCredential(config, refreshToken, dependencies = {}) {
  validateConfig(config);
  if (typeof refreshToken !== 'string' || !refreshToken) throw new Error('Explicit refresh credential required');
  const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: config.clientId, refresh_token: refreshToken });
  if (config.clientSecret) body.set('client_secret', config.clientSecret);
  if (config.refreshScopes) body.set('scope', config.refreshScopes.join(' '));
  return tokenRequest(body, config, dependencies);
}
