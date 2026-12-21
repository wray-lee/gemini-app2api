/** Dual-mode command-line Google OAuth sign-in for Gemini App2API Gateway.
 * Supports both live gateways (via Admin HTTP API, zero restart) and stopped gateways
 * (direct StateStore lock + Accounts, zero duplicated OAuth logic).
 */
import readline from "node:readline";
import { Writable } from "node:stream";
import { StateStore, fault } from "./state.mjs";
import { Accounts } from "./accounts.mjs";
import { boundedUpstreamHttpStatus, oauthFlowFailureHttpStatus } from "./oauth-login-policy.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const MAX_ADMIN_RESPONSE_BYTES = 64 * 1024;
const RECOVERABLE_CALLBACK_CODES = new Set([
  "INVALID_CALLBACK_URL",
  "INVALID_LOGIN_STATE",
  "REQUEST_TOO_LARGE",
]);
const ALREADY_HANDLED_CALLBACK_CODES = new Set([
  "LOGIN_ALREADY_USED",
  "OAUTH_FLOW_NOT_PENDING",
]);

function safeErrorCode(raw, fallback = "REQUEST_FAILED") {
  return typeof raw === "string" && /^[A-Z0-9_]{1,64}$/.test(raw)
    ? raw
    : fallback;
}

function resolveStoreOptions(env = process.env, storeOptions = {}) {
  const dirFromEnv =
    typeof env?.GATEWAY_DATA_DIR === "string" && env.GATEWAY_DATA_DIR.trim()
      ? env.GATEWAY_DATA_DIR.trim()
      : undefined;
  return {
    ...(dirFromEnv && !storeOptions?.directory ? { directory: dirFromEnv } : {}),
    ...storeOptions,
    createIfMissing: false,
  };
}

function isRemotePublicOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return (
      parsed.protocol === "https:" &&
      !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function resolvePersistedOrigin(env = process.env, storeOptions = {}) {
  const pub = (env.GATEWAY_PUBLIC_ORIGIN || "").trim();
  if (pub) return parseGatewayOrigin(pub);
  let host = "127.0.0.1";
  let port = 18989;
  try {
    const ro = new StateStore(resolveStoreOptions(env, storeOptions));
    const s = ro.settings();
    if (typeof s.host === "string" && s.host.trim()) host = s.host.trim();
    if (Number.isSafeInteger(s.port) && s.port >= 1 && s.port <= 65535) {
      port = s.port;
    }
  } catch {}
  if (env.GATEWAY_HOST !== undefined && String(env.GATEWAY_HOST).trim()) {
    host = String(env.GATEWAY_HOST).trim();
  }
  if (env.PORT !== undefined && String(env.PORT).trim()) {
    port = Number(env.PORT);
  }
  const connectHost =
    host === "0.0.0.0"
      ? "127.0.0.1"
      : host === "::" || host === "::1"
        ? "[::1]"
        : host;
  return parseGatewayOrigin(`http://${connectHost}:${port}`);
}

export function parseGatewayOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw fault("INVALID_GATEWAY_URL");
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw fault("INVALID_GATEWAY_URL");
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw fault("INVALID_GATEWAY_URL");
  }
  if (
    parsed.protocol === "http:" &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw fault("INVALID_GATEWAY_URL");
  }
  return parsed.origin;
}

export function parseLoginArgs(args = []) {
  const options = {
    acceptTerms: false,
    url: undefined,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--accept-terms") {
      if (options.acceptTerms) throw fault("UNSUPPORTED_ARGUMENT");
      options.acceptTerms = true;
    } else if (arg === "--url" || arg.startsWith("--url=")) {
      if (options.url !== undefined) throw fault("UNSUPPORTED_ARGUMENT");
      const value = arg === "--url" ? args[++i] : arg.slice("--url=".length);
      options.url = parseGatewayOrigin(value);
    } else {
      throw fault("UNSUPPORTED_ARGUMENT");
    }
  }
  return options;
}

export function resolveCallbackBind(env = process.env) {
  const callbackPort = Number(env.GATEWAY_CALLBACK_PORT ?? 18765);
  if (
    !Number.isSafeInteger(callbackPort) ||
    callbackPort < 1 ||
    callbackPort > 65535
  ) {
    throw fault("INVALID_CALLBACK_PORT");
  }
  const callbackHost = env.GATEWAY_CALLBACK_HOST ?? "127.0.0.1";
  if (!["127.0.0.1", "0.0.0.0"].includes(callbackHost)) {
    throw fault("INVALID_CALLBACK_HOST");
  }
  if (callbackHost === "0.0.0.0" && env.GATEWAY_ALLOW_REMOTE !== "1") {
    throw fault("EXPLICIT_REMOTE_CONFIGURATION_REQUIRED");
  }
  return { callbackPort, callbackHost };
}

function extractSessionCookie(headers) {
  const rawList =
    typeof headers?.getSetCookie === "function"
      ? headers.getSetCookie()
      : headers?.get?.("set-cookie")
        ? [headers.get("set-cookie")]
        : [];
  for (const header of rawList) {
    if (typeof header !== "string") continue;
    const first = header.split(";")[0]?.trim() || "";
    if (first.startsWith("gateway_admin=") && first.length > 14) {
      return first;
    }
  }
  return "";
}

function assertGoogleAuthUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw fault("INVALID_RESPONSE", 502);
  }
  if (
    parsed.origin !== "https://accounts.google.com" ||
    parsed.username ||
    parsed.password
  ) {
    throw fault("INVALID_RESPONSE", 502);
  }
  return parsed.href;
}

export function promptHiddenPassword(input, output, signal) {
  if (!input?.isTTY) {
    throw fault("ADMIN_PASSWORD_REQUIRED", 401);
  }
  if (typeof input.setRawMode !== "function") {
    throw fault("TTY_RAW_MODE_UNAVAILABLE", 400);
  }
  return new Promise((resolve, reject) => {
    const prevRaw = Boolean(input.isRaw);
    try {
      input.setRawMode(true);
    } catch {
      reject(fault("TTY_RAW_MODE_UNAVAILABLE", 400));
      return;
    }
    output.write("Gateway admin password: ");
    let value = "";
    let escapeState = 0; // 0 = normal, 1 = saw ESC, 2 = inside CSI sequence
    let settled = false;
    const cleanup = () => {
      input.off?.("data", onData);
      input.off?.("end", onEnd);
      signal?.removeEventListener?.("abort", onAbort);
      try {
        input.setRawMode(prevRaw);
      } catch {}
      input.pause?.();
    };
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      output.write("\n");
      if (err) reject(err);
      else resolve(result);
    };
    const onAbort = () => finish(fault("OAUTH_CANCELLED", 499));
    const onEnd = () => finish(fault("ADMIN_PASSWORD_REQUIRED", 401));
    const onData = (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      for (const ch of text) {
        if (escapeState === 1) {
          escapeState = ch === "[" ? 2 : 0;
          continue;
        }
        if (escapeState === 2) {
          const code = ch.charCodeAt(0);
          if (code >= 0x40 && code <= 0x7e) escapeState = 0;
          continue;
        }
        if (ch === "\u001b") {
          escapeState = 1;
          continue;
        }
        if (ch === "\u0003") {
          finish(fault("OAUTH_CANCELLED", 499));
          return;
        }
        if (ch === "\u0004") {
          finish(fault("ADMIN_PASSWORD_REQUIRED", 401));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          finish(null, value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
        }
      }
    };
    if (signal?.aborted) {
      finish(fault("OAUTH_CANCELLED", 499));
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    input.resume?.();
    input.on("data", onData);
    input.once("end", onEnd);
  });
}

function callbackErrorHint(rawCode) {
  const code = safeErrorCode(rawCode, "REQUEST_FAILED");
  if (code === "INVALID_LOGIN_STATE") {
    return "Callback URL state does not match this sign-in flow. Copy the redirect URL from the latest Google sign-in tab and try again.\n";
  }
  if (code === "REQUEST_TOO_LARGE" || code === "INVALID_CALLBACK_URL") {
    return "Invalid callback URL. Paste the full http://localhost/... redirect URL (or ?state=...&code=...) and press Enter.\n";
  }
  return `Callback submission returned ${code}.\n`;
}

async function waitForOAuthFlow({
  flowId,
  authorizationUrl,
  expiresAt,
  pollFlow,
  submitCallback,
  cancelFlow,
  input,
  output,
  signal,
  pollIntervalMs = 1000,
}) {
  const safeAuthUrl = assertGoogleAuthUrl(authorizationUrl);
  const deadline = Number.isFinite(Number(expiresAt))
    ? Number(expiresAt)
    : Date.now() + 10 * 60_000;

  output.write(`\nOpen this URL in your browser:\n  ${safeAuthUrl}\n\n`);

  let settled = false;
  let pollTimer = null;
  let polling = false;
  let submitting = false;
  let callbackAccepted = false;
  let rl = null;
  let resolveFinal, rejectFinal;
  const resultPromise = new Promise((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });

  const cleanup = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    signal?.removeEventListener?.("abort", onAbort);
    if (rl) {
      const current = rl;
      rl = null;
      try {
        current.close();
      } catch {}
    }
  };

  const finishSuccess = (result) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveFinal(result);
  };

  const finishError = (err, { cancelRemote = false } = {}) => {
    if (settled) return;
    settled = true;
    cleanup();
    Promise.resolve(cancelRemote ? cancelFlow(flowId).catch(() => {}) : null).finally(
      () => rejectFinal(err),
    );
  };

  const onAbort = () => {
    output.write("\nCancelling Google sign-in...\n");
    finishError(fault("OAUTH_CANCELLED", 499), { cancelRemote: true });
  };

  if (signal?.aborted) {
    finishError(fault("OAUTH_CANCELLED", 499), { cancelRemote: true });
    return resultPromise;
  }
  signal?.addEventListener?.("abort", onAbort, { once: true });

  const schedulePoll = (delayMs) => {
    if (settled) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runPoll();
    }, delayMs);
  };

  const runPoll = async () => {
    if (settled || polling) return;
    if (Date.now() >= deadline) {
      finishError(fault("OAUTH_EXPIRED", 409), { cancelRemote: true });
      return;
    }
    polling = true;
    try {
      const state = await pollFlow(flowId);
      if (settled) return;
      if (state.status === "completed") {
        output.write("Google sign-in completed.\n");
        finishSuccess({
          ok: true,
          status: "completed",
          termsStatus: state.termsStatus || "unknown",
        });
        return;
      }
      if (state.status === "failed") {
        const failedCode = safeErrorCode(state.errorCode, "OAUTH_LOGIN_FAILED");
        const failure = fault(failedCode, oauthFlowFailureHttpStatus(failedCode));
        const upstream = boundedUpstreamHttpStatus(state.upstreamHttpStatus);
        if (upstream !== null) failure.upstreamHttpStatus = upstream;
        finishError(failure);
        return;
      }
      if (state.status === "cancelled") {
        finishError(fault("OAUTH_CANCELLED", 499));
        return;
      }
      if (state.status !== "pending") {
        finishError(fault("INVALID_RESPONSE", 502), { cancelRemote: true });
        return;
      }
      if (Date.now() >= deadline) {
        finishError(fault("OAUTH_EXPIRED", 409), { cancelRemote: true });
        return;
      }
      schedulePoll(pollIntervalMs);
    } catch (err) {
      if (!settled) {
        finishError(err, { cancelRemote: true });
      }
    } finally {
      polling = false;
    }
  };

  const promptLine = () => {
    if (settled || callbackAccepted || !rl) return;
    output.write("Paste the callback URL and press Enter (or wait if on localhost): ");
  };

  if (input) {
    // Allow visible paste in a real interactive TTY, but suppress echo when output is redirected (e.g. log file).
    const interactiveEcho = Boolean(input.isTTY && output?.isTTY);
    const rlOutput = interactiveEcho
      ? output
      : new Writable({
          write(_chunk, _encoding, cb) {
            cb();
          },
        });
    rl = readline.createInterface({
      input,
      output: rlOutput,
      terminal: Boolean(input.isTTY),
    });
    rl.on("SIGINT", () => onAbort());
    rl.on("line", async (line) => {
      if (input.isTTY && !interactiveEcho) output.write("\n");
      if (settled || callbackAccepted || submitting) return;
      const trimmed = line.trim();
      if (!trimmed) {
        promptLine();
        return;
      }
      if (trimmed.length > 4096) {
        output.write(callbackErrorHint("INVALID_CALLBACK_URL"));
        promptLine();
        return;
      }
      submitting = true;
      try {
        await submitCallback(flowId, trimmed);
        if (settled) return;
        callbackAccepted = true;
        output.write("Callback submitted. Verifying Google account...\n");
        schedulePoll(0);
      } catch (err) {
        if (settled) return;
        const code = typeof err?.code === "string" ? err.code : "REQUEST_FAILED";
        if (RECOVERABLE_CALLBACK_CODES.has(code) || code === "GATEWAY_UNREACHABLE") {
          output.write(callbackErrorHint(code));
          promptLine();
        } else if (ALREADY_HANDLED_CALLBACK_CODES.has(code)) {
          callbackAccepted = true;
          output.write("Sign-in flow already received a callback. Checking status...\n");
          schedulePoll(0);
        } else {
          callbackAccepted = true;
          output.write(callbackErrorHint(code));
          schedulePoll(0);
        }
      } finally {
        submitting = false;
      }
    });
    promptLine();
  }

  schedulePoll(pollIntervalMs);
  return resultPromise;
}

async function readBoundedResponseText(res, maxBytes = MAX_ADMIN_RESPONSE_BYTES) {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw fault("INVALID_RESPONSE", 502);
    }
    return text;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      try { await res.body.cancel?.(); } catch {}
      throw fault("INVALID_RESPONSE", 502);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function fetchJson(fetchImpl, url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  timeout.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  try {
    const res = await fetchImpl(url, {
      method: options.method || "GET",
      headers: options.headers,
      body: options.body,
      redirect: "error",
      signal,
    });
    const text = await readBoundedResponseText(res);
    let data = null;
    try {
      data = text.trim() ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { res, data };
  } catch (err) {
    if (err?.code === "INVALID_RESPONSE") throw err;
    if (options.signal?.aborted) throw fault("OAUTH_CANCELLED", 499);
    const wrapped = fault("GATEWAY_UNREACHABLE", 503);
    wrapped.isConnectionError = true;
    wrapped.cause = err;
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

export async function runLiveLogin({
  origin,
  acceptTerms = false,
  env = process.env,
  input = process.stdin,
  output = process.stderr,
  signal,
  fetchImpl = fetch,
  pollIntervalMs = 1000,
}) {
  output.write(`Target: live gateway (${origin})\n`);
  let cookie = "";
  let csrf = "";

  if (signal?.aborted) throw fault("OAUTH_CANCELLED", 499);
  // Keep initial passwordless session bootstrap bounded by timeout (not external abort)
  // so if a session cookie is issued before Ctrl-C, we still capture it and log out cleanly.
  let sessionAttempt;
  try {
    sessionAttempt = await fetchJson(
      fetchImpl,
      `${origin}/admin/api/session`,
      {
        method: "GET",
        headers: { Accept: "application/json", Origin: origin },
        timeoutMs: 5000,
      },
    );
  } catch (err) {
    if (err?.isConnectionError) err.isInitialProbeFailure = true;
    throw err;
  }

  if (sessionAttempt.res.ok) {
    cookie = extractSessionCookie(sessionAttempt.res.headers);
    csrf = typeof sessionAttempt.data?.csrf === "string" ? sessionAttempt.data.csrf : "";
    if (!cookie || !csrf) throw fault("INVALID_RESPONSE", 502);
  } else if (
    sessionAttempt.res.status === 401 &&
    sessionAttempt.data?.error?.code === "ADMIN_LOGIN_REQUIRED"
  ) {
    if (signal?.aborted) throw fault("OAUTH_CANCELLED", 499);
    const password =
      (typeof env.GATEWAY_ADMIN_PASSWORD === "string" && env.GATEWAY_ADMIN_PASSWORD) ||
      (await promptHiddenPassword(input, output, signal));
    if (!password) throw fault("ADMIN_PASSWORD_REQUIRED", 401);
    if (signal?.aborted) throw fault("OAUTH_CANCELLED", 499);
    // Keep resource-creation login bounded by timeout (not external abort) so we receive the cookie and can always log out cleanly.
    const loginAttempt = await fetchJson(
      fetchImpl,
      `${origin}/admin/api/login`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({ password }),
        timeoutMs: 10_000,
      },
    );
    if (!loginAttempt.res.ok) {
      throw fault(
        safeErrorCode(loginAttempt.data?.error?.code, "INVALID_ADMIN_LOGIN"),
        loginAttempt.res.status,
      );
    }
    cookie = extractSessionCookie(loginAttempt.res.headers);
    csrf = typeof loginAttempt.data?.csrf === "string" ? loginAttempt.data.csrf : "";
    if (!cookie || !csrf) throw fault("INVALID_RESPONSE", 502);
  } else {
    throw fault(
      safeErrorCode(sessionAttempt.data?.error?.code, "UNEXPECTED_GATEWAY_RESPONSE"),
      sessionAttempt.res.status >= 400 ? sessionAttempt.res.status : 502,
    );
  }

  const authHeaders = (isMutation = false) => ({
    Accept: "application/json",
    Cookie: cookie,
    ...(isMutation
      ? {
          "Content-Type": "application/json",
          Origin: origin,
          "X-CSRF-Token": csrf,
        }
      : {}),
  });

  let flowCancelled = false;
  const cancelRemoteFlow = async (id) => {
    if (!id || flowCancelled) return;
    flowCancelled = true;
    await fetchJson(
      fetchImpl,
      `${origin}/admin/api/accounts/login/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        headers: {
          Accept: "application/json",
          Cookie: cookie,
          Origin: origin,
          "X-CSRF-Token": csrf,
        },
        timeoutMs: 5000,
      },
    );
  };

  let flowId = "";
  let flowCompleted = false;
  try {
    if (signal?.aborted) throw fault("OAUTH_CANCELLED", 499);
    // Keep flow creation bounded by timeout (not external abort) so an in-flight cancel still receives flowId and deletes it.
    const startRes = await fetchJson(
      fetchImpl,
      `${origin}/admin/api/accounts/login`,
      {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ acceptTerms }),
        timeoutMs: 15_000,
      },
    );
    if (!startRes.res.ok) {
      throw fault(
        safeErrorCode(startRes.data?.error?.code, "OAUTH_LOGIN_FAILED"),
        startRes.res.status,
      );
    }
    flowId = typeof startRes.data?.flowId === "string" ? startRes.data.flowId : "";
    if (!flowId) throw fault("INVALID_RESPONSE", 502);
    if (signal?.aborted) {
      throw fault("OAUTH_CANCELLED", 499);
    }

    const outcome = await waitForOAuthFlow({
      flowId,
      authorizationUrl: startRes.data.authorizationUrl,
      expiresAt: startRes.data.expiresAt,
      input,
      output,
      signal,
      pollIntervalMs,
      pollFlow: async (id) => {
        const res = await fetchJson(
          fetchImpl,
          `${origin}/admin/api/accounts/login/${encodeURIComponent(id)}`,
          { method: "GET", headers: authHeaders(false), signal, timeoutMs: 10_000 },
        );
        if (!res.res.ok) {
          throw fault(
            safeErrorCode(res.data?.error?.code, "OAUTH_STATUS_FAILED"),
            res.res.status,
          );
        }
        return res.data || {};
      },
      submitCallback: async (id, callbackUrl) => {
        const res = await fetchJson(
          fetchImpl,
          `${origin}/admin/api/accounts/login/${encodeURIComponent(id)}/callback`,
          {
            method: "POST",
            headers: authHeaders(true),
            body: JSON.stringify({ callbackUrl }),
            signal,
            timeoutMs: 15_000,
          },
        );
        if (!res.res.ok) {
          throw fault(
            safeErrorCode(res.data?.error?.code, "OAUTH_LOGIN_FAILED"),
            res.res.status,
          );
        }
        return res.data || {};
      },
      cancelFlow: cancelRemoteFlow,
    });
    flowCompleted = true;
    return { ...outcome, mode: "live" };
  } finally {
    if (flowId && !flowCompleted) {
      try {
        await cancelRemoteFlow(flowId);
      } catch {}
    }
    try {
      await fetchJson(fetchImpl, `${origin}/admin/api/logout`, {
        method: "POST",
        headers: authHeaders(true),
        body: "{}",
        timeoutMs: 5000,
      });
    } catch {}
  }
}

export async function runOfflineLogin({
  acceptTerms = false,
  env = process.env,
  input = process.stdin,
  output = process.stderr,
  signal,
  pollIntervalMs = 250,
  storeOptions = {},
  accountsOptions = {},
}) {
  const { callbackPort, callbackHost } = resolveCallbackBind(env);
  const store = new StateStore(resolveStoreOptions(env, storeOptions));
  store.lock();
  let accounts = null;
  try {
    store.reload();
    output.write(`Target: local state (${store.directory})\n`);
    accounts = new Accounts(store, {
      callbackPort,
      callbackHost,
      ...accountsOptions,
    });
    const flow = await accounts.beginLogin(undefined, { acceptTerms });
    const outcome = await waitForOAuthFlow({
      flowId: flow.flowId,
      authorizationUrl: flow.authorizationUrl,
      expiresAt: flow.expiresAt,
      input,
      output,
      signal,
      pollIntervalMs,
      pollFlow: async (id) => accounts.flow(id),
      submitCallback: async (id, callbackUrl) =>
        accounts.completeLogin(id, callbackUrl),
      cancelFlow: async (id) => {
        try {
          accounts.cancelFlow(id);
        } catch {}
      },
    });
    return { ...outcome, mode: "offline" };
  } finally {
    try {
      await accounts?.close();
    } finally {
      store.unlock();
    }
  }
}

export async function runCliLogin(
  args = [],
  {
    env = process.env,
    input = process.stdin,
    output = process.stderr,
    signal,
    fetchImpl = fetch,
    pollIntervalMs,
    storeOptions,
    accountsOptions,
  } = {},
) {
  const options = parseLoginArgs(args);
  const explicitUrl =
    options.url ||
    (env.GEMINI_GATEWAY_URL || "").trim() ||
    (isRemotePublicOrigin(env.GATEWAY_PUBLIC_ORIGIN)
      ? env.GATEWAY_PUBLIC_ORIGIN.trim()
      : "");

  if (explicitUrl) {
    const origin = parseGatewayOrigin(explicitUrl);
    return runLiveLogin({
      origin,
      acceptTerms: options.acceptTerms,
      env,
      input,
      output,
      signal,
      fetchImpl,
      pollIntervalMs: pollIntervalMs ?? 1000,
    });
  }

  // When no explicit remote URL was requested, try acquiring the local StateStore lock FIRST
  // (with createIfMissing: false so we never touch state.json before holding the lock).
  // If we get the lock, the gateway is definitely stopped — run offline directly.
  try {
    return await runOfflineLogin({
      acceptTerms: options.acceptTerms,
      env,
      input,
      output,
      signal,
      pollIntervalMs: pollIntervalMs ?? 250,
      storeOptions,
      accountsOptions,
    });
  } catch (offlineErr) {
    if (offlineErr?.code !== "STATE_IN_USE" && offlineErr?.code !== "STATE_LOCKED") {
      throw offlineErr;
    }
    // StateStore is locked by a running gateway -> resolve persisted host/port + env overrides and switch to live mode.
    const origin = resolvePersistedOrigin(env, storeOptions);
    try {
      return await runLiveLogin({
        origin,
        acceptTerms: options.acceptTerms,
        env,
        input,
        output,
        signal,
        fetchImpl,
        pollIntervalMs: pollIntervalMs ?? 1000,
      });
    } catch (liveErr) {
      if (liveErr?.isInitialProbeFailure) {
        output.write(
          `Gateway state is locked by a running server, but ${origin} was unreachable. Pass --url <origin> or check PORT / GATEWAY_PUBLIC_ORIGIN.\n`,
        );
        throw fault("GATEWAY_UNREACHABLE_WHILE_LOCKED", 503);
      }
      throw liveErr;
    }
  }
}
