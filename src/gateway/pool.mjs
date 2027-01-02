import crypto from "node:crypto";
import { fault } from "./state.mjs";
import {
  DEFAULT_ACCOUNT_PRIORITY,
  MAX_ACCOUNT_PRIORITY,
  MIN_ACCOUNT_PRIORITY,
  normalizeRoutingAccountIds,
} from './routing-policy.mjs';
import { isExplicitQuotaFailure, isTransientQuotaDowngrade } from './quota-failover.mjs';
import { isVerifiedEmptyResponse } from './output-recovery.mjs';
import {
  NON_TRANSPORT_RECOVERY_KINDS,
  TOOL_ERRORS,
  TRANSPORT_ERRORS,
  automaticRecoveryKind,
  maxAutomaticRecoveryRetries,
  resolveMaxRecoveryRetriesEnv,
} from './automatic-recovery.mjs';
import {
  isUnsupportedNativeToolError,
  isTextChatUnsupportedNativeToolError,
} from './native-tool-guidance.mjs';
import {
  ACCOUNT_MODELS,
  confirmedSubscriptionTier,
  subscriptionPolicy,
  isConfirmedFreeSubscription,
  isConfirmedHighResImageSubscription,
  isProviderRejection,
  modelRoutingAllowed,
  publishedModelRoutingAllowed,
} from "./provider-state.mjs";
import { canonicalModel, FREE_TIER_MODELS, MODEL_MODES, temporaryChatForMode } from "../openai-contract.mjs";

import { ModelTelemetry } from "./model-telemetry.mjs";

// Auto is an execution route for Search, not an entitlement or an account-test model.
const isRoutableModel = model => model === 'gemini-auto' || ACCOUNT_MODELS.includes(model);

// Default tier-conservation preference for models supported on lower tiers:
// consume Free before Plus before Pro/Ultra so scarce paid quotas stay available
// for tier-gated capabilities (Veo on Plus+, Neon/Carbon & 2K images on Pro+).
export function defaultPreferTierOrderForModel(model) {
  const canonical = canonicalModel(model);
  if (
    canonical === "gemini-helium" ||
    canonical === "gemini-auto"
  ) {
    return "lowest_first";
  }
  return null;
}
const keyOf = (owner, id) => crypto.createHash("sha256").update(owner + "\0" + id).digest("hex");
const SAME_ACCOUNT_RECOVERY_KINDS = new Set([
  "transport",
  "empty_response",
  "provider_soft_error",
  "tool_protocol",
  "structured_output",
  "incomplete_response",
]);
function sleepWithAbort(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(fault("REQUEST_CANCELLED", 499));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(fault("REQUEST_CANCELLED", 499));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
export function classifyFailure(error) {
  const code = error?.code ?? "";
  if (error?.status === 429 || error?.grpcStatus === 8 || ["NATIVE_QUOTA_EXHAUSTED", "NATIVE_QUOTA_INSUFFICIENT", "NATIVE_RATE_LIMITED", "UPSTREAM_QUOTA", "QUOTA_EXHAUSTED"].includes(code)) return "quota";
  if (error?.status === 401 || error?.status === 403 || ["NATIVE_PERMISSION_OR_AUTH", "NATIVE_AUTH_REJECTED", "NATIVE_PERMISSION_REJECTED", "ACCOUNT_LOGIN_REQUIRED"].includes(code)) return "auth";
  if (code === "NATIVE_PRECONDITION_REQUIRED" || isProviderRejection(error)) return "precondition";
  if (
    code === "NATIVE_TURN_TIMEOUT" &&
    error?.hadGenerationProgress === false &&
    error?.requestDeadlineExceeded !== true &&
    error?.turnDeadlineExceeded !== true &&
    ["open", "read"].includes(error?.nativeEvidence?.phase)
  ) return "transient";
  if (["NATIVE_CONNECTION_FAILED", "NATIVE_STREAM_FAILED", "NATIVE_TRANSPORT_TIMEOUT", "NATIVE_IMAGE_UPLOAD_RESET", "NATIVE_IMAGE_UPLOAD_TIMEOUT", "OAUTH_REFRESH_FAILED", "UPSTREAM_UNAVAILABLE", "NATIVE_UPSTREAM_UNAVAILABLE", "ACCOUNT_CLEAR_IN_PROGRESS", "NO_AVAILABLE_ACCOUNTS"].includes(code)) return "transient";
  return "other";
}

export const DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS = Object.freeze([4000, 9000]);
export const MAX_DOWNGRADE_BACKOFF_RETRIES = 2;
const DEFAULT_DOWNGRADE_BACKOFF_JITTER = 0.15;
const MIN_DEADLINE_HEADROOM_MS = 5000;
const QUOTA_FRESHNESS_MAX_AGE_MS = 30 * 60 * 1000;
const QUOTA_TOP_BAND_PERCENT = 5;

function computeBackoffDelayMs(attemptIndex, scheduleMs, jitter, random = Math.random) {
  const base = scheduleMs[Math.min(attemptIndex, scheduleMs.length - 1)] ?? 4000;
  if (!Number.isFinite(base) || base <= 0) return 0;
  if (!Number.isFinite(jitter) || jitter <= 0) return Math.round(base);
  const factor = 1 + (random() * 2 - 1) * jitter;
  return Math.max(1, Math.round(base * factor));
}

/** Pure gateway retry planner. Separates account/session bookkeeping in AccountPool
 * from budget/policy decisions while preserving overlapping retry counters. */
export function planRetry(failure, ledger, policy, availability) {
  const { error, kind, rawAutomaticKind, verifiedEmpty, explicitQuota, transientQuotaDowngrade = isTransientQuotaDowngrade(error) } = failure;
  if (error?.responseStarted === true || error?.generationCommitted === true || isUnsupportedNativeToolError(error)) return { action: 'stop' };
  const recoveryCap = policy.maxRecoveryRetries ?? null;
  const nonTransportUsed = ledger.nonTransportRecoveries ?? 0;
  const nonTransportCapped = recoveryCap !== null && nonTransportUsed >= recoveryCap;
  const isToolError = TOOL_ERRORS.has(error?.code);
  const toolCap = maxAutomaticRecoveryRetries('tool_protocol', recoveryCap);
  const toolProtocolCapped = isToolError && ledger.toolProtocolRecoveries >= toolCap;
  const rawKindIsNonTransport = NON_TRANSPORT_RECOVERY_KINDS.has(rawAutomaticKind);
  const automaticCapped = rawKindIsNonTransport && nonTransportCapped;
  const automaticKind = policy.allowAutomaticRecovery && !(toolProtocolCapped && rawAutomaticKind === 'tool_protocol') && !automaticCapped
    ? rawAutomaticKind
    : null;
  const quotaRetry = (policy.allowQuotaFailover || policy.allowAutomaticRecovery) && explicitQuota;
  const downgradeBackoffLimit = Number.isInteger(policy.downgradeBackoffRetries) && policy.downgradeBackoffRetries > 0
    ? Math.min(MAX_DOWNGRADE_BACKOFF_RETRIES, policy.downgradeBackoffRetries)
    : 0;
  const usedDowngradeBackoffs = ledger.downgradeBackoffRetries ?? 0;
  const downgradeBackoff =
    policy.allowFailover !== false &&
    downgradeBackoffLimit > 0 &&
    transientQuotaDowngrade &&
    usedDowngradeBackoffs < downgradeBackoffLimit;
  const emptyRetry =
    policy.allowEmptyResponseFailover &&
    verifiedEmpty &&
    ledger.emptyRecoveries === 0 &&
    !nonTransportCapped;
  // A turn interrupted before showing usable output may be replaced once without splicing,
  // except on terminal refusal/auth/precondition/downgrade or unpermitted quota failures.
  const quotaAllowed = policy.allowFailover || policy.allowQuotaFailover || policy.allowAutomaticRecovery;
  const isTransportOrQuota =
    ['quota', 'transient'].includes(kind) ||
    rawAutomaticKind === 'transport' ||
    TRANSPORT_ERRORS.has(error?.code);
  const shortOutputBlockedByCap = !isTransportOrQuota && nonTransportCapped;
  const shortOutputRetry =
    !toolProtocolCapped &&
    !shortOutputBlockedByCap &&
    error?.shortOutput === true &&
    error?.code !== 'NATIVE_RESPONSE_REFUSED' &&
    error?.code !== 'MODEL_DOWNGRADE_REJECTED' &&
    kind !== 'auth' &&
    kind !== 'precondition' &&
    (kind !== 'quota' || quotaAllowed) &&
    ledger.shortOutputRecoveries === 0;
  const generalRetry = policy.allowFailover && ['quota', 'transient'].includes(kind) && ledger.attempt + 1 < 3;
  const quotaFailuresDelta = quotaRetry ? 1 : 0;
  const downgradeBackoffDelta = downgradeBackoff && !availability.hasAlternative ? 1 : 0;
  if (
    !(automaticKind || quotaRetry || emptyRetry || generalRetry || shortOutputRetry || downgradeBackoff) ||
    ledger.attempt + 1 >= ledger.maxAttempts + ledger.quotaFailures + quotaFailuresDelta + usedDowngradeBackoffs + downgradeBackoffDelta
  ) {
    return { action: 'stop', quotaFailuresDelta };
  }
  const isNonTransportRecovery =
    NON_TRANSPORT_RECOVERY_KINDS.has(automaticKind) ||
    emptyRetry ||
    (shortOutputRetry && !isTransportOrQuota);
  const budgetDelta = {
    quotaFailures: quotaFailuresDelta,
    emptyRecoveries: emptyRetry ? 1 : 0,
    shortOutputRecoveries: shortOutputRetry ? 1 : 0,
    toolProtocolRecoveries: (automaticKind === 'tool_protocol' || (isToolError && shortOutputRetry)) ? 1 : 0,
    nonTransportRecoveries: isNonTransportRecovery ? 1 : 0,
    downgradeBackoffRetries: downgradeBackoffDelta,
  };
  const reason = automaticKind ?? (emptyRetry ? 'empty_response' : shortOutputRetry ? 'short_output' : (downgradeBackoff && !availability.hasAlternative ? 'quota_downgrade_backoff' : kind));
  const nextRecoveryCode = (automaticKind === 'tool_protocol' || automaticKind === 'structured_output') ? error.code : undefined;
  const nextRecoveryReason = (automaticKind === 'tool_protocol' || automaticKind === 'structured_output')
    ? (error.toolProtocolReason ?? error.nativeEvidence?.toolProtocolReason ?? null)
    : undefined;
  const metadata = {
    reason,
    quotaFailover: quotaRetry,
    quotaDowngradeBackoff: downgradeBackoff && !availability.hasAlternative,
    emptyRecovery: emptyRetry,
    shortOutputRecovery: shortOutputRetry,
    automaticRecovery: Boolean(automaticKind),
  };
  if (availability.hasAlternative) {
    return { action: 'try_alternative', budgetDelta, metadata, nextRecoveryCode, nextRecoveryReason, delayMs: 0 };
  }
  if (downgradeBackoff) {
    const schedule = Array.isArray(policy.downgradeBackoffScheduleMs) && policy.downgradeBackoffScheduleMs.length > 0
      ? policy.downgradeBackoffScheduleMs
      : DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS;
    const jitter = Number.isFinite(policy.downgradeBackoffJitter)
      ? policy.downgradeBackoffJitter
      : DEFAULT_DOWNGRADE_BACKOFF_JITTER;
    const delayMs = computeBackoffDelayMs(usedDowngradeBackoffs, schedule, jitter, policy.random ?? Math.random);
    return {
      action: 'retry_same',
      isDowngradeBackoff: true,
      budgetDelta,
      metadata,
      nextRecoveryCode,
      nextRecoveryReason,
      delayMs,
    };
  }
  const canRetrySameAccount =
    policy.allowAutomaticRecovery &&
    ledger.triedCount === 1 &&
    ledger.sameAccountRetries < 1 &&
    (SAME_ACCOUNT_RECOVERY_KINDS.has(automaticKind) || shortOutputRetry);
  if (!canRetrySameAccount) {
    return { action: 'stop', quotaFailuresDelta };
  }
  const delayMs = automaticKind === 'transport' && policy.sameAccountRetryDelayMs > 0
    ? policy.sameAccountRetryDelayMs
    : 0;
  return { action: 'retry_same', isDowngradeBackoff: false, budgetDelta, metadata, nextRecoveryCode, nextRecoveryReason, delayMs };
}
export class AccountPool {
  #routingAccountIds;
  #telemetry;
  #pacing = new Map();
  #tierCursors = new Map();
  #isAccountClearing;
  #getOwnerAllowedAccountIds;
  constructor(accounts, {
    settings = () => ({ maxSessions: 256, sessionTtlMs: 3600000 }),
    now = Date.now, allowFailover = true, allowQuotaFailover = false,
    allowEmptyResponseFailover = false, allowAutomaticRecovery = false,
    getAllowQuotaFailover = null,
    getAllowEmptyResponseFailover = null,
    getAllowAutomaticRecovery = null,
    maxRecoveryRetries = undefined,
    getMaxRecoveryRetries = null,
    env = process.env,
    sameAccountRetryDelayMs = 250,
    downgradeBackoffRetries = 0,
    getDowngradeBackoffRetries = null,
    downgradeBackoffScheduleMs = DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS,
    downgradeBackoffJitter = DEFAULT_DOWNGRADE_BACKOFF_JITTER,
    random = Math.random,
    routingAccountIds = null, isAccountClearing = null, getOwnerAllowedAccountIds = () => null, onFailover = () => {}, onCapacityChange = () => {},
  } = {}) {
    this.accounts = accounts;
    this.settings = settings;
    this.now = now;
    this.allowFailover = allowFailover;
    this.#staticAllowQuotaFailover = allowQuotaFailover === true;
    this.#staticAllowEmptyResponseFailover = allowEmptyResponseFailover === true;
    this.#staticAllowAutomaticRecovery = allowAutomaticRecovery === true;
    this.#getAllowQuotaFailover = typeof getAllowQuotaFailover === "function" ? getAllowQuotaFailover : null;
    this.#getAllowEmptyResponseFailover = typeof getAllowEmptyResponseFailover === "function" ? getAllowEmptyResponseFailover : null;
    this.#getAllowAutomaticRecovery = typeof getAllowAutomaticRecovery === "function" ? getAllowAutomaticRecovery : null;
    this.#staticMaxRecoveryRetries = resolveMaxRecoveryRetriesEnv(env, maxRecoveryRetries);
    this.#getMaxRecoveryRetries = typeof getMaxRecoveryRetries === "function" ? getMaxRecoveryRetries : null;
    this.sameAccountRetryDelayMs = Number.isInteger(sameAccountRetryDelayMs) && sameAccountRetryDelayMs >= 0 ? sameAccountRetryDelayMs : 250;
    this.#staticDowngradeBackoffRetries = Number.isInteger(downgradeBackoffRetries) && downgradeBackoffRetries >= 0
      ? Math.min(MAX_DOWNGRADE_BACKOFF_RETRIES, downgradeBackoffRetries)
      : 0;
    this.#getDowngradeBackoffRetries = typeof getDowngradeBackoffRetries === "function"
      ? getDowngradeBackoffRetries
      : null;
    this.downgradeBackoffScheduleMs = Array.isArray(downgradeBackoffScheduleMs) && downgradeBackoffScheduleMs.length > 0
      ? [...downgradeBackoffScheduleMs]
      : [...DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS];
    this.downgradeBackoffJitter = Number.isFinite(downgradeBackoffJitter) && downgradeBackoffJitter >= 0
      ? downgradeBackoffJitter
      : DEFAULT_DOWNGRADE_BACKOFF_JITTER;
    this.random = random;
    this.onFailover = onFailover;
    this.onCapacityChange = onCapacityChange;
    const ids = normalizeRoutingAccountIds(routingAccountIds);
    this.#routingAccountIds = ids === null ? null : new Set(ids);
    this.#isAccountClearing = typeof isAccountClearing === "function" ? isAccountClearing : () => false;
    this.#getOwnerAllowedAccountIds = typeof getOwnerAllowedAccountIds === "function" ? getOwnerAllowedAccountIds : () => null;
    this.#telemetry = new ModelTelemetry({ now: this.now });
    this.sessions = new Map();
    this.runtime = new Map();
    this.failovers = [];
    this.cursor = 0;
  }
  #staticAllowQuotaFailover = false;
  #staticAllowEmptyResponseFailover = false;
  #staticAllowAutomaticRecovery = false;
  #staticMaxRecoveryRetries = null;
  #getAllowQuotaFailover = null;
  #getAllowEmptyResponseFailover = null;
  #getAllowAutomaticRecovery = null;
  #getMaxRecoveryRetries = null;
  #staticDowngradeBackoffRetries = 0;
  #getDowngradeBackoffRetries = null;
  get allowQuotaFailover() {
    return this.#getAllowQuotaFailover ? this.#getAllowQuotaFailover() === true : this.#staticAllowQuotaFailover;
  }
  set allowQuotaFailover(value) {
    this.#getAllowQuotaFailover = null;
    this.#staticAllowQuotaFailover = Boolean(value);
  }
  get allowEmptyResponseFailover() {
    return this.#getAllowEmptyResponseFailover ? this.#getAllowEmptyResponseFailover() === true : this.#staticAllowEmptyResponseFailover;
  }
  set allowEmptyResponseFailover(value) {
    this.#getAllowEmptyResponseFailover = null;
    this.#staticAllowEmptyResponseFailover = Boolean(value);
  }
  get allowAutomaticRecovery() {
    return this.#getAllowAutomaticRecovery ? this.#getAllowAutomaticRecovery() === true : this.#staticAllowAutomaticRecovery;
  }
  set allowAutomaticRecovery(value) {
    this.#getAllowAutomaticRecovery = null;
    this.#staticAllowAutomaticRecovery = Boolean(value);
  }
  get maxRecoveryRetries() {
    if (!this.#getMaxRecoveryRetries) return this.#staticMaxRecoveryRetries;
    const raw = this.#getMaxRecoveryRetries();
    return raw === null || raw === undefined ? null : resolveMaxRecoveryRetriesEnv({}, raw);
  }
  set maxRecoveryRetries(value) {
    this.#getMaxRecoveryRetries = null;
    this.#staticMaxRecoveryRetries = value === null || value === undefined ? null : resolveMaxRecoveryRetriesEnv({}, value);
  }
  get downgradeBackoffRetries() {
    const raw = this.#getDowngradeBackoffRetries ? this.#getDowngradeBackoffRetries() : this.#staticDowngradeBackoffRetries;
    return Number.isInteger(raw) && raw >= 0 ? Math.min(MAX_DOWNGRADE_BACKOFF_RETRIES, raw) : 0;
  }
  set downgradeBackoffRetries(value) {
    this.#getDowngradeBackoffRetries = null;
    this.#staticDowngradeBackoffRetries = Number.isInteger(value) && value >= 0 ? Math.min(MAX_DOWNGRADE_BACKOFF_RETRIES, value) : 0;
  }
  routingAllowed(id) { return this.#routingAccountIds === null || this.#routingAccountIds.has(id); }
  // Deployment allowlist AND the API key's own allowlist, checked live at every selection.
  accountAllowed(id, owner) {
    if (!this.routingAllowed(id)) return false;
    const ownerIds = this.#getOwnerAllowedAccountIds(owner);
    return ownerIds === null || ownerIds.includes(id);
  }
  evictDisallowedSessions(owner) {
    if (!owner) return;
    for (const session of this.sessions.values()) {
      if (session.owner !== owner) continue;
      if (session.accountId && !this.accountAllowed(session.accountId, owner)) {
        session.accountId = null;
      }
      if (session.lastFailure?.accountId && !this.accountAllowed(session.lastFailure.accountId, owner)) {
        session.lastFailure = null;
      }
    }
  }
  routingPolicy() {
    return { mode: this.#routingAccountIds === null ? 'all_eligible_accounts' : 'account_allowlist', configuredAccountCount: this.#routingAccountIds?.size ?? null };
  }
  modelTelemetry() {
    return this.#telemetry.snapshot();
  }
  stats(id) {
    if (!this.runtime.has(id)) this.runtime.set(id, { inFlight: 0, requests: 0, successes: 0, failures: 0, lastUsedAt: null });
    return this.runtime.get(id);
  }
  #pacingKey(accountId, model) {
    return `${accountId}\0${canonicalModel(model)}`;
  }
  #isPaced(accountId, model, now = this.now()) {
    if (this.#pacing.size === 0) return false;
    const key = this.#pacingKey(accountId, model);
    const entry = this.#pacing.get(key);
    if (!entry) return false;
    if (now >= entry.until) {
      clearTimeout(entry.timer);
      this.#pacing.delete(key);
      return false;
    }
    return true;
  }
  #setPacing(accountId, model, delayMs) {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const key = this.#pacingKey(accountId, model);
    const until = this.now() + delayMs;
    const existing = this.#pacing.get(key);
    if (existing && existing.until >= until) return;
    if (existing) clearTimeout(existing.timer);
    const entry = { until, timer: null };
    entry.timer = setTimeout(() => {
      if (this.#pacing.get(key) === entry) {
        this.#pacing.delete(key);
        this.onCapacityChange();
      }
    }, delayMs);
    entry.timer.unref?.();
    this.#pacing.set(key, entry);
  }
  #clearPacingForAccount(accountId) {
    const prefix = `${accountId}\0`;
    for (const [key, entry] of this.#pacing) {
      if (key.startsWith(prefix)) {
        clearTimeout(entry.timer);
        this.#pacing.delete(key);
      }
    }
  }
  close() {
    for (const entry of this.#pacing.values()) clearTimeout(entry.timer);
    this.#pacing.clear();
  }
  #isStructurallyEligible(account, model, { owner = undefined, excludeConfirmedFree = false, requireConfirmedHighResImageTier = false, publishedModel = null } = {}) {
    return (
      this.accountAllowed(account.id, owner) &&
      account.enabled &&
      account.status === "ready" &&
      modelRoutingAllowed(account, model) &&
      (!publishedModel || publishedModelRoutingAllowed(account, publishedModel)) &&
      (!excludeConfirmedFree || !isConfirmedFreeSubscription(account)) &&
      (!requireConfirmedHighResImageTier || isConfirmedHighResImageSubscription(account))
    );
  }
  #tierRank(account, preferTierOrder) {
    const tier = confirmedSubscriptionTier(account);
    if (preferTierOrder === "high_first") {
      const policy = subscriptionPolicy(account);
      if (policy.skipImageUpscale) return 4; // auto: only after all potential high-resolution routes
      if (policy.highResImage) return 0;
      if (tier === "unknown") return 1;
      if (tier === "free") return 2;
      if (tier === "plus") return 3;
      return 1;
    }
    if (preferTierOrder === "lowest_first" || preferTierOrder === "standard_first") {
      if (tier === "free") return 0;
      if (tier === "plus") return 1;
      if (tier === "unknown") return 2;
      if (tier === "pro") return 3;
      if (tier === "ultra" || tier === "ultra_neon") return 4;
      return 2;
    }
    return 0;
  }
  // Published-model chat eligibility only: when the caller passed its published model
  // (eligibility.publishedModel) and every ready, routable account is blocked for it while at
  // least one of them is a confirmed Free account, the refusal is deterministic plan access
  // (MODEL_REQUIRES_PAID_PLAN naming the Free-tier models), not a capacity failure. Media
  // routing keys (no publishedModel) and all other capacity cases keep NO_AVAILABLE_ACCOUNTS.
  planRequiredFault(model, eligibility = undefined) {
    if (!eligibility || eligibility.publishedModel !== model) return null;
    const ready = this.accounts.list().filter(a => this.accountAllowed(a.id, eligibility.owner) && a.enabled && a.status === "ready");
    if (!ready.length || !ready.some(a => isConfirmedFreeSubscription(a))) return null;
    if (ready.some(a => publishedModelRoutingAllowed(a, model))) return null;
    const err = fault("MODEL_REQUIRES_PAID_PLAN", 400);
    err.publicMessage = `${model} is not available on Free-tier accounts; use gemini-auto (native tool modes keep their own supported models), or add a paid Google AI account.`;
    return err;
  }
  noAccountFault(model, eligibility = undefined) {
    const canonical = canonicalModel(model);
    if (isRoutableModel(canonical)) {
      const planErr = this.planRequiredFault(canonical, eligibility);
      if (planErr) return planErr;
      if (eligibility?.excludeClearing !== false) {
        const eligible = this.accounts.list().filter(a => this.#isStructurallyEligible(a, canonical, eligibility));
        if (eligible.length > 0 && eligible.every(a => this.#isAccountClearing(a.id))) {
          return fault("ACCOUNT_CLEAR_IN_PROGRESS", 503);
        }
      }
    }
    return fault("NO_AVAILABLE_ACCOUNTS", 503);
  }
  hasEligibleAccount(model = "gemini-neon", eligibility = undefined) {
    model = canonicalModel(model);
    if (!isRoutableModel(model)) return false;
    return this.accounts.list().some(a => this.#isStructurallyEligible(a, model, eligibility));
  }
  available(model = "gemini-neon", eligibility = undefined) {
    model = canonicalModel(model);
    if (!isRoutableModel(model)) return [];
    const now = this.now();
    const excludeClearing = eligibility?.excludeClearing !== false;
    return this.accounts.list().filter(a => this.#isStructurallyEligible(a, model, eligibility) && (!excludeClearing || !this.#isAccountClearing(a.id)) && this.stats(a.id).inFlight < 2 && !this.#isPaced(a.id, model, now));
  }
  #freshRemainingQuotaPercent(account, now) {
    const q = account?.quota;
    if (!q || q.source !== "official" || q.status !== "ok" || !Array.isArray(q.usageRows) || q.usageRows.length === 0) {
      return null;
    }
    const rawUpdatedAt = q.usageUpdatedAt || q.updatedAt || "";
    const snapshotMs = typeof rawUpdatedAt === "string" ? Date.parse(rawUpdatedAt) : Number.NaN;
    if (!Number.isFinite(snapshotMs) || Math.abs(now - snapshotMs) > QUOTA_FRESHNESS_MAX_AGE_MS) {
      return null;
    }
    let minRemaining = Infinity;
    for (const row of q.usageRows) {
      if (!row || typeof row !== "object") continue;
      if (row.timestampMeaning === "window_refresh" && typeof row.providerTimestamp === "string" && row.providerTimestamp) {
        const refreshMs = Date.parse(row.providerTimestamp);
        if (Number.isFinite(refreshMs) && refreshMs <= now) continue;
      }
      const pct = row.providerPercent;
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;
      if (row.percentMeaning !== "used" && row.percentMeaning !== "remaining") continue;
      const remaining = Math.min(100, Math.max(0, row.percentMeaning === "remaining" ? pct : 100 - pct));
      if (remaining < minRemaining) minRemaining = remaining;
    }
    return minRemaining <= 100 ? minRemaining : null;
  }
  #selectAccount(choices, { preferredAccountId = null, fallbackPreferredAccountId = null, avoidAccountId = null, preferTierOrder = null } = {}) {
    if (!choices.length) return null;
    // Preserve active session / prefix-cache affinity before applying tier preference,
    // unless that pinned account is explicitly being avoided after a failure. The first
    // preference is the primary route (lease / prefix-cache cursor account); the second
    // is where the request degrades when the primary is not selectable right now
    // (remembered session affinity) instead of falling straight to tier / round-robin.
    for (const preferred of [preferredAccountId, fallbackPreferredAccountId]) {
      if (preferred && preferred !== avoidAccountId) {
        const pinned = choices.find(a => a.id === preferred);
        if (pinned) return pinned;
      }
    }
    let candidates = choices;
    if (avoidAccountId) {
      const alternatives = candidates.filter(a => a.id !== avoidAccountId);
      if (alternatives.length) candidates = alternatives;
    }
    const priorityOf = acc => (Number.isSafeInteger(acc?.priority) && acc.priority >= MIN_ACCOUNT_PRIORITY && acc.priority <= MAX_ACCOUNT_PRIORITY ? acc.priority : DEFAULT_ACCOUNT_PRIORITY);
    let maxPriority = -Infinity;
    for (const acc of candidates) {
      const p = priorityOf(acc);
      if (p > maxPriority) maxPriority = p;
    }
    candidates = candidates.filter(acc => priorityOf(acc) === maxPriority);
    let tierCursorKey = null;
    if (preferTierOrder === "high_first" || preferTierOrder === "standard_first" || preferTierOrder === "lowest_first") {
      let minRank = Infinity;
      for (const acc of candidates) {
        const rank = this.#tierRank(acc, preferTierOrder);
        if (rank < minRank) minRank = rank;
      }
      candidates = candidates.filter(acc => this.#tierRank(acc, preferTierOrder) === minRank);
      tierCursorKey = maxPriority === DEFAULT_ACCOUNT_PRIORITY
        ? `${preferTierOrder}:${minRank}`
        : `${preferTierOrder}:p${maxPriority}:${minRank}`;
    } else if (maxPriority !== DEFAULT_ACCOUNT_PRIORITY) {
      tierCursorKey = `default:p${maxPriority}`;
    }
    if (candidates.length > 1 && candidates.some(acc => acc?.quota?.source === "official" && acc.quota.status === "ok" && Array.isArray(acc.quota.usageRows) && acc.quota.usageRows.length > 0)) {
      const now = this.now();
      let maxKnown = -Infinity;
      const rawScores = candidates.map(acc => {
        const score = this.#freshRemainingQuotaPercent(acc, now);
        if (score !== null && score > maxKnown) maxKnown = score;
        return score;
      });
      if (maxKnown >= 0) {
        const threshold = maxKnown - QUOTA_TOP_BAND_PERCENT - 1e-9;
        candidates = candidates.filter((_, i) => (rawScores[i] ?? maxKnown) >= threshold);
      }
    }
    if (tierCursorKey !== null) {
      const idx = this.#tierCursors.get(tierCursorKey) ?? 0;
      this.#tierCursors.set(tierCursorKey, (idx + 1) % 0x7fffffff);
      return candidates[idx % candidates.length];
    }
    return candidates[this.cursor++ % candidates.length];
  }
  selectionHintFor(owner, sessionId, model = "gemini-neon") {
    if (typeof owner !== "string" || !owner || typeof sessionId !== "string" || !sessionId) return null;
    const session = this.sessions.get(keyOf(owner, sessionId));
    if (!session) return null;
    if (!session.inFlight && this.now() - session.lastUsedAt > this.settings().sessionTtlMs) return null;
    const targetModel = canonicalModel(model);
    const preferredAccountId = session.accountId && this.accountAllowed(session.accountId, owner) ? session.accountId : null;
    const avoidAccountId = session.lastFailure?.model === targetModel && this.accountAllowed(session.lastFailure.accountId, owner) ? session.lastFailure.accountId : null;
    return { preferredAccountId, avoidAccountId };
  }
  reserveSlot(model = "gemini-neon", selectionHint = null, eligibility = undefined) {
    model = canonicalModel(model);
    const choices = this.available(model, eligibility);
    const hint = typeof selectionHint === "string"
      ? { preferredAccountId: selectionHint, avoidAccountId: null }
      : (selectionHint ?? {});
    const effectivePreferTierOrder =
      eligibility?.preferTierOrder !== undefined
        ? eligibility.preferTierOrder
        : defaultPreferTierOrderForModel(model);
    const account = this.#selectAccount(choices, {
      ...hint,
      preferTierOrder: effectivePreferTierOrder,
    });
    if (!account) return null;
    const stat = this.stats(account.id);
    stat.inFlight++;
    let adopted = false;
    let released = false;
    return {
      accountId: account.id,
      model,
      adopt: () => {
        if (adopted || released) return false;
        adopted = true;
        return true;
      },
      release: () => {
        if (adopted || released) return;
        released = true;
        this.#releaseAccount(account.id, stat);
      },
    };
  }
  snapshotAccounts() {
    return this.accounts.list().map(a => {
      const stat = this.stats(a.id);
      // Historical provider rejections remain evidence, never an admission block.
      const states = Object.fromEntries(ACCOUNT_MODELS.map(model => [model, a.modelStates?.[model] ?? { state: "unverified", checkedAt: null, mode: null, errorCode: null }]));
      const baseEligible = this.routingAllowed(a.id) && a.enabled && a.status === "ready" && stat.inFlight < 2;
      const byModel = Object.fromEntries(ACCOUNT_MODELS.map(model => [model, baseEligible && publishedModelRoutingAllowed(a, model)]));
      const planExcludedModels = ACCOUNT_MODELS.filter(model => !publishedModelRoutingAllowed(a, model));
      const eligible = ACCOUNT_MODELS.some(model => byModel[model]);
      return {
        ...a, ...stat,
        routingAllowed: this.routingAllowed(a.id),
        routingExclusionReason: this.routingAllowed(a.id) ? null : 'DEPLOYMENT_ACCOUNT_ALLOWLIST',
        routingEligibilityByModel: byModel,
        planExcludedModels,
        modelStates: states, modelTelemetry: this.#telemetry.account(a.id), routingEligible: eligible,
      };
    });
  }
  prune() {
    const cfg = this.settings();
    for (const [k, v] of this.sessions) if (!v.inFlight && this.now() - v.lastUsedAt > cfg.sessionTtlMs) this.sessions.delete(k);
    while (this.sessions.size >= cfg.maxSessions) {
      const victim = [...this.sessions].find(([, v]) => !v.inFlight);
      if (!victim) throw fault("SESSION_CAPACITY", 503);
      this.sessions.delete(victim[0]);
    }
  }
  listSessions() {
    return [...this.sessions.values()].map(({ id, accountId, turns, lastUsedAt, inFlight, activeRequests }) => ({ id, accountId, turns, lastUsedAt, inFlight, inFlightCount: activeRequests }));
  }
  accountBusy(id) { return this.stats(id).inFlight > 0; }
  forgetAccount(id) {
    // Deleting configuration never cancels an already accepted request. Retain
    // its counter until that request releases it, but remove future affinity.
    for (const session of this.sessions.values()) if (session.accountId === id) { session.accountId = null; session.lastFailure = null; }
    this.#clearPacingForAccount(id);
    if (!this.runtime.get(id)?.inFlight) this.runtime.delete(id);
    this.#telemetry.forgetAccount(id);
    this.onCapacityChange();
  }
  #releaseAccount(id, stat) {
    stat.inFlight--;
    if (!stat.inFlight && this.runtime.get(id) === stat && !this.accounts.list().some(a => a.id === id)) {
      this.runtime.delete(id);
      this.#telemetry.forgetAccount(id);
    }
    this.onCapacityChange();
  }
  async runTest(accountId, { model, signal }, execute) {
    model = canonicalModel(model);
    if (!ACCOUNT_MODELS.includes(model)) throw fault("UNSUPPORTED_MODEL");
    const account = this.accounts.list().find(a => a.id === accountId);
    if (!account) throw fault("ACCOUNT_NOT_FOUND", 404);
    if (!this.routingAllowed(accountId)) throw fault("ACCOUNT_ROUTING_EXCLUDED", 403);
    if (account.authenticationStatus !== "signed_in") throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    const excludeClearing = !temporaryChatForMode(model === "gemini-auto" ? null : MODEL_MODES[model]);
    if (excludeClearing && this.#isAccountClearing(accountId)) throw fault("ACCOUNT_CLEAR_IN_PROGRESS", 503);
    const stat = this.stats(accountId);
    // This is the existing explicit per-account capacity, not a management lock.
    if (stat.inFlight >= 2) throw fault("ACCOUNT_BUSY", 409);
    if (signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
    stat.inFlight++; stat.requests++; stat.lastUsedAt = this.now();
    this.#telemetry.start(accountId, model, { isRetry: false });
    try {
      const result = await execute(accountId, { owner: "admin-account-test", sessionId: null, signal, failover: false, accountTest: true });
      stat.successes++;
      this.#telemetry.succeed(accountId, model, result);
      return { result, accountId, sessionId: crypto.randomUUID() };
    } catch (error) {
      const benignPostIdle = error?.postToolIdleStall === true || error?.postOutputIdleStall === true;
      if (!benignPostIdle) {
        stat.failures++;
        this.#telemetry.fail(accountId, model, error);
      } else {
        stat.successes++;
        this.#telemetry.succeed(accountId, model, error?.partialResult ?? {});
      }
      // A generation error is not proof that the stored OAuth grant is invalid.
      if (classifyFailure(error) === "auth") this.accounts.invalidate?.(accountId);
      throw error;
    } finally { this.#releaseAccount(accountId, stat); }
  }
  async run({ owner, sessionId, signal, model = "gemini-neon", reservation = null, deadlineAt = null, preferredAccountId = null, excludeConfirmedFree = false, requireConfirmedHighResImageTier = false, excludeClearing = true, preferTierOrder = undefined, publishedModel = null }, execute) {
    const eligibility = {
      owner,
      ...(excludeConfirmedFree ? { excludeConfirmedFree: true } : {}),
      ...(requireConfirmedHighResImageTier ? { requireConfirmedHighResImageTier: true } : {}),
      ...(excludeClearing === false ? { excludeClearing: false } : {}),
      ...(typeof publishedModel === "string" ? { publishedModel } : {}),
    };
    model = canonicalModel(model);
    const effectivePreferTierOrder =
      preferTierOrder !== undefined
        ? preferTierOrder
        : defaultPreferTierOrderForModel(model);
    if (!isRoutableModel(model)) {
      reservation?.release();
      throw fault("UNSUPPORTED_MODEL");
    }
    if (typeof owner !== "string" || !owner) {
      reservation?.release();
      throw fault("INVALID_OWNER", 401);
    }
    if (sessionId !== undefined && (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId))) {
      reservation?.release();
      throw fault("INVALID_SESSION_ID");
    }
    const id = sessionId ?? crypto.randomUUID(), key = sessionId !== undefined ? keyOf(owner, sessionId) : null;
    let session = key !== null ? this.sessions.get(key) : null;
    if (session && !session.inFlight && this.now() - session.lastUsedAt > this.settings().sessionTtlMs) { this.sessions.delete(key); session = null; }
    if (session && key !== null) {
      this.sessions.delete(key);
      this.sessions.set(key, session);
    }
    if (!session) {
      if (key !== null) {
        try { this.prune(); } catch (err) { reservation?.release(); throw err; }
      }
      session = { id: "ses_" + crypto.randomBytes(10).toString("hex"), owner, accountId: null, model: null, lastFailure: null,
        turns: 0, lastUsedAt: this.now(), inFlight: false, activeRequests: 0, requestSequence: 0, outcomeSequence: 0 };
      if (key !== null) this.sessions.set(key, session);
    }
    const sequence = ++session.requestSequence;
    session.activeRequests++; session.inFlight = true;
    // Affinity is a per-request preference. Concurrent requests do not mutate
    // each other's route or require a single request to own the session.
    const preferredId = preferredAccountId || (session.accountId && this.accountAllowed(session.accountId, owner) ? session.accountId : null);
    const previousModel = session.model;
    const remembered = session.lastFailure && this.accountAllowed(session.lastFailure.accountId, owner) ? session.lastFailure : null;
    const tried = new Set();
    let previous = null, emptyRecoveries = 0, shortOutputRecoveries = 0, toolProtocolRecoveries = 0, nonTransportRecoveries = 0, sameAccountRetries = 0, downgradeBackoffRetries = 0, sameAccountRetryId = null, retryDelayMs = 0, formatRecoveryCode = null, formatRecoveryReason = null, quotaFailures = 0, outcome = null;
    let heldSlot = null;
    let pendingDowngradeError = null;
    const maxAttempts = this.allowAutomaticRecovery || this.allowQuotaFailover || this.allowEmptyResponseFailover ? 4 : 3;
    const runBudgetMs = Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - this.now()) : null;
    try {
      if (signal?.aborted) {
        reservation?.release();
        throw fault('REQUEST_CANCELLED', 499);
      }
      const boundaryRecovery = remembered?.model === model ? remembered : null;
      for (let attempt = 0; attempt < maxAttempts + quotaFailures + downgradeBackoffRetries; attempt++) {
        if (retryDelayMs > 0) {
          const delay = retryDelayMs;
          retryDelayMs = 0;
          try {
            await sleepWithAbort(delay, signal);
          } catch (sleepError) {
            if (heldSlot) {
              const slot = heldSlot;
              heldSlot = null;
              this.#releaseAccount(slot.accountId, slot.stat);
            }
            if (signal?.reason?.code === 'REQUEST_DEADLINE' && pendingDowngradeError) {
              throw pendingDowngradeError;
            }
            throw sleepError;
          }
        }
        if (signal?.aborted) {
          if (heldSlot) {
            const slot = heldSlot;
            heldSlot = null;
            this.#releaseAccount(slot.accountId, slot.stat);
          }
          if (signal?.reason?.code === 'REQUEST_DEADLINE' && pendingDowngradeError) {
            throw pendingDowngradeError;
          }
          throw fault("REQUEST_CANCELLED", 499);
        }
        let account = null;
        let stat = null;
        let preReserved = false;
        const carried = attempt === 0 ? boundaryRecovery : null;

        if (attempt === 0 && reservation) {
          const candidate = this.accounts.list().find(a => a.id === reservation.accountId);
          if (candidate && this.#isStructurallyEligible(candidate, model, eligibility) && (!excludeClearing || !this.#isAccountClearing(candidate.id)) && reservation.adopt()) {
            account = candidate;
            stat = this.stats(account.id);
            preReserved = true;
          } else {
            reservation.release();
          }
          reservation = null;
        }

        if (!account && heldSlot) {
          const alternatives = this.available(model, eligibility).filter(a => !tried.has(a.id));
          if (alternatives.length > 0) {
            // Atomically claim the alternative account's slot BEFORE releasing heldSlot
            // (releasing triggers admission.pump() synchronously, which could otherwise
            // take the alternative's last slot and push its inFlight past 2).
            const alt = this.#selectAccount(alternatives, { preferTierOrder: effectivePreferTierOrder });
            const altStat = this.stats(alt.id);
            altStat.inFlight++;
            account = alt;
            stat = altStat;
            preReserved = true;
            const slot = heldSlot;
            heldSlot = null;
            this.#releaseAccount(slot.accountId, slot.stat);
          } else {
            const candidate = this.accounts.list().find(a => a.id === heldSlot.accountId);
            if (candidate && this.#isStructurallyEligible(candidate, model, eligibility) && (!excludeClearing || !this.#isAccountClearing(candidate.id))) {
              account = candidate;
              stat = heldSlot.stat;
              preReserved = true;
              heldSlot = null;
            } else {
              const slot = heldSlot;
              heldSlot = null;
              this.#releaseAccount(slot.accountId, slot.stat);
              if (pendingDowngradeError) throw pendingDowngradeError;
            }
          }
        }

        if (!account) {
          let choices = this.available(model, eligibility).filter(a => !tried.has(a.id));
          if (!choices.length && sameAccountRetryId) {
            choices = this.available(model, eligibility).filter(a => a.id === sameAccountRetryId);
            sameAccountRetryId = null;
          }
          account = this.#selectAccount(choices, {
            preferredAccountId: preferredId,
            avoidAccountId: carried?.accountId ?? null,
            preferTierOrder: effectivePreferTierOrder,
          });
        }
        if (!account) {
          if (pendingDowngradeError) throw pendingDowngradeError;
          throw (tried.size === 0 ? this.noAccountFault(model, eligibility) : fault("NO_AVAILABLE_ACCOUNTS", 503));
        }
        stat ??= this.stats(account.id);
        tried.add(account.id);
        if (!preReserved) stat.inFlight++;
        stat.requests++; stat.lastUsedAt = this.now();
        this.#telemetry.start(account.id, model, { isRetry: attempt > 0 });
        if (!previous && preferredId && preferredId !== account.id) previous = { id: preferredId,
          reason: previousModel && previousModel !== model ? 'requested_model_changed' : carried?.kind ?? 'account_unavailable' };
        if (previous) {
          const event = { at: this.now(), sessionId: session.id, from: previous.id, to: account.id, reason: previous.reason };
          this.failovers.unshift(event); this.failovers.length = Math.min(100, this.failovers.length); this.onFailover(event);
        }
        let keepSlotForBackoff = false;
        try {
          const result = await execute(account.id, { owner, sessionId: sessionId ?? null, responseSessionId: id, signal, attempt,
            ...(effectivePreferTierOrder === 'high_first' && subscriptionPolicy(account).skipImageUpscale ? { skipImageUpscale: true } : {}),
            failover: previous !== null, failoverReason: previous?.reason ?? null, recoveryCode: formatRecoveryCode, recoveryReason: formatRecoveryReason });
          stat.successes++;
          this.#telemetry.succeed(account.id, model, result);
          outcome = { accountId: account.id, model, lastFailure: null };
          session.turns++;
          return { result, accountId: account.id, sessionId: id };
        } catch (error) {
          const benignPostIdle = error?.postToolIdleStall === true || error?.postOutputIdleStall === true;
          if (!benignPostIdle) {
            stat.failures++;
            this.#telemetry.fail(account.id, model, error);
          } else {
            stat.successes++;
            this.#telemetry.succeed(account.id, model, error?.partialResult ?? {});
            session.turns++;
          }
          const kind = classifyFailure(error);
          if (kind === "auth") this.accounts.invalidate?.(account.id);
          const rawAutomaticKind = this.allowAutomaticRecovery ? automaticRecoveryKind(error, model) : null;
          const recoveryKind = rawAutomaticKind ?? kind;
          const promptTriggeredToolRejection = isTextChatUnsupportedNativeToolError(error);
          // Verified post_tool / post_output idle stalls delivered usable output, and
          // prompt-triggered native-tool rejections are not account-health signals; do not
          // poison sticky session affinity (which would ping-pong accounts and thrash blobCache).
          outcome = {
            accountId: account.id,
            model,
            lastFailure: (!benignPostIdle && !promptTriggeredToolRejection && recoveryKind) ? { accountId: account.id, model, kind: recoveryKind } : null,
          };
          if (benignPostIdle) throw error;
          const hasAlternative = this.available(model, eligibility).some(a => !tried.has(a.id));
          const decision = planRetry(
            {
              error,
              kind,
              rawAutomaticKind,
              verifiedEmpty: isVerifiedEmptyResponse(error, model),
              explicitQuota: isExplicitQuotaFailure(error),
              transientQuotaDowngrade: isTransientQuotaDowngrade(error),
            },
            { attempt, maxAttempts, quotaFailures, emptyRecoveries, shortOutputRecoveries, toolProtocolRecoveries, nonTransportRecoveries, sameAccountRetries, downgradeBackoffRetries, triedCount: tried.size },
            {
              allowFailover: this.allowFailover,
              allowQuotaFailover: this.allowQuotaFailover,
              allowEmptyResponseFailover: this.allowEmptyResponseFailover,
              allowAutomaticRecovery: this.allowAutomaticRecovery,
              maxRecoveryRetries: this.maxRecoveryRetries,
              sameAccountRetryDelayMs: this.sameAccountRetryDelayMs,
              downgradeBackoffRetries: this.downgradeBackoffRetries,
              downgradeBackoffScheduleMs: this.downgradeBackoffScheduleMs,
              downgradeBackoffJitter: this.downgradeBackoffJitter,
              random: this.random,
            },
            { hasAlternative },
          );
          if (decision.action === 'stop') {
            quotaFailures += decision.quotaFailuresDelta ?? 0;
            throw error;
          }
          if (decision.action === 'retry_same' && decision.isDowngradeBackoff) {
            // Do not sleep into a guaranteed REQUEST_DEADLINE (which would turn a
            // retryable 429 into terminal 422 GENERATION_FAILED). Surface 429 now.
            if (Number.isFinite(deadlineAt) && (deadlineAt - this.now()) <= decision.delayMs + MIN_DEADLINE_HEADROOM_MS) {
              throw error;
            }
            // Record short in-memory pacing BEFORE any other slot can jump in, and hold
            // this attempt's slot across sleepWithAbort to eliminate slot stealing.
            this.#setPacing(account.id, model, decision.delayMs);
            keepSlotForBackoff = true;
            heldSlot = { accountId: account.id, stat };
            pendingDowngradeError = error;
          } else if (Number.isFinite(deadlineAt)) {
            const minHeadroomMs = Math.max(1, Math.min(MIN_DEADLINE_HEADROOM_MS, Math.floor(runBudgetMs * 0.1)));
            if ((deadlineAt - this.now()) <= (decision.delayMs ?? 0) + minHeadroomMs) {
              throw error;
            }
          }
          quotaFailures += decision.budgetDelta.quotaFailures;
          emptyRecoveries += decision.budgetDelta.emptyRecoveries;
          shortOutputRecoveries += decision.budgetDelta.shortOutputRecoveries;
          toolProtocolRecoveries += decision.budgetDelta.toolProtocolRecoveries;
          nonTransportRecoveries += decision.budgetDelta.nonTransportRecoveries ?? 0;
          downgradeBackoffRetries += decision.budgetDelta.downgradeBackoffRetries ?? 0;
          if (decision.nextRecoveryCode !== undefined) {
            formatRecoveryCode = decision.nextRecoveryCode;
            formatRecoveryReason = decision.nextRecoveryReason ?? null;
          }
          previous = { id: account.id, ...decision.metadata };
          if (decision.action === 'retry_same') {
            if (!decision.isDowngradeBackoff) {
              sameAccountRetries++;
              sameAccountRetryId = account.id;
            }
            if (decision.delayMs > 0) retryDelayMs = decision.delayMs;
          }
        } finally {
          if (!keepSlotForBackoff) this.#releaseAccount(account.id, stat);
        }
      }
      if (pendingDowngradeError) throw pendingDowngradeError;
      throw fault("NO_AVAILABLE_ACCOUNTS", 503);
    } finally {
      if (reservation) reservation.release();
      if (heldSlot) {
        const slot = heldSlot;
        heldSlot = null;
        this.#releaseAccount(slot.accountId, slot.stat);
      }
      // Newer requests' outcomes win; an older completion cannot restore an old
      // account/failure hint. This is bookkeeping, never an admission condition.
      if (outcome && sequence >= session.outcomeSequence) {
        session.outcomeSequence = sequence;
        const present = this.accounts.list().some(a => a.id === outcome.accountId);
        const usable = present && this.accountAllowed(outcome.accountId, owner);
        session.accountId = usable ? outcome.accountId : null;
        session.model = outcome.model;
        session.lastFailure = usable && outcome.lastFailure && this.accountAllowed(outcome.lastFailure.accountId, owner) ? outcome.lastFailure : null;
      }
      session.activeRequests--; session.inFlight = session.activeRequests > 0;
      session.lastUsedAt = this.now();
      if (key !== null && this.sessions.get(key) === session) {
        this.sessions.delete(key);
        this.sessions.set(key, session);
      }
    }
  }
}
