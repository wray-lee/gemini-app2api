import { REASONING_EFFORT_LEVELS, isSynchronousThinkingLevel, toChatAnnotations } from '../../src/openai-contract.mjs';
import { estimateUsage } from '../../src/openai-usage.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import {
  formatUnsupportedNativeToolGuidance,
  isUnsupportedNativeToolCode,
} from '../../src/gateway/native-tool-guidance.mjs';

export const NON_RETRYABLE_ERROR_CODES = new Set([
  'NATIVE_PRECONDITION_REQUIRED',
  'MODEL_DOWNGRADE_REJECTED',
  'NATIVE_RESPONSE_REFUSED',
  'NATIVE_ASYNC_RESPONSE_UNSUPPORTED',
  'NATIVE_DEEP_THINK_UNSUPPORTED',
  'UNSUPPORTED_NATIVE_TOOL_REPORT',
  'UNSUPPORTED_NATIVE_TOOL_EVENT',
  'OAUTH_LOGGED_OUT',
  'OAUTH_REFRESH_FAILED',
  'OAUTH_ACCOUNT_CHANGED',
]);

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
    })}`;
  }
  return upstreamMessage
    ? `${code} (upstream: ${upstreamMessage})`
    : error?.message || code;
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
  const message = formatOpenCodeErrorMessage(code, error);
  const headers = { 'content-type': 'application/json' };
  if (status === 413 || NON_RETRYABLE_ERROR_CODES.has(code)) {
    headers['x-should-retry'] = 'false';
  }
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code,
        param: error?.param ?? null,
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
    if (typeof m?.content === 'string') total += m.content.length;
    else if (Array.isArray(m?.content)) {
      for (const p of m.content) {
        if (typeof p?.text === 'string') total += p.text.length;
      }
    }
    if (Array.isArray(m?.tool_calls)) {
      total += JSON.stringify(m.tool_calls).length;
    }
  }
  if (Array.isArray(payload?.tools) && payload.tools.length) {
    total += JSON.stringify(payload.tools).length;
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
}) {
  const outputBytes = Buffer.byteLength(
    (result.reasoning_content || '') +
      (result.content || '') +
      (result.calls?.length ? JSON.stringify(result.calls) : ''),
    'utf8',
  );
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
