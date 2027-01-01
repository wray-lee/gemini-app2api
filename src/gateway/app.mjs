import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import crypto from "node:crypto";
import * as protocol from "../native-provider.mjs";
import {
  resolveNativeSearchMaxPromptBytes,
  resolveDefaultThinkingLevelEnv,
  MODEL_MODES,
  temporaryChatForMode,
} from "../openai-contract.mjs";
import { PROMPT_TOOL_LIMITS, resolvePromptToolLimits } from "../prompt-tool-schema.mjs";
import { Security } from "./security.mjs";
import { createUpdateChecker } from "./update-check.mjs";
import {
  openDirectTurn,
  DEFAULT_HTTP2_PING_INTERVAL_MS,
  HTTP2_PING_INTERVAL_ENV,
  parseHttp2PingIntervalEnv,
} from "./native-transport.mjs";
import { resolveMaxRecoveryRetriesEnv } from "./automatic-recovery.mjs";
import {
  clearRuntimeOutboundUserAgent,
  resolveOutboundUserAgent,
  setRuntimeOutboundUserAgent,
} from "./outbound-proxy.mjs";
import { runNativeToolTurn } from "./native-search-diagnostic.mjs";
import { Accounts } from "./accounts.mjs";
import { AccountPool, DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS } from "./pool.mjs";
import {
  AdmissionQueue,
  DEFAULT_MAX_QUEUED_RAW_BYTES,
  DEFAULT_MAX_TOTAL_SOCKETS,
} from "./admission-queue.mjs";
import { ContinuationCache, DEFAULT_CONTINUATION_IDLE_TTL_MS } from "./continuation-cache.mjs";
import { PersistentConversationLedger, PERSISTENT_LEDGER_RETENTION_MARGIN_MS } from "./persistent-conversation-ledger.mjs";
import {
  listAllNativeConversations,
  clearAllNativeConversations,
  deleteNativeConversation,
} from "./native-conversation-cleanup.mjs";
import { createConversationAutoCleanup } from "./conversation-auto-cleanup.mjs";
import { fault } from "./state.mjs";
import { RequestResumption } from "./request-resumption.mjs";
import { QuotaRefreshJobs } from "./quota-refresh-jobs.mjs";
import { NativeDiagnostic } from "./native-diagnostic.mjs";
import { downloadGeneratedImage as defaultDownloadGeneratedImage } from "./native-image-generation.mjs";
import { downloadGeneratedMusic as defaultDownloadGeneratedMusic } from "./native-music-generation.mjs";
import {
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
} from "./native-video-generation.mjs";
import {
  parseChatStreamThoughtsEnv,
  parseStreamToolCallsEnv,
  parseProbeHosts,
  errorPayload,
  json,
  createBodyBudget,
  applySecurityHeaders,
  validateRequestTarget,
  writeErrorResponse,
  isAnthropicMessagesPath,
  writeAnthropicErrorResponse,
  isGeminiApiPath,
  writeGeminiErrorResponse,
} from "./http-utils.mjs";
import { createChatExecutor } from "./chat-execution.mjs";
import { createMediaExecutor } from "./media-execution.mjs";
import { createAdminRouteHandler } from "./admin-routes.mjs";
import { createOpenAiRouteHandler } from "./openai-routes.mjs";
import { createAnthropicRouteHandler } from "./anthropic-routes.mjs";
import { createGeminiRouteHandler } from "./gemini-api-routes.mjs";
import { createMcpHttpHandler } from "./mcp-http.mjs";

export { parseChatStreamThoughtsEnv, parseStreamToolCallsEnv, parseProbeHosts, errorPayload };

const uiRoot = new URL("../admin-v2/", import.meta.url);
function readPackageVersion() {
  try {
    const raw = JSON.parse(
      fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    const v = typeof raw?.version === "string" ? raw.version.trim() : "";
    return v || "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const PACKAGE_VERSION = readPackageVersion();
const assets = new Map([
  ["/admin", "index.html"],
  ["/admin/", "index.html"],
  ["/admin/index.html", "index.html"],
  ["/admin/i18n.js", "i18n.js"],
  ["/admin/state.js", "state.js"],
  ["/admin/demo.js", "demo.js"],
  ["/admin/account-privacy.js", "account-privacy.js"],
  ["/admin/account-cards.js", "account-cards.js"],
  ["/admin/accounts.js", "accounts.js"],
  ["/admin/requests.js", "requests.js"],
  ["/admin/views.js", "views.js"],
  ["/admin/app.js", "app.js"],
  ["/admin/styles.css", "styles.css"],
  ["/admin/logo.png", "logo.png"],
]);

export function createGateway({
  store,
  accounts,
  provider,
  checkUpdates = createUpdateChecker('gateway', { current: PACKAGE_VERSION }),
  openTurn = openDirectTurn,
  uploadImages,
  downloadImages,
  downloadGeneratedImage = defaultDownloadGeneratedImage,
  downloadGeneratedMusic = defaultDownloadGeneratedMusic,
  downloadGeneratedVideo = defaultDownloadGeneratedVideo,
  pollVideoTurn = defaultPollVideoTurn,
  videoPollIntervalMs,
  allowFailover = true,
  allowQuotaFailover = undefined,
  allowEmptyResponseFailover = undefined,
  allowAutomaticRecovery = undefined,
  allowPersistentChat = false,
  defaultReasoningEffort = undefined,
  maxRecoveryRetries = undefined,
  routingAccountIds = null,
  probeHosts = null,
  secureCookies = false,
  publicOrigin = null,
  callbackPort = 18765,
  callbackHost = "127.0.0.1",
  keepaliveHeadersDelayMs = 45000,
  maxInFlightBodyBytes = null,
  deleteConversation = undefined,
  listAllConversations = listAllNativeConversations,
  clearAllConversations = clearAllNativeConversations,
  queueWaitMs = undefined,
  queueMaxPending = undefined,
  maxQueuedRawBytes = DEFAULT_MAX_QUEUED_RAW_BYTES,
  maxTotalSockets = DEFAULT_MAX_TOTAL_SOCKETS,
  downgradeBackoffRetries = undefined,
  downgradeBackoffScheduleMs = DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS,
  downgradeBackoffJitter = 0.15,
  nativeSearchMaxPromptBytes = undefined,
  chatStreamThoughts = undefined,
  streamToolCalls = undefined,
  prefixCacheLimits = undefined,
  toolLimits = undefined,
} = {}) {
  if (!store) throw new TypeError("store required");
  if (typeof allowPersistentChat !== "boolean") {
    throw fault("INVALID_PERSISTENT_CHAT", 400);
  }
  if (provider && provider.persistentChat === true && !allowPersistentChat) {
    throw fault("PROVIDER_PERSISTENT_CHAT_MISMATCH");
  }
  if (chatStreamThoughts !== undefined && typeof chatStreamThoughts !== "boolean") {
    throw fault("INVALID_CHAT_STREAM_THOUGHTS", 400);
  }
  if (streamToolCalls !== undefined && typeof streamToolCalls !== "boolean") {
    throw fault("INVALID_STREAM_TOOL_CALLS", 400);
  }
  const effectiveNativeSearchMaxPromptBytes = resolveNativeSearchMaxPromptBytes(
    nativeSearchMaxPromptBytes ?? process.env.GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES,
  );
  const effectiveToolLimits = toolLimits === undefined ? undefined : resolvePromptToolLimits(toolLimits);
  if (queueWaitMs !== undefined && (!Number.isSafeInteger(queueWaitMs) || (queueWaitMs !== 0 && (queueWaitMs < 100 || queueWaitMs > 90000)))) {
    throw fault("INVALID_QUEUE_WAIT_MS");
  }
  if (queueMaxPending !== undefined && (!Number.isSafeInteger(queueMaxPending) || queueMaxPending < 1 || queueMaxPending > 32)) {
    throw fault("INVALID_QUEUE_MAX_PENDING");
  }
  if (downgradeBackoffRetries !== undefined && (!Number.isSafeInteger(downgradeBackoffRetries) || downgradeBackoffRetries < 0 || downgradeBackoffRetries > 2)) {
    throw fault("INVALID_DOWNGRADE_BACKOFF_RETRIES");
  }
  const hasStoredSetting = (key) => Object.hasOwn(store.data?.settings || {}, key);
  const startupQuotaFailover = allowQuotaFailover ?? store.quotaFailoverDefault;
  const startupEmptyResponseFailover = allowEmptyResponseFailover ?? store.emptyResponseFailoverDefault;
  const startupAutomaticRecovery = allowAutomaticRecovery ?? store.automaticRecoveryDefault;
  const liveValidationLocked =
    allowFailover === false &&
    startupQuotaFailover !== true &&
    startupEmptyResponseFailover !== true &&
    startupAutomaticRecovery !== true;
  const liveQueueWaitMs = () => (queueWaitMs !== undefined && !hasStoredSetting("queueWaitMs") ? queueWaitMs : store.settings().queueWaitMs);
  const liveQueueMaxPending = () => (queueMaxPending !== undefined && !hasStoredSetting("queueMaxPending") ? queueMaxPending : store.settings().queueMaxPending);
  const liveDowngradeBackoffRetries = () => (downgradeBackoffRetries !== undefined && !hasStoredSetting("downgradeBackoffRetries") ? downgradeBackoffRetries : store.settings().downgradeBackoffRetries);
  const liveChatStreamThoughts = () =>
    hasStoredSetting("chatStreamThoughts")
      ? store.settings().chatStreamThoughts === true
      : chatStreamThoughts !== undefined
        ? chatStreamThoughts === true
        : store.settings().chatStreamThoughts === true;
  const liveStreamToolCalls = () =>
    hasStoredSetting("streamToolCalls")
      ? store.settings().streamToolCalls === true
      : streamToolCalls !== undefined
        ? streamToolCalls === true
        : store.settings().streamToolCalls === true;
  const liveQuotaFailover = () =>
    liveValidationLocked
      ? false
      : hasStoredSetting("quotaFailoverEnabled")
        ? store.settings().quotaFailoverEnabled === true
        : startupQuotaFailover !== undefined
          ? startupQuotaFailover === true
          : store.settings().quotaFailoverEnabled === true;
  const liveEmptyResponseFailover = () =>
    liveValidationLocked
      ? false
      : hasStoredSetting("emptyResponseFailoverEnabled")
        ? store.settings().emptyResponseFailoverEnabled === true
        : startupEmptyResponseFailover !== undefined
          ? startupEmptyResponseFailover === true
          : store.settings().emptyResponseFailoverEnabled === true;
  const liveAutomaticRecovery = () =>
    liveValidationLocked
      ? false
      : hasStoredSetting("automaticRecoveryEnabled")
        ? store.settings().automaticRecoveryEnabled === true
        : startupAutomaticRecovery !== undefined
          ? startupAutomaticRecovery === true
          : store.settings().automaticRecoveryEnabled === true;
  const liveDefaultThinkingLevel = () => {
    const storedEffort = hasStoredSetting("defaultReasoningEffort")
      ? String(store.settings().defaultReasoningEffort || "").trim().toLowerCase()
      : "";
    if (storedEffort) return resolveDefaultThinkingLevelEnv(process.env, storedEffort);
    return resolveDefaultThinkingLevelEnv(process.env, defaultReasoningEffort);
  };
  const THINKING_LEVEL_LABELS = Object.freeze({ 0: "none", 1: "low", 2: "high", 4: "medium" });
  const VALID_EFFORT_LABELS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
  const liveEffectiveDefaultReasoningEffort = () => {
    for (const candidate of [
      hasStoredSetting("defaultReasoningEffort") ? store.settings().defaultReasoningEffort : "",
      defaultReasoningEffort,
      process.env.GEMINI_DEFAULT_REASONING_EFFORT,
    ]) {
      if (typeof candidate === "string") {
        const trimmed = candidate.trim().toLowerCase();
        if (VALID_EFFORT_LABELS.has(trimmed)) return trimmed;
        if (trimmed === "off") return "none";
      }
    }
    return THINKING_LEVEL_LABELS[liveDefaultThinkingLevel()] || "high";
  };
  const liveMaxRecoveryRetries = () => {
    if (hasStoredSetting("maxRecoveryRetries") && store.settings().maxRecoveryRetries !== null) {
      return store.settings().maxRecoveryRetries;
    }
    return resolveMaxRecoveryRetriesEnv(process.env, maxRecoveryRetries);
  };
  const resolvedHttp2PingIntervalMs = (() => {
    try {
      return parseHttp2PingIntervalEnv(process.env[HTTP2_PING_INTERVAL_ENV]) ?? DEFAULT_HTTP2_PING_INTERVAL_MS;
    } catch {
      return DEFAULT_HTTP2_PING_INTERVAL_MS;
    }
  })();
  const normalizedProbeHosts = parseProbeHosts(probeHosts);
  const startedAt = Date.now(),
    requests = [],
    audit = [];
  let active = 0,
    inFlightBodyBytes = 0,
    totalRequests = 0,
    totalErrors = 0,
    closing = false,
    // A settings write during in-flight work defers cache invalidation to the
    // first idle moment instead of disturbing accepted requests.
    settingsInvalidationPending = false,
    origin = publicOrigin;
  const controllers = new Set(),
    inFlightTasks = new Set();
  let admission = null;
  const activeTurnConvIds = new Set();
  const activeTurnsByAccount = new Map();
  const activeClearAccounts = new Set();
  let persistentLedger = null;
  const state = {
    isClosing: () => closing,
    getActive: () => active,
    incTotalRequests: () => { totalRequests++; },
    incTotalErrors: () => { totalErrors++; },
    requests,
    controllers,
    inFlightTasks,
    activeTurnConvIds,
    activeTurnsByAccount,
    activeClearAccounts,
  };
  const getAccountAccessToken = (accId) =>
    typeof accounts?.getValidAccessToken === "function"
      ? accounts.getValidAccessToken(accId)
      : provider?.authManager?.getValidAccessToken?.(accId);
  const effectiveDeleteConversation =
    deleteConversation ??
    (openTurn === openDirectTurn && !provider ? deleteNativeConversation : async () => ({ ok: true }));
  const conversationAutoCleanup = createConversationAutoCleanup({
    isEnabled: () => store.settings().autoDeleteConversations === true,
    isActiveConvId: (accId, convId) =>
      continuationCache.hasActiveConversation(accId, convId) ||
      activeTurnConvIds.has(`${accId}:${convId}`) ||
      Boolean(persistentLedger?.hasActiveConversation(accId, convId)),
    deleteConversation: effectiveDeleteConversation,
  });
  const continuationCache = new ContinuationCache({
    ...(prefixCacheLimits || {}),
    onRetire: ({ accountId, conversationId }) => {
      if (!persistentLedger && accountId && conversationId) {
        conversationAutoCleanup.enqueue(accountId, conversationId);
      }
    },
  });
  const persistentRetentionTtlMs = DEFAULT_CONTINUATION_IDLE_TTL_MS + PERSISTENT_LEDGER_RETENTION_MARGIN_MS;
  if (allowPersistentChat) {
    persistentLedger = new PersistentConversationLedger({
      directory: store.directory,
      retentionTtlMs: persistentRetentionTtlMs,
      getAccessToken: (accountId) => accounts.getValidAccessToken(accountId),
      accountExists: (accountId) => accounts.list().some((a) => a.id === accountId),
      isLiveConversation: (conversationId) => continuationCache.hasConversation(conversationId),
      evictConversation: (conversationId) => { continuationCache.evictConversation(conversationId); },
      ...(deleteConversation ? { deleteConversation } : {}),
    });
  }
  const auditEvent = (action, target = null) => {
    audit.unshift({ id: crypto.randomUUID(), at: Date.now(), action, target });
    audit.length = Math.min(audit.length, 200);
    if (target && ["account.updated", "account.removed", "account.login"].includes(action)) {
      continuationCache.evictByAccount(target);
      if (action === "account.removed") conversationAutoCleanup.removeAccount(target);
    } else if (target && action === "key.revoked") {
      continuationCache.evictByOwner(target);
    }
    admission?.pump();
  };
  accounts ??= new Accounts(store, {
    callbackPort,
    callbackHost,
    onChange: auditEvent,
  });
  persistentLedger?.start();
  const persistentDispatch = new AsyncLocalStorage();
  const recordPersistentConversation = (accountId, conversationId) => {
    try {
      persistentLedger.record(accountId, conversationId);
    } finally {
      if (persistentLedger.hasActiveConversation(accountId, conversationId)) persistentDispatch.getStore()?.add(conversationId);
    }
  };
  if (provider && allowPersistentChat && persistentLedger) {
    // A caller-injected provider must capture persistent ids into the ledger
    // exactly like the built-in one; wrap its observer instead of losing ids.
    const injectedObserver = typeof provider.onConversationObserved === "function"
      ? provider.onConversationObserved
      : null;
    provider.onConversationObserved = (accountId, conversationId) => {
      recordPersistentConversation(accountId, conversationId);
      injectedObserver?.(accountId, conversationId);
    };
  }
  provider ??= new protocol.NativeDirectProvider(accounts, {
    openTurn,
    uploadImages,
    downloadImages,
    ...(deleteConversation ? { deleteConversation } : {}),
    nativeToolRunner: runNativeToolTurn,
    persistentChat: allowPersistentChat,
    ...(persistentLedger ? { onConversationObserved: recordPersistentConversation } : {}),
    timeoutMs: store.settings().timeoutMs,
    continuation: store.settings().continuation,
    maxSessions: store.settings().maxSessions,
    sessionTtlMs: store.settings().sessionTtlMs,
  });
  const pool = new AccountPool(accounts, {
    settings: () => store.settings(),
    allowFailover,
    allowQuotaFailover: liveQuotaFailover(),
    allowEmptyResponseFailover: liveEmptyResponseFailover(),
    allowAutomaticRecovery: liveAutomaticRecovery(),
    getAllowQuotaFailover: liveQuotaFailover,
    getAllowEmptyResponseFailover: liveEmptyResponseFailover,
    getAllowAutomaticRecovery: liveAutomaticRecovery,
    maxRecoveryRetries: liveMaxRecoveryRetries(),
    getMaxRecoveryRetries: liveMaxRecoveryRetries,
    downgradeBackoffRetries: liveDowngradeBackoffRetries(),
    getDowngradeBackoffRetries: liveDowngradeBackoffRetries,
    downgradeBackoffScheduleMs,
    downgradeBackoffJitter,
    routingAccountIds,
    isAccountClearing: (id) => activeClearAccounts.has(id),
    getOwnerAllowedAccountIds: (owner) => store.allowedAccountIdsForOwner(owner),
    onFailover: () => auditEvent("request.failover"),
    onCapacityChange: () => admission?.pump(),
  });
  // ---- active turn slot + deferred session invalidation (single source of truth) ----
  // Three sites share this accounting: the AdmissionQueue grant (admission-queue
  // #createGrant), the inline /v1 turn (execute) and committed native media
  // (executeCommittedNativeMedia). Keep it in one place: the deferred
  // provider-session invalidation must only flush once the last accepted turn has
  // finished, and `admission.pump()` must run after the slot is free.
  const acquireTurnSlot = () => {
    active++;
  };
  // `pump: false` is for the queue grant, whose release() pumps after decActive()
  // and after the per-account slot reservation has been released.
  const releaseTurnSlot = ({ pump = true } = {}) => {
    active--;
    if (!active && settingsInvalidationPending) {
      settingsInvalidationPending = false;
      provider.sessions?.clear();
    }
    if (pump) admission.pump();
  };
  const slotControls = { acquireTurnSlot, releaseTurnSlot };
  // Admin mutations that change credentials or routing either clear provider
  // sessions now or wait for the last accepted turn to finish.
  const invalidateProviderSessions = () => {
    if (active) settingsInvalidationPending = true;
    else provider.sessions?.clear();
  };
  admission = new AdmissionQueue({
    queueWaitMs: liveQueueWaitMs(),
    maxPending: liveQueueMaxPending(),
    getQueueWaitMs: liveQueueWaitMs,
    getMaxPending: liveQueueMaxPending,
    maxQueuedBytes: maxQueuedRawBytes,
    maxTotalSockets,
    getActive: () => active,
    incActive: acquireTurnSlot,
    decActive: () => releaseTurnSlot({ pump: false }),
    getMaxConcurrent: () => store.settings().maxConcurrent,
    // Admission only serves chat/Responses (published models), never media routing keys.
    hasEligibleAccount: (model, owner) => pool.hasEligibleAccount(model, { owner, publishedModel: model }),
    noEligibleFault: (model, owner) => pool.noAccountFault(model, { owner, publishedModel: model }),
    tryReserveAccount: (model, selectionHint, owner) => {
      const canonical = protocol.canonicalModel(model);
      const excludeClearing = !temporaryChatForMode(canonical === "gemini-auto" ? null : MODEL_MODES[canonical]);
      return pool.reserveSlot(model, selectionHint, { owner, publishedModel: model, excludeClearing });
    },
  });
  const quotaRefreshJobs = new QuotaRefreshJobs(accounts, {
    onComplete: job => auditEvent('quota.batch.' + job.status, job.id),
  });
  const security = new Security(store, { secureCookies });
  const resumption = new RequestResumption({
    maxEntries: Math.min(64, store.settings().maxSessions),
    ownerScope: (owner) => [owner, store.allowedAccountIdsForOwner(owner)],
  });
  const nativeDiagnostic = new NativeDiagnostic(store.directory);
  const uaOwner = Symbol("gateway-ua");
  const syncOutboundUserAgent = (ua) => {
    const trimmed = typeof ua === "string" ? ua.trim() : "";
    if (trimmed) setRuntimeOutboundUserAgent(trimmed, uaOwner);
    else clearRuntimeOutboundUserAgent(uaOwner);
  };
  if (store.settings().outboundUserAgent) {
    syncOutboundUserAgent(store.settings().outboundUserAgent);
  }
  const effectiveSettings = () => {
    const pcSnap = continuationCache.snapshot({ enabled: store.settings().prefixCacheEnabled === true });
    const activeToolLimits = effectiveToolLimits ?? PROMPT_TOOL_LIMITS;
    const rp = pool.routingPolicy();
    return {
      ...store.settings(),
      effectiveOutboundUserAgent: resolveOutboundUserAgent(),
      effectiveDefaultReasoningEffort: liveEffectiveDefaultReasoningEffort(),
      effectiveMaxRecoveryRetries: liveMaxRecoveryRetries(),
      chatStreamThoughts: liveChatStreamThoughts(),
      streamToolCalls: liveStreamToolCalls(),
      quotaFailoverEnabled: liveQuotaFailover(),
      emptyResponseFailoverEnabled: liveEmptyResponseFailover(),
      automaticRecoveryEnabled: liveAutomaticRecovery(),
      liveValidationLocked,
      queueWaitMs: liveQueueWaitMs(),
      queueMaxPending: liveQueueMaxPending(),
      downgradeBackoffRetries: liveDowngradeBackoffRetries(),
      runtimeFacts: {
        prefixCacheMaxEntries: pcSnap.maxEntries,
        prefixCacheMaxPerOwner: pcSnap.maxEntriesPerOwner,
        prefixCacheIdleTtlMinutes: Math.round((pcSnap.idleTtlMs ?? 3600000) / 60000),
        prefixCacheMaxAgeMinutes: Math.round((pcSnap.maxAgeMs ?? 10800000) / 60000),
        maxTools: activeToolLimits.tools,
        maxToolDeclarationBytes: activeToolLimits.declarationBytes,
        nativeSearchMaxPromptBytes: effectiveNativeSearchMaxPromptBytes,
        http2PingIntervalMs: resolvedHttp2PingIntervalMs,
        routingPolicyMode: rp.mode,
        configuredAccountCount: rp.configuredAccountCount,
      },
      ...(server.listening
        ? { port: server.address().port, host: server.address().address }
        : {}),
    };
  };
  const ready = (owner) =>
    !closing &&
    !!store.data.profile &&
    (pool.available("gemini-neon", { owner }).length > 0 ||
      (admission.enabled() && admission.canAcceptMore(0) && pool.hasEligibleAccount("gemini-neon", { owner })));
  const availability = (owner) => {
    const eligible = pool.available("gemini-neon", { owner });
    const verified = eligible.filter(
      (a) => a.modelStates?.["gemini-neon"]?.state === "verified",
    ).length;
    return {
      defaultModel: "gemini-neon",
      eligibleAccounts: eligible.length,
      verifiedAccounts: verified,
      upstreamVerified: verified > 0,
      automaticModelProbes: false,
      routingPolicy: pool.routingPolicy(),
    };
  };
  const overview = () => {
    const times = requests.map((r) => r.durationMs).sort((a, b) => a - b),
      quantile = (p) =>
        times.length
          ? times[Math.min(times.length - 1, Math.floor(times.length * p))]
          : 0;
    return {
      version: PACKAGE_VERSION,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      mode: "native-direct",
      toolProtocol: "prompt",
      generalFailoverDisabled: !allowFailover,
      quotaFailoverEnabled: pool.allowQuotaFailover,
      emptyResponseFailoverEnabled: pool.allowEmptyResponseFailover,
      automaticRecoveryEnabled: pool.allowAutomaticRecovery,
      requestResumption: { enabled: pool.allowAutomaticRecovery, ...resumption.snapshot() },
      trafficShaping: {
        queueEnabled: admission.enabled(),
        downgradeBackoffRetries: pool.downgradeBackoffRetries,
        ...admission.snapshot(),
      },
      prefixCache: {
        ...continuationCache.snapshot({ enabled: store.settings().prefixCacheEnabled === true }),
        autoCleanup: conversationAutoCleanup.snapshot(),
      },
      persistentChat: persistentLedger ? persistentLedger.snapshot() : { enabled: false, size: 0, deleted: 0, failed: 0, dropped: 0, inFlight: 0 },
      quotaRefresh: quotaRefreshJobs.summary(),
      ready: ready(),
      availability: availability(),
      metrics: {
        requests: totalRequests,
        errors: totalErrors,
        active,
        queued: admission.size,
        successRate: totalRequests
          ? Math.round((100 * (totalRequests - totalErrors)) / totalRequests)
          : 100,
        p50Ms: quantile(0.5),
        p95Ms: quantile(0.95),
      },
      accounts: pool.snapshotAccounts(),
      sessions: pool.listSessions(),
      failovers: [...pool.failovers],
      requests: [...requests],
      audit: [...audit],
      models: protocol.NATIVE_MODELS,
      modelTelemetry: pool.modelTelemetry(),
      settings: effectiveSettings(),
      keyCount: store.listKeys().filter((k) => !k.revokedAt).length,
    };
  };
  const sharedCtx = {
    store, accounts, provider, pool, security, admission,
    continuationCache, conversationAutoCleanup, getAccountAccessToken,
    slotControls, state,
  };
  const { execute, normalizeGatewayBody, assertPromptByteLimit } = createChatExecutor({
    ...sharedCtx, nativeDiagnostic, effectiveNativeSearchMaxPromptBytes,
    effectiveToolLimits, getDefaultThinkingLevel: liveDefaultThinkingLevel,
    getChatStreamThoughts: liveChatStreamThoughts, keepaliveHeadersDelayMs,
    getStreamToolCalls: liveStreamToolCalls,
    persistentLedger, persistentDispatch,
  });
  const { executeImageGeneration, executeMusicGeneration, executeVideoGeneration } = createMediaExecutor({
    ...sharedCtx, openTurn, uploadImages, downloadGeneratedImage, downloadGeneratedMusic,
    downloadGeneratedVideo, pollVideoTurn, videoPollIntervalMs, effectiveDeleteConversation,
    assertPromptByteLimit,
  });
  const handleAdminRoute = createAdminRouteHandler({
    ...sharedCtx, quotaRefreshJobs, checkUpdates, listAllConversations, clearAllConversations,
    auditEvent, invalidateProviderSessions, syncOutboundUserAgent, effectiveSettings, overview, execute,
    liveValidationLocked,
  });
  const handleOpenAiRoute = createOpenAiRouteHandler({
    ...sharedCtx, resumption, getAllowAutomaticRecovery: liveAutomaticRecovery, assertPromptByteLimit,
    normalizeGatewayBody, execute, executeImageGeneration, executeMusicGeneration,
    executeVideoGeneration,
  });
  const handleAnthropicRoute = createAnthropicRouteHandler({
    ...sharedCtx, resumption, getAllowAutomaticRecovery: liveAutomaticRecovery, assertPromptByteLimit,
    normalizeGatewayBody, execute,
  });
  const handleGeminiRoute = createGeminiRouteHandler({
    ...sharedCtx, resumption, getAllowAutomaticRecovery: liveAutomaticRecovery, assertPromptByteLimit,
    normalizeGatewayBody, execute,
  });
  const handleMcpHttp = createMcpHttpHandler({
    ...sharedCtx, overview,
    quotaSummaryContext: (owner) => ({ version: PACKAGE_VERSION, ready: ready(owner), availability: availability(owner) }),
    packageVersion: PACKAGE_VERSION, execute,
    executeImageGeneration, executeMusicGeneration, executeVideoGeneration,
  });
  const server = http.createServer(async (req, res) => {
    const bodyBudget = createBodyBudget({
      getLimit: () =>
        Number.isSafeInteger(maxInFlightBodyBytes) && maxInFlightBodyBytes > 0
          ? maxInFlightBodyBytes
          : Math.max(256 * 1024 * 1024, store.settings().maxBodyBytes * 2),
      getInFlight: () => inFlightBodyBytes,
      setInFlight: (next) => { inFlightBodyBytes = next; },
    });
    applySecurityHeaders(res);
    try {
      const { url, p, isAdminHost, adminAllowedOrigins } = validateRequestTarget(
        req,
        origin,
        normalizedProbeHosts,
      );
      if (req.method === "GET" && p === "/health")
        return json(res, {
          status: "ok",
          version: PACKAGE_VERSION,
          mode: "native-direct",
          toolProtocol: "prompt",
          liveValidation: !allowFailover && !pool.allowQuotaFailover && !pool.allowEmptyResponseFailover && !pool.allowAutomaticRecovery,
          generalFailoverDisabled: !allowFailover,
          quotaFailoverEnabled: pool.allowQuotaFailover,
          emptyResponseFailoverEnabled: pool.allowEmptyResponseFailover,
          automaticRecoveryEnabled: pool.allowAutomaticRecovery,
        });
      if (req.method === "GET" && p === "/ready")
        return json(
          res,
          {
            ready: ready(),
            ...availability(),
            reason: ready()
              ? null
              : closing
                ? "SHUTTING_DOWN"
                : !store.data.profile || accounts.list().length === 0
                  ? "ACCOUNT_OR_PROFILE_REQUIRED"
                  : "NO_ELIGIBLE_ACCOUNTS",
          },
          ready() ? 200 : 503,
        );
      if (req.method === "GET" && (p === "/" || p === "/admin")) {
        res.writeHead(302, { Location: "/admin/" + url.search });
        res.end();
        return;
      }
      if (req.method === "GET" && assets.has(p)) {
        const filename = assets.get(p);
        let bytes;
        try {
          bytes = fs.readFileSync(new URL(filename, uiRoot));
        } catch {
          throw fault("ADMIN_ASSET_UNAVAILABLE", 503);
        }
        res.writeHead(200, {
          "Content-Type": filename.endsWith(".html")
            ? "text/html; charset=utf-8"
            : filename.endsWith(".js")
              ? "text/javascript; charset=utf-8"
              : filename.endsWith(".png")
                ? "image/png"
                : "text/css; charset=utf-8",
        });
        res.end(bytes);
        return;
      }
      if (p.startsWith("/admin/api/")) {
        return await handleAdminRoute(req, res, { p, adminAllowedOrigins, isAdminHost, bodyBudget });
      }
      if (p === "/v1beta/models" || p.startsWith("/v1beta/models/")) {
        return await handleGeminiRoute(req, res, { p, url, bodyBudget });
      }
      if (p === "/v1/messages" || p.startsWith("/v1/messages/")) {
        return await handleAnthropicRoute(req, res, { p, url, bodyBudget });
      }
      if (p.startsWith("/v1/")) {
        return await handleOpenAiRoute(req, res, { p, url, bodyBudget });
      }
      if (p === "/mcp") {
        return await handleMcpHttp(req, res, { url, adminAllowedOrigins, bodyBudget });
      }
      throw fault("ENDPOINT_NOT_FOUND", 404);
    } catch (error) {
      if (isGeminiApiPath(req.url)) writeGeminiErrorResponse(res, error);
      else if (isAnthropicMessagesPath(req.url)) writeAnthropicErrorResponse(res, error);
      else writeErrorResponse(res, error);
    } finally {
      bodyBudget.release();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;
  server.maxConnections = 128;
  return {
    server,
    store,
    accounts,
    quotaRefreshJobs,
    provider,
    pool,
    persistentLedger,
    security,
    overview,
    async listen({
      host = store.settings().host,
      port = store.settings().port,
    } = {}) {
      if (!security.adminAuthRequired) {
        const loopbacks = ["127.0.0.1", "::1", "localhost"];
        let originUrl = null;
        try { originUrl = publicOrigin ? new URL(publicOrigin) : null; } catch { throw fault("ADMIN_PASSWORD_REQUIRED_FOR_REMOTE", 503); }
        if (!loopbacks.includes(host) || (originUrl && (!["http:", "https:"].includes(originUrl.protocol) || ![...loopbacks, "[::1]"].includes(originUrl.hostname))))
          throw fault("ADMIN_PASSWORD_REQUIRED_FOR_REMOTE", 503);
      }
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (!origin) {
        const addr = server.address();
        origin = `http://${host.includes(":") ? "[" + host + "]" : host === "0.0.0.0" ? "127.0.0.1" : host}:${addr.port}`;
      }
      return origin;
    },
    async close() {
      closing = true;
      clearRuntimeOutboundUserAgent(uaOwner);
      continuationCache.clear();
      admission.close();
      pool.close();
      for (const c of controllers) c.abort(fault('SERVER_SHUTDOWN', 503));
      resumption.close();
      await quotaRefreshJobs.close();
      const shutdownTokens = new Map();
      if (accounts?.access && typeof accounts.access.entries === "function") {
        const nowMs = Date.now();
        for (const [accId, entry] of accounts.access.entries()) {
          if (typeof entry?.token === "string" && entry.token && entry.expiresAt > nowMs) {
            shutdownTokens.set(accId, entry.token);
          }
        }
      }
      const accountsDrain = persistentLedger ? null : Promise.resolve(accounts.close());
      server.closeIdleConnections();
      await new Promise((resolve) => {
        const timer = setTimeout(() => server.closeAllConnections(), 1500);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await Promise.allSettled([...(accountsDrain ? [accountsDrain] : []), ...inFlightTasks]);
      if (persistentLedger) {
        try {
          await persistentLedger.stop();
        } finally {
          await accounts.close();
        }
      }
      await conversationAutoCleanup.flush({
        getAccessToken: (accId) => shutdownTokens.get(accId) ?? null,
        timeoutMs: 2500,
      }).catch(() => {});
    },
  };
}
