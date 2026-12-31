import crypto from "node:crypto";
import { fault } from "./oauth-client-defaults.mjs";
import { MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH } from "./native-response-limits.mjs";
import { parseBoundedJson, compileToolPolicy, isCompiledToolPolicy, getCompiledSerializedTools } from "../tool-protocol.mjs";
import { NATIVE_MODELS, MODEL_MODES, CANONICAL_BUILT, canonicalModel, temporaryChatForMode } from "../openai-contract.mjs";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.mjs";
import { buildDeltaProjection, isMediaPart } from "./continuation-prompt.mjs";

export const DEFAULT_MAX_CONTINUATION_ENTRIES = 128;
export const DEFAULT_MAX_CONTINUATION_PER_OWNER = 8;
export const MIN_CONTINUATION_ENTRIES = 1;
export const MAX_CONTINUATION_ENTRIES = 1024;
export const PREFIX_CACHE_MAX_ENTRIES_ENV = "GATEWAY_PREFIX_CACHE_MAX_ENTRIES";
export const PREFIX_CACHE_MAX_PER_OWNER_ENV = "GATEWAY_PREFIX_CACHE_MAX_PER_OWNER";
export const PREFIX_CACHE_IDLE_TTL_MINUTES_ENV = "GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES";
export const PREFIX_CACHE_MAX_AGE_MINUTES_ENV = "GEMINI_PREFIX_CACHE_MAX_AGE_MINUTES";
export const MIN_CONTINUATION_TTL_MINUTES = 1;
export const MAX_CONTINUATION_TTL_MINUTES = 1440;
export const DEFAULT_CONTINUATION_IDLE_TTL_MINUTES = 60;
export const DEFAULT_CONTINUATION_MAX_AGE_MINUTES = 180;
export const DEFAULT_CONTINUATION_IDLE_TTL_MS = DEFAULT_CONTINUATION_IDLE_TTL_MINUTES * 60 * 1000;
export const DEFAULT_CONTINUATION_MAX_AGE_MS = DEFAULT_CONTINUATION_MAX_AGE_MINUTES * 60 * 1000;
export const DEFAULT_MAX_TURNS_PER_CONVERSATION = 64;
export const PREFIX_CACHE_BYPASS_REASONS = Object.freeze([
  "invalid_request",
  "native_search",
  "native_youtube",
  "response_format",
  "unsupported_model",
  "media",
  "tool_id_collision",
  "trailing_assistant",
]);
export { MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH };

function parseBoundedPositiveIntEnv(raw, code, { min = MIN_CONTINUATION_ENTRIES, max = MAX_CONTINUATION_ENTRIES } = {}) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw.trim())) throw fault(code);
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw fault(code);
  }
  return value;
}

export function parsePrefixCacheMaxEntriesEnv(raw) {
  return parseBoundedPositiveIntEnv(raw, "INVALID_PREFIX_CACHE_MAX_ENTRIES");
}

export function parsePrefixCacheMaxPerOwnerEnv(raw) {
  return parseBoundedPositiveIntEnv(raw, "INVALID_PREFIX_CACHE_MAX_PER_OWNER");
}

export function parsePrefixCacheIdleTtlMinutesEnv(raw) {
  return parseBoundedPositiveIntEnv(raw, "INVALID_PREFIX_CACHE_IDLE_TTL_MINUTES", {
    min: MIN_CONTINUATION_TTL_MINUTES,
    max: MAX_CONTINUATION_TTL_MINUTES,
  });
}

export function parsePrefixCacheMaxAgeMinutesEnv(raw) {
  return parseBoundedPositiveIntEnv(raw, "INVALID_PREFIX_CACHE_MAX_AGE_MINUTES", {
    min: MIN_CONTINUATION_TTL_MINUTES,
    max: MAX_CONTINUATION_TTL_MINUTES,
  });
}

export function resolvePrefixCacheTtlOptions(options = undefined) {
  if (options === undefined || options === null) {
    return {
      idleTtlMs: DEFAULT_CONTINUATION_IDLE_TTL_MS,
      maxAgeMs: DEFAULT_CONTINUATION_MAX_AGE_MS,
    };
  }
  if (typeof options !== "object" || Array.isArray(options)) {
    throw fault("INVALID_PREFIX_CACHE_IDLE_TTL_MINUTES");
  }
  const { idleTtlMinutes, maxAgeMinutes } = options;
  if (
    idleTtlMinutes !== undefined &&
    (!Number.isSafeInteger(idleTtlMinutes) || idleTtlMinutes < MIN_CONTINUATION_TTL_MINUTES || idleTtlMinutes > MAX_CONTINUATION_TTL_MINUTES)
  ) {
    throw fault("INVALID_PREFIX_CACHE_IDLE_TTL_MINUTES");
  }
  if (
    maxAgeMinutes !== undefined &&
    (!Number.isSafeInteger(maxAgeMinutes) || maxAgeMinutes < MIN_CONTINUATION_TTL_MINUTES || maxAgeMinutes > MAX_CONTINUATION_TTL_MINUTES)
  ) {
    throw fault("INVALID_PREFIX_CACHE_MAX_AGE_MINUTES");
  }
  const resolvedIdleMinutes = idleTtlMinutes ?? DEFAULT_CONTINUATION_IDLE_TTL_MINUTES;
  const resolvedMaxAgeMinutes = maxAgeMinutes ?? DEFAULT_CONTINUATION_MAX_AGE_MINUTES;
  if (resolvedIdleMinutes > resolvedMaxAgeMinutes) {
    throw fault("INVALID_PREFIX_CACHE_TTL_RANGE");
  }
  return {
    idleTtlMs: resolvedIdleMinutes * 60 * 1000,
    maxAgeMs: resolvedMaxAgeMinutes * 60 * 1000,
  };
}

export function resolvePrefixCacheTtlEnv(env = {}) {
  const idleTtlMinutes = parsePrefixCacheIdleTtlMinutesEnv(env?.[PREFIX_CACHE_IDLE_TTL_MINUTES_ENV]);
  const maxAgeMinutes = parsePrefixCacheMaxAgeMinutesEnv(env?.[PREFIX_CACHE_MAX_AGE_MINUTES_ENV]);
  return resolvePrefixCacheTtlOptions({ idleTtlMinutes, maxAgeMinutes });
}

export function resolvePrefixCacheLimits(limits = undefined) {
  if (limits === undefined || limits === null) {
    return {
      maxEntries: DEFAULT_MAX_CONTINUATION_ENTRIES,
      maxEntriesPerOwner: DEFAULT_MAX_CONTINUATION_PER_OWNER,
    };
  }
  if (typeof limits !== "object" || Array.isArray(limits)) {
    throw fault("INVALID_PREFIX_CACHE_MAX_ENTRIES");
  }
  const { maxEntries, maxEntriesPerOwner } = limits;
  if (
    maxEntries !== undefined &&
    (!Number.isSafeInteger(maxEntries) || maxEntries < MIN_CONTINUATION_ENTRIES || maxEntries > MAX_CONTINUATION_ENTRIES)
  ) {
    throw fault("INVALID_PREFIX_CACHE_MAX_ENTRIES");
  }
  const resolvedMaxEntries = maxEntries ?? DEFAULT_MAX_CONTINUATION_ENTRIES;
  if (
    maxEntriesPerOwner !== undefined &&
    (!Number.isSafeInteger(maxEntriesPerOwner) || maxEntriesPerOwner < MIN_CONTINUATION_ENTRIES || maxEntriesPerOwner > resolvedMaxEntries)
  ) {
    throw fault("INVALID_PREFIX_CACHE_MAX_PER_OWNER");
  }
  const resolvedMaxPerOwner = maxEntriesPerOwner ?? Math.min(DEFAULT_MAX_CONTINUATION_PER_OWNER, resolvedMaxEntries);
  return {
    maxEntries: resolvedMaxEntries,
    maxEntriesPerOwner: resolvedMaxPerOwner,
  };
}

export function resolvePrefixCacheLimitsEnv(env = {}) {
  const maxEntries = parsePrefixCacheMaxEntriesEnv(env[PREFIX_CACHE_MAX_ENTRIES_ENV]);
  const maxEntriesPerOwner = parsePrefixCacheMaxPerOwnerEnv(env[PREFIX_CACHE_MAX_PER_OWNER_ENV]);
  return resolvePrefixCacheLimits({ maxEntries, maxEntriesPerOwner });
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonValue).join(",") + "]";
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJsonValue(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

const GATEWAY_STRICT_TOOL_CALL_ID_RE = /^call([0-9a-f]{24})$/;

function normalizeToolCallIdForPrefixKey(id) {
  if (typeof id !== "string") return "";
  // Canonicalize OpenClaw `toolCallIdMode: "strict"` (`call<24hex>`) back to
  // the gateway's exact emitted `call_<24hex>` form; keep all other caller IDs verbatim.
  return GATEWAY_STRICT_TOOL_CALL_ID_RE.test(id) ? `call_${id.slice(4)}` : id;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export { isMediaPart };

export function messageHasMedia(msg) {
  return Array.isArray(msg?.content) && msg.content.some(isMediaPart);
}

function normalizeContentPartForPrefixKey(part) {
  if (part?.type === "text" || part?.type === "input_text") {
    return { type: "text", text: typeof part.text === "string" ? part.text : "" };
  }
  if (isMediaPart(part)) {
    return { type: part.type, sha256: sha256(String(canonicalJsonValue(part))) };
  }
  return {
    type: String(part?.type || "unknown"),
    sha256: sha256(String(canonicalJsonValue(part ?? null))),
  };
}

function normalizeMessageForPrefixKey(message) {
  const role = message.role;
  const content = Array.isArray(message.content)
    ? message.content.map(normalizeContentPartForPrefixKey)
    : typeof message.content === "string"
      ? message.content
      : "";
  if (role === "tool") {
    return { role, tool_call_id: normalizeToolCallIdForPrefixKey(message.tool_call_id), content };
  }
  if (role === "assistant") {
    const calls = (message.tool_calls ?? []).map((call) => ({
      id: normalizeToolCallIdForPrefixKey(call.id),
      name: call.function.name,
      arguments: canonicalJsonValue(parseBoundedJson(call.function.arguments)),
    }));
    const normalizedContent = calls.length && typeof content === "string" && !content.trim() ? "" : content;
    return calls.length ? { role, content: normalizedContent, tool_calls: calls } : { role, content };
  }
  return { role, content };
}

function hashContinuationPrefix(policyHash, normalizedMessages) {
  const h = crypto.createHash("sha256");
  h.update("v1\0");
  h.update(policyHash);
  for (const msg of normalizedMessages) {
    h.update("\0");
    h.update(JSON.stringify(msg));
  }
  return h.digest("hex");
}

/**
 * Shared single-source-of-truth planner for opt-in stateless-client Robin
 * continuation prefix caching (Gateway & standalone plugins; temporaryChat follows `temporaryChatForMode`).
 */
export function buildContinuationPlan(body, { compiledPolicy } = {}) {
  const makeIneligible = (bypassReason) => ({
    eligible: false,
    bypassReason,
    canHit: false,
    canSeed: false,
    lastAssistantIdx: -1,
    prefixHash: null,
    deltaMessages: null,
    deltaPrompt: null,
    deltaImages: null,
    deltaWire: null,
    fullPromptChars: 0,
    deltaPromptChars: 0,
    computeNextPrefixHash: () => null,
  });
  if (!body || typeof body !== "object") return makeIneligible("invalid_request");
  // `store: false` only declines OpenAI-style stored responses (which this gateway never
  // offers); it does not opt out of the ephemeral RAM continuation cursor. The admin UI
  // discloses that enabling prefix caching reuses cursors for store:false requests.
  if (body.native_search) return makeIneligible("native_search");
  if (body.native_youtube) return makeIneligible("native_youtube");
  if (body.response_format) return makeIneligible("response_format");
  const resolvedModel = canonicalModel(body.model);
  if (!NATIVE_MODELS.includes(resolvedModel)) return makeIneligible("unsupported_model");
  if (!Array.isArray(body.messages) || body.messages.length === 0) return makeIneligible("invalid_request");
  const seenNormalizedCallIds = new Map();
  for (const msg of body.messages) {
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const rawId = call?.id;
        if (typeof rawId !== "string") continue;
        const normId = normalizeToolCallIdForPrefixKey(rawId);
        const prior = seenNormalizedCallIds.get(normId);
        if (prior !== undefined && prior !== rawId) return makeIneligible("tool_id_collision");
        seenNormalizedCallIds.set(normId, rawId);
      }
    }
  }
  const built = body[CANONICAL_BUILT] ?? null;

  let lastAssistantIdx = -1;
  for (let i = body.messages.length - 1; i >= 0; i--) {
    if (body.messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === body.messages.length - 1) return makeIneligible("trailing_assistant");

  const effectivePolicy = compiledPolicy ?? built?.policy;
  const policy = isCompiledToolPolicy(effectivePolicy)
    ? effectivePolicy
    : compileToolPolicy(body.tools ?? [], body.tool_choice ?? "auto", built?.toolLimits);
  const serializedTools = getCompiledSerializedTools(policy) ?? "[]";
  const identities = body[RESPONSE_TOOL_IDENTITIES];
  const policyHash = crypto.createHash("sha256").update(JSON.stringify({
    model: resolvedModel,
    temporaryChat: temporaryChatForMode(resolvedModel === "gemini-auto" ? null : MODEL_MODES[resolvedModel]),
    thinkingLevel: body.thinking_level ?? null,
    parallelToolCalls: body.parallel_tool_calls ?? true,
    tools: serializedTools,
    toolChoice: policy.choice,
    namespaces: identities?.size ? [...identities.entries()] : null,
  })).digest("hex");

  const normalizedAll = body.messages.map(normalizeMessageForPrefixKey);
  const fullPromptChars = typeof built?.messages?.[0]?.content === "string"
    ? Buffer.byteLength(built.messages[0].content, "utf8")
    : 0;

  let canHit = false;
  let prefixHash = null;
  let deltaPrompt = null;
  let deltaMessages = null;
  let deltaImages = null;

  const rawDelta = lastAssistantIdx >= 0 ? body.messages.slice(lastAssistantIdx + 1) : body.messages;
  const deltaRolesSafe = rawDelta.length > 0 && rawDelta.every((m) => m.role === "user" || m.role === "tool");

  if (lastAssistantIdx >= 0 && deltaRolesSafe) {
    const projected = buildDeltaProjection({ body, built, lastAssistantIdx, rawDelta, policy });
    if (projected.canHit) {
      canHit = true;
      prefixHash = hashContinuationPrefix(policyHash, normalizedAll.slice(0, lastAssistantIdx + 1));
      deltaMessages = projected.deltaMessages;
      deltaPrompt = projected.deltaPrompt;
      deltaImages = projected.deltaImages;
    }
  }

  return {
    eligible: true,
    bypassReason: null,
    canHit,
    canSeed: true,
    lastAssistantIdx,
    prefixHash,
    deltaMessages,
    deltaPrompt,
    deltaImages,
    deltaWire: canHit ? { messages: deltaMessages, images: deltaImages } : null,
    fullPromptChars,
    deltaPromptChars: deltaPrompt ? Buffer.byteLength(deltaPrompt, "utf8") : 0,
    computeNextPrefixHash(assistantMessage) {
      if (!assistantMessage || assistantMessage.role !== "assistant") return null;
      return hashContinuationPrefix(policyHash, [...normalizedAll, normalizeMessageForPrefixKey(assistantMessage)]);
    },
  };
}

function validHandle(convId, contBytes) {
  return (
    typeof convId === "string" &&
    convId.length > 0 &&
    convId.length <= MAX_CONVERSATION_ID_LENGTH &&
    Buffer.isBuffer(contBytes) &&
    contBytes.length > 0 &&
    contBytes.length <= MAX_CONTINUATION_BYTES
  );
}

// Bounded, privacy-safe reasons a continuation cursor commit was refused. Only these
// fixed strings ever leave the cache: never a conversation id, prompt or handle bytes.
export const COMMIT_REJECTION_REASONS = Object.freeze(new Set([
  "no_handle",
  "handle_too_large",
  "malformed_handle",
  "output_suppressed",
  "invalid_conv_id",
  "no_next_hash",
  "no_identity",
  "guard_invalid",
  "lease_stale",
  "conv_mismatch",
  "conv_leased",
  "prefix_leased",
  "owner_capacity",
  "global_capacity",
  "expired",
  "aborted",
  "incomplete",
  "disabled",
  "seed_not_armed",
]));

// Name the specific handle defect: a missing handle, one over the 4 KiB cap (long
// conversations grow the opaque 1014 payload), or an unusable conversation id.
function handleRejection(convId, contBytes) {
  if (!Buffer.isBuffer(contBytes) || contBytes.length === 0) return "no_handle";
  if (contBytes.length > MAX_CONTINUATION_BYTES) return "handle_too_large";
  if (typeof convId !== "string" || convId.length === 0 || convId.length > MAX_CONVERSATION_ID_LENGTH) return "invalid_conv_id";
  return "no_handle";
}

/**
 * RAM-only, bounded LRU single-writer leased conversation cursor store for
 * stateless-client Robin continuation prefix caching (temporaryChat follows `temporaryChatForMode`).
 *
 * Security & correctness invariants:
 * - Keys are process-local HMAC-SHA256 digests over (owner, partition, prefixHash).
 * - Strictly 1 head per `conversationId` (no branching/fork reuse of a single cursor).
 * - Synchronous `available -> leased` lock; concurrent forks miss immediately with zero wait.
 * - Late commits after disable, owner revoke, account removal, or generation change are ignored.
 * - Never persists to disk and never exposes hashes, conversationIds, tokens, or prompts in stats.
 */
export class ContinuationCache {
  #secret = crypto.randomBytes(32);
  #byKey = new Map();
  #byConvId = new Map();
  #ownerCounts = new Map();
  #epoch = 0;
  #ownerEpochs = new Map();
  #accountEpochs = new Map();
  #hits = 0;
  #misses = 0;
  #seeds = 0;
  #fallbacks = 0;
  #bypasses = 0;
  #evictions = 0;
  #savedWireBytes = 0;
  #retirements = { idle: 0, maxAge: 0, maxTurns: 0 };
  #commitRejections = new Map();
  #onRetire = null;

  constructor(options = undefined) {
    const resolvedLimits = resolvePrefixCacheLimits(options);
    const {
      idleTtlMs = DEFAULT_CONTINUATION_IDLE_TTL_MS,
      maxAgeMs = DEFAULT_CONTINUATION_MAX_AGE_MS,
      maxTurnsPerConversation = DEFAULT_MAX_TURNS_PER_CONVERSATION,
      now = Date.now,
      onRetire = null,
    } = options ?? {};
    this.maxEntries = resolvedLimits.maxEntries;
    this.maxEntriesPerOwner = resolvedLimits.maxEntriesPerOwner;
    this.idleTtlMs = idleTtlMs;
    this.maxAgeMs = maxAgeMs;
    this.maxTurnsPerConversation = maxTurnsPerConversation;
    this.now = now;
    this.#onRetire = typeof onRetire === "function" ? onRetire : null;
  }

  get epoch() {
    return this.#epoch;
  }

  captureGuard(owner, accountId = null) {
    return {
      epoch: this.#epoch,
      ownerEpoch: owner ? (this.#ownerEpochs.get(owner) ?? 0) : 0,
      accountEpoch: accountId ? (this.#accountEpochs.get(accountId) ?? 0) : null,
    };
  }

  #guardValid(guard, owner, accountId) {
    if (!guard || guard.epoch !== this.#epoch) return false;
    if (owner && guard.ownerEpoch !== (this.#ownerEpochs.get(owner) ?? 0)) return false;
    if (accountId && guard.accountEpoch !== null && guard.accountEpoch !== (this.#accountEpochs.get(accountId) ?? 0)) return false;
    return true;
  }

  #hmac(owner, partition, prefixHash) {
    return crypto
      .createHmac("sha256", this.#secret)
      .update(String(owner))
      .update("\0")
      .update(String(partition ?? ""))
      .update("\0")
      .update(String(prefixHash))
      .digest("hex");
  }

  #expiryReason(entry, now = this.now()) {
    if (entry.turns >= this.maxTurnsPerConversation) return "maxTurns";
    const idleAt = entry.lastUsedAt + this.idleTtlMs;
    const maxAgeAt = entry.createdAt + this.maxAgeMs;
    const idleExpired = now > idleAt;
    const maxAgeExpired = now > maxAgeAt;
    if (idleExpired && maxAgeExpired) return idleAt <= maxAgeAt ? "idle" : "maxAge";
    if (idleExpired) return "idle";
    if (maxAgeExpired) return "maxAge";
    return null;
  }

  #isExpired(entry, now = this.now()) {
    return this.#expiryReason(entry, now) !== null;
  }

  #notifyRetire(accountId, conversationId, reason) {
    if (!this.#onRetire || !accountId || !conversationId) return;
    if (this.#byConvId.has(conversationId)) return;
    try {
      this.#onRetire({ accountId, conversationId, reason });
    } catch {
      // Best-effort retire hook must never disrupt cache state transitions.
    }
  }

  #deleteEntry(entry, countEviction = false, reason = null, { suppressRetire = false } = {}) {
    const existed = this.#byKey.get(entry.key) === entry;
    if (existed) this.#byKey.delete(entry.key);
    const removedConvId = this.#byConvId.get(entry.convId) === entry;
    if (removedConvId) this.#byConvId.delete(entry.convId);
    if (existed) {
      const nextCount = (this.#ownerCounts.get(entry.owner) ?? 1) - 1;
      if (nextCount <= 0) this.#ownerCounts.delete(entry.owner);
      else this.#ownerCounts.set(entry.owner, nextCount);
      if (countEviction) this.#evictions++;
    }
    entry.alive = false;
    if (removedConvId && !suppressRetire && reason) {
      this.#notifyRetire(entry.accountId, entry.convId, reason);
    }
  }

  #purgeExpired(now = this.now()) {
    for (const entry of [...this.#byKey.values()]) {
      if (entry.leased) continue;
      const reason = this.#expiryReason(entry, now);
      if (reason) {
        this.#retirements[reason]++;
        this.#deleteEntry(entry, true, "expired");
      }
    }
  }

  #evictOldest(owner = null) {
    for (const entry of this.#byKey.values()) {
      if (entry.leased) continue;
      if (owner !== null && entry.owner !== owner) continue;
      this.#deleteEntry(entry, true, "evicted");
      return true;
    }
    return false;
  }

  hasActiveConversation(accountId, convId) {
    if (typeof convId !== "string" || !convId) return false;
    const entry = this.#byConvId.get(convId);
    if (!entry || !entry.alive) return false;
    if (accountId !== undefined && accountId !== null && entry.accountId !== accountId) return false;
    if (entry.leased) return true;
    return !this.#isExpired(entry);
  }

  /**
   * Read-only affinity hint for admission/pool selection before acquiring a lease.
   * Returns null if no unleased, unexpired entry exists for this key.
   */
  peekAccountId(owner, partition, prefixHash) {
    if (!owner || !prefixHash) return null;
    const key = this.#hmac(owner, partition, prefixHash);
    const entry = this.#byKey.get(key);
    if (!entry || entry.leased || this.#isExpired(entry)) return null;
    return entry.accountId;
  }

  /**
   * Synchronously acquire an exclusive lease for an existing conversation head.
   * Returns a lease object on hit, or null on miss (never blocks).
   */
  acquireLease({ owner, partition, prefixHash, availableAccountIds }) {
    if (!owner || !prefixHash) {
      this.#misses++;
      return null;
    }
    const now = this.now();
    this.#purgeExpired(now);
    const key = this.#hmac(owner, partition, prefixHash);
    const entry = this.#byKey.get(key);
    if (!entry) {
      this.#misses++;
      return null;
    }
    if (entry.leased) {
      // Concurrent fork on the same prefix: miss immediately, zero lock wait.
      this.#misses++;
      return null;
    }
    const expiryReason = this.#expiryReason(entry, now);
    if (expiryReason) {
      this.#retirements[expiryReason]++;
      this.#deleteEntry(entry, true, "expired");
      this.#misses++;
      return null;
    }
    if (availableAccountIds && !availableAccountIds.has(entry.accountId)) {
      // Bound account is busy/disabled/excluded -> failover via Full Replay without blocking.
      this.#misses++;
      return null;
    }

    entry.leased = true;
    entry.generation++;
    const generation = entry.generation;
    const leaseGuard = this.captureGuard(owner, entry.accountId);
    this.#hits++;

    let finished = false;
    return {
      accountId: entry.accountId,
      convId: entry.convId,
      contBytes: Buffer.from(entry.contBytes),
      turns: entry.turns,
      epoch: leaseGuard.epoch,
      commit: ({ nextPrefixHash, nextContBytes, nextConvId, savedWireBytes = 0, onReject = null } = {}) => {
        if (finished) return false;
        finished = true;
        if (
          !entry.alive ||
          entry.generation !== generation ||
          !this.#guardValid(leaseGuard, owner, entry.accountId) ||
          !nextPrefixHash ||
          !validHandle(nextConvId, nextContBytes) ||
          nextConvId !== entry.convId
        ) {
          // Classify BEFORE #deleteEntry, which sets entry.alive = false: computing the
          // reason afterwards made every rejection collapse into "lease_stale".
          const rejectReason =
            !entry.alive || entry.generation !== generation ? "lease_stale"
              : !this.#guardValid(leaseGuard, owner, entry.accountId) ? "guard_invalid"
              : !nextPrefixHash ? "no_next_hash"
              : !validHandle(nextConvId, nextContBytes) ? handleRejection(nextConvId, nextContBytes)
              : "conv_mismatch";
          if (entry.alive && entry.generation === generation) {
            this.#deleteEntry(entry, false, "invalidated");
          }
          if (typeof onReject === "function") onReject(rejectReason);
          return false;
        }
        const commitNow = this.now();
        const nextTurns = entry.turns + 1;
        // Check expiry BEFORE removing old key from #byKey so #deleteEntry
        // accurately decrements #ownerCounts without leaking owner quota.
        const commitExpiry = commitNow - entry.createdAt > this.maxAgeMs
          ? "maxAge"
          : nextTurns >= this.maxTurnsPerConversation
            ? "maxTurns"
            : null;
        if (commitExpiry) {
          this.#retirements[commitExpiry]++;
          this.#deleteEntry(entry, true, "expired");
          if (Number.isFinite(savedWireBytes) && savedWireBytes > 0) {
            this.#savedWireBytes += Math.floor(savedWireBytes);
          }
          if (typeof onReject === "function") onReject("expired");
          return false;
        }
        const nextKey = this.#hmac(owner, partition, nextPrefixHash);
        const collision = this.#byKey.get(nextKey);
        if (collision && collision !== entry) {
          this.#deleteEntry(collision, true, "replaced");
        }
        this.#byKey.delete(entry.key);
        entry.key = nextKey;
        entry.contBytes = Buffer.from(nextContBytes);
        entry.turns = nextTurns;
        entry.lastUsedAt = commitNow;
        entry.leased = false;
        this.#byKey.set(nextKey, entry);
        if (Number.isFinite(savedWireBytes) && savedWireBytes > 0) {
          this.#savedWireBytes += Math.floor(savedWireBytes);
        }
        return true;
      },
      invalidate: () => {
        if (finished) return;
        finished = true;
        if (entry.alive && entry.generation === generation) {
          this.#deleteEntry(entry, false, "invalidated");
        }
      },
      releaseWithoutCommit: () => {
        if (finished) return;
        finished = true;
        if (entry.alive && entry.generation === generation) {
          entry.leased = false;
        }
      },
    };
  }

  commitSeed({ owner, partition, accountId, nextPrefixHash, contBytes, convId, enabledEpoch = null, guard = null, onReject = null }) {
    let deletedExistingConv = null;
    const reject = (reason) => {
      if (deletedExistingConv) {
        this.#notifyRetire(deletedExistingConv.accountId, deletedExistingConv.convId, "invalidated");
      }
      if (typeof onReject === "function") onReject(reason);
      return false;
    };
    if (guard) {
      if (!this.#guardValid(guard, owner, accountId)) return reject("guard_invalid");
    } else if (enabledEpoch !== this.#epoch) {
      return reject("guard_invalid");
    }
    if (!owner || !accountId) return reject("no_identity");
    if (!nextPrefixHash) return reject("no_next_hash");
    if (!validHandle(convId, contBytes)) return reject(handleRejection(convId, contBytes));
    const now = this.now();
    this.#purgeExpired(now);

    const existingConv = this.#byConvId.get(convId);
    if (existingConv) {
      if (existingConv.leased) return reject("conv_leased");
      this.#deleteEntry(existingConv, false, null, { suppressRetire: true });
      deletedExistingConv = existingConv;
    }

    const key = this.#hmac(owner, partition, nextPrefixHash);
    const existingKey = this.#byKey.get(key);
    if (existingKey) {
      if (existingKey.leased) return reject("prefix_leased");
      this.#deleteEntry(existingKey, false, "replaced");
    }

    while ((this.#ownerCounts.get(owner) ?? 0) >= this.maxEntriesPerOwner) {
      if (!this.#evictOldest(owner)) return reject("owner_capacity");
    }
    while (this.#byKey.size >= this.maxEntries) {
      if (!this.#evictOldest(null)) return reject("global_capacity");
    }

    const entry = {
      key,
      owner,
      partition: partition ?? "",
      accountId,
      convId,
      contBytes: Buffer.from(contBytes),
      createdAt: now,
      lastUsedAt: now,
      turns: 1,
      leased: false,
      generation: 0,
      alive: true,
    };
    this.#byKey.set(key, entry);
    this.#byConvId.set(convId, entry);
    this.#ownerCounts.set(owner, (this.#ownerCounts.get(owner) ?? 0) + 1);
    this.#seeds++;
    return true;
  }

  recordFallback() {
    this.#fallbacks++;
  }

  recordBypass() {
    this.#bypasses++;
  }

  recordCommitRejection(reason) {
    if (typeof reason !== "string" || !COMMIT_REJECTION_REASONS.has(reason)) return;
    this.#commitRejections.set(reason, (this.#commitRejections.get(reason) ?? 0) + 1);
  }

  recordSavedWireBytes(bytes) {
    if (Number.isFinite(bytes) && bytes > 0) this.#savedWireBytes += Math.floor(bytes);
  }

  // Persistent-chat ledger hooks: a conversation is live while any cursor points at it.
  hasConversation(conversationId) {
    return typeof conversationId === "string" && this.#byConvId.has(conversationId);
  }

  evictConversation(conversationId) {
    const entry = this.#byConvId.get(conversationId);
    if (!entry) return false;
    this.#deleteEntry(entry, true);
    return true;
  }

  evictByAccount(accountId) {
    if (!accountId) return 0;
    this.#accountEpochs.set(accountId, (this.#accountEpochs.get(accountId) ?? 0) + 1);
    let removed = 0;
    for (const entry of [...this.#byKey.values()]) {
      if (entry.accountId === accountId) {
        this.#deleteEntry(entry, true, "account_evicted");
        removed++;
      }
    }
    return removed;
  }

  evictByOwner(owner, predicate = null) {
    if (!owner) return 0;
    if (typeof predicate !== "function") {
      this.#ownerEpochs.set(owner, (this.#ownerEpochs.get(owner) ?? 0) + 1);
    }
    let removed = 0;
    for (const entry of [...this.#byKey.values()]) {
      if (entry.owner === owner && (!predicate || predicate(entry))) {
        this.#deleteEntry(entry, true, "owner_evicted");
        removed++;
      }
    }
    return removed;
  }

  clear() {
    this.#epoch++;
    const removed = this.#byKey.size;
    const retired = [...this.#byConvId.values()].map((entry) => ({
      accountId: entry.accountId,
      convId: entry.convId,
    }));
    for (const entry of this.#byKey.values()) entry.alive = false;
    this.#byKey.clear();
    this.#byConvId.clear();
    this.#ownerCounts.clear();
    for (const item of retired) {
      this.#notifyRetire(item.accountId, item.convId, "clear");
    }
    return removed;
  }

  snapshot({ enabled = false, includeAccounts = false } = {}) {
    this.#purgeExpired(this.now());
    let leased = 0;
    const byAccount = includeAccounts ? new Map() : null;
    for (const entry of this.#byKey.values()) {
      if (entry.leased) leased++;
      if (byAccount) {
        let bucket = byAccount.get(entry.accountId);
        if (!bucket) {
          bucket = { accountId: entry.accountId, entries: 0, available: 0, leased: 0, turns: 0 };
          byAccount.set(entry.accountId, bucket);
        }
        bucket.entries++;
        if (entry.leased) bucket.leased++;
        else bucket.available++;
        bucket.turns += entry.turns;
      }
    }
    const entries = this.#byKey.size;
    return {
      enabled: Boolean(enabled),
      entries,
      available: entries - leased,
      maxEntries: this.maxEntries,
      maxEntriesPerOwner: this.maxEntriesPerOwner,
      idleTtlMs: this.idleTtlMs,
      maxAgeMs: this.maxAgeMs,
      maxTurnsPerConversation: this.maxTurnsPerConversation,
      leased,
      hits: this.#hits,
      misses: this.#misses,
      seeds: this.#seeds,
      fallbacks: this.#fallbacks,
      bypasses: this.#bypasses,
      evictions: this.#evictions,
      retirements: { ...this.#retirements },
      ...(this.#commitRejections.size ? { commitRejections: Object.fromEntries(this.#commitRejections) } : {}),
      savedWireBytes: this.#savedWireBytes,
      ...(byAccount
        ? {
            accounts: [...byAccount.values()].sort(
              (a, b) => b.entries - a.entries || a.accountId.localeCompare(b.accountId),
            ),
          }
        : {}),
    };
  }
}
