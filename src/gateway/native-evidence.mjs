// Bounded admin diagnostics. Upstream error headers are text, never executable HTML.
import { NATIVE_RESPONSE_LIMITS } from './native-response-limits.mjs';
import { MAX_NATIVE_TOOL_STATUS_REPORTS } from '../../native-wire/robin-current.mjs';
import { NATIVE_MODELS, canonicalModel } from '../openai-contract.mjs';
const bounded = (value, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
// Fixed protocol reason strings only; arbitrary GOAWAY opaque data is never retained.
export const KNOWN_GOAWAY_REASONS = new Set(['too_many_pings']);
const TOOL_PROTOCOL_REASONS = new Set([
  'opening_fence',
  'closing_fence',
  'hallucinated_caller_result',
  'multiple_root_values',
  'raw_newline_in_string',
  'control_char_in_string',
  'invalid_escape',
  'unexpected_token_after_string',
  'trailing_comma',
  'unterminated_json',
  'duplicate_key',
  'nonfinite_number',
  'invalid_surrogate',
  'limit_exceeded',
  'invalid_syntax',
]);
const DOWNGRADE_TRIGGERS = new Set(['attribution', 'mode', 'fallback', 'reason', 'missing_attribution']);
// Existing readExit assignments in native-provider only; 'none' is the pre-read initial value.
const READ_EXITS = new Set(['none', 'complete_grace', 'deferred_tool_error', 'suppressed_after_valid_call', 'suppressed_after_valid_text', 'wire_end']);
const phases = new Set([
  "auth",
  "upload",
  "open",
  "read",
  "decode",
  "end",
  "validate",
  "output",
]);
export function sanitizeUpstreamMessage(value) {
  if (typeof value !== "string" || !value) return null;
  const text = value
    .slice(0, 16384)
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
    .replace(
      /\b(?:ya29\.[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9_-]+|Bearer\s+\S+)|1\/\/[A-Za-z0-9._-]+/gi,
      "[credential redacted]",
    )
    .replace(
      /\b(?:sk-|gsk_|gw_|gk_|gapi_)[A-Za-z0-9_-]{16,}|\b[0-9]{7,}\b|\b[A-Za-z0-9_-]{64,}\b/g,
      "[identifier redacted]",
    )
    .replace(/[\x00-\x08\x0b-\x0d\x0e-\x1f\x7f-\x9f]/g, "");
  return text.length > 2048 ? text.slice(0, 2036) + "\n[truncated]" : text;
}
export function extractSafeUpstreamMessage(error, { singleLine = false } = {}) {
  const raw =
    typeof error?.nativeEvidence?.upstreamMessage === "string" &&
    error.nativeEvidence.upstreamMessage.length > 0
      ? error.nativeEvidence.upstreamMessage
      : typeof error?.upstreamMessage === "string" &&
          error.upstreamMessage.length > 0
        ? error.upstreamMessage
        : null;
  if (!raw) return null;
  const clean = sanitizeUpstreamMessage(raw);
  if (!clean) return null;
  return singleLine ? clean.replace(/[\t\n]+/g, " ").replace(/\s{2,}/g, " ").trim() || null : clean;
}
export function decodeGrpcMessage(value) {
  if (typeof value !== "string" || value.length > 32768) return null;
  let text = value;
  try {
    text = decodeURIComponent(value);
  } catch {}
  return sanitizeUpstreamMessage(text);
}
export function safeAccountError(value) {
  if (
    !value ||
    !bounded(value.at, 1, 8640000000000000) ||
    !bounded(value.status, 400, 599)
  )
    return null;
  const nativeEvidence = safeNativeEvidence(value.nativeEvidence);
  if (!nativeEvidence) return null;
  return {
    at: value.at,
    status: value.status,
    code:
      typeof value.code === "string" && /^[A-Z0-9_]{1,80}$/.test(value.code)
        ? value.code
        : "NATIVE_TURN_FAILED",
    ...(NATIVE_MODELS.includes(canonicalModel(value.model)) || value.model === "gemini-flash"
      ? { model: canonicalModel(value.model) }
      : {}),
    nativeEvidence,
  };
}
export function safeNativeEvidence(value) {
  if (!value || typeof value !== "object") return null;
  const upstreamMessage = sanitizeUpstreamMessage(value.upstreamMessage);
  const http2ResetCode = bounded(value.http2ResetCode, 1, 0xffffffff);
  const streamCloseCode = bounded(value.streamCloseCode, 1, 0xffffffff);
  // Session-level GOAWAY vs stream-level reset provenance plus keepalive timing.
  const http2GoawayCode = bounded(value.http2GoawayCode, 0, 0xffffffff);
  const pingSentCount = bounded(value.pingSentCount, 0, 1_000_000);
  const lastApplicationDataAgoMs = bounded(value.lastApplicationDataAgoMs, 0, 86_400_000);
  const transportElapsedMs = bounded(value.transportElapsedMs, 0, 86_400_000);
  const fallback = bounded(value.fallback, 0, 1);
  const downgradeReason = bounded(value.downgradeReason, 0, 0x7fffffff);
  const toolProtocolReason = TOOL_PROTOCOL_REASONS.has(value.toolProtocolReason) ? value.toolProtocolReason : null;
  const emptyResponseReason = ['no_text', 'whitespace_only', 'thoughts_only', 'post_parse_empty'].includes(value.emptyResponseReason) ? value.emptyResponseReason : null;
  const nativeTextBytes = bounded(value.nativeTextBytes, 0, 8 * 1024 * 1024);
  const nativeShareableTextBytes = bounded(value.nativeShareableTextBytes, 0, 8 * 1024 * 1024);
  const nativeThoughtBytes = bounded(value.nativeThoughtBytes, 0, 8 * 1024 * 1024);
  const nativeResponseRevisions = bounded(value.nativeResponseRevisions, 0, 4096);
  const nativeCompletenessState = bounded(value.nativeCompletenessState, 0, 0x7fffffff);
  const implicitGoogleReports = bounded(value.implicitGoogleReports, 1, MAX_NATIVE_TOOL_STATUS_REPORTS);
  return {
    phase: phases.has(value.phase) ? value.phase : null,
    upstreamHttpStatus: bounded(value.upstreamHttpStatus, 100, 599),
    grpcStatus: bounded(value.grpcStatus, 0, 16),
    wireEnded: value.wireEnded === true,
    modelCompleted: value.modelCompleted === true,
    frameCount: bounded(value.frameCount, 0, 4097),
    receivedBytes: bounded(value.receivedBytes, 0, NATIVE_RESPONSE_LIMITS.wireBytes + NATIVE_RESPONSE_LIMITS.queuedBytes),
    observedMode: bounded(value.observedMode, 0, 64),
    observedThinking: bounded(value.observedThinking, 0, 4),
    ...(fallback !== null ? { fallback } : {}),
    ...(downgradeReason !== null ? { downgradeReason } : {}),
    ...(DOWNGRADE_TRIGGERS.has(value.downgradeTrigger) ? { downgradeTrigger: value.downgradeTrigger } : {}),
    ...(READ_EXITS.has(value.readExit) ? { readExit: value.readExit } : {}),
    ...(typeof value.attributionPresent === 'boolean' ? { attributionPresent: value.attributionPresent } : {}),
    ...(typeof value.attributionVerified === 'boolean' ? { attributionVerified: value.attributionVerified } : {}),
    ...(['frame_count', 'wire_bytes'].includes(value.nativeResponseLimitReason) ? { nativeResponseLimitReason: value.nativeResponseLimitReason } : {}),
    ...(value.outputFailureReason === 'generic_error_offer' ? { outputFailureReason: value.outputFailureReason } : {}),
    ...(value.outputFailureSource === 'exact_text_signature' ? { outputFailureSource: value.outputFailureSource } : {}),
    ...(bounded(value.outputToolCalls, 0, 32) !== null ? { outputToolCalls: value.outputToolCalls } : {}),
    ...(nativeCompletenessState !== null ? { nativeCompletenessState } : {}),
    ...(toolProtocolReason ? { toolProtocolReason } : {}),
    ...(value.toolErrorEarlyStop === true ? { toolErrorEarlyStop: true } : {}),
    ...(emptyResponseReason ? { emptyResponseReason } : {}),
    ...(nativeTextBytes !== null ? { nativeTextBytes } : {}),
    ...(nativeShareableTextBytes !== null ? { nativeShareableTextBytes } : {}),
    ...(nativeThoughtBytes !== null ? { nativeThoughtBytes } : {}),
    ...(nativeResponseRevisions !== null ? { nativeResponseRevisions } : {}),
    ...(implicitGoogleReports !== null ? { implicitGoogleReports } : {}),
    ...(typeof value.nativeResponseIdentityVerified === 'boolean' ? { nativeResponseIdentityVerified: value.nativeResponseIdentityVerified } : {}),
    ...(['provider_publish', 'snapshot_stream', 'snapshot_identity', 'delivery_reset', 'delivery_final'].includes(value.nonMonotonicSite) ? { nonMonotonicSite: value.nonMonotonicSite } : {}),
    ...(typeof value.sameResponseIdentity === 'boolean' ? { sameResponseIdentity: value.sameResponseIdentity } : {}),
    ...(bounded(value.snapshotPriorBytes, 0, 8 * 1024 * 1024) !== null ? { snapshotPriorBytes: value.snapshotPriorBytes } : {}),
    ...(bounded(value.snapshotNextBytes, 0, 8 * 1024 * 1024) !== null ? { snapshotNextBytes: value.snapshotNextBytes } : {}),
    ...(bounded(value.snapshotCommonPrefixBytes, 0, 8 * 1024 * 1024) !== null ? { snapshotCommonPrefixBytes: value.snapshotCommonPrefixBytes } : {}),
    ...(bounded(value.publishedBytes, 0, 8 * 1024 * 1024) !== null ? { publishedBytes: value.publishedBytes } : {}),
    ...(bounded(value.toolCallCount, 0, 32) !== null ? { toolCallCount: value.toolCallCount } : {}),
    ...Object.fromEntries(['nativeThoughtsPresent', 'nativeStructuredOutputPresent', 'nativeRefusalPresent']
      .filter(key => typeof value[key] === 'boolean').map(key => [key, value[key]])),
    ...(upstreamMessage ? { upstreamMessage } : {}),
    ...(http2ResetCode !== null ? { http2ResetCode } : {}),
    ...(http2GoawayCode !== null ? { http2GoawayCode } : {}),
    ...(value.http2GoawayReason && KNOWN_GOAWAY_REASONS.has(value.http2GoawayReason) ? { http2GoawayReason: value.http2GoawayReason } : {}),
    ...(['session', 'stream', 'connection'].includes(value.http2FailureScope) ? { http2FailureScope: value.http2FailureScope } : {}),
    ...(pingSentCount !== null ? { pingSentCount } : {}),
    ...(lastApplicationDataAgoMs !== null ? { lastApplicationDataAgoMs } : {}),
    ...(transportElapsedMs !== null ? { transportElapsedMs } : {}),
    ...(typeof value.connectionEndObserved === 'boolean' ? { connectionEndObserved: value.connectionEndObserved } : {}),
    ...(streamCloseCode !== null ? { streamCloseCode } : {}),
  };
}
