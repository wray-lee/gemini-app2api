import { safeNativeEvidence } from './native-evidence.mjs';

const CODE_RE = /^[A-Z0-9_]{1,64}$/;
const TOKEN_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const SAFE_PREFIX_CACHE_STATUSES = new Set(['hit', 'miss', 'seed', 'bypass', 'fallback', 'disabled']);
const SAFE_KNOWN_PATHS = new Set([
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/messages/count_tokens',
  '/v1/models',
  '/v1/images/generations',
  '/v1/music/generations',
  '/v1/videos/generations',
  '/v1beta/models',
  '/v1beta/models:generateContent',
  '/v1beta/models:streamGenerateContent',
  '/v1beta/models:countTokens',
  '/mcp',
]);
const GEMINI_MODEL_ENDPOINT_RE = /^\/v1beta\/models\/[^/:?#]+(?::(generateContent|streamGenerateContent|countTokens))?$/;

function safeCode(value) {
  return typeof value === 'string' && CODE_RE.test(value) ? value : null;
}

function safeToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value) && value !== '__proto__' && value !== 'prototype' && value !== 'constructor'
    ? value
    : null;
}

function safePath(value) {
  if (typeof value !== 'string' || !value) return null;
  const clean = value.split(/[?#]/, 1)[0];
  if (SAFE_KNOWN_PATHS.has(clean)) return clean;
  const geminiMatch = GEMINI_MODEL_ENDPOINT_RE.exec(clean);
  if (geminiMatch) {
    return geminiMatch[1] ? `/v1beta/models:${geminiMatch[1]}` : '/v1beta/models';
  }
  return '[other endpoint]';
}

function classifyHost(host) {
  if (typeof host !== 'string' || !host.trim()) return 'unknown';
  const normalized = host.trim().toLowerCase();
  if (normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost') return 'loopback';
  if (normalized === '0.0.0.0' || normalized === '::') return 'wildcard';
  return 'other';
}

function sanitizeDiagnosticsNativeEvidence(raw) {
  const safe = safeNativeEvidence(raw);
  if (!safe) return undefined;
  const { upstreamMessage: _omit, ...rest } = safe;
  return Object.keys(rest).length ? rest : undefined;
}

function sanitizePrefixCacheSummary(pc) {
  if (!pc || typeof pc !== 'object' || Array.isArray(pc)) return pc;
  const { accounts: _omitAccounts, ...summary } = pc;
  return summary;
}

function sanitizeSettingsSummary(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return {};
  const out = {};
  for (const key of [
    'timeoutMs',
    'maxConcurrent',
    'maxRequestImages',
    'queueWaitMs',
    'queueMaxPending',
    'downgradeBackoffRetries',
    'maxRecoveryRetries',
    'effectiveMaxRecoveryRetries',
    'sessionTtlMs',
    'maxSessions',
    'maxBodyBytes',
    'port',
  ]) {
    if (typeof settings[key] === 'number' && Number.isFinite(settings[key])) out[key] = settings[key];
  }
  for (const key of [
    'prefixCacheEnabled',
    'autoDeleteConversations',
    'continuation',
    'allowRemoteImages',
    'mcpEnabled',
    'nativeYoutubeEnabled',
    'chatStreamThoughts',
    'streamToolCalls',
    'quotaFailoverEnabled',
    'emptyResponseFailoverEnabled',
    'automaticRecoveryEnabled',
    'liveValidationLocked',
  ]) {
    if (typeof settings[key] === 'boolean') out[key] = settings[key];
  }
  for (const key of ['defaultReasoningEffort', 'effectiveDefaultReasoningEffort']) {
    const token = safeToken(settings[key]);
    if (token) out[key] = token;
  }
  out.hostClass = classifyHost(settings.host);
  out.outboundUserAgentConfigured = Boolean(
    typeof settings.outboundUserAgent === 'string' && settings.outboundUserAgent.trim(),
  );
  const effectiveUa = typeof settings.effectiveOutboundUserAgent === 'string'
    ? settings.effectiveOutboundUserAgent.trim()
    : '';
  out.effectiveOutboundUserAgentIsDefault = !effectiveUa || effectiveUa === 'node';
  return out;
}

function incrementCount(map, key) {
  map[key] = (map[key] || 0) + 1;
}

function summarizeAccounts(accounts) {
  const list = Array.isArray(accounts) ? accounts : [];
  const byStatus = Object.create(null);
  const byTier = Object.create(null);
  const quotaErrorCodes = Object.create(null);
  let enabled = 0;
  let disabled = 0;
  let routable = 0;

  for (const acc of list) {
    if (!acc || typeof acc !== 'object') continue;
    if (acc.enabled === false) disabled += 1;
    else enabled += 1;
    if (acc.routingEligible === true) routable += 1;

    incrementCount(byStatus, safeToken(acc.status) || 'unknown');
    incrementCount(byTier, safeToken(acc.subscription?.tier) || 'unknown');

    const qCode = safeCode(acc.quota?.errorCode);
    if (qCode) incrementCount(quotaErrorCodes, qCode);
  }

  const quotaErrorsObj = { ...quotaErrorCodes };
  return {
    total: list.length,
    enabled,
    disabled,
    routable,
    byStatus: { ...byStatus },
    byTier: { ...byTier },
    ...(Object.keys(quotaErrorsObj).length ? { quotaErrorCodes: quotaErrorsObj } : {}),
  };
}

function summarizeRecentErrors(requests, limit = 12) {
  if (!Array.isArray(requests)) return [];
  const out = [];
  for (const r of requests) {
    if (out.length >= limit) break;
    if (!r || typeof r !== 'object') continue;
    const status = typeof r.status === 'number' && Number.isFinite(r.status) ? r.status : null;
    const errorCode = safeCode(r.errorCode);
    const incomplete = r.outputIncomplete === true;
    if ((status === null || status < 400) && !errorCode && !incomplete) continue;
    const item = {
      at: typeof r.at === 'string' || typeof r.at === 'number' ? r.at : null,
      path: safePath(r.path),
      model: safeToken(r.model),
      status,
      durationMs: typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? r.durationMs : null,
      errorCode,
    };
    if (incomplete) item.outputIncomplete = true;
    if (typeof r.continued === 'boolean') item.continued = r.continued;
    if (typeof r.prefixCacheStatus === 'string' && SAFE_PREFIX_CACHE_STATUSES.has(r.prefixCacheStatus)) {
      item.prefixCacheStatus = r.prefixCacheStatus;
    }
    const bypass = safeToken(r.prefixCacheBypassReason);
    if (bypass) item.prefixCacheBypassReason = bypass;
    const cancel = safeToken(r.cancellationSource);
    if (cancel) item.cancellationSource = cancel;
    if (typeof r.providerAttempts === 'number' && Number.isFinite(r.providerAttempts)) {
      item.providerAttempts = r.providerAttempts;
    }
    const ev = sanitizeDiagnosticsNativeEvidence(r.nativeEvidence);
    if (ev) item.nativeEvidence = ev;
    out.push(item);
  }
  return out;
}

function summarizeRecentFailovers(failovers, limit = 10) {
  if (!Array.isArray(failovers)) return [];
  const out = [];
  for (const f of failovers) {
    if (out.length >= limit) break;
    if (!f || typeof f !== 'object') continue;
    out.push({
      at: typeof f.at === 'string' || typeof f.at === 'number' ? f.at : null,
      reason: safeToken(f.reason) || 'unknown',
    });
  }
  return out;
}

/**
 * Builds the strictly redacted, zero-PII diagnostic snapshot returned by
 * GET /admin/api/diagnostics. Uses positive typed projections for settings,
 * account aggregates, recent errors, and failovers; never emits raw User-Agent
 * strings, bind hostnames/IPs, account IDs/labels/emails, tokens, keys,
 * session IDs, prompts, responses, or URLs.
 */
export function buildSanitizedDiagnosticsSnapshot(
  overviewData = {},
  {
    runtime = {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
  } = {},
) {
  const o = overviewData && typeof overviewData === 'object' ? overviewData : {};
  const accounts = Array.isArray(o.accounts) ? o.accounts : [];
  const sessions = Array.isArray(o.sessions) ? o.sessions : [];
  const failovers = Array.isArray(o.failovers) ? o.failovers : [];
  return {
    version: o.version,
    mode: o.mode,
    toolProtocol: o.toolProtocol,
    ready: o.ready,
    uptimeSeconds: o.uptimeSeconds,
    runtime: {
      nodeVersion: typeof runtime?.nodeVersion === 'string' ? runtime.nodeVersion.slice(0, 32) : 'unknown',
      platform: typeof runtime?.platform === 'string' ? runtime.platform.slice(0, 32) : 'unknown',
      arch: typeof runtime?.arch === 'string' ? runtime.arch.slice(0, 32) : 'unknown',
    },
    metrics: o.metrics,
    prefixCache: sanitizePrefixCacheSummary(o.prefixCache),
    modelTelemetry: o.modelTelemetry,
    counts: {
      accounts: accounts.length,
      sessions: sessions.length,
      keys: o.keyCount,
      failovers: failovers.length,
    },
    accountSummary: summarizeAccounts(accounts),
    recentErrors: summarizeRecentErrors(o.requests),
    recentFailovers: summarizeRecentFailovers(failovers),
    settings: sanitizeSettingsSummary(o.settings),
    liveVerification: 'not_implied_by_health',
  };
}
