import { TOOL_ERRORS } from '../../src/gateway/automatic-recovery.mjs';
import { TOOL_JSON_REASONS } from '../../src/tool-protocol.mjs';
import {
  MODEL_MODES,
  REASONING_EFFORT_LEVELS,
  canonicalModel,
  isSynchronousThinkingLevel,
  toChatAnnotations,
} from '../../src/openai-contract.mjs';
import { estimateUsage } from '../../src/openai-usage.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import {
  formatUnsupportedNativeToolGuidance,
  isUnsupportedNativeToolCode,
  normalizeNativeToolReportReason,
} from '../../src/gateway/native-tool-guidance.mjs';
import {
  QUOTA_DOWNGRADE_REASONS,
  quotaDowngradeCode,
} from '../../src/gateway/quota-failover.mjs';

export const NON_RETRYABLE_ERROR_CODES = new Set([
  'NATIVE_PRECONDITION_REQUIRED',
  'MODEL_DOWNGRADE_REJECTED',
  'NATIVE_RESPONSE_REFUSED',
  'NATIVE_ASYNC_RESPONSE_UNSUPPORTED',
  'NATIVE_DEEP_THINK_UNSUPPORTED',
  'NATIVE_QUOTA_EXHAUSTED',
  'UNSUPPORTED_NATIVE_TOOL_REPORT',
  'UNSUPPORTED_NATIVE_TOOL_EVENT',
  'OAUTH_LOGGED_OUT',
  'OAUTH_REFRESH_FAILED',
  'OAUTH_ACCOUNT_CHANGED',
]);

export function resolveQuotaRetryAfterSeconds(
  error,
  { effectiveModel, cachedUsageWindows = null, nowMs = Date.now() } = {},
) {
  if (error?.code !== 'NATIVE_QUOTA_EXHAUSTED') return null;
  const parseFutureMs = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) && ms > nowMs ? ms : null;
  };
  const toSeconds = (resetAtMs) => Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));

  const obs = error?.quotaObservation;
  if (obs && typeof obs === 'object' && obs.source === 'official') {
    const resolvedModel = canonicalModel(effectiveModel || obs.observedModel);
    const requestedMode =
      typeof resolvedModel === 'string' && Object.hasOwn(MODEL_MODES, resolvedModel)
        ? MODEL_MODES[resolvedModel]
        : null;
    const refills = Array.isArray(obs.refills) ? obs.refills : [];
    const budgets = Array.isArray(obs.budgets) ? obs.budgets : [];

    if (requestedMode !== null) {
      let earliestMatched = null;
      for (const r of refills) {
        if (!Number.isSafeInteger(r?.featureMode) || r.featureMode !== requestedMode) continue;
        const ms = parseFutureMs(r?.refillAt);
        if (ms !== null && (earliestMatched === null || ms < earliestMatched)) earliestMatched = ms;
      }
      if (earliestMatched !== null) return toSeconds(earliestMatched);
    }

    let earliestExhaustedBudget = null;
    for (const b of budgets) {
      const zeroAvailable =
        b?.available === 0 &&
        (b.max === null || b.max === undefined || (typeof b.max === 'number' && b.max > 0));
      if (!(zeroAvailable || b?.remainingPercent === 0)) continue;
      const ms = parseFutureMs(b?.refillAt);
      if (ms !== null && (earliestExhaustedBudget === null || ms < earliestExhaustedBudget)) {
        earliestExhaustedBudget = ms;
      }
    }
    if (earliestExhaustedBudget !== null) return toSeconds(earliestExhaustedBudget);

    let earliestUnscoped = null;
    for (const r of refills) {
      if (r?.featureMode !== undefined && r?.featureMode !== null) continue;
      const ms = parseFutureMs(r?.refillAt);
      if (ms !== null && (earliestUnscoped === null || ms < earliestUnscoped)) earliestUnscoped = ms;
    }
    if (earliestUnscoped !== null) return toSeconds(earliestUnscoped);
  }

  if (error?.nativeEvidence?.downgradeReason !== 3 && Array.isArray(cachedUsageWindows)) {
    let latestExhausted = null;
    for (const w of cachedUsageWindows) {
      if (typeof w?.used !== 'number' || !Number.isFinite(w.used) || w.used < 100) continue;
      const ms = parseFutureMs(w?.resetsAt);
      if (ms !== null && (latestExhausted === null || ms > latestExhausted)) latestExhausted = ms;
    }
    if (latestExhausted !== null) return toSeconds(latestExhausted);
  }

  return null;
}

function explainOpenCodeError(code, error) {
  const attempts = Number.isSafeInteger(error?.providerAttempts) && error.providerAttempts > 1
    ? ` after ${error.providerAttempts} attempts`
    : '';
  if (code === 'NATIVE_QUOTA_INSUFFICIENT') {
    return 'Gemini usage is running low: Google offered a lower-tier model instead. Wait for the quota window to reset or switch to gemini-app/gemini-auto.';
  }
  if (code === 'NATIVE_QUOTA_EXHAUSTED') {
    return 'Gemini usage limit reached. Wait for the next quota reset.';
  }
  if (code === 'NATIVE_RATE_LIMITED' || code === 'RATE_LIMITED') {
    return 'Google is rate-limiting requests right now. Try again shortly or reduce concurrent requests.';
  }
  if (code === 'NATIVE_RESPONSE_REFUSED') {
    return 'Google refused to answer this request (native refusal signal).';
  }
  if (code === 'NATIVE_TURN_TIMEOUT' || code === 'REQUEST_DEADLINE') {
    const raw = typeof error?.message === 'string' ? error.message.trim() : '';
    return raw && raw !== 'Native response failed verification' && raw !== code
      ? raw
      : 'Gemini request timed out before completing.';
  }
  if (code === 'EMPTY_NATIVE_RESPONSE') {
    return `Gemini returned an empty response${attempts}.`;
  }
  if (code === 'INCOMPLETE_NATIVE_RESPONSE') {
    return `Gemini response ended before completion${attempts}.`;
  }
  if (code === 'NATIVE_SOFT_ERROR_RESPONSE') {
    return `Gemini returned a transient generic error response${attempts}.`;
  }
  if (code === 'NATIVE_UPSTREAM_UNAVAILABLE') {
    return `Google Gemini upstream service is temporarily unavailable${attempts}.`;
  }
  if (code === 'TOOL_CALL_LIMIT') {
    return `Gemini emitted more than 32 tool calls in a single turn${attempts}.`;
  }
  if (TOOL_ERRORS.has(code)) {
    const reason = error?.toolProtocolReason ?? error?.nativeEvidence?.toolProtocolReason;
    const detail = TOOL_JSON_REASONS.includes(reason) ? `: ${reason}` : '';
    return `Gemini produced an unreadable or invalid tool call${detail}${attempts}.`;
  }
  return null;
}

export function formatOpenCodeErrorMessage(code, error, upstreamMessage = extractSafeUpstreamMessage(error, { singleLine: true })) {
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    return `[${code}] Google rejected this request as a precondition failure${upstreamMessage ? ` (upstream: ${upstreamMessage})` : ''}. Try gemini-app/gemini-auto to check whether an explicit model mode is restricted, or if native Gemini Terms of Service have not been accepted, run /connect again (with GEMINI_OPENCODE_ACCEPT_TERMS unset or 1) or accept terms in the official Gemini mobile app.`;
  }
  if (code === 'MODEL_DOWNGRADE_REJECTED') {
    return `[${code}] Google downgraded the requested model to Auto${upstreamMessage ? ` (upstream: ${upstreamMessage})` : ''}. Ensure Gemini History is enabled at https://myactivity.google.com/product/gemini (Google forces Auto when History is off), check account plan eligibility, or switch to gemini-app/gemini-auto.`;
  }
  if (isUnsupportedNativeToolCode(code)) {
    return `[${code}] ${formatUnsupportedNativeToolGuidance('opencode', {
      nativeToolTurn: error?.nativeToolTurn === true,
      reportReason: code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' ? error?.nativeToolReportReason : null,
    })}`;
  }
  const explained = explainOpenCodeError(code, error);
  const fallback = !explained && !upstreamMessage && typeof error?.message === 'string' && error.message && error.message !== code && error.message !== 'Native response failed verification'
    ? error.message
    : '';
  const text = explained || fallback;
  const upstream = upstreamMessage ? `(upstream: ${upstreamMessage})` : '';
  return [`[${code}]`, text, upstream].filter(Boolean).join(' ');
}

export function jsonErrorResponse(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'UPSTREAM_ERROR';
  // Standalone OpenCode bridge maps deterministic precondition and unsupported-tool failures to 4xx
  // (412 / 422) so AI SDK and Magpie do not waste 5xx retries; shared gateway /v1/* keeps its
  // documented 502 contract unchanged.
  const status = code === 'NATIVE_PRECONDITION_REQUIRED'
    ? 412
    : code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' || code === 'UNSUPPORTED_NATIVE_TOOL_EVENT'
      ? 422
      : Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
        ? error.status
        : code === 'NATIVE_PERMISSION_OR_AUTH' ||
            code === 'OAUTH_REFRESH_FAILED' ||
            code === 'OAUTH_LOGGED_OUT' ||
            code === 'OAUTH_ACCOUNT_CHANGED'
          ? 401
          : code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'NATIVE_QUOTA_INSUFFICIENT'
            ? 429
            : 502;
  const type = status === 429
    ? 'rate_limit_error'
    : status === 401 || status === 403
      ? 'authentication_error'
      : status >= 500
        ? 'server_error'
        : 'invalid_request_error';
  const reason = error?.nativeEvidence?.downgradeReason;
  const quotaReason =
    status === 429 &&
    (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'NATIVE_QUOTA_INSUFFICIENT') &&
    quotaDowngradeCode(reason) === code
      ? QUOTA_DOWNGRADE_REASONS[reason]
      : null;
  const message = formatOpenCodeErrorMessage(code, error);
  const headers = { 'content-type': 'application/json' };
  if (status === 413 || NON_RETRYABLE_ERROR_CODES.has(code) || error?.recoveryExhausted === true) {
    headers['x-should-retry'] = 'false';
  }
  const retryAfterSeconds =
    code === 'NATIVE_QUOTA_EXHAUSTED'
      ? (error?.retryAfterSeconds === null
          ? null
          : Number.isSafeInteger(error?.retryAfterSeconds) && error.retryAfterSeconds >= 1
            ? error.retryAfterSeconds
            : resolveQuotaRetryAfterSeconds(error))
      : null;
  if (retryAfterSeconds !== null) {
    headers['retry-after'] = String(retryAfterSeconds);
  }
  const nativeToolReportReason =
    code === 'UNSUPPORTED_NATIVE_TOOL_REPORT'
      ? normalizeNativeToolReportReason(error?.nativeToolReportReason)
      : null;
  if (Number.isSafeInteger(error?.providerAttempts) && error.providerAttempts > 0) {
    headers['x-gemini-provider-attempts'] = String(error.providerAttempts);
  }
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code,
        param: error?.param ?? null,
        ...(quotaReason ? { quota_reason: quotaReason } : {}),
        ...(nativeToolReportReason ? { native_tool_report_reason: nativeToolReportReason } : {}),
      },
    }),
    {
      status,
      headers,
    },
  );
}

export function measurePromptChars(payload) {
  if (!Array.isArray(payload?.messages)) return 0;
  let total = 0;
  for (const m of payload.messages) {
    if (typeof m?.content === 'string') total += Buffer.byteLength(m.content, 'utf8');
    else if (Array.isArray(m?.content)) {
      for (const p of m.content) {
        if (typeof p?.text === 'string') total += Buffer.byteLength(p.text, 'utf8');
      }
    }
    if (Array.isArray(m?.tool_calls)) {
      total += Buffer.byteLength(JSON.stringify(m.tool_calls), 'utf8');
    }
  }
  if (Array.isArray(payload?.tools) && payload.tools.length) {
    total += Buffer.byteLength(JSON.stringify(payload.tools), 'utf8');
  }
  return total;
}

export async function readRequestJson(input, init) {
  if (typeof init?.body === 'string') return JSON.parse(init.body);
  if (init?.body instanceof Uint8Array) return JSON.parse(Buffer.from(init.body).toString('utf8'));
  if (init?.body instanceof ArrayBuffer) return JSON.parse(Buffer.from(init.body).toString('utf8'));
  if (input instanceof Request) return await input.clone().json();
  throw Object.assign(new Error('Expected JSON request body'), { code: 'INVALID_JSON', status: 400 });
}

export function getRequestUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

export function getRequestSignal(input, init) {
  return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}

export function getRequestHeader(input, init, name) {
  const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (!headers) return '';
  try {
    return String(new Headers(headers).get(name) ?? '').trim();
  } catch {
    return '';
  }
}

const MAGPIE_EFFORT_ALIASES = Object.freeze({
  off: 'none',
  max: 'xhigh',
});

// Map Magpie's selected variant effort (x-magpie-effort) and OpenCode's variant
// option casing into the canonical reasoning_effort field this plugin accepts.
export function applyReasoningEffortInput(rawBody, magpieEffort) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return rawBody;

  if (Object.hasOwn(rawBody, 'reasoningEffort')) {
    const rawCamel = rawBody.reasoningEffort;
    delete rawBody.reasoningEffort;
    if (rawCamel !== undefined) {
      const camelEffort =
        typeof rawCamel === 'string' && rawCamel.length <= 32 ? rawCamel.trim().toLowerCase() : rawCamel;
      if (rawBody.reasoning_effort === undefined) {
        rawBody.reasoning_effort = camelEffort;
      } else {
        const existing =
          typeof rawBody.reasoning_effort === 'string' && rawBody.reasoning_effort.length <= 32
            ? rawBody.reasoning_effort.trim().toLowerCase()
            : rawBody.reasoning_effort;
        if (existing !== camelEffort) {
          throw Object.assign(new Error('Conflicting reasoning_effort and reasoningEffort values'), {
            code: 'CONFLICTING_THINKING_SETTINGS',
            status: 400,
            param: 'reasoning_effort',
          });
        }
        rawBody.reasoning_effort = existing;
      }
    }
  }

  const rawHeaderEffort = typeof magpieEffort === 'string' ? magpieEffort.trim().toLowerCase() : '';
  const effort = Object.hasOwn(MAGPIE_EFFORT_ALIASES, rawHeaderEffort)
    ? MAGPIE_EFFORT_ALIASES[rawHeaderEffort]
    : rawHeaderEffort;
  if (effort) {
    if (!Object.hasOwn(REASONING_EFFORT_LEVELS, effort)) {
      throw Object.assign(new Error('Invalid reasoning effort'), {
        code: 'INVALID_REASONING_EFFORT',
        status: 400,
        param: 'reasoning_effort',
      });
    }
    if (
      rawBody.reasoning_effort === undefined ||
      (typeof rawBody.reasoning_effort === 'string' && rawBody.reasoning_effort.length <= 32)
    ) {
      rawBody.reasoning_effort = effort;
    }
    if (rawBody.reasoning && typeof rawBody.reasoning === 'object' && !Array.isArray(rawBody.reasoning)) {
      if (
        rawBody.reasoning.effort === undefined ||
        (typeof rawBody.reasoning.effort === 'string' && rawBody.reasoning.effort.length <= 32)
      ) {
        rawBody.reasoning = { ...rawBody.reasoning, effort };
      }
    }
    // Only clear valid synchronous thinking_level values (0, 1, 2, 4 per openai-contract.mjs);
    // leave invalid values (including 3 / Deep Think) intact so core thinkingSettings() rejects them.
    if (isSynchronousThinkingLevel(rawBody.thinking_level)) {
      delete rawBody.thinking_level;
    }
  }

  return rawBody;
}

export function buildJsonCompletionResponse({
  result,
  completionId,
  created,
  effectiveModel,
  effectivePromptChars,
  imageCount,
  continuationTurn,
  providerAttempts = 0,
}) {
  const resultCalls = Array.isArray(result.calls) ? result.calls : [];
  const outputBytes =
    Buffer.byteLength(result.reasoning_content || '', 'utf8') +
    Buffer.byteLength(result.content || '', 'utf8') +
    resultCalls.reduce((total, call) => total + Buffer.byteLength(JSON.stringify(call), 'utf8'), 0);
  const usage = estimateUsage({
    promptChars: effectivePromptChars,
    imageCount,
    outputBytes,
    cachedPromptChars: continuationTurn?.cachedPromptChars ?? 0,
    cachedImageCount: continuationTurn?.cachedImageCount ?? 0,
  });
  const finishReason = result.incomplete ? null : result.calls?.length ? 'tool_calls' : 'stop';
  const message = {
    role: 'assistant',
    content: result.calls?.length && !result.content ? null : (result.content || ''),
    ...(typeof result.reasoning_content === 'string' && result.reasoning_content.length > 0
      ? { reasoning_content: result.reasoning_content }
      : {}),
    ...(result.calls?.length ? { tool_calls: result.calls } : {}),
    ...(result.annotations?.length ? { annotations: toChatAnnotations(result.annotations) } : {}),
  };
  const headers = { 'content-type': 'application/json' };
  if (Number.isSafeInteger(providerAttempts) && providerAttempts > 0) {
    headers['x-gemini-provider-attempts'] = String(providerAttempts);
  }
  if (result?.ignoredTokenParameters?.length) {
    headers['x-gemini-token-limit'] = 'not-enforced';
    headers['x-gemini-ignored-parameters'] = result.ignoredTokenParameters.join(', ');
  }
  if (continuationTurn?.status) {
    headers['x-gemini-prefix-cache'] = continuationTurn.status;
    if (continuationTurn.status === 'bypass' && continuationTurn.bypassReason) {
      headers['x-gemini-prefix-cache-reason'] = continuationTurn.bypassReason;
    }
  }
  const responseBody = JSON.stringify({
    id: result.id || completionId,
    object: 'chat.completion',
    created,
    model: result.model || effectiveModel,
    ...(result.incomplete
      ? { status: 'incomplete', incomplete_details: result.incompleteDetails ?? { reason: 'interrupted' } }
      : {}),
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  });
  return new Response(responseBody, { status: 200, headers });
}
