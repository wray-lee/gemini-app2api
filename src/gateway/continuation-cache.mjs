import crypto from "node:crypto";
import { fault } from "./oauth-client-defaults.mjs";
import { MAX_CONTINUATION_BYTES, MAX_CONVERSATION_ID_LENGTH } from "./native-response-limits.mjs";
import { parseBoundedJson, compileToolPolicy, isCompiledToolPolicy, getCompiledSerializedTools, formatCallerToolResult, buildToolInstruction } from "../tool-protocol.mjs";
import { NATIVE_MODELS, PROMPT_MAX_BYTES, CANONICAL_BUILT, canonicalModel, buildToolTailReminder } from "../openai-contract.mjs";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.mjs";

export const DEFAULT_MAX_CONTINUATION_ENTRIES = 128;
export const DEFAULT_MAX_CONTINUATION_PER_OWNER = 8;
export const MIN_CONTINUATION_ENTRIES = 1;
export const MAX_CONTINUATION_ENTRIES = 1024;
export const PREFIX_CACHE_MAX_ENTRIES_ENV = "GATEWAY_PREFIX_CACHE_MAX_ENTRIES";
export const PREFIX_CACHE_MAX_PER_OWNER_ENV = "GATEWAY_PREFIX_CACHE_MAX_PER_OWNER";
export const DEFAULT_CONTINUATION_IDLE_TTL_MS = 25 * 60 * 1000;
export const DEFAULT_CONTINUATION_MAX_AGE_MS = 60 * 60 * 1000;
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

function parseBoundedPositiveIntEnv(raw, code) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw.trim())) throw fault(code);
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < MIN_CONTINUATION_ENTRIES || value > MAX_CONTINUATION_ENTRIES) {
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

function normalizeMessageForPrefixKey(message) {
  const role = message.role;
  const content = typeof message.content === "string" ? message.content : "";
  if (role === "tool") {
    return { role, tool_call_id: normalizeToolCallIdForPrefixKey(message.tool_call_id), content };
  }
  if (role === "assistant") {
    const calls = (message.tool_calls ?? []).map((call) => ({
      id: normalizeToolCallIdForPrefixKey(call.id),
      name: call.function.name,
      arguments: canonicalJsonValue(parseBoundedJson(call.function.arguments)),
    }));
    const normalizedContent = calls.length && !content.trim() ? "" : content;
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
  if (resolvedModel === "gemini-auto" || !NATIVE_MODELS.includes(resolvedModel)) return makeIneligible("unsupported_model");
  if (!Array.isArray(body.messages) || body.messages.length === 0) return makeIneligible("invalid_request");
  const seenNormalizedCallIds = new Map();
  for (const msg of body.messages) {
    if (Array.isArray(msg?.content)) {
      if (msg.content.some((part) => part?.type === "image_url" || part?.type === "input_image" || part?.type === "input_audio" || part?.type === "video_url" || part?.type === "file" || part?.type === "input_file")) {
        return makeIneligible("media");
      }
    }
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
  if (built?.images?.length > 0) return makeIneligible("media");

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
    thinkingLevel: body.thinking_level ?? null,
    parallelToolCalls: body.parallel_tool_calls ?? true,
    tools: serializedTools,
    toolChoice: policy.choice,
    namespaces: identities?.size ? [...identities.entries()] : null,
  })).digest("hex");

  const normalizedAll = body.messages.map(normalizeMessageForPrefixKey);
  const fullPromptChars = built?.messages?.[0]?.content?.length ?? 0;

  let canHit = false;
  let prefixHash = null;
  let deltaPrompt = null;
  let deltaMessages = null;

  if (lastAssistantIdx >= 0) {
    const rawDelta = body.messages.slice(lastAssistantIdx + 1);
    const deltaRolesSafe = rawDelta.length > 0 && rawDelta.every((m) => m.role === "user" || m.role === "tool");
    if (deltaRolesSafe) {
      const prevAssistant = body.messages[lastAssistantIdx];
      const callIndexById = new Map();
      (prevAssistant?.tool_calls ?? []).forEach((call, index) => {
        if (call?.id) callIndexById.set(call.id, { index, name: call.function?.name ?? "" });
      });
      const renderedParts = [];
      let hasToolResults = false;
      for (const msg of rawDelta) {
        const content = typeof msg.content === "string" ? msg.content : "";
        if (msg.role === "user") {
          renderedParts.push("[User]\n" + content);
        } else {
          hasToolResults = true;
          const linked = callIndexById.get(msg.tool_call_id);
          renderedParts.push(formatCallerToolResult({
            toolCallId: msg.tool_call_id,
            content,
            ...(linked ? { callIndex: linked.index, name: linked.name } : {}),
          }));
        }
      }
      const tail = policy.enabled
        ? buildToolTailReminder(policy, false)
        : (hasToolResults ? "\n\n" + buildToolInstruction([], "none") : "");
      deltaPrompt = renderedParts.join("\n\n") + tail;
      if (Buffer.byteLength(deltaPrompt, "utf8") <= PROMPT_MAX_BYTES) {
        canHit = true;
        prefixHash = hashContinuationPrefix(policyHash, normalizedAll.slice(0, lastAssistantIdx + 1));
        deltaMessages = [{ role: "user", content: deltaPrompt }];
      } else {
        deltaPrompt = null;
      }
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
    fullPromptChars,
    deltaPromptChars: deltaPrompt ? deltaPrompt.length : 0,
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
  #commitRejections = new Map();

  constructor(options = undefined) {
    const resolvedLimits = resolvePrefixCacheLimits(options);
    const {
      idleTtlMs = DEFAULT_CONTINUATION_IDLE_TTL_MS,
      maxAgeMs = DEFAULT_CONTINUATION_MAX_AGE_MS,
      maxTurnsPerConversation = DEFAULT_MAX_TURNS_PER_CONVERSATION,
      now = Date.now,
    } = options ?? {};
    this.maxEntries = resolvedLimits.maxEntries;
    this.maxEntriesPerOwner = resolvedLimits.maxEntriesPerOwner;
    this.idleTtlMs = idleTtlMs;
    this.maxAgeMs = maxAgeMs;
    this.maxTurnsPerConversation = maxTurnsPerConversation;
    this.now = now;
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

  #isExpired(entry, now = this.now()) {
    return (
      now - entry.lastUsedAt > this.idleTtlMs ||
      now - entry.createdAt > this.maxAgeMs ||
      entry.turns >= this.maxTurnsPerConversation
    );
  }

  #deleteEntry(entry, countEviction = false) {
    const existed = this.#byKey.get(entry.key) === entry;
    if (existed) this.#byKey.delete(entry.key);
    if (this.#byConvId.get(entry.convId) === entry) this.#byConvId.delete(entry.convId);
    if (existed) {
      const nextCount = (this.#ownerCounts.get(entry.owner) ?? 1) - 1;
      if (nextCount <= 0) this.#ownerCounts.delete(entry.owner);
      else this.#ownerCounts.set(entry.owner, nextCount);
      if (countEviction) this.#evictions++;
    }
    entry.alive = false;
  }

  #purgeExpired(now = this.now()) {
    for (const entry of [...this.#byKey.values()]) {
      if (!entry.leased && this.#isExpired(entry, now)) {
        this.#deleteEntry(entry, true);
      }
    }
  }

  #evictOldest(owner = null) {
    for (const entry of this.#byKey.values()) {
      if (entry.leased) continue;
      if (owner !== null && entry.owner !== owner) continue;
      this.#deleteEntry(entry, true);
      return true;
    }
    return false;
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
    if (this.#isExpired(entry, now)) {
      this.#deleteEntry(entry, true);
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
            this.#deleteEntry(entry, false);
          }
          if (typeof onReject === "function") onReject(rejectReason);
          return false;
        }
        const commitNow = this.now();
        const nextTurns = entry.turns + 1;
        // Check expiry BEFORE removing old key from #byKey so #deleteEntry
        // accurately decrements #ownerCounts without leaking owner quota.
        if (commitNow - entry.createdAt > this.maxAgeMs || nextTurns >= this.maxTurnsPerConversation) {
          this.#deleteEntry(entry, true);
          if (Number.isFinite(savedWireBytes) && savedWireBytes > 0) {
            this.#savedWireBytes += Math.floor(savedWireBytes);
          }
          if (typeof onReject === "function") onReject("expired");
          return false;
        }
        const nextKey = this.#hmac(owner, partition, nextPrefixHash);
        const collision = this.#byKey.get(nextKey);
        if (collision && collision !== entry) {
          this.#deleteEntry(collision, true);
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
          this.#deleteEntry(entry, false);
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
    const reject = (reason) => {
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
      this.#deleteEntry(existingConv, false);
    }

    const key = this.#hmac(owner, partition, nextPrefixHash);
    const existingKey = this.#byKey.get(key);
    if (existingKey) {
      if (existingKey.leased) return reject("prefix_leased");
      this.#deleteEntry(existingKey, false);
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
        this.#deleteEntry(entry, true);
        removed++;
      }
    }
    return removed;
  }

  evictByOwner(owner) {
    if (!owner) return 0;
    this.#ownerEpochs.set(owner, (this.#ownerEpochs.get(owner) ?? 0) + 1);
    let removed = 0;
    for (const entry of [...this.#byKey.values()]) {
      if (entry.owner === owner) {
        this.#deleteEntry(entry, true);
        removed++;
      }
    }
    return removed;
  }

  clear() {
    this.#epoch++;
    const removed = this.#byKey.size;
    for (const entry of this.#byKey.values()) entry.alive = false;
    this.#byKey.clear();
    this.#byConvId.clear();
    this.#ownerCounts.clear();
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
