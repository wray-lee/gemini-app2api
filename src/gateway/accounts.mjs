import { acceptGoogleMainTerms, termsFailureCode, safeTerms, safeTermsEvidence } from "./terms.mjs";
import { fetchGoogleUsageInfo } from "./quota-transport.mjs";
import { decodeUsageInfo, safeQuota, quotaFailureCode, mergeQuotaObservation } from "./quota.mjs";
import {
  fetchGoogleHistory, updateGoogleHistory, fetchGoogleMemory, updateGoogleMemory, fetchGoogleSubscription,
} from "./subscription-transport.mjs";
import { decodeSubscription, safeSubscription, subscriptionFailureCode } from "./subscription.mjs";
import crypto from "node:crypto";
import {
  startLoopbackLogin,
  refreshNativeCredential,
} from "../../native-wire/oauth-loopback.mjs";
import { fault } from "./state.mjs";
import { ensureConnectAttemptTimeout, NATIVE_CLIENT_TYPE, NATIVE_DESKTOP_CLIENT_TYPE } from "./native-transport.mjs";
import { identifyGoogleAccount, validateIdentity } from "./oauth-identity.mjs";
import {
  FLEXIBLE_API_SCOPE,
  boundedUpstreamHttpStatus,
  classifyOAuthTokenError,
  deriveStoredGrantedScopes,
  resolveRefreshScopes,
} from "./oauth-login-policy.mjs";
import { providerStateKey } from "../openai-contract.mjs";
import { safeAccountError } from "./native-evidence.mjs";
import {
  ACCOUNT_MODELS,
  modelStates,
  rejectedState,
  verifiedState,
} from "./provider-state.mjs";
ensureConnectAttemptTimeout();
export class Accounts {
  #termsEntries = new Map();
  #quotaEntries = new Map();
  #subscriptionEntries = new Map();
  #historyChecks = new WeakMap();
  #memoryChecks = new WeakMap();
  #clientInstanceIds = new Map();
  constructor(
    store,
    {
      login = startLoopbackLogin,
      refresh = refreshNativeCredential,
      identify = identifyGoogleAccount,
      callbackPort = 18765,
      callbackHost = "127.0.0.1",
      onChange = () => {},
      quotaFetch = fetchGoogleUsageInfo,
      subscriptionFetch = fetchGoogleSubscription,
      historyFetch = fetchGoogleHistory,
      historyUpdate = updateGoogleHistory,
      memoryFetch = fetchGoogleMemory,
      memoryUpdate = updateGoogleMemory,
      termsAccept = acceptGoogleMainTerms,
      termsTimeoutMs = 35000,
      refreshRetryDelayMs = 150,
      now = () => Date.now(),
    } = {},
  ) {
    this.store = store;
    ensureConnectAttemptTimeout();
    this.login = login;
    this.refresh = refresh;
    this.identify = identify;
    this.callbackPort = callbackPort;
    this.callbackHost = callbackHost;
    this.onChange = onChange;
    this.quotaFetch = quotaFetch;
    this.subscriptionFetch = subscriptionFetch;
    this.historyFetch = historyFetch;
    this.historyUpdate = historyUpdate;
    this.memoryFetch = memoryFetch;
    this.memoryUpdate = memoryUpdate;
    this.subscriptionPending = new Map();
    this.subscriptionAttempts = new Map();
    this.subscriptionControllers = new Map();
    this.subscriptionClosed = false;
    this.termsAccept = termsAccept;
    if (!Number.isSafeInteger(termsTimeoutMs) || termsTimeoutMs < 1 || termsTimeoutMs > 35000) throw new TypeError('Invalid terms timeout');
    this.termsTimeoutMs = termsTimeoutMs;
    if (!Number.isSafeInteger(refreshRetryDelayMs) || refreshRetryDelayMs < 0 || refreshRetryDelayMs > 5000) throw new TypeError('Invalid refresh retry delay');
    this.refreshRetryDelayMs = refreshRetryDelayMs;
    this.termsPending = new Map();
    this.termsControllers = new Map();
    this.termsClosed = false;
    this.now = now;
    this.quotaPending = new Map();
    this.quotaAttempts = new Map();
    this.quotaControllers = new Map();
    this.quotaClosed = false;
    this.access = new Map();
    this.pending = new Map();
    this.flows = new Map();
    this.loginStarting = false;
    this.closed = false;
    this.shutdownController = new AbortController();
    this.backgroundTasks = new Set();
  }
  #trackBackground(promise) {
    const settled = Promise.resolve(promise).then(() => {}, () => {}).finally(() => {
      this.backgroundTasks.delete(settled);
    });
    this.backgroundTasks.add(settled);
    return promise;
  }
  #raceShutdown(promise, cancelError = () => fault("REQUEST_CANCELLED", 499), extraSignal = null) {
    if (this.closed || this.shutdownController.signal.aborted || extraSignal?.aborted) {
      Promise.resolve(promise).catch(() => {});
      return Promise.reject(cancelError());
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(cancelError());
      };
      const cleanup = () => {
        this.shutdownController.signal.removeEventListener("abort", onAbort);
        extraSignal?.removeEventListener("abort", onAbort);
      };
      this.shutdownController.signal.addEventListener("abort", onAbort, { once: true });
      extraSignal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => { cleanup(); resolve(value); },
        (error) => { cleanup(); reject(error); },
      );
    });
  }
  #awaitSingleFlight(entry, signal, cancelCode) {
    if (signal?.aborted) return Promise.reject(fault(cancelCode, 499));
    entry.waiters++;
    if (!signal) {
      return entry.task.finally(() => { entry.waiters--; });
    }
    return new Promise((resolve, reject) => {
      let detached = false;
      const onCallerAbort = () => {
        if (detached) return;
        detached = true;
        entry.waiters--;
        if (entry.waiters <= 0) {
          entry.controller.abort();
          entry.task.then(resolve, reject);
        } else {
          reject(fault(cancelCode, 499));
        }
      };
      signal.addEventListener("abort", onCallerAbort, { once: true });
      entry.task.then(
        (value) => {
          if (detached) return;
          detached = true;
          signal.removeEventListener("abort", onCallerAbort);
          entry.waiters--;
          resolve(value);
        },
        (error) => {
          if (detached) return;
          detached = true;
          signal.removeEventListener("abort", onCallerAbort);
          entry.waiters--;
          reject(error);
        },
      );
    });
  }
  static #validClientId(value) {
    return (
      typeof value === "string" &&
      /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(value) &&
      value.length <= 255
    );
  }
  static #checkedClientType(value) {
    if (value !== NATIVE_CLIENT_TYPE && value !== NATIVE_DESKTOP_CLIENT_TYPE) throw fault("INVALID_OAUTH_CLIENT");
    return value;
  }
  #checkedOAuthClient(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw fault("INVALID_OAUTH_CLIENT");
    const keys = Object.keys(value);
    if (keys.some((k) => !["clientId", "clientSecret"].includes(k))) throw fault("INVALID_OAUTH_CLIENT");
    const { clientId, clientSecret } = value;
    if (!Accounts.#validClientId(clientId)) throw fault("INVALID_OAUTH_CLIENT");
    if (typeof clientSecret !== "string" || !clientSecret.length || clientSecret.length > 255) {
      throw fault("INVALID_OAUTH_CLIENT");
    }
    return { clientId, clientSecret };
  }
  /** RequestMetadata.ClientType matching the account's OAuth client family. */
  clientTypeFor(id) {
    if (typeof id !== 'string' || !id) return NATIVE_CLIENT_TYPE;
    let account = null;
    try { account = this.record(id); } catch { return NATIVE_CLIENT_TYPE; }
    if (account?.clientType === NATIVE_DESKTOP_CLIENT_TYPE) return NATIVE_DESKTOP_CLIENT_TYPE;
    // Accounts bound to a custom client before this field existed have no recorded
    // type; a custom client is a non-mobile family, so treat it as desktop rather
    // than silently presenting it as the mobile client and failing on metadata.
    if (account?.clientType === undefined && account?.oauthClient?.clientId) return NATIVE_DESKTOP_CLIENT_TYPE;
    return NATIVE_CLIENT_TYPE;
  }
  config(account = null) {
    const p = this.store.data.profile;
    if (!p) throw fault("OAUTH_PROFILE_REQUIRED", 409);
    // Google may restrict an account to a specific OAuth client (for example the
    // official Gemini desktop client) and reject other clients at the token
    // exchange with 403 access_denied / "Account Restricted". An account may
    // therefore carry its own client credentials; otherwise use the profile.
    const override = account?.oauthClient;
    const clientId = override?.clientId ?? p.clientId;
    const clientSecret = override?.clientSecret ?? p.clientSecret;
    return {
      clientId,
      clientSecret,
      scopes: [FLEXIBLE_API_SCOPE],
      refreshScopes: p.scopes,
      nativeLoopback: true,
      redirectHost: "localhost",
      listenHost: this.callbackHost,
      port: this.callbackPort,
      forceConsent: true,
    };
  }
  list() {
    return this.store.data.accounts.map((a) => ({
      id: a.id,
      label: a.label,
      enabled: a.enabled,
      status: !a.enabled
        ? "disabled"
        : (a.status ?? (a.refreshToken ? "ready" : "login_required")),
      authenticationStatus:
        a.status === "auth_error"
          ? "auth_error"
          : a.refreshToken
            ? "signed_in"
            : "login_required",
      modelStates: modelStates(a),
      createdAt: a.createdAt,
      quota: safeQuota(a.quota),
      subscription: safeSubscription(a.subscription),
      terms: safeTerms(a.terms),
      // Bind state only: never return the per-account client secret to the console.
      ...(a.oauthClient?.clientId ? { oauthClientBound: true } : {}),
      ...(a.lastError ? { lastError: safeAccountError(a.lastError) } : {}),
    }));
  }
  record(id) {
    const r = this.store.data.accounts.find((a) => a.id === id);
    if (!r) throw fault("ACCOUNT_NOT_FOUND", 404);
    return r;
  }
  recordUpstreamError(id, value) {
    if (this.closed) return;
    const error = safeAccountError(value);
    if (!error) return;
    const account = this.record(id),
      previous = {
        lastError: account.lastError,
        providerStates: account.providerStates,
      };
    account.lastError = error;
    // Persist under the shared wire-identity key so aliases/variants of a mode hold one record.
    const stateKey = providerStateKey(error.model);
    // modelState() still reads a legacy `gemini-hydrogen` snapshot as the canonical Helium record;
    // a downgrade must tombstone the canonical key whenever either record claims verification,
    // otherwise the legacy verification revives once lastError is overwritten.
    const verifiedUnderSharedIdentity =
      account.providerStates?.[stateKey]?.state === "verified" ||
      (stateKey === "gemini-helium" && account.providerStates?.["gemini-hydrogen"]?.state === "verified");
    const rejection = rejectedState(error);
    if (rejection && error.model)
      account.providerStates = {
        ...account.providerStates,
        [stateKey]: rejection,
      };
    else if (error.code === "MODEL_DOWNGRADE_REJECTED" && error.model && verifiedUnderSharedIdentity)
      account.providerStates = {
        ...account.providerStates,
        [stateKey]: { state: "unverified" },
      };
    try {
      this.store.save();
    } catch (failure) {
      account.lastError = previous.lastError;
      account.providerStates = previous.providerStates;
      throw failure;
    }
  }
  recordProviderSuccess(id, model, result) {
    if (this.closed) return false;
    const state = verifiedState(model, result);
    if (!state) return false;
    const account = this.record(id), previous = { providerStates: account.providerStates, quota: account.quota };
    account.providerStates = { ...account.providerStates, [providerStateKey(model)]: state };
    const observation = result?.quotaObservation;
    if (observation && observation.source === "official" && observation.status === "ok") {
      const clean = safeQuota({ ...observation, observedModel: model });
      if (clean.budgets.length || clean.refills.length || clean.usageRows.length) account.quota = mergeQuotaObservation(account.quota, clean);
    }
    try { this.store.save(); }
    catch (error) { account.providerStates = previous.providerStates; account.quota = previous.quota; throw error; }
    return true;
  }
  async beginLogin(label, { acceptTerms = false, accountId = undefined, oauthClient = undefined, clientType = undefined } = {}) {
    if (typeof acceptTerms !== 'boolean') throw fault('INVALID_TOS_CONSENT');
    if (this.closed) throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    if (
      label !== undefined &&
      (typeof label !== "string" || !label.trim() || label.length > 80)
    )
      throw fault("INVALID_ACCOUNT_LABEL");
    let targetAccountId = null;
    if (accountId !== undefined) {
      if (typeof accountId !== "string" || !accountId.trim() || accountId.length > 128) {
        throw fault("INVALID_ACCOUNT_ID");
      }
      this.record(accountId);
      targetAccountId = accountId;
    }
    if (
      this.loginStarting ||
      [...this.flows.values()].some((v) => v.status === "pending")
    )
      throw fault("LOGIN_ALREADY_PENDING", 409);
    const clientOverride = oauthClient === undefined ? null : this.#checkedOAuthClient(oauthClient);
    const config = this.config(clientOverride ? { oauthClient: clientOverride } : null);
    this.loginStarting = true;
    let login;
    try {
      login = await this.login(config);
    } catch {
      throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    } finally {
      this.loginStarting = false;
    }
    if (this.closed) {
      try { login?.close?.(); } catch {}
      throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    }
    const id = crypto.randomUUID(),
      expiresAt = Date.now() + 10 * 60000,
      controller = {
        status: "pending",
        phase: "oauth",
        acceptTerms,
        targetAccountId,
        termsStatus: "unknown",
        expiresAt,
        close: login.close,
        completeCallbackUrl: typeof login.completeCallbackUrl === "function" ? login.completeCallbackUrl : null,
        callbackSubmitted: false,
        oauthClient: clientOverride,
        clientType: clientOverride
          ? (clientType === undefined ? NATIVE_DESKTOP_CLIENT_TYPE : Accounts.#checkedClientType(clientType))
          : undefined,
        termsController: new AbortController(),
      };
    for (const [key, v] of this.flows)
      if (v.status !== "pending") this.flows.delete(key);
    this.flows.set(id, controller);
    const flowTask = this.#raceShutdown(
      login.done,
      () => fault("OAUTH_LOGIN_FAILED", 502),
      controller.termsController.signal,
    )
      .then(async (tokens) => {
        if (this.closed || controller.status !== "pending") return;
        if (!tokens?.refreshToken) throw fault("REFRESH_TOKEN_REQUIRED", 502);
        const identity = this.checkedIdentity(
          await this.#raceShutdown(
            this.identify(tokens, { signal: this.shutdownController.signal }),
            () => fault("OAUTH_LOGIN_FAILED", 502),
          ),
        );
        if (this.closed || controller.status !== "pending") return;
        const bySubject = this.store.data.accounts.find(
          (a) => a.googleSubject === identity.subject,
        );
        let existing = null;
        if (targetAccountId !== null) {
          const target = this.store.data.accounts.find((a) => a.id === targetAccountId);
          if (!target) throw fault("ACCOUNT_NOT_FOUND", 404);
          if (
            (target.googleSubject && target.googleSubject !== identity.subject) ||
            (bySubject && bySubject.id !== target.id)
          ) {
            throw fault("OAUTH_ACCOUNT_MISMATCH", 409);
          }
          existing = target;
        } else {
          existing = bySubject ?? null;
          if (!existing && this.store.data.accounts.length >= 64) {
            throw fault("ACCOUNT_LIMIT", 409);
          }
        }
        const account = existing ?? {
          id: "acc_" + crypto.randomBytes(10).toString("hex"),
          createdAt: Date.now(),
        };
        const previous = { ...account };
        const clientBinding = controller.oauthClient
          ? { oauthClient: controller.oauthClient, clientType: controller.clientType ?? NATIVE_DESKTOP_CLIENT_TYPE }
          : {};
        const customGranted = controller.oauthClient && typeof tokens.scope === "string"
          ? tokens.scope.split(" ").map((v) => v.trim()).filter((v) => /^(?:openid|email|profile|https:\/\/www\.googleapis\.com\/auth\/[\x21-\x7e]+)$/.test(v)).slice(0, 64)
          : null;
        const grantedScopes = controller.oauthClient
          ? (customGranted && customGranted.length && !(customGranted.length === 1 && customGranted[0] === FLEXIBLE_API_SCOPE)
              ? customGranted
              : undefined)
          : deriveStoredGrantedScopes(tokens.scope, config.refreshScopes);
        if (existing) {
          Object.assign(account, {
            label: typeof existing.label === "string" && existing.label.trim() ? existing.label : identity.email,
            googleSubject: identity.subject,
            status: "ready",
            refreshToken: tokens.refreshToken,
            ...clientBinding,
          });
        } else {
          Object.assign(account, {
            label: identity.email,
            googleSubject: identity.subject,
            enabled: true,
            status: "ready",
            refreshToken: tokens.refreshToken,
            ...clientBinding,
          });
        }
        if (grantedScopes === undefined) delete account.grantedScopes;
        else account.grantedScopes = grantedScopes;
        if (!existing) this.store.data.accounts.push(account);
        try {
          this.store.save();
        } catch {
          if (existing) {
            for (const key of Object.keys(account)) delete account[key];
            Object.assign(account, previous);
          } else
            this.store.data.accounts = this.store.data.accounts.filter(
              (a) => a !== account,
            );
          throw fault("STATE_SAVE_FAILED", 500);
        }
        // A newer login owns future refreshes. Existing callers may finish with
        // their old Promise, but its result must not overwrite this login.
        this.pending.delete(account.id);
        this.access.set(account.id, {
          token: tokens.accessToken,
          expiresAt:
            Date.now() +
            Math.max(60, Number(tokens.expiresInSeconds) || 3600) * 1000,
        });
        controller.accountId = account.id;
        if (acceptTerms) {
          controller.phase = "terms";
          try {
            await this.acceptTerms(account.id, {
              confirmed: true, accessToken: tokens.accessToken, signal: controller.termsController.signal,
              beforeAccept: () => {
                if (this.closed || controller.status !== "pending" || controller.expiresAt <= Date.now()) throw fault("TOS_CANCELLED", 499);
              },
            });
          } catch (error) {
            controller.termsEvidence = safeTermsEvidence(error.termsEvidence);
            controller.termsStatus = safeTerms(account.terms).status;
            throw error;
          }
        }
        if (this.closed || controller.status !== "pending") return;
        controller.termsStatus = safeTerms(account.terms).status;
        controller.status = "completed";
        this.onChange("account.login", account.id);
      })
      .catch((error) => {
        if (controller.status !== "pending") return;
        controller.status = "failed";
        const oauthError = classifyOAuthTokenError(error);
        if (oauthError) {
          controller.errorCode = oauthError.code;
          controller.upstreamHttpStatus = oauthError.upstreamHttpStatus;
          return;
        }
        controller.upstreamHttpStatus = boundedUpstreamHttpStatus(error?.upstreamHttpStatus);
        controller.errorCode = typeof error?.code === "string" && error.code.startsWith("TOS_") ? termsFailureCode(error) : [
          "REFRESH_TOKEN_REQUIRED",
          "GOOGLE_VERIFIED_EMAIL_REQUIRED",
          "GOOGLE_IDENTITY_UNAVAILABLE",
          "OAUTH_ACCOUNT_MISMATCH",
          "ACCOUNT_LIMIT",
          "ACCOUNT_NOT_FOUND",
          "ACCOUNT_BUSY",
          "STATE_SAVE_FAILED",
        ].includes(error?.code)
          ? error.code
          : "OAUTH_LOGIN_FAILED";
      });
    this.#trackBackground(flowTask);
    return { flowId: id, authorizationUrl: login.authorizationUrl, expiresAt, acceptTerms };
  }
  async acceptTerms(id, { confirmed = false, signal, accessToken, beforeAccept = () => {} } = {}) {
    if (confirmed !== true) throw fault('CONFIRMATION_REQUIRED');
    if (this.closed || this.termsClosed || signal?.aborted) throw fault('TOS_CANCELLED', 499);
    const account = this.record(id), subject = account.googleSubject;
    const existingEntry = this.#termsEntries.get(id);
    if (existingEntry) return this.#awaitSingleFlight(existingEntry, signal, 'TOS_CANCELLED');
    if (this.termsPending.has(id)) return this.termsPending.get(id);
    if (!account.refreshToken || account.status === 'auth_error') throw fault('ACCOUNT_LOGIN_REQUIRED', 401);
    const controller = new AbortController(); let timedOut = false, rejectAbort, attempted = false;
    const stopped = new Promise((_, reject) => { rejectAbort = reject; });
    const abortError = () => fault(timedOut ? 'TOS_TIMEOUT' : 'TOS_CANCELLED', timedOut ? 504 : 499);
    const onAbort = () => rejectAbort(abortError());
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.termsTimeoutMs); timer.unref();
    this.termsControllers.set(id, controller);
    const live = () => {
      if (controller.signal.aborted || this.termsClosed || this.closed || !this.store.data.accounts.includes(account) || account.googleSubject !== subject) throw abortError();
    };
    const authorize = () => { live(); beforeAccept(); };
    const bounded = promise => Promise.race([promise, stopped]);
    const task = (async () => {
      try {
        authorize();
        const token = await bounded(accessToken === undefined ? this.getValidAccessToken(id, { accountTest: true }) : Promise.resolve(accessToken));
        authorize(); attempted = true;
        const accepted = await bounded(this.termsAccept(token, { signal: controller.signal, now: this.now, beforeAccept: authorize, clientType: this.clientTypeFor(id) }));
        live();
        const clean = safeTerms(accepted);
        if (clean.status !== 'accepted' || !clean.acceptedAt || (clean.version === null && clean.legacyVersion === null)) throw fault('TOS_INVALID_RESPONSE', 502);
        const previous = account.terms;
        account.terms = { ...clean, ...(typeof accepted.versionResponseSha256 === 'string' && /^[a-f0-9]{64}$/.test(accepted.versionResponseSha256) ? { versionResponseSha256: accepted.versionResponseSha256 } : {}) };
        try { this.store.save(); } catch { account.terms = previous; throw fault('STATE_SAVE_FAILED', 500); }
        return safeTerms(account.terms);
      } catch (error) {
        const local = ['STATE_SAVE_FAILED', 'ACCOUNT_LOGIN_REQUIRED', 'NATIVE_PERMISSION_OR_AUTH', 'OAUTH_PROFILE_REQUIRED', 'OAUTH_REFRESH_FAILED'];
        const code = controller.signal.aborted ? (timedOut ? 'TOS_TIMEOUT' : 'TOS_CANCELLED') : local.includes(error?.code) ? error.code : termsFailureCode(error);
        const evidence = safeTermsEvidence(error.termsEvidence);
        if (attempted && code !== 'STATE_SAVE_FAILED' && !this.termsClosed && !this.closed && (!controller.signal.aborted || timedOut) && this.store.data.accounts.includes(account) && account.googleSubject === subject) {
          const previous = account.terms;
          account.terms = { ...safeTerms(previous), status: 'error', errorCode: code, evidence };
          try { this.store.save(); } catch { account.terms = previous; throw fault('STATE_SAVE_FAILED', 500); }
        }
        const failure = fault(code, code === 'STATE_SAVE_FAILED' ? 500 : code === 'TOS_CANCELLED' ? 499 : code === 'TOS_TIMEOUT' ? 504 : [401, 403, 409, 429, 499, 504].includes(error?.status) ? error.status : 502);
        failure.termsEvidence = evidence; throw failure;
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        this.termsPending.delete(id);
        this.termsControllers.delete(id);
        this.#termsEntries.delete(id);
      }
    })();
    const entry = { controller, waiters: 0, task };
    this.#termsEntries.set(id, entry);
    this.termsPending.set(id, task);
    this.#trackBackground(task);
    return this.#awaitSingleFlight(entry, signal, 'TOS_CANCELLED');
  }
  checkedIdentity(identity) {
    return validateIdentity({
      email: identity?.email,
      sub: identity?.subject,
      email_verified: true,
    });
  }
  async updateIdentity(id, { signal } = {}) {
    if (this.closed || signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
    const task = (async () => {
      const account = this.record(id);
      const accessToken = await this.#raceShutdown(
        this.getValidAccessToken(id),
        () => fault("REQUEST_CANCELLED", 499),
        signal,
      );
      if (this.closed || this.shutdownController.signal.aborted || signal?.aborted) {
        throw fault("REQUEST_CANCELLED", 499);
      }
      const identitySignal = signal
        ? AbortSignal.any([signal, this.shutdownController.signal])
        : this.shutdownController.signal;
      const rawIdentity = await this.#raceShutdown(
        this.identify({ accessToken }, { signal: identitySignal }),
        () => fault("REQUEST_CANCELLED", 499),
        signal,
      );
      if (this.closed || signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
      const identity = this.checkedIdentity(rawIdentity);
      if (this.record(id) !== account) throw fault("ACCOUNT_NOT_FOUND", 404);
      if (
        this.store.data.accounts.some(
          (a) => a.id !== id && a.googleSubject === identity.subject,
        )
      )
        throw fault("DUPLICATE_GOOGLE_ACCOUNT", 409);
      const previous = {
        label: account.label,
        googleSubject: account.googleSubject,
      };
      account.label = identity.email;
      account.googleSubject = identity.subject;
      try {
        this.store.save();
      } catch (error) {
        Object.assign(account, previous);
        throw error;
      }
      this.onChange("account.identity", id);
      return { updated: true };
    })();
    return this.#trackBackground(task);
  }
  flow(id) {
    const f = this.flows.get(id);
    if (!f) throw fault("LOGIN_NOT_FOUND", 404);
    return {
      flowId: id,
      status: f.status,
      phase: f.phase || "oauth",
      expiresAt: f.expiresAt,
      errorCode: f.errorCode ?? null,
      ...(boundedUpstreamHttpStatus(f.upstreamHttpStatus) !== null
        ? { upstreamHttpStatus: boundedUpstreamHttpStatus(f.upstreamHttpStatus) }
        : {}),
      acceptTerms: f.acceptTerms === true,
      termsStatus: f.termsStatus || 'unknown',
      termsEvidence: safeTermsEvidence(f.termsEvidence),
    };
  }
  async completeLogin(id, callbackUrl) {
    if (this.closed) throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    const f = this.flows.get(id);
    if (!f) throw fault("LOGIN_NOT_FOUND", 404);
    if (f.status !== "pending" || f.phase !== "oauth") throw fault("OAUTH_FLOW_NOT_PENDING", 409);
    if (f.expiresAt <= Date.now()) {
      f.status = "failed";
      f.errorCode = "OAUTH_EXPIRED";
      f.termsController?.abort();
      try { f.close(); } catch {}
      throw fault("OAUTH_FLOW_EXPIRED", 409);
    }
    if (typeof f.completeCallbackUrl !== "function") throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
    if (typeof callbackUrl !== "string" || !callbackUrl.trim() || callbackUrl.length > 4096) {
      throw fault("INVALID_CALLBACK_URL", 400);
    }
    if (f.callbackSubmitted) throw fault("LOGIN_ALREADY_USED", 409);
    f.callbackSubmitted = true;
    try {
      await this.#raceShutdown(
        f.completeCallbackUrl(callbackUrl),
        () => fault(this.closed ? "OAUTH_LISTENER_UNAVAILABLE" : "OAUTH_FLOW_NOT_PENDING", this.closed ? 503 : 409),
        f.termsController?.signal,
      );
      return { ok: true, status: f.status, phase: f.phase || "oauth" };
    } catch (error) {
      const code = error?.code;
      if (code === "INVALID_CALLBACK_URL" || code === "INVALID_LOGIN_STATE") {
        f.callbackSubmitted = false;
        throw fault(code, 400);
      }
      if (code === "LOGIN_ALREADY_USED") throw fault("LOGIN_ALREADY_USED", 409);
      if (code === "OAUTH_FLOW_NOT_PENDING" || code === "OAUTH_FLOW_EXPIRED") throw fault(code, 409);
      if (code === "OAUTH_LISTENER_UNAVAILABLE") throw fault(code, 503);
      if (this.closed) throw fault("OAUTH_LISTENER_UNAVAILABLE", 503);
      if (f.status === "cancelled") throw fault("OAUTH_FLOW_NOT_PENDING", 409);
      if (f.expiresAt <= Date.now()) throw fault("OAUTH_FLOW_EXPIRED", 409);
      const oauthError = classifyOAuthTokenError(error);
      if (oauthError) {
        const failure = fault(oauthError.code, oauthError.status);
        if (oauthError.upstreamHttpStatus !== null) failure.upstreamHttpStatus = oauthError.upstreamHttpStatus;
        throw failure;
      }
      throw fault("OAUTH_LOGIN_FAILED", 502);
    }
  }
  cancelFlow(id) {
    const f = this.flows.get(id);
    if (!f) throw fault("LOGIN_NOT_FOUND", 404);
    if (f.status === "pending") {
      f.status = "cancelled";
      f.termsController?.abort();
      f.close();
    }
  }
  update(id, input) {
    const a = this.record(id);
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some((k) => !["label", "enabled"].includes(k))
    )
      throw fault("INVALID_ACCOUNT_UPDATE");
    if (input.enabled !== undefined && typeof input.enabled !== "boolean")
      throw fault("INVALID_ACCOUNT_UPDATE");
    if (
      input.label !== undefined &&
      (typeof input.label !== "string" ||
        !input.label.trim() ||
        input.label.length > 80)
    )
      throw fault("INVALID_ACCOUNT_LABEL");
    if (input.enabled !== undefined) a.enabled = input.enabled;
    if (input.label !== undefined) a.label = input.label.trim();
    this.store.save();
  }
  getClientInstanceId(id) {
    if (typeof id !== "string" || !id) return null;
    let instanceId = this.#clientInstanceIds.get(id);
    if (!instanceId) {
      instanceId = crypto.randomUUID();
      this.#clientInstanceIds.set(id, instanceId);
    }
    return instanceId;
  }
  remove(id) {
    this.record(id);
    for (const [flowId, flow] of this.flows) if (flow.status === "pending" && flow.accountId === id) this.cancelFlow(flowId);
    this.termsControllers.get(id)?.abort();
    this.quotaControllers.get(id)?.abort();
    this.subscriptionControllers.get(id)?.abort();
    this.pending.delete(id);
    this.store.data.accounts = this.store.data.accounts.filter(
      (a) => a.id !== id,
    );
    this.access.delete(id);
    this.#clientInstanceIds.delete(id);
    this.store.save();
  }
  async refreshQuota(id, { signal } = {}) {
    if (this.closed || this.quotaClosed || signal?.aborted) throw fault('QUOTA_CANCELLED', 499);
    const existingEntry = this.#quotaEntries.get(id);
    if (existingEntry) return this.#awaitSingleFlight(existingEntry, signal, 'QUOTA_CANCELLED');
    const existing = this.quotaPending.get(id);
    if (existing) return existing;
    const account = this.record(id), now = this.now(), last = this.quotaAttempts.get(id);
    if (last !== undefined && now - last < 30000) throw fault('QUOTA_REFRESH_THROTTLED', 429);
    this.quotaAttempts.set(id, now);
    const attemptedAt = new Date(now).toISOString();
    const controller = new AbortController(); let timedOut = false, rejectAbort;
    const cancelled = new Promise((_, reject) => { rejectAbort = reject; });
    const abortError = () => fault(timedOut ? 'QUOTA_TIMEOUT' : 'QUOTA_CANCELLED', timedOut ? 504 : 499);
    const onAbort = () => rejectAbort(abortError());
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000); timer.unref();
    this.quotaControllers.set(id, controller);
    const bounded = promise => Promise.race([promise, cancelled]);
    const task = (async () => {
      try {
        const token = await bounded(this.getValidAccessToken(id));
        if (controller.signal.aborted || this.quotaClosed || this.closed || !this.store.data.accounts.includes(account)) throw abortError();
        const response = await bounded(this.quotaFetch(token, { signal: controller.signal }));
        if (controller.signal.aborted || this.quotaClosed || this.closed || !this.store.data.accounts.includes(account)) throw abortError();
        const decoded = decodeUsageInfo(response.payload), observedAt = typeof response.observedAt === 'string' ? response.observedAt : new Date(this.now()).toISOString();
        const observedMs = Date.parse(observedAt);
        if (!Number.isFinite(observedMs) || new Date(observedMs).toISOString() !== observedAt) throw fault('QUOTA_INVALID_RESPONSE', 502);
        const rows = decoded.usageRows, prior = safeQuota(account.quota), priorUsageMs = Date.parse(prior.usageUpdatedAt || '');
        const keptNewer = rows.length > 0 && Number.isFinite(priorUsageMs) && observedMs < priorUsageMs;
        const applyRows = rows.length > 0 && !keptNewer;
        const aggregateAt = applyRows && Date.parse(prior.updatedAt || '') > observedMs ? prior.updatedAt : applyRows ? observedAt : prior.updatedAt;
        const next = safeQuota({ ...prior, source: applyRows ? 'official' : prior.source, status: keptNewer ? prior.status : rows.length ? 'ok' : 'missing',
          updatedAt: aggregateAt, usageUpdatedAt: applyRows ? observedAt : prior.usageUpdatedAt,
          lastAttemptAt: attemptedAt, errorCode: keptNewer ? prior.errorCode : null, usageRows: applyRows ? rows : prior.usageRows, provider: 'google-robin' });
        account.quota = next;
        try { this.store.save(); } catch (error) { account.quota = prior; throw error; }
        return { ...safeQuota(next), ...(keptNewer ? { refreshSkippedReason: 'QUOTA_SNAPSHOT_NEWER' } : {}) };
      } catch (error) {
        const code = controller.signal.aborted ? (timedOut ? 'QUOTA_TIMEOUT' : 'QUOTA_CANCELLED') : quotaFailureCode(error);
        if (!this.quotaClosed && !this.closed && code !== 'QUOTA_CANCELLED' && this.store.data.accounts.includes(account)) {
          const prior = safeQuota(account.quota);
          account.quota = safeQuota({ ...prior, status: 'error', lastAttemptAt: attemptedAt, errorCode: code });
          try { this.store.save(); } catch { account.quota = prior; }
        }
        throw fault(code, code === 'QUOTA_CANCELLED' ? 499 : code === 'QUOTA_TIMEOUT' || error?.status === 504 ? 504 : error?.status === 429 ? 429 : 502);
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        this.quotaPending.delete(id);
        this.quotaControllers.delete(id);
        this.#quotaEntries.delete(id);
      }
    })();
    const entry = { controller, waiters: 0, task };
    this.#quotaEntries.set(id, entry);
    this.quotaPending.set(id, task);
    this.#trackBackground(task);
    return this.#awaitSingleFlight(entry, signal, 'QUOTA_CANCELLED');
  }
  // Read-only diagnostic check for bard_activity_enabled (no chat contents, no writes).
  async checkHistory(id, { signal } = {}) {
    const account = this.record(id);
    if (!account.enabled) throw fault('ACCOUNT_DISABLED', 409);
    if (!account.refreshToken || account.status === 'auth_error') throw fault('ACCOUNT_LOGIN_REQUIRED', 401);
    const deadline = AbortSignal.timeout(15000);
    const stop = AbortSignal.any([this.shutdownController.signal, deadline, ...(signal ? [signal] : [])]);
    const cancelled = () => deadline.aborted ? fault('HISTORY_CHECK_TIMEOUT', 504) : fault('HISTORY_CHECK_CANCELLED', 499);
    const valid = () => !stop.aborted && account.enabled && this.store.data.accounts.includes(account);
    if (!valid()) throw cancelled();
    const previous = this.#historyChecks.get(account);
    if (previous?.busy) throw fault('PREFERENCE_BUSY', 409);
    const now = this.now();
    if (now - (previous?.last ?? -Infinity) < 30000) throw fault('HISTORY_CHECK_THROTTLED', 429);
    const check = { busy: true, last: now };
    this.#historyChecks.set(account, check);
    const bounded = task => this.#raceShutdown(this.#trackBackground(task), cancelled, stop);
    try {
      const token = await this.#raceShutdown(this.getValidAccessToken(id), cancelled, stop);
      if (!valid()) throw cancelled();
      const enabled = await bounded(this.historyFetch(token, { signal: stop, clientType: this.clientTypeFor(id) }));
      if (!valid()) throw cancelled();
      return { enabled: typeof enabled === 'boolean' ? enabled : null, checkedAt: new Date(this.now()).toISOString() };
    } catch (error) {
      if (!valid()) throw cancelled();
      if (error?.status === 504) throw fault('HISTORY_CHECK_TIMEOUT', 504);
      throw fault('HISTORY_CHECK_FAILED', error?.status === 429 ? 429 : 502);
    } finally {
      check.busy = false;
    }
  }
  // Read-only check for enable_personal_context_gemini (field 78, Gemini App Memory switch).
  async checkMemory(id, { signal } = {}) {
    const account = this.record(id);
    if (!account.enabled) throw fault('ACCOUNT_DISABLED', 409);
    if (!account.refreshToken || account.status === 'auth_error') throw fault('ACCOUNT_LOGIN_REQUIRED', 401);
    const deadline = AbortSignal.timeout(15000);
    const stop = AbortSignal.any([this.shutdownController.signal, deadline, ...(signal ? [signal] : [])]);
    const cancelled = () => deadline.aborted ? fault('MEMORY_CHECK_TIMEOUT', 504) : fault('MEMORY_CHECK_CANCELLED', 499);
    const valid = () => !stop.aborted && account.enabled && this.store.data.accounts.includes(account);
    if (!valid()) throw cancelled();
    const previous = this.#memoryChecks.get(account);
    if (previous?.busy) throw fault('PREFERENCE_BUSY', 409);
    const now = this.now();
    if (now - (previous?.last ?? -Infinity) < 30000) throw fault('MEMORY_CHECK_THROTTLED', 429);
    const check = { busy: true, last: now };
    this.#memoryChecks.set(account, check);
    const bounded = task => this.#raceShutdown(this.#trackBackground(task), cancelled, stop);
    try {
      const token = await this.#raceShutdown(this.getValidAccessToken(id), cancelled, stop);
      if (!valid()) throw cancelled();
      const enabled = await bounded(this.memoryFetch(token, { signal: stop, clientType: this.clientTypeFor(id) }));
      if (!valid()) throw cancelled();
      return { enabled: typeof enabled === 'boolean' ? enabled : null, checkedAt: new Date(this.now()).toISOString() };
    } catch (error) {
      if (!valid()) throw cancelled();
      if (error?.status === 504) throw fault('MEMORY_CHECK_TIMEOUT', 504);
      throw fault('MEMORY_CHECK_FAILED', error?.status === 429 ? 429 : 502);
    } finally {
      check.busy = false;
    }
  }
  // Explicit confirmed write + read-back verification for bard_activity_enabled (field 5)
  // and enable_personal_context_gemini (field 78).
  updateHistory(id, options = {}) {
    return this.#updatePreference(id, {
      code: 'HISTORY',
      confirmError: 'HISTORY_CONFIRMATION_REQUIRED',
      checks: this.#historyChecks,
      fetchFn: this.historyFetch,
      updateFn: this.historyUpdate,
      ...options,
    });
  }
  updateMemory(id, options = {}) {
    return this.#updatePreference(id, {
      code: 'MEMORY',
      confirmError: 'MEMORY_CONFIRMATION_REQUIRED',
      checks: this.#memoryChecks,
      fetchFn: this.memoryFetch,
      updateFn: this.memoryUpdate,
      ...options,
    });
  }
  async #updatePreference(id, { code, confirmError, checks, fetchFn, updateFn, enabled, confirmed, signal, onDispatch } = {}) {
    if (typeof enabled !== 'boolean') throw fault(`INVALID_${code}_SETTING`, 400);
    if (confirmed !== true) throw fault(confirmError, 400);
    const account = this.record(id);
    if (!account.enabled) throw fault('ACCOUNT_DISABLED', 409);
    if (!account.refreshToken || account.status === 'auth_error') throw fault('ACCOUNT_LOGIN_REQUIRED', 401);
    const deadline = AbortSignal.timeout(30000);
    const stop = AbortSignal.any([this.shutdownController.signal, deadline, ...(signal ? [signal] : [])]);
    const cancelled = () => deadline.aborted ? fault(`${code}_UPDATE_TIMEOUT`, 504) : fault(`${code}_UPDATE_CANCELLED`, 499);
    const valid = () => !stop.aborted && account.enabled && this.store.data.accounts.includes(account);
    if (!valid()) throw cancelled();
    const previous = checks.get(account);
    if (previous?.busy) throw fault('PREFERENCE_BUSY', 409);
    const check = { busy: true, last: previous?.last ?? -Infinity };
    checks.set(account, check);
    const bounded = task => this.#raceShutdown(this.#trackBackground(task), cancelled, stop);
    let dispatched = false;
    try {
      const token = await this.#raceShutdown(this.getValidAccessToken(id), cancelled, stop);
      if (!valid()) throw cancelled();
      onDispatch?.();
      dispatched = true;
      await bounded(updateFn(token, enabled, { signal: stop, clientType: this.clientTypeFor(id) }));
      if (!valid()) throw cancelled();
      const verified = await bounded(fetchFn(token, { signal: stop, clientType: this.clientTypeFor(id) }));
      if (!valid()) throw cancelled();
      if (verified !== enabled) throw fault(`${code}_UPDATE_UNCONFIRMED`, 502);
      const checkedAt = new Date(this.now()).toISOString();
      check.last = this.now();
      return { enabled: verified, checkedAt, verified: true };
    } catch (error) {
      if (dispatched) {
        if (error?.code === `${code}_UPDATE_UNCONFIRMED`) throw error;
        if (error?.status === 429) throw fault(`${code}_UPDATE_FAILED`, 429);
        throw fault(`${code}_UPDATE_UNCONFIRMED`, 502);
      }
      if (!valid()) throw cancelled();
      if (error?.status === 504) throw fault(`${code}_UPDATE_TIMEOUT`, 504);
      throw fault(`${code}_UPDATE_FAILED`, error?.status === 429 ? 429 : 502);
    } finally {
      check.busy = false;
    }
  }
  async refreshSubscription(id, { signal } = {}) {
    if (this.closed || this.subscriptionClosed || signal?.aborted) throw fault("SUBSCRIPTION_CANCELLED", 499);
    const existingEntry = this.#subscriptionEntries.get(id);
    if (existingEntry) return this.#awaitSingleFlight(existingEntry, signal, "SUBSCRIPTION_CANCELLED");
    const existing = this.subscriptionPending.get(id);
    if (existing) return existing;
    const account = this.record(id), now = this.now(), last = this.subscriptionAttempts.get(id);
    if (!account.enabled) throw fault("ACCOUNT_DISABLED", 409);
    if (account.status === "auth_error") throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    if (!account.refreshToken) throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    if (last !== undefined && now - last < 30000) throw fault("SUBSCRIPTION_REFRESH_THROTTLED", 429);
    this.subscriptionAttempts.set(id, now);
    const prior = account.subscription, snapshot = safeSubscription(prior), attemptedAt = new Date(now).toISOString();
    const controller = new AbortController(); let timedOut = false, rejectAbort;
    const cancelled = new Promise((_, reject) => { rejectAbort = reject; });
    const abortError = () => fault(timedOut ? "SUBSCRIPTION_TIMEOUT" : "SUBSCRIPTION_CANCELLED", timedOut ? 504 : 499);
    const onAbort = () => rejectAbort(abortError());
    controller.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000); timer.unref();
    this.subscriptionControllers.set(id, controller);
    const bounded = promise => Promise.race([promise, cancelled]);
    const task = (async () => {
      try {
        const token = await bounded(this.getValidAccessToken(id));
        if (controller.signal.aborted || this.subscriptionClosed || this.closed || !this.store.data.accounts.includes(account)) throw abortError();
        const response = await bounded(this.subscriptionFetch(token, { signal: controller.signal, clientType: this.clientTypeFor(id) }));
        if (controller.signal.aborted || this.subscriptionClosed || this.closed || !this.store.data.accounts.includes(account)) throw abortError();
        const decoded = decodeSubscription(response.payload);
        const observedAt = typeof response.observedAt === "string" ? response.observedAt : new Date(this.now()).toISOString();
        const next = safeSubscription({ ...decoded, source: "official", provider: "google-robin", updatedAt: observedAt, lastAttemptAt: attemptedAt });
        account.subscription = next;
        try { this.store.save(); } catch (error) { account.subscription = prior; throw error; }
        return next;
      } catch (error) {
        const code = controller.signal.aborted
          ? (timedOut ? "SUBSCRIPTION_TIMEOUT" : "SUBSCRIPTION_CANCELLED")
          : subscriptionFailureCode(error);
        if (!this.subscriptionClosed && !this.closed && code !== "SUBSCRIPTION_CANCELLED" && this.store.data.accounts.includes(account)) {
          account.subscription = safeSubscription({ ...snapshot, status: "error", lastAttemptAt: attemptedAt, errorCode: code });
          try { this.store.save(); } catch { account.subscription = prior; }
        }
        const status = code === "SUBSCRIPTION_CANCELLED" ? 499
          : code === "SUBSCRIPTION_TIMEOUT" || error?.status === 504 ? 504
          : [401, 403, 429, 499, 504].includes(error?.status) ? error.status : 502;
        throw fault(code, status);
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", onAbort);
        this.subscriptionPending.delete(id);
        this.subscriptionControllers.delete(id);
        this.#subscriptionEntries.delete(id);
      }
    })();
    const entry = { controller, waiters: 0, task };
    this.#subscriptionEntries.set(id, entry);
    this.subscriptionPending.set(id, task);
    this.#trackBackground(task);
    return this.#awaitSingleFlight(entry, signal, "SUBSCRIPTION_CANCELLED");
  }
  async getValidAccessToken(id, { accountTest = false, forceRefresh = false } = {}) {
    if (this.closed) throw fault("OAUTH_REFRESH_FAILED", 502);
    const a = this.record(id);
    if (!a.enabled && !accountTest) throw fault("ACCOUNT_DISABLED", 503);
    if (a.status === "auth_error") throw fault("NATIVE_PERMISSION_OR_AUTH", 401);
    const current = this.access.get(id);
    if (!forceRefresh && current && current.expiresAt > Date.now() + 60000) return current.token;
    if (this.pending.has(id)) return this.pending.get(id);
    if (!a.refreshToken) throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    const baseConfig = this.config(a), refreshToken = a.refreshToken;
    let config = baseConfig;
    if (a.oauthClient?.clientId) {
      // A custom/restricted client may be granted scopes outside profile.scopes;
      // reuse its recorded grant verbatim so refreshes do not drop or widen scopes.
      if (Array.isArray(a.grantedScopes) && a.grantedScopes.length) {
        config = { ...baseConfig, refreshScopes: a.grantedScopes };
      }
    } else {
      const scopeResolution = resolveRefreshScopes(a, baseConfig.refreshScopes);
      if (scopeResolution.incompatible) {
        throw fault("OAUTH_INVALID_SCOPE", 502);
      }
      config = scopeResolution.scopes === baseConfig.refreshScopes
        ? baseConfig
        : { ...baseConfig, refreshScopes: scopeResolution.scopes };
    }
    const ownsCurrentGrant = () => !this.closed && this.store.data.accounts.includes(a) && a.refreshToken === refreshToken;
    const AUTH_REVOKED_CODES = ["invalid_grant", "invalid_client", "unauthorized_client", "access_denied"];
    const task = (async () => {
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const tokens = await this.#raceShutdown(
              this.refresh(config, refreshToken, { signal: this.shutdownController.signal }),
              () => fault("OAUTH_REFRESH_FAILED", 502),
            );
            if (typeof tokens?.accessToken !== "string" || !tokens.accessToken) throw fault("INVALID_REFRESH_RESPONSE", 502);
            if (ownsCurrentGrant()) {
              if (tokens.refreshToken) { a.refreshToken = tokens.refreshToken; this.store.save(); }
              this.access.set(id, { token: tokens.accessToken, expiresAt: Date.now() + Math.max(60, Number(tokens.expiresInSeconds) || 3600) * 1000 });
            }
            return tokens.accessToken;
          } catch (e) {
            if (AUTH_REVOKED_CODES.includes(e?.code)) {
              if (ownsCurrentGrant()) { a.status = "auth_error"; this.access.delete(id); this.store.save(); }
              throw fault("NATIVE_PERMISSION_OR_AUTH", 401);
            }
            const upstreamStatus = boundedUpstreamHttpStatus(e?.upstreamHttpStatus);
            const nonRetryableHttp = upstreamStatus !== null
              ? (upstreamStatus >= 400 && upstreamStatus < 500 && upstreamStatus !== 408 && upstreamStatus !== 429)
              : /\(HTTP 4(?:0[0-79]|1\d|2[0-8]|[3-9]\d)\)/.test(String(e?.message ?? ""));
            const nonRetryable = e?.code === "invalid_scope" ||
              e?.code === "INVALID_REFRESH_RESPONSE" ||
              nonRetryableHttp;
            if (nonRetryable || attempt === 1 || this.closed || this.shutdownController.signal.aborted || !ownsCurrentGrant()) {
              throw fault("OAUTH_REFRESH_FAILED", 502);
            }
            if (this.refreshRetryDelayMs > 0) {
              let retryTimer;
              await this.#raceShutdown(
                new Promise((resolve) => {
                  retryTimer = setTimeout(resolve, this.refreshRetryDelayMs);
                }),
                () => fault("OAUTH_REFRESH_FAILED", 502),
              ).finally(() => clearTimeout(retryTimer));
            }
            if (!ownsCurrentGrant()) throw fault("OAUTH_REFRESH_FAILED", 502);
          }
        }
      } finally {
        if (this.pending.get(id) === task) this.pending.delete(id);
      }
    })();
    this.pending.set(id, task);
    this.#trackBackground(task);
    return task;
  }
  invalidate(id, { authError = false } = {}) {
    this.access.delete(id);
    if (authError && !this.closed) {
      this.record(id).status = "auth_error";
      this.store.save();
    }
  }
  close() {
    this.closed = true;
    this.shutdownController.abort();
    this.termsClosed = true;
    for (const controller of this.termsControllers.values()) controller.abort();
    this.quotaClosed = true;
    for (const controller of this.quotaControllers.values()) controller.abort();
    this.subscriptionClosed = true;
    for (const controller of this.subscriptionControllers.values()) controller.abort();
    for (const f of this.flows.values())
      if (f.status === "pending") {
        f.status = "cancelled";
        f.termsController?.abort();
        f.close();
      }
    this.access.clear();
    return Promise.allSettled([...this.backgroundTasks]);
  }
}
