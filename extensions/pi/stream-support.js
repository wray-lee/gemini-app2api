import { FREE_TIER_MODELS } from '../../src/openai-contract.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import {
  formatUnsupportedNativeToolGuidance,
  isUnsupportedNativeToolCode,
} from '../../src/gateway/native-tool-guidance.mjs';

export const GENERIC_PROTOCOL_MESSAGES = new Set([
  'Native response failed verification',
  'Unsupported or invalid request',
]);

export function formatFriendlyError(error, isAborted, modelId) {
  if (isAborted) return 'Request was aborted';
  if (
    error?.status === 429 ||
    error?.code === 'NATIVE_RATE_LIMITED' ||
    error?.code === 'NATIVE_QUOTA_EXHAUSTED' ||
    error?.code === 'NATIVE_QUOTA_INSUFFICIENT'
  ) {
    return 'Google Gemini quota exhausted for this account. Please wait for your usage window to reset or try gemini-helium.';
  }
  if (
    error?.status === 413 ||
    error?.code === 'PROMPT_TOO_LARGE' ||
    error?.code === 'REQUEST_TOO_LARGE'
  ) {
    return '413 request_too_large: Prompt exceeds the context window.';
  }
  if (
    error?.status === 401 ||
    error?.status === 403 ||
    error?.code === 'NATIVE_PERMISSION_OR_AUTH' ||
    error?.code === 'ACCOUNT_LOGIN_REQUIRED' ||
    error?.code === 'OAUTH_REFRESH_FAILED' ||
    error?.code === 'INVALID_TOKEN' ||
    error?.code === 'NATIVE_CREDENTIAL_REQUIRED'
  ) {
    return `Google Gemini authentication expired or permission denied${error?.code ? ` (${error.code})` : ''}. Please run /login gemini-app to sign in again.`;
  }
  const upstreamMessage = extractSafeUpstreamMessage(error, { singleLine: true }) ?? '';
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : '';
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    if (/terms of service|tos_not_accepted/i.test(upstreamMessage)) {
      return `Google Gemini Terms of Service not accepted [NATIVE_PRECONDITION_REQUIRED]: ${upstreamMessage} — Accept Terms of Service at https://gemini.google.com or run /login gemini-app again.`;
    }
    if (/requires_advanced|mismatched_bard_mode|invalid_bard_mode/i.test(upstreamMessage)) {
      return `Selected model (${modelId || 'requested mode'}) requires a paid Google AI subscription [NATIVE_PRECONDITION_REQUIRED]: ${upstreamMessage} — Switch to ${FREE_TIER_MODELS.join(' or ')} (or run /login gemini-app to refresh available models).`;
    }
    return `Native response failed verification: [NATIVE_PRECONDITION_REQUIRED]${upstreamMessage ? ` — ${upstreamMessage}` : ''}. Free Gemini accounts only support ${FREE_TIER_MODELS.join(' and ')} (switch to ${FREE_TIER_MODELS[0]} or run /login gemini-app; if new to Gemini, ensure Terms of Service are accepted at https://gemini.google.com).`;
  }
  if (code === 'MODEL_DOWNGRADE_REJECTED') {
    const alt = modelId && modelId !== 'gemini-helium' && modelId !== 'gemini-auto'
      ? 'try gemini-helium, or '
      : '';
    return `Requested model (${modelId || 'selected model'}) was downgraded or is unavailable for this account [MODEL_DOWNGRADE_REJECTED]. Ensure Gemini History is enabled at https://myactivity.google.com/product/gemini (Google forces Auto when History is off), ${alt}switch to gemini-auto (works with History off and on Free accounts).`;
  }
  if (isUnsupportedNativeToolCode(code)) {
    return `${formatUnsupportedNativeToolGuidance('pi', {
      nativeToolTurn: error?.nativeToolTurn === true,
      reportReason: code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' ? error?.nativeToolReportReason : null,
    })} [${code}]`;
  }
  const param = typeof error?.param === 'string' && error.param.length > 0 ? ` (param: ${error.param})` : '';
  const message = typeof error?.message === 'string' && error.message.length > 0 ? error.message : '';
  if (code && (!message || GENERIC_PROTOCOL_MESSAGES.has(message))) {
    return `${message ? `${message}: ` : ''}[${code}]${param}${upstreamMessage ? ` — ${upstreamMessage}` : ''}`;
  }
  if (code && !message.includes(code)) {
    return `[${code}] ${message}${param}${upstreamMessage ? ` — ${upstreamMessage}` : ''}`;
  }
  return message ? `${message}${param}${upstreamMessage ? ` — ${upstreamMessage}` : ''}` : code || 'Unknown error';
}

export function hasTrailingHighSurrogate(str) {
  if (!str || typeof str !== 'string') return false;
  const code = str.charCodeAt(str.length - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

export function splitCompleteCodePoints(str) {
  if (!str) return { ready: '', trailing: '' };
  if (hasTrailingHighSurrogate(str)) {
    const head = str.slice(0, -1);
    return {
      ready: head.isWellFormed() ? head : head.toWellFormed(),
      trailing: str.slice(-1),
    };
  }
  return {
    ready: str.isWellFormed() ? str : str.toWellFormed(),
    trailing: '',
  };
}

export function contentChars(content) {
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8');
  if (Array.isArray(content)) {
    return content.reduce((n, p) => n + (typeof p?.text === 'string' ? Buffer.byteLength(p.text, 'utf8') : 0), 0);
  }
  return 0;
}

export function promptPayloadChars(body) {
  let total = 0;
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      total += contentChars(m?.content);
      if (Array.isArray(m?.tool_calls)) {
        for (const call of m.tool_calls) {
          if (typeof call?.function?.name === 'string') total += Buffer.byteLength(call.function.name, 'utf8');
          if (typeof call?.function?.arguments === 'string') total += Buffer.byteLength(call.function.arguments, 'utf8');
        }
      }
    }
  }
  if (Array.isArray(body?.tools) && body.tools.length > 0) {
    try {
      total += Buffer.byteLength(JSON.stringify(body.tools), 'utf8');
    } catch {
      // Ignore non-serializable test stubs in fallback accounting.
    }
  }
  return total;
}

export class DefaultAssistantMessageEventStream {
  #queue = [];
  #waiting = [];
  #done = false;
  #startedAt = Date.now();
  #startedAtMonotonic = performance.now();
  #finalResultPromise;
  #resolveFinalResult;

  constructor() {
    this.#finalResultPromise = new Promise((resolve) => {
      this.#resolveFinalResult = resolve;
    });
  }

  #time(message) {
    if (
      this.#done ||
      !message ||
      typeof message !== 'object' ||
      message.durationMs !== undefined ||
      message.timestamp < this.#startedAt
    ) {
      return;
    }
    message.durationMs = Math.max(0, Math.round(performance.now() - this.#startedAtMonotonic));
  }

  push(event) {
    if (this.#done) return;
    if (event?.type === 'done') {
      this.#time(event.message);
      this.#done = true;
      this.#resolveFinalResult(event.message);
    } else if (event?.type === 'error') {
      this.#time(event.error);
      this.#done = true;
      this.#resolveFinalResult(event.error);
    }
    const waiter = this.#waiting.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.#queue.push(event);
    }
  }

  end(result) {
    if (result !== undefined) {
      this.#time(result);
      this.#done = true;
      this.#resolveFinalResult(result);
    } else {
      this.#done = true;
    }
    while (this.#waiting.length > 0) {
      const waiter = this.#waiting.shift();
      waiter({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.#queue.length > 0) {
        yield this.#queue.shift();
      } else if (this.#done) {
        return;
      } else {
        const next = await new Promise((resolve) => this.#waiting.push(resolve));
        if (next.done) return;
        yield next.value;
      }
    }
  }

  result() {
    return this.#finalResultPromise;
  }
}

export function defaultCreateAssistantMessageEventStream() {
  return new DefaultAssistantMessageEventStream();
}

export function formatPartialUsage(est, { includeCacheRead = false } = {}) {
  const cacheRead = includeCacheRead ? (est.prompt_tokens_details?.cached_tokens ?? 0) : 0;
  const input = includeCacheRead ? Math.max(0, est.prompt_tokens - cacheRead) : est.prompt_tokens;
  return {
    input,
    output: est.completion_tokens,
    cacheRead,
    cacheWrite: 0,
    totalTokens: est.total_tokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
