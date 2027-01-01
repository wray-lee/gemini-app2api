import { fault } from "./oauth-client-defaults.mjs";
import { isValidOutboundUserAgent } from "./outbound-proxy.mjs";
import { REASONING_EFFORT_LEVELS } from "../openai-contract.mjs";

const LEGACY_DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

export const VALID_REASONING_EFFORT_SETTINGS = Object.freeze(Object.keys(REASONING_EFFORT_LEVELS));

export const RUNTIME_SETTING_DEFAULTS = Object.freeze({
  defaultReasoningEffort: "",
  maxRecoveryRetries: null,
  chatStreamThoughts: false,
  streamToolCalls: false,
  quotaFailoverEnabled: false,
  emptyResponseFailoverEnabled: false,
  automaticRecoveryEnabled: false,
});

export const defaults = Object.freeze({
  host: "127.0.0.1",
  port: 18989,
  timeoutMs: 180000,
  maxConcurrent: 8,
  maxBodyBytes: 128 * 1024 * 1024,
  maxPromptBytes: 0,
  maxRequestImages: 24,
  continuation: false,
  allowRemoteImages: false,
  mcpEnabled: true,
  nativeYoutubeEnabled: false,
  prefixCacheEnabled: true,
  autoDeleteConversations: true,
  queueWaitMs: 0,
  queueMaxPending: 16,
  downgradeBackoffRetries: 0,
  sessionTtlMs: 3600000,
  maxSessions: 256,
  outboundUserAgent: "",
});

const ALL_SETTING_KEYS = Object.freeze([
  ...Object.keys(defaults),
  ...Object.keys(RUNTIME_SETTING_DEFAULTS),
]);

export function currentStoredSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw fault("INVALID_SETTINGS");
  const { contextCompaction: _retiredEnabled, compactionThresholdBytes: _retiredThreshold, ...current } = input;
  if (current.maxBodyBytes === LEGACY_DEFAULT_MAX_BODY_BYTES) current.maxBodyBytes = defaults.maxBodyBytes;
  if (typeof current.defaultReasoningEffort === "string") {
    current.defaultReasoningEffort = current.defaultReasoningEffort.trim().toLowerCase();
  }
  return current;
}

export function parseNativeYoutubeEnv(raw) {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1") return true;
  if (raw === "0") return false;
  throw fault("INVALID_NATIVE_YOUTUBE");
}

export function parsePrefixCacheEnv(raw) {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1") return true;
  if (raw === "0") return false;
  throw fault("INVALID_PREFIX_CACHE");
}

export function parseAutoDeleteConversationsEnv(raw) {
  if (raw === undefined || raw === "") return undefined;
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw fault("INVALID_AUTO_DELETE_CONVERSATIONS");
}

export function parseQuotaFailoverEnv(raw) {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1") return true;
  if (raw === "0") return false;
  throw fault("INVALID_QUOTA_FAILOVER");
}

export function parseEmptyResponseFailoverEnv(raw) {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1") return true;
  if (raw === "0") return false;
  throw fault("INVALID_EMPTY_RESPONSE_FAILOVER");
}

export function parseAutomaticRecoveryEnv(raw) {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1") return true;
  if (raw === "0") return false;
  throw fault("INVALID_AUTOMATIC_RECOVERY");
}

function parseStrictIntEnv(raw, code) {
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) throw fault(code);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw fault(code);
  return n;
}

export function parseQueueWaitMsEnv(raw) {
  const n = parseStrictIntEnv(raw, "INVALID_QUEUE_WAIT_MS");
  if (n === undefined) return undefined;
  if (n !== 0 && (n < 100 || n > 90000)) throw fault("INVALID_QUEUE_WAIT_MS");
  return n;
}

export function parseQueueMaxPendingEnv(raw) {
  const n = parseStrictIntEnv(raw, "INVALID_QUEUE_MAX_PENDING");
  if (n === undefined) return undefined;
  if (n < 1 || n > 32) throw fault("INVALID_QUEUE_MAX_PENDING");
  return n;
}

export function parseDowngradeBackoffRetriesEnv(raw) {
  const n = parseStrictIntEnv(raw, "INVALID_DOWNGRADE_BACKOFF_RETRIES");
  if (n === undefined) return undefined;
  if (n < 0 || n > 2) throw fault("INVALID_DOWNGRADE_BACKOFF_RETRIES");
  return n;
}

const PARTIAL_ALLOWED_SETTINGS = Object.freeze([
  "timeoutMs",
  "maxConcurrent",
  "continuation",
  "allowRemoteImages",
  "mcpEnabled",
  "nativeYoutubeEnabled",
  "prefixCacheEnabled",
  "autoDeleteConversations",
  "queueWaitMs",
  "queueMaxPending",
  "downgradeBackoffRetries",
  "defaultReasoningEffort",
  "maxRecoveryRetries",
  "chatStreamThoughts",
  "streamToolCalls",
  "quotaFailoverEnabled",
  "emptyResponseFailoverEnabled",
  "automaticRecoveryEnabled",
  "sessionTtlMs",
  "maxSessions",
  "maxPromptBytes",
  "maxRequestImages",
  "outboundUserAgent",
]);

const BOOLEAN_SETTINGS = new Set([
  "allowRemoteImages",
  "mcpEnabled",
  "nativeYoutubeEnabled",
  "prefixCacheEnabled",
  "autoDeleteConversations",
  "chatStreamThoughts",
  "streamToolCalls",
  "quotaFailoverEnabled",
  "emptyResponseFailoverEnabled",
  "automaticRecoveryEnabled",
]);

const SETTING_RANGES = Object.freeze({
  port: [0, 65535],
  timeoutMs: [1000, 600000],
  maxConcurrent: [1, 64],
  maxBodyBytes: [1024, 256 * 1024 * 1024],
  maxPromptBytes: [0, 16 * 1024 * 1024],
  maxRequestImages: [0, 256],
  queueMaxPending: [1, 32],
  downgradeBackoffRetries: [0, 2],
  sessionTtlMs: [1000, 86400000],
  maxSessions: [1, 4096],
});

export function validateSettings(input, { partial = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw fault("INVALID_SETTINGS");
  }
  const allowed = partial ? PARTIAL_ALLOWED_SETTINGS : ALL_SETTING_KEYS;
  if (Object.keys(input).some((k) => !allowed.includes(k))) {
    throw fault("UNSUPPORTED_SETTING");
  }
  for (const [k, v] of Object.entries(input)) {
    if (k === "host") {
      if (typeof v !== "string" || !["127.0.0.1", "0.0.0.0", "::1", "::"].includes(v)) {
        throw fault("INVALID_BIND_HOST");
      }
    } else if (k === "continuation") {
      if (typeof v !== "boolean") throw fault("INVALID_SETTINGS");
      if (v) throw fault("UNSUPPORTED_CONTINUATION");
    } else if (BOOLEAN_SETTINGS.has(k)) {
      if (typeof v !== "boolean") throw fault("INVALID_SETTINGS");
    } else if (k === "queueWaitMs") {
      if (!Number.isSafeInteger(v) || (v !== 0 && (v < 100 || v > 90000))) {
        throw fault("INVALID_SETTINGS");
      }
    } else if (k === "defaultReasoningEffort") {
      if (typeof v !== "string") throw fault("INVALID_SETTINGS");
      const trimmed = v.trim().toLowerCase();
      if (trimmed && !Object.hasOwn(REASONING_EFFORT_LEVELS, trimmed)) {
        throw fault("INVALID_SETTINGS");
      }
    } else if (k === "maxRecoveryRetries") {
      if (v !== null && (!Number.isSafeInteger(v) || v < 0 || v > 2)) {
        throw fault("INVALID_SETTINGS");
      }
    } else if (k === "outboundUserAgent") {
      if (typeof v !== "string") throw fault("INVALID_SETTINGS");
      const trimmed = v.trim();
      if (trimmed && !isValidOutboundUserAgent(trimmed)) throw fault("INVALID_SETTINGS");
    } else if (!Number.isSafeInteger(v) || v < SETTING_RANGES[k][0] || v > SETTING_RANGES[k][1]) {
      throw fault("INVALID_SETTINGS");
    }
  }
  return input;
}
