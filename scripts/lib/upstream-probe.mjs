// Shared read-only credential discovery and raw Robin upstream probing helpers.
// Never locks or writes state.json / auth.json, never prints tokens or account emails,
// and cleans up non-temporary probe conversations via best-effort DeleteConversation.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "../../native-wire/protobuf.mjs";
import {
  decodeClientGenerateResponseFields,
  decodeContinuationResponse,
} from "../../native-wire/robin-current.mjs";
import { refreshNativeCredential } from "../../native-wire/oauth-loopback.mjs";
import { DEFAULT_OAUTH_PROFILE } from "../../src/gateway/oauth-client-defaults.mjs";
import { openDirectTurn } from "../../src/gateway/native-transport.mjs";
import {
  deleteNativeConversation,
  isValidConversationId,
} from "../../src/gateway/native-conversation-cleanup.mjs";
import {
  fetchGoogleSubscription,
  fetchGoogleHistory,
  updateGoogleHistory,
  fetchGoogleMemory,
} from "../../src/gateway/subscription-transport.mjs";
import {
  decodeSubscription,
  isModelExcludedForTier,
} from "../../src/gateway/subscription.mjs";
import {
  MODEL_MODES,
  MODEL_SPECS,
  canonicalModel,
  hasExpectedAttribution,
} from "../../src/openai-contract.mjs";
import { extractSafeUpstreamMessage } from "../../src/gateway/native-evidence.mjs";

export const MODE_LABELS = Object.freeze({
  1: "FAST(1/Helium)",
  3: "PRO(3/Neon)",
  6: "AUTO(6/FlashLite)",
  8: "ULTRA(8/Carbon)",
});

export const THINKING_LABELS = Object.freeze({
  0: "0(off)",
  1: "1(low)",
  2: "2(high)",
});

export const TIER_LABELS = Object.freeze({
  free: "Free",
  plus: "AI Plus",
  pro: "AI Pro",
  ultra: "AI Ultra",
  ultra_neon: "AI Ultra (Neon)",
  unknown: "Unknown",
});

export const DEFAULT_PROBE_PROMPT = "Reply with exactly one word: ok";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function formatMode(mode) {
  if (mode === null || mode === undefined) return "-";
  return MODE_LABELS[mode] ?? `mode(${mode})`;
}

export function formatThinking(level) {
  if (level === null || level === undefined) return "-";
  return THINKING_LABELS[level] ?? String(level);
}

export function formatTier(sub) {
  if (!sub || sub.status !== "ok") return "Unknown";
  const base = TIER_LABELS[sub.tier] ?? sub.tier ?? "Unknown";
  const extras = [];
  if (sub.promo) extras.push(`promo:${sub.promo}`);
  if (sub.isForced) extras.push("forced");
  return extras.length ? `${base} (${extras.join(", ")})` : base;
}

export function defaultStateCandidates(cwd = process.cwd(), env = process.env) {
  const candidates = [];
  if (env.GEMINI_STATE_FILE?.trim()) {
    candidates.push(path.resolve(env.GEMINI_STATE_FILE.trim()));
  }
  candidates.push(
    path.join(cwd, ".gemini-app2api", "internal", "state", "state.json"),
    path.join(cwd, ".gemini-app2api", "internal", "state.json"),
    path.join(cwd, ".gemini-app2api", "state.json"),
    path.join(os.homedir(), ".gemini-app2api", "state.json"),
  );
  return [...new Set(candidates)];
}

export function defaultAuthCandidates(env = process.env) {
  const candidates = [];
  if (env.GEMINI_MCP_AUTH_PATH?.trim()) {
    candidates.push(path.resolve(env.GEMINI_MCP_AUTH_PATH.trim()));
  }
  const home = os.homedir();
  candidates.push(
    path.join(home, ".gemini-app2api-mcp", "antigravity", "auth.json"),
    path.join(home, ".gemini-app2api-mcp", "auth.json"),
    path.join(home, ".pi", "agent", "auth.json"),
  );
  return [...new Set(candidates)];
}

function readJsonFileReadOnly(filePath) {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular file: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function oauthConfigFromProfile(profile) {
  const p =
    profile && typeof profile === "object" && typeof profile.clientId === "string"
      ? profile
      : DEFAULT_OAUTH_PROFILE;
  return {
    clientId: p.clientId,
    clientSecret: p.clientSecret,
    scopes: ["https://www.googleapis.com/auth/flexible-api"],
    refreshScopes: Array.isArray(p.scopes) && p.scopes.length ? p.scopes : DEFAULT_OAUTH_PROFILE.scopes,
    nativeLoopback: true,
    redirectHost: "localhost",
  };
}

function matchAccountFilter(account, index, filter) {
  if (!filter) return true;
  const targets = String(filter)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!targets.length) return true;
  return targets.some(
    (t) =>
      t === account.id ||
      t === String(index) ||
      t === `#${index}` ||
      (account.cachedTier && t.toLowerCase() === account.cachedTier.toLowerCase()),
  );
}

/**
 * Loads probeable accounts in read-only mode (zero file locks, zero disk writes).
 * Supports Gateway state.json (pool accounts) and standalone MCP/Pi auth.json.
 * Never returns or logs raw account emails or labels.
 */
export function loadProbeAccounts({
  statePath = null,
  authPath = null,
  accountFilter = null,
  includeDisabled = false,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  if (authPath) {
    const resolved = path.resolve(authPath);
    return loadFromStandaloneAuth(resolved);
  }
  if (statePath) {
    const resolved = path.resolve(statePath);
    return loadFromGatewayState(resolved, { accountFilter, includeDisabled });
  }
  let emptyStateError = null;
  for (const candidate of defaultStateCandidates(cwd, env)) {
    if (fs.existsSync(candidate)) {
      try {
        return loadFromGatewayState(candidate, { accountFilter, includeDisabled });
      } catch (err) {
        // Only skip empty state.json stubs when no explicit --account filter was requested.
        // Corrupt files, symlink refusals, and unmatched --account filters must fail closed.
        if (err?.code === "EMPTY_GATEWAY_STATE" && !accountFilter) {
          emptyStateError = err;
          continue;
        }
        throw err;
      }
    }
  }
  if (accountFilter) {
    throw new Error(
      `No Gateway state.json found for --account ${accountFilter}. Pass --state <path> or omit --account to probe standalone auth.`,
    );
  }
  for (const candidate of defaultAuthCandidates(env)) {
    if (fs.existsSync(candidate)) {
      return loadFromStandaloneAuth(candidate);
    }
  }
  if (emptyStateError) throw emptyStateError;
  throw new Error(
    "No Gateway state.json or MCP/Pi auth.json found. Pass --state <path> or --auth <path>.",
  );
}

function loadFromGatewayState(filePath, { accountFilter = null, includeDisabled = false } = {}) {
  const data = readJsonFileReadOnly(filePath);
  const rawAccounts = Array.isArray(data?.accounts) ? data.accounts : [];
  const oauthConfig = oauthConfigFromProfile(data?.profile);
  const accounts = [];
  for (let i = 0; i < rawAccounts.length; i++) {
    const a = rawAccounts[i];
    if (!a || typeof a.refreshToken !== "string" || !a.refreshToken.trim()) continue;
    if (!includeDisabled && a.enabled === false) continue;
    const entry = {
      source: "gateway-state",
      sourcePath: filePath,
      index: i,
      id: typeof a.id === "string" && a.id ? a.id : `acc-${i}`,
      tag: `#${i} (${typeof a.id === "string" && a.id ? a.id : `acc-${i}`})`,
      enabled: a.enabled !== false,
      cachedTier: a.subscription?.status === "ok" ? a.subscription.tier : null,
      refreshToken: a.refreshToken,
      accessToken: null,
      oauthConfig,
    };
    if (matchAccountFilter(entry, i, accountFilter)) {
      accounts.push(entry);
    }
  }
  if (!accounts.length) {
    const err = new Error(
      accountFilter
        ? `No matching signed-in accounts found for --account ${accountFilter} in ${filePath}.`
        : `No enabled signed-in accounts found in ${filePath}.`,
    );
    if (!accountFilter) err.code = "EMPTY_GATEWAY_STATE";
    throw err;
  }
  return accounts;
}

function loadFromStandaloneAuth(filePath) {
  const data = readJsonFileReadOnly(filePath);
  const entry = data && typeof data["gemini-app"] === "object" ? data["gemini-app"] : data;
  const refresh = typeof entry?.refresh === "string" ? entry.refresh.trim() : "";
  const access = typeof entry?.access === "string" ? entry.access.trim() : "";
  const expires = typeof entry?.expires === "number" ? entry.expires : 0;
  if (!refresh && !access) {
    throw new Error(`No Gemini OAuth credentials found in ${filePath}.`);
  }
  return [
    {
      source: "standalone-auth",
      sourcePath: filePath,
      index: 0,
      id: "standalone",
      tag: `standalone (${path.basename(path.dirname(filePath))}/${path.basename(filePath)})`,
      enabled: true,
      cachedTier: typeof entry?.subscriptionTier === "string" ? entry.subscriptionTier : null,
      refreshToken: refresh || null,
      accessToken: access && expires > Date.now() + 60_000 ? access : null,
      oauthConfig: oauthConfigFromProfile(null),
    },
  ];
}

export async function resolveAccessToken(account, { refresh = refreshNativeCredential, timeoutMs = 15_000 } = {}) {
  if (account.accessToken) return account.accessToken;
  if (!account.refreshToken) {
    throw new Error(`Account ${account.tag} has neither a fresh access token nor a refresh token.`);
  }
  const tokens = await refresh(account.oauthConfig, account.refreshToken, { timeoutMs });
  account.accessToken = tokens.accessToken;
  return tokens.accessToken;
}

export async function inspectAccount(
  accessToken,
  {
    subFetch = fetchGoogleSubscription,
    histFetch = fetchGoogleHistory,
    memFetch = fetchGoogleMemory,
    timeoutMs = 15_000,
  } = {},
) {
  const [subRes, histRes, memRes] = await Promise.allSettled([
    subFetch(accessToken, { timeoutMs }),
    histFetch(accessToken, { timeoutMs }),
    memFetch(accessToken, { timeoutMs }),
  ]);
  const subscription =
    subRes.status === "fulfilled"
      ? decodeSubscription(subRes.value.payload)
      : { status: "error", tier: "unknown", nativeTierName: null, promo: null, isForced: null, error: subRes.reason?.code || String(subRes.reason?.message || subRes.reason) };
  const history =
    histRes.status === "fulfilled"
      ? { ok: true, enabled: histRes.value }
      : { ok: false, enabled: null, error: histRes.reason?.code || String(histRes.reason?.message || histRes.reason) };
  const memory =
    memRes.status === "fulfilled"
      ? { ok: true, enabled: memRes.value }
      : { ok: false, enabled: null, error: memRes.reason?.code || String(memRes.reason?.message || memRes.reason) };
  return { subscription, history, memory };
}

export async function setHistoryVerified(
  accessToken,
  enabled,
  {
    histUpdate = updateGoogleHistory,
    histFetch = fetchGoogleHistory,
    timeoutMs = 15_000,
    settleDelayMs = 600,
  } = {},
) {
  await histUpdate(accessToken, enabled, { timeoutMs });
  if (settleDelayMs > 0) await sleep(settleDelayMs);
  const verified = await histFetch(accessToken, { timeoutMs });
  if (verified !== enabled) {
    throw Object.assign(
      new Error(`History read-back mismatch: expected ${enabled}, got ${verified}`),
      { code: "HISTORY_UPDATE_UNCONFIRMED", expected: enabled, actual: verified },
    );
  }
  return verified;
}

/**
 * Classifies one raw upstream probe result into a structured verdict so callers
 * can distinguish exact routing, thinking-level pinning (e.g. Free Helium Low),
 * Auto downgrade (mode 6), model substitution, and upstream rejection.
 */
export function classifyProbeOutcome(requested, actual) {
  if (actual.error) {
    return {
      verdict: "error",
      exact: false,
      downgradedToAuto: false,
      thinkingPinned: false,
      summary: `ERR(${actual.error.code || actual.error.grpcStatus || actual.error.httpStatus || "unknown"})`,
    };
  }
  if (requested.smartModelSelection) {
    return {
      verdict: "auto_ok",
      exact: true,
      downgradedToAuto: false,
      thinkingPinned: false,
      summary: `OK(${formatMode(actual.resolvedModeCategory)} t=${actual.thinkingLevel ?? "-"})`,
    };
  }
  const reqMode = requested.modeCategory;
  const resMode = actual.resolvedModeCategory;
  const reqThinking = requested.thinkingLevel;
  const resThinking = actual.thinkingLevel;
  const attrOk = requested.model ? hasExpectedAttribution(requested.model, actual.attribution) : true;

  if (reqMode === 6) {
    const ok = resMode === 6 || resMode === null;
    return {
      verdict: ok ? "exact" : "different_model",
      exact: ok,
      downgradedToAuto: false,
      thinkingPinned: false,
      summary: ok ? `OK(mode=6 t=${resThinking ?? "-"})` : `DIFF(${formatMode(resMode)})`,
    };
  }

  const downgradedToAuto =
    resMode === 6 ||
    (resMode !== reqMode && (resMode === null || actual.downgradeReason !== null || actual.fallback === 1));

  if (downgradedToAuto) {
    return {
      verdict: "downgraded_auto",
      exact: false,
      downgradedToAuto: true,
      thinkingPinned: false,
      summary: `AUTO_DOWNGRADE(mode=${resMode ?? "-"} t=${resThinking ?? "-"})`,
    };
  }
  if (resMode !== reqMode || !attrOk) {
    return {
      verdict: "different_model",
      exact: false,
      downgradedToAuto: false,
      thinkingPinned: false,
      summary: `DIFF(mode=${resMode ?? "-"} attr=${actual.attribution || "-"})`,
    };
  }
  if (reqThinking !== null && reqThinking !== undefined && resThinking !== null && resThinking !== undefined && resThinking !== reqThinking) {
    return {
      verdict: "thinking_pinned",
      exact: false,
      downgradedToAuto: false,
      thinkingPinned: true,
      summary: `PINNED(mode=${resMode} t=${reqThinking}->${resThinking})`,
    };
  }
  return {
    verdict: "exact",
    exact: true,
    downgradedToAuto: false,
    thinkingPinned: false,
    summary: `OK(mode=${resMode} t=${resThinking ?? "-"})`,
  };
}

/**
 * Compares live probe verdicts for an account against current static tier routing rules
 * in src/gateway/subscription.mjs (`isModelExcludedForTier`) and reports any behavior drift.
 */
export function detectTierPolicyDrift(tier, probeResults) {
  if (!tier || tier === "unknown") return [];
  const drifts = [];
  for (const r of probeResults) {
    const model = r.requested?.model;
    if (!model || !["gemini-neon", "gemini-carbon", "gemini-helium", "gemini-helium-low"].includes(model)) {
      continue;
    }
    const excluded = isModelExcludedForTier(model, tier);
    const exactOk = r.classification?.verdict === "exact";
    const downgradedOrErr = ["downgraded_auto", "different_model", "error", "thinking_pinned"].includes(
      r.classification?.verdict,
    );
    if (excluded && exactOk) {
      drifts.push({
        tier,
        model,
        kind: "now_allowed_upstream",
        staticPolicy: "excluded",
        observed: r.classification.summary,
        attribution: r.actual?.attribution || null,
      });
    } else if (!excluded && downgradedOrErr) {
      drifts.push({
        tier,
        model,
        kind: "now_restricted_upstream",
        staticPolicy: "allowed",
        observed: r.classification.summary,
        attribution: r.actual?.attribution || null,
      });
    }
  }
  return drifts;
}

export function buildModelSpec(modelId, overrides = {}) {
  const canonical = canonicalModel(modelId);
  if (canonical === "gemini-auto") {
    return {
      model: "gemini-auto",
      modeCategory: 3,
      thinkingLevel: overrides.thinkingLevel ?? 2,
      smartModelSelection: true,
      temporaryChat: overrides.temporaryChat ?? true,
    };
  }
  const modeCategory = MODEL_MODES[canonical];
  if (modeCategory === undefined) {
    throw new Error(
      `Unknown model "${modelId}". Supported: gemini-auto, ${Object.keys(MODEL_MODES).join(", ")}`,
    );
  }
  const spec = MODEL_SPECS[canonical];
  const defaultThinking =
    spec?.fixedThinkingLevel !== undefined
      ? spec.fixedThinkingLevel
      : canonical === "gemini-flash-lite"
        ? 0
        : 2;
  return {
    model: canonical,
    modeCategory,
    thinkingLevel: overrides.thinkingLevel ?? defaultThinking,
    smartModelSelection: false,
    temporaryChat: overrides.temporaryChat ?? (modeCategory === 6),
  };
}

/**
 * Executes a single raw upstream Robin turn and decodes all routing/attribution fields
 * without applying Gateway tier exclusions or model-downgrade rejections.
 */
export async function probeNativeTurn(
  accessToken,
  spec,
  {
    prompt = DEFAULT_PROBE_PROMPT,
    timeoutMs = 45_000,
    cleanup = true,
    openTurn = openDirectTurn,
    deleteConv = deleteNativeConversation,
  } = {},
) {
  const startedAt = Date.now();
  const actual = {
    resolvedModeCategory: null,
    thinkingLevel: null,
    attribution: null,
    downgradeReason: null,
    fallback: null,
    modeVariantId: null,
    routingVariantId: null,
    completed: false,
    conversationId: null,
    textLength: 0,
    httpStatus: null,
    grpcStatus: null,
    error: null,
  };

  let turn = null;
  try {
    turn = openTurn(accessToken, {
      messages: [{ role: "user", content: prompt }],
      modeCategory: spec.modeCategory,
      thinkingLevel: spec.thinkingLevel,
      smartModelSelection: Boolean(spec.smartModelSelection),
      temporaryChat: Boolean(spec.temporaryChat),
      timeoutMs,
    });
    for await (const event of turn.events) {
      if (event.type === "frame" && Buffer.isBuffer(event.bytes)) {
        try {
          const outer = parse(event.bytes);
          const wrapper = outer.find((f) => f.number === 1003 && f.wire === 2);
          if (wrapper) {
            const client = parse(wrapper.payload).find((f) => f.number === 1 && f.wire === 2);
            if (client) {
              const decoded = decodeClientGenerateResponseFields(parse(client.payload), { includeModels: true });
              if (decoded.conversationId) actual.conversationId = decoded.conversationId;
              if (decoded.resolvedModeCategory !== null) actual.resolvedModeCategory = decoded.resolvedModeCategory;
              if (decoded.thinkingLevel !== null) actual.thinkingLevel = decoded.thinkingLevel;
              if (decoded.attribution) actual.attribution = decoded.attribution;
              if (decoded.downgradeReason !== null) actual.downgradeReason = decoded.downgradeReason;
              if (decoded.fallback !== null) actual.fallback = decoded.fallback;
              if (decoded.modeVariantId) actual.modeVariantId = decoded.modeVariantId;
              if (decoded.routingVariantId) actual.routingVariantId = decoded.routingVariantId;
              if (decoded.completed) actual.completed = true;
              for (const m of decoded.models || []) {
                if (typeof m.text === "string" && m.text.length > actual.textLength) {
                  actual.textLength = m.text.length;
                }
              }
            }
          }
          const cont = outer.find((f) => f.number === 1014 && f.wire === 2);
          if (cont && !actual.conversationId) {
            try {
              const handle = decodeContinuationResponse(cont.payload);
              if (handle?.conversationId) actual.conversationId = handle.conversationId;
            } catch {}
          }
        } catch {}
      } else if (event.type === "end") {
        actual.httpStatus = event.httpStatus ?? null;
        actual.grpcStatus = event.grpcStatus ?? null;
      }
    }
  } catch (err) {
    actual.httpStatus = err?.httpStatus ?? actual.httpStatus;
    actual.grpcStatus = err?.grpcStatus ?? actual.grpcStatus;
    actual.error = {
      code: err?.code || "PROBE_ERROR",
      httpStatus: err?.httpStatus ?? null,
      grpcStatus: err?.grpcStatus ?? null,
      message: extractSafeUpstreamMessage(err, { singleLine: true }) || err?.message || "Upstream probe failed",
    };
  } finally {
    try {
      turn?.cancel?.();
    } catch {}
  }

  let cleanedUp = null;
  if (!spec.temporaryChat && cleanup && isValidConversationId(actual.conversationId)) {
    try {
      const del = await deleteConv(accessToken, actual.conversationId, { timeoutMs: 5000 });
      cleanedUp = Boolean(del?.ok);
    } catch {
      cleanedUp = false;
    }
  }

  const classification = classifyProbeOutcome(spec, actual);
  return {
    requested: spec,
    actual,
    classification,
    cleanedUp,
    durationMs: Date.now() - startedAt,
  };
}

export function parseCliArgs(argv) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      opts[key] = next;
      i++;
    } else {
      opts[key] = true;
    }
  }
  return { opts, positionals };
}

export function renderTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? "").length)),
  );
  const line = (cells) => cells.map((c, i) => String(c ?? "").padEnd(widths[i])).join("  ");
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  return [line(headers), sep, ...rows.map(line)].join("\n");
}
