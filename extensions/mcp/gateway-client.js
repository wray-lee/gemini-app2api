/** Zero-dependency HTTP client for mcp-gemini-app Gateway Connection Mode.
 * Speaks standard OpenAI-compatible Gateway endpoints (/v1/models, /v1/chat/completions,
 * /v1/images/generations, /v1/music/generations, /v1/videos/generations) plus optional
 * gemini-app2api POST /mcp (gemini_quota) for multi-account pool status.
 */
import { DEFAULT_MCP_PROTOCOL_VERSION, formatGatewayPoolQuotaText } from '../../src/gateway/mcp-core.mjs';
import { normalizeNativeToolReportReason } from '../../src/gateway/native-tool-guidance.mjs';
import {
  SAFE_GATEWAY_MODEL_RE,
  canonicalizeGatewayBaseUrl,
  normalizeGatewayApiKey,
} from './settings.js';

const DEFAULT_META_TIMEOUT_MS = 10_000;
const DEFAULT_CHAT_TIMEOUT_MS = 180_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 300_000;
const MAX_META_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CHAT_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_MEDIA_RESPONSE_BYTES = 80 * 1024 * 1024;
const MAX_QUOTA_TEXT_CHARS = 16 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 512;
const MAX_ATTRIBUTION_CHARS = 200;
const MAX_DISCOVERED_MODELS = 200;
const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

function createGatewayError(message, { code, status, retryable, generationCommitted = false, nativeToolReportReason = null, cause } = {}) {
  const err = new Error(message);
  err.fromGateway = true;
  if (code) err.code = code;
  if (status !== undefined) err.status = status;
  if (retryable === false) err.retryable = false;
  if (generationCommitted) err.generationCommitted = true;
  if (nativeToolReportReason) err.nativeToolReportReason = nativeToolReportReason;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function redactGatewayCredentials(raw, apiKey) {
  let msg = typeof raw === 'string' ? raw : '';
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (trimmedKey && msg.includes(trimmedKey)) {
    msg = msg.split(trimmedKey).join('[redacted]');
  }
  return msg.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]');
}

function sanitizeGatewayErrorMessage(raw, apiKey) {
  let msg = typeof raw === 'string' ? raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim() : '';
  msg = redactGatewayCredentials(msg, apiKey);
  if (msg.length > MAX_ERROR_MESSAGE_CHARS) {
    msg = `${msg.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…`;
  }
  return msg;
}

function sanitizeGatewayPublicText(raw, apiKey, maxChars = MAX_QUOTA_TEXT_CHARS) {
  let msg = typeof raw === 'string'
    ? raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim()
    : '';
  msg = redactGatewayCredentials(msg, apiKey);
  if (msg.length > maxChars) {
    msg = `${msg.slice(0, maxChars - 1)}…`;
  }
  return msg;
}

function sanitizeRemoteFilename(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const base = raw.trim().replace(/^.*[\\/]/, '');
  if (!SAFE_BASENAME_RE.test(base) || base.includes('..')) return fallback;
  return base;
}

function sanitizeRemoteAttribution(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > MAX_ATTRIBUTION_CHARS ? `${clean.slice(0, MAX_ATTRIBUTION_CHARS - 1)}…` : clean;
}

export function joinGatewayEndpoint(baseUrl, endpointPath) {
  const normalizedBase = canonicalizeGatewayBaseUrl(baseUrl);
  const suffix = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  return `${normalizedBase}${suffix}`;
}

function describeOrigin(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return 'gateway';
  }
}

async function readBoundedText(res, maxBytes) {
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        try {
          await res.body.cancel?.();
        } catch {}
        throw createGatewayError(
          `Gateway response exceeded maximum allowed size (${maxBytes} bytes).`,
          { code: 'GATEWAY_RESPONSE_TOO_LARGE', status: 502 },
        );
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw createGatewayError(
        `Gateway response exceeded maximum allowed size (${maxBytes} bytes).`,
        { code: 'GATEWAY_RESPONSE_TOO_LARGE', status: 502 },
      );
    }
    return text;
  }
  return '';
}

function headerIndicatesNonRetryable(res) {
  const val = typeof res?.headers?.get === 'function' ? res.headers.get('x-should-retry') : null;
  return typeof val === 'string' && val.trim().toLowerCase() === 'false';
}

function extractGatewayError(parsed, status, endpointPath, apiKey) {
  const rawCode =
    typeof parsed?.error?.code === 'string' && parsed.error.code.trim()
      ? parsed.error.code.trim()
      : typeof parsed?.code === 'string' && parsed.code.trim()
        ? parsed.code.trim()
        : '';
  const rawMsg =
    typeof parsed?.error?.message === 'string' && parsed.error.message.trim()
      ? parsed.error.message.trim()
      : typeof parsed?.message === 'string' && parsed.message.trim()
        ? parsed.message.trim()
        : '';
  const cleanMsg = sanitizeGatewayErrorMessage(rawMsg, apiKey);

  if (status === 401 || rawCode === 'UNAUTHORIZED' || rawCode === 'INVALID_API_KEY') {
    return createGatewayError(
      cleanMsg || 'Gateway rejected authentication (HTTP 401). Check your Gateway API key in the Gemini App panel.',
      { code: 'GATEWAY_AUTH_FAILED', status: 401 },
    );
  }
  if (rawCode === 'MCP_DISABLED') {
    return createGatewayError(
      cleanMsg || 'Gateway /mcp endpoint is disabled on the server.',
      { code: 'GATEWAY_MCP_DISABLED', status: 403 },
    );
  }
  if (rawCode === 'NATIVE_YOUTUBE_DISABLED') {
    return createGatewayError(
      cleanMsg || 'YouTube Summary is disabled on the configured Gateway.',
      { code: 'NATIVE_YOUTUBE_DISABLED', status: 403 },
    );
  }
  if (status === 404 || status === 405 || rawCode === 'UNSUPPORTED_ENDPOINT' || rawCode === 'ENDPOINT_NOT_FOUND') {
    return createGatewayError(
      cleanMsg || `Configured Gateway does not support ${endpointPath} (HTTP ${status}).`,
      { code: 'GATEWAY_UNSUPPORTED_ENDPOINT', status },
    );
  }
  const code = /^[A-Z0-9_]{2,64}$/.test(rawCode) ? rawCode : `GATEWAY_HTTP_${status}`;
  const nativeToolReportReason =
    code === 'UNSUPPORTED_NATIVE_TOOL_REPORT'
      ? normalizeNativeToolReportReason(parsed?.error?.native_tool_report_reason)
      : null;
  return createGatewayError(
    cleanMsg || `Gateway returned HTTP ${status} for ${endpointPath}.`,
    { code, status, nativeToolReportReason },
  );
}

async function requestGatewayJson({
  url,
  apiKey,
  endpointPath,
  method = 'POST',
  body,
  headers: extraHeaders,
  signal,
  timeoutMs = DEFAULT_CHAT_TIMEOUT_MS,
  maxResponseBytes = MAX_CHAT_RESPONSE_BYTES,
  commitOnOkResponse = false,
  commitOnNonRetryableError = false,
  fetchImpl = fetch,
}) {
  if (signal?.aborted) {
    throw createGatewayError('Gateway request was cancelled.', {
      code: 'REQUEST_CANCELLED',
      status: 499,
    });
  }
  const normalizedKey = normalizeGatewayApiKey(apiKey);
  const fullUrl = joinGatewayEndpoint(url, endpointPath);
  const headers = {
    Accept: 'application/json',
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(normalizedKey ? { Authorization: `Bearer ${normalizedKey}` } : {}),
    ...(extraHeaders || {}),
  };

  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort(signal.reason);
  if (signal) {
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Gateway request timed out after ${timeoutMs}ms`));
      }, timeoutMs)
    : null;

  try {
    let res;
    try {
      res = await fetchImpl(fullUrl, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw createGatewayError('Gateway request was cancelled.', {
          code: 'REQUEST_CANCELLED',
          status: 499,
          cause: err,
        });
      }
      if (timedOut) {
        throw createGatewayError(
          `Gateway request to ${describeOrigin(fullUrl)} timed out after ${Math.round(timeoutMs / 1000)}s.`,
          { code: 'GATEWAY_TIMEOUT', status: 504, cause: err },
        );
      }
      const detail = sanitizeGatewayErrorMessage(err?.cause?.message || err?.message || '', normalizedKey);
      throw createGatewayError(
        `Could not reach Gateway at ${describeOrigin(fullUrl)}${detail ? `: ${detail}` : ''}.`,
        { code: 'GATEWAY_UNREACHABLE', status: 502, cause: err },
      );
    }

    const nonRetryable = headerIndicatesNonRetryable(res);
    // HTTP 4xx validation/auth/payload-too-large errors (e.g. 413) reject before upstream generation begins;
    // keep retryable: false without falsely marking them as generationCommitted.
    const errorImpliesCommitted = Boolean(
      commitOnNonRetryableError &&
      nonRetryable &&
      res.status >= 500,
    );
    const committedAfterHeaders = Boolean((commitOnOkResponse && res.ok) || errorImpliesCommitted);
    let rawText;
    try {
      rawText = await readBoundedText(res, maxResponseBytes);
    } catch (readErr) {
      if (signal?.aborted) {
        throw createGatewayError('Gateway request was cancelled.', {
          code: 'REQUEST_CANCELLED',
          status: 499,
          retryable: nonRetryable ? false : undefined,
          generationCommitted: committedAfterHeaders,
          cause: readErr,
        });
      }
      if (timedOut) {
        throw createGatewayError(
          `Gateway response from ${describeOrigin(fullUrl)} timed out after ${Math.round(timeoutMs / 1000)}s.`,
          {
            code: 'GATEWAY_TIMEOUT',
            status: 504,
            retryable: nonRetryable ? false : undefined,
            generationCommitted: committedAfterHeaders,
            cause: readErr,
          },
        );
      }
      if (readErr && typeof readErr === 'object') {
        readErr.fromGateway = true;
        if (nonRetryable) readErr.retryable = false;
        if (committedAfterHeaders) readErr.generationCommitted = true;
      }
      throw readErr;
    }

    let parsed = null;
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const err = extractGatewayError(parsed, res.status, endpointPath, normalizedKey);
      if (nonRetryable) err.retryable = false;
      if (errorImpliesCommitted) err.generationCommitted = true;
      throw err;
    }
    if (!parsed || typeof parsed !== 'object') {
      throw createGatewayError(
        `Gateway returned an invalid JSON response for ${endpointPath}.`,
        {
          code: 'GATEWAY_INVALID_RESPONSE',
          status: 502,
          retryable: nonRetryable ? false : undefined,
          generationCommitted: committedAfterHeaders,
        },
      );
    }
    return { data: parsed, headers: res.headers, nonRetryable, status: res.status };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

function sanitizeModelIdList(rawItems, apiKey, { extractId = (x) => x } = {}) {
  if (!Array.isArray(rawItems)) return null;
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  const lowerKey = trimmedKey.length >= 8 ? trimmedKey.toLowerCase() : '';
  const seen = new Set();
  const models = [];
  for (const item of rawItems) {
    const rawId = extractId(item);
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || !SAFE_GATEWAY_MODEL_RE.test(id) || seen.has(id)) continue;
    if (trimmedKey && (id.includes(trimmedKey) || (lowerKey && id.toLowerCase().includes(lowerKey)))) continue;
    seen.add(id);
    models.push(id);
    if (models.length >= MAX_DISCOVERED_MODELS) break;
  }
  return models;
}

function sanitizeStructuredPoolQuota(raw, apiKey = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.ready !== 'boolean' || !Array.isArray(raw.tiers)) return null;
  const clampPct = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null);
  const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const tiers = raw.tiers
    .filter((item) => item && typeof item === 'object' && typeof item.tier === 'string' && item.tier.trim())
    .slice(0, 16)
    .map((item) => {
      const windows = Array.isArray(item.windows)
        ? item.windows
            .filter((w) => w && typeof w === 'object' && typeof w.label === 'string' && clampPct(w.avgRemainingPercent) !== null)
            .slice(0, 16)
            .map((w) => {
              const avg = clampPct(w.avgRemainingPercent);
              const rawMin = clampPct(w.minRemainingPercent);
              const rawMax = clampPct(w.maxRemainingPercent);
              const cleanLabel = redactGatewayCredentials(
                w.label.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(),
                apiKey,
              ).slice(0, 64) || 'Usage window';
              return {
                label: cleanLabel,
                accountCount: Math.max(1, nonNegInt(w.accountCount)),
                avgRemainingPercent: avg,
                minRemainingPercent: rawMin === null ? avg : Math.min(avg, rawMin),
                maxRemainingPercent: rawMax === null ? avg : Math.max(avg, rawMax),
              };
            })
        : [];
      const remAvg = clampPct(item.remainingPercentAvg);
      const rawRemMin = clampPct(item.remainingPercentMin);
      const cleanTier = redactGatewayCredentials(
        item.tier.replace(/[\u0000-\u001f\u007f]+/g, '').trim(),
        apiKey,
      ).toLowerCase().slice(0, 32) || 'unknown';
      return {
        tier: cleanTier,
        accountCount: nonNegInt(item.accountCount),
        snapshotCount: nonNegInt(item.snapshotCount),
        windows,
        remainingPercentAvg: remAvg,
        remainingPercentMin: remAvg === null ? null : (rawRemMin === null ? remAvg : Math.min(remAvg, rawRemMin)),
        remainingPercentCount: remAvg === null ? 0 : nonNegInt(item.remainingPercentCount),
      };
    });
  const routableModels = Array.isArray(raw.routableModels)
    ? sanitizeModelIdList(raw.routableModels, apiKey)
    : null;
  return {
    version: typeof raw.version === 'string'
      ? redactGatewayCredentials(raw.version.replace(/[\u0000-\u001f\u007f]+/g, '').trim(), apiKey).slice(0, 32) || 'unknown'
      : 'unknown',
    ready: raw.ready,
    eligibleAccounts: nonNegInt(raw.eligibleAccounts),
    totalAccounts: nonNegInt(raw.totalAccounts),
    verifiedAccounts: nonNegInt(raw.verifiedAccounts),
    snapshotCount: nonNegInt(raw.snapshotCount),
    subscriptionTiers: tiers.length ? tiers.map((t) => `${t.tier}: ${t.accountCount}`).join(', ') : null,
    tiers,
    ...(routableModels !== null ? { routableModels } : {}),
    snapshotNote: null,
  };
}

export function parseGatewayPoolQuotaSummary(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  const lines = text ? text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
  let version = null;
  let ready = null;
  let eligibleAccounts = null;
  let totalAccounts = null;
  let verifiedAccounts = null;
  let subscriptionTiers = null;
  let snapshotNote = null;

  for (const line of lines) {
    const verMatch = line.match(/Gemini App2API Pool Status \(v([^)]+)\)/i);
    if (verMatch) {
      version = verMatch[1].trim();
      continue;
    }
    const readyMatch = line.match(/^-\s*Ready:\s*(yes|no)$/i);
    if (readyMatch) {
      ready = readyMatch[1].toLowerCase() === 'yes';
      continue;
    }
    const eligMatch = line.match(/^-\s*Eligible accounts:\s*(\d+)\s*\/\s*(\d+)\s*total\s*\((\d+)\s*verified\)/i);
    if (eligMatch) {
      eligibleAccounts = Number.parseInt(eligMatch[1], 10);
      totalAccounts = Number.parseInt(eligMatch[2], 10);
      verifiedAccounts = Number.parseInt(eligMatch[3], 10);
      continue;
    }
    const tiersMatch = line.match(/^-\s*Subscription tiers:\s*(.+)$/i);
    if (tiersMatch) {
      subscriptionTiers = tiersMatch[1].trim();
      continue;
    }
    const snapMatch = line.match(/^-\s*Saved quota snapshots:\s*(.+)$/i);
    if (snapMatch) {
      snapshotNote = snapMatch[1].trim();
    }
  }

  return {
    version,
    ready,
    eligibleAccounts,
    totalAccounts,
    verifiedAccounts,
    snapshotCount: null,
    subscriptionTiers,
    tiers: [],
    snapshotNote,
  };
}

function decodeBase64Field(b64, label, { maxBytes, generationCommitted = true } = {}) {
  if (typeof b64 !== 'string' || !b64.trim()) {
    throw createGatewayError(`Gateway response is missing ${label} payload.`, {
      code: 'GATEWAY_INVALID_RESPONSE',
      status: 502,
      generationCommitted,
    });
  }
  const clean = b64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw createGatewayError(`Gateway returned malformed base64 for ${label}.`, {
      code: 'GATEWAY_INVALID_RESPONSE',
      status: 502,
      generationCommitted,
    });
  }
  const buf = Buffer.from(clean, 'base64');
  if (buf.length === 0) {
    throw createGatewayError(`Gateway returned empty ${label} bytes.`, {
      code: 'GATEWAY_INVALID_RESPONSE',
      status: 502,
      generationCommitted,
    });
  }
  if (maxBytes && buf.length > maxBytes) {
    throw createGatewayError(`Gateway ${label} payload exceeded limit (${maxBytes} bytes).`, {
      code: 'GATEWAY_RESPONSE_TOO_LARGE',
      status: 502,
      generationCommitted,
    });
  }
  return buf;
}

function extractChatMessageText(rawContent) {
  if (typeof rawContent === 'string') return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

export function createGatewayClient({ fetchImpl = fetch } = {}) {
  async function listModels({ url, apiKey, signal, timeoutMs = DEFAULT_META_TIMEOUT_MS } = {}) {
    const { data } = await requestGatewayJson({
      url,
      apiKey,
      endpointPath: '/v1/models',
      method: 'GET',
      signal,
      timeoutMs,
      maxResponseBytes: MAX_META_RESPONSE_BYTES,
      fetchImpl,
    });
    if (!Array.isArray(data?.data)) {
      throw createGatewayError('Gateway /v1/models returned an invalid response (missing data array).', {
        code: 'GATEWAY_INVALID_RESPONSE',
        status: 502,
      });
    }
    return sanitizeModelIdList(data.data, apiKey, { extractId: (item) => item?.id }) || [];
  }

  async function fetchPoolQuota({ url, apiKey, signal, timeoutMs = DEFAULT_META_TIMEOUT_MS } = {}) {
    const { data } = await requestGatewayJson({
      url,
      apiKey,
      endpointPath: '/mcp',
      method: 'POST',
      headers: {
        'MCP-Protocol-Version': DEFAULT_MCP_PROTOCOL_VERSION,
      },
      body: {
        jsonrpc: '2.0',
        id: 'mcp-quota-1',
        method: 'tools/call',
        params: {
          name: 'gemini_quota',
          arguments: {},
        },
      },
      signal,
      timeoutMs,
      maxResponseBytes: MAX_META_RESPONSE_BYTES,
      fetchImpl,
    });
    if (data?.error) {
      throw createGatewayError(
        sanitizeGatewayErrorMessage(data.error.message || 'Gateway /mcp error', apiKey),
        { code: 'GATEWAY_MCP_ERROR', status: 502 },
      );
    }
    const result = data?.result;
    const rawQuotaText = Array.isArray(result?.content)
      ? result.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
      : '';
    if (result?.isError) {
      throw createGatewayError(
        sanitizeGatewayErrorMessage(rawQuotaText || 'Gateway quota query failed.', apiKey),
        { code: 'GATEWAY_QUOTA_ERROR', status: 502 },
      );
    }
    const structured = sanitizeStructuredPoolQuota(result?.structuredContent, apiKey);
    if (structured) {
      return {
        text: formatGatewayPoolQuotaText(structured),
        parsed: structured,
      };
    }
    const sanitizedText = sanitizeGatewayPublicText(rawQuotaText, apiKey, MAX_QUOTA_TEXT_CHARS);
    if (!sanitizedText) {
      throw createGatewayError('Gateway /mcp returned an empty quota response.', {
        code: 'GATEWAY_INVALID_RESPONSE',
        status: 502,
      });
    }
    const parsed = parseGatewayPoolQuotaSummary(sanitizedText);
    if (
      parsed.version === null &&
      parsed.ready === null &&
      parsed.totalAccounts === null &&
      parsed.snapshotNote === null
    ) {
      throw createGatewayError('Gateway /mcp did not return a valid gemini-app2api pool quota response.', {
        code: 'GATEWAY_INVALID_RESPONSE',
        status: 502,
      });
    }
    return {
      text: sanitizedText,
      parsed,
    };
  }

  async function testConnection({ url, apiKey, signal, timeoutMs = DEFAULT_META_TIMEOUT_MS } = {}) {
    const canonicalUrl = canonicalizeGatewayBaseUrl(url);
    const deadlineAt = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : null;
    const remainingMs = () => (deadlineAt === null ? timeoutMs : Math.max(1, deadlineAt - Date.now()));
    const models = await listModels({ url: canonicalUrl, apiKey, signal, timeoutMs: remainingMs() });
    let quota = null;
    let mcpAvailable = false;
    let mcpQuotaStatus = 'unavailable';
    let mcpNote = null;
    if (deadlineAt !== null && Date.now() >= deadlineAt) {
      mcpNote = 'Timed out before querying Gateway /mcp pool quota.';
    } else {
      try {
        quota = await fetchPoolQuota({ url: canonicalUrl, apiKey, signal, timeoutMs: remainingMs() });
        mcpAvailable = true;
        mcpQuotaStatus = Array.isArray(quota?.parsed?.routableModels) ? 'projected' : 'legacy_ok';
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err?.code === 'GATEWAY_AUTH_FAILED') throw err;
        mcpAvailable = false;
        mcpQuotaStatus =
          err?.code === 'GATEWAY_UNSUPPORTED_ENDPOINT'
            ? 'unsupported'
            : 'unavailable';
        mcpNote = err?.code === 'GATEWAY_UNSUPPORTED_ENDPOINT'
          ? 'Gateway /mcp pool quota endpoint was not found (HTTP 404/405). Pool quota and native Gemini features require a gemini-app2api Gateway with /mcp enabled.'
          : (err?.message || 'Pool quota summary (/mcp) unavailable on this gateway.');
      }
    }
    return {
      ok: true,
      url: canonicalUrl,
      models,
      routableModels: Array.isArray(quota?.parsed?.routableModels) ? quota.parsed.routableModels : null,
      mcpAvailable,
      mcpQuotaStatus,
      mcpNote,
      quotaText: quota?.text || null,
      quotaParsed: quota?.parsed || null,
    };
  }

  async function runChatCompletion({ url, apiKey, payload, signal, timeoutMs = DEFAULT_CHAT_TIMEOUT_MS, onTextDelta } = {}) {
    const body = { ...payload, stream: false };
    const { data } = await requestGatewayJson({
      url,
      apiKey,
      endpointPath: '/v1/chat/completions',
      method: 'POST',
      body,
      signal,
      timeoutMs,
      maxResponseBytes: MAX_CHAT_RESPONSE_BYTES,
      fetchImpl,
    });
    const choices = Array.isArray(data?.choices) ? data.choices : null;
    if ((!choices || choices.length === 0) && !data?.error) {
      throw createGatewayError('Gateway returned an invalid chat completion response (missing choices).', {
        code: 'GATEWAY_INVALID_RESPONSE',
        status: 502,
      });
    }
    const choice = choices?.[0] ?? null;
    const msg = choice?.message;
    const content = extractChatMessageText(msg?.content);
    const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
    const incomplete = data?.status === 'incomplete' || Boolean(data?.error) || choice?.finish_reason === 'length';
    let streamed = false;
    if (typeof onTextDelta === 'function' && content.length > 0 && !incomplete) {
      onTextDelta(content);
      streamed = true;
    }
    const rawIncompleteReason = data?.error?.code || data?.incomplete_details?.reason || (choice?.finish_reason === 'length' ? 'length' : null);
    const incompleteReason = typeof rawIncompleteReason === 'string' && rawIncompleteReason.trim()
      ? sanitizeGatewayErrorMessage(rawIncompleteReason, apiKey).slice(0, 128) || null
      : null;
    return {
      content,
      toolCalls,
      model: typeof data?.model === 'string' && data.model ? data.model : body.model,
      annotations: Array.isArray(msg?.annotations) ? msg.annotations : [],
      ...(data?.native_search ? { nativeSearch: data.native_search } : {}),
      ...(data?.native_youtube ? { nativeYoutube: data.native_youtube } : {}),
      usage: data?.usage ?? null,
      incomplete,
      incompleteReason,
      streamed,
    };
  }

  async function runImageGeneration({ url, apiKey, body, signal, timeoutMs = DEFAULT_CHAT_TIMEOUT_MS } = {}) {
    const { data, headers } = await requestGatewayJson({
      url,
      apiKey,
      endpointPath: '/v1/images/generations',
      method: 'POST',
      body,
      signal,
      timeoutMs,
      maxResponseBytes: MAX_MEDIA_RESPONSE_BYTES,
      commitOnOkResponse: true,
      commitOnNonRetryableError: true,
      fetchImpl,
    });
    if (body?.quality === 'high') {
      const routingAck = typeof headers?.get === 'function' ? headers.get('x-gemini-image-quality-routing') : null;
      if (routingAck !== 'confirmed_high_res') {
        throw createGatewayError(
          'Remote gateway did not confirm strict high-res (Pro/Ultra) routing for quality="high". Upgrade the gateway or omit quality="high".',
          {
            code: 'GATEWAY_IMAGE_QUALITY_UNSUPPORTED',
            status: 502,
            generationCommitted: true,
          },
        );
      }
    }
    const first = Array.isArray(data?.data) ? data.data[0] : null;
    if (!first || typeof first !== 'object') {
      throw createGatewayError('Gateway returned no generated image.', {
        code: 'GATEWAY_INVALID_RESPONSE',
        status: 502,
        generationCommitted: true,
      });
    }
    const bytes = decodeBase64Field(first.b64_json, 'image', { maxBytes: 32 * 1024 * 1024 });
    const mimeType = typeof first.mime_type === 'string' && first.mime_type.startsWith('image/')
      ? first.mime_type
      : 'image/png';
    return {
      data: bytes,
      mimeType,
      width: Number.isFinite(first.width) ? first.width : null,
      height: Number.isFinite(first.height) ? first.height : null,
      model: typeof data?.model === 'string' && data.model ? data.model : (body?.model || 'nano-banana'),
      attribution: sanitizeRemoteAttribution(data?.attribution),
    };
  }

  async function runMusicGeneration({ url, apiKey, body, signal, timeoutMs = DEFAULT_CHAT_TIMEOUT_MS } = {}) {
    const { data } = await requestGatewayJson({
      url,
      apiKey,
      endpointPath: '/v1/music/generations',
      method: 'POST',
      body,
      signal,
      timeoutMs,
      maxResponseBytes: MAX_MEDIA_RESPONSE_BYTES,
      commitOnOkResponse: true,
      commitOnNonRetryableError: true,
      fetchImpl,
    });
    const first = Array.isArray(data?.data) ? data.data[0] : null;
    if (!first || typeof first !== 'object') {
      throw createGatewayError('Gateway returned no generated music track.', {
        code: 'GATEWAY_INVALID_RESPONSE',
        status: 502,
        generationCommitted: true,
      });
    }
    const bytes = decodeBase64Field(first.b64_json, 'music', { maxBytes: 32 * 1024 * 1024 });
    const format = first.format === 'mp4' ? 'mp4' : (body?.format === 'mp4' ? 'mp4' : 'mp3');
    const mimeType = typeof first.mime_type === 'string' && /^(?:audio|video)\//i.test(first.mime_type)
      ? first.mime_type
      : (format === 'mp4' ? 'video/mp4' : 'audio/mpeg');
    const filename = sanitizeRemoteFilename(
      first.filename,
      format === 'mp4' ? 'gemini-music.mp4' : 'gemini-music.mp3',
    );
    let cover = null;
    if (typeof first.cover_b64_json === 'string' && first.cover_b64_json.trim()) {
      try {
        const coverBytes = decodeBase64Field(first.cover_b64_json, 'cover art', { maxBytes: 16 * 1024 * 1024, generationCommitted: false });
        cover = {
          data: coverBytes,
          mimeType: typeof first.cover_mime_type === 'string' && first.cover_mime_type.startsWith('image/')
            ? first.cover_mime_type
            : 'image/jpeg',
          width: Number.isFinite(first.cover_width) ? first.cover_width : null,
          height: Number.isFinite(first.cover_height) ? first.cover_height : null,
        };
      } catch {
        cover = null;
      }
    }
    return {
      data: bytes,
      format,
      mimeType,
      filename,
      ...(Number.isFinite(first.duration_ms) ? { durationMs: first.duration_ms } : {}),
      ...(cover ? { cover } : {}),
      model: typeof data?.model === 'string' && data.model ? data.model : 'lyria',
      attribution: sanitizeRemoteAttribution(data?.attribution),
    };
  }

  async function runVideoGeneration({ url, apiKey, body, signal, timeoutMs = DEFAULT_VIDEO_TIMEOUT_MS } = {}) {
    const { data } = await requestGatewayJson({
      url,
      apiKey,
      endpointPath: '/v1/videos/generations',
      method: 'POST',
      body,
      signal,
      timeoutMs,
      maxResponseBytes: MAX_MEDIA_RESPONSE_BYTES,
      commitOnOkResponse: true,
      commitOnNonRetryableError: true,
      fetchImpl,
    });
    const first = Array.isArray(data?.data) ? data.data[0] : null;
    if (!first || typeof first !== 'object') {
      throw createGatewayError('Gateway returned no generated video.', {
        code: 'GATEWAY_INVALID_RESPONSE',
        status: 502,
        generationCommitted: true,
      });
    }
    const bytes = decodeBase64Field(first.b64_json, 'video', { maxBytes: 36 * 1024 * 1024 });
    const format = first.format === 'gif' ? 'gif' : (body?.format === 'gif' ? 'gif' : 'mp4');
    const mimeType = typeof first.mime_type === 'string' && /^(?:video\/|image\/gif)/i.test(first.mime_type)
      ? first.mime_type
      : (format === 'gif' ? 'image/gif' : 'video/mp4');
    const filename = sanitizeRemoteFilename(
      first.filename,
      format === 'gif' ? 'gemini-video.gif' : 'gemini-video.mp4',
    );
    let thumbnail = null;
    if (typeof first.thumbnail_b64_json === 'string' && first.thumbnail_b64_json.trim()) {
      try {
        const thumbBytes = decodeBase64Field(first.thumbnail_b64_json, 'thumbnail', { maxBytes: 16 * 1024 * 1024, generationCommitted: false });
        thumbnail = {
          data: thumbBytes,
          mimeType: typeof first.thumbnail_mime_type === 'string' && first.thumbnail_mime_type.startsWith('image/')
            ? first.thumbnail_mime_type
            : 'image/jpeg',
          width: Number.isFinite(first.thumbnail_width) ? first.thumbnail_width : null,
          height: Number.isFinite(first.thumbnail_height) ? first.thumbnail_height : null,
        };
      } catch {
        thumbnail = null;
      }
    }
    return {
      data: bytes,
      format,
      aspectRatio: typeof first.aspect_ratio === 'string' && first.aspect_ratio ? first.aspect_ratio : (body?.aspect_ratio || '16:9'),
      mimeType,
      filename,
      ...(Number.isFinite(first.width) ? { width: first.width } : {}),
      ...(Number.isFinite(first.height) ? { height: first.height } : {}),
      ...(Number.isFinite(first.duration_ms) ? { durationMs: first.duration_ms } : {}),
      ...(thumbnail ? { thumbnail } : {}),
      model: typeof data?.model === 'string' && data.model ? data.model : 'veo',
      attribution: sanitizeRemoteAttribution(data?.attribution),
      conversationCleanedUp: data?.conversation_cleaned_up ?? null,
    };
  }

  return {
    listModels,
    fetchPoolQuota,
    testConnection,
    runChatCompletion,
    runImageGeneration,
    runMusicGeneration,
    runVideoGeneration,
  };
}
