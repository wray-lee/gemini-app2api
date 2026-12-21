// Only a fully completed, verified empty ordinary turn is recoverable automatically.
// Never promote thoughts/shareable/structured output to an assistant answer.
import { MODEL_MODES, canonicalModel } from '../openai-contract.mjs';
import { parse } from '../../native-wire/protobuf.mjs';
import { protocolError } from '../tool-protocol.mjs';
export const EMPTY_RESPONSE_REASONS = Object.freeze(['no_text', 'whitespace_only', 'thoughts_only', 'post_parse_empty']);
const thoughtUtf8 = new TextDecoder('utf-8', { fatal: true });
const DISALLOWED_THOUGHT_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
function decodePlainThoughtUtf8(bytes) {
  try {
    const text = thoughtUtf8.decode(bytes);
    return DISALLOWED_THOUGHT_CONTROL_RE.test(text) ? null : text;
  } catch {
    return null;
  }
}
function decodeWrappedThought12_1_1(payload) {
  try {
    const inner = parse(payload);
    if (inner.length === 1 && inner[0].number === 1 && inner[0].wire === 2 && inner[0].payload.length > 0) {
      return decodePlainThoughtUtf8(inner[0].payload);
    }
  } catch {}
  return null;
}
function decodeThoughtPayloadWithMeta(payload, { preferWrapped = false } = {}) {
  if (!Buffer.isBuffer(payload) || payload.length === 0) return null;
  if (preferWrapped) {
    const wrapped = decodeWrappedThought12_1_1(payload);
    if (wrapped !== null) return { text: wrapped, wrapped: true };
    const direct = decodePlainThoughtUtf8(payload);
    return direct !== null ? { text: direct, wrapped: false } : null;
  }
  const direct = decodePlainThoughtUtf8(payload);
  if (direct !== null) return { text: direct, wrapped: false };
  const wrapped = decodeWrappedThought12_1_1(payload);
  return wrapped !== null ? { text: wrapped, wrapped: true } : null;
}
// Decode cumulative thought snapshot (ModelResponse field 12.1).
// Always test direct UTF-8 plaintext first (never unwrap leading 0x0a/\n heuristically);
// only fall back to a single-field 12.1.1 protobuf wrapper when direct UTF-8 fails or
// contains disallowed C0/DEL control bytes (unless preferWrapped is set after a prior
// frame in the same turn already proved 12.1.1 wrapping).
export function decodeThoughtPayload(payload, options = undefined) {
  return decodeThoughtPayloadWithMeta(payload, options)?.text ?? null;
}
export function inspectNativeOutput(fields, preParsedModelFields = null, { includeThoughts = false, preferWrappedThought = false, onThoughtText = null } = {}) {
  const singular = (list, number, wire = 2) => {
    const found = list.filter(field => field.number === number);
    if (found.length > 1 || found.some(field => field.wire !== wire)) throw protocolError('INVALID_NATIVE_RESPONSE', 502);
    return found[0];
  };
  const refusal = [13, 17].some(number => singular(fields, number) !== undefined);
  const model = singular(fields, 1);
  const mf = model ? (Array.isArray(preParsedModelFields) ? preParsedModelFields : parse(model.payload)) : [];
  const shareable = singular(mf, 7), thoughts = singular(mf, 12);
  const tf = thoughts ? parse(thoughts.payload) : [];
  const thoughtText = singular(tf, 1);
  if (includeThoughts === true && typeof onThoughtText === 'function' && thoughtText?.payload.length) {
    const decodedThought = decodeThoughtPayloadWithMeta(thoughtText.payload, { preferWrapped: preferWrappedThought === true });
    if (decodedThought !== null) onThoughtText(decodedThought.text, { wrapped: decodedThought.wrapped });
  }
  let thoughtBytes = thoughtText?.payload.length ?? 0;
  for (const field of tf) {
    if (field.number === 3 && field.wire === 2 && field.payload.length > 0) thoughtBytes += field.payload.length;
  }
  // Structured thought headers (ModelResponse field 16) can repeat; sum wire===2 payloads without singular().
  let structuredThoughtHeaderBytes = 0;
  for (const field of mf) {
    if (field.number === 16 && field.wire === 2 && field.payload.length > 0) structuredThoughtHeaderBytes += field.payload.length;
  }
  const nativeThoughtBytes = thoughtBytes + structuredThoughtHeaderBytes;
  const thoughtsPresent = thoughtBytes > 0;
  // Descriptor model field19 is completenessState. Retain only the bounded raw
  // enum for diagnostics; its values are not established as acceptance rules.
  const completeness = mf.filter(field => field.number === 19);
  const cf = completeness.length === 1 && completeness[0].wire === 0 ? completeness[0] : null;
  const completenessState = cf && cf.payload.length <= 5
    ? cf.payload.reduce((value, byte, i) => value + (byte & 127) * 2 ** (7 * i), 0) : null;
  // Native media/tree/artifact/goal channels are not caller-owned prompt tools.
  const structured = [4, 5, 13, 21, 23, 24, 25].some(number => mf.some(field => field.number === number && field.payload.length > 0));
  return { nativeShareableTextBytes: shareable?.payload.length ?? 0, nativeThoughtsPresent: thoughtsPresent,
    nativeThoughtBytes,
    nativeStructuredOutputPresent: structured, nativeRefusalPresent: refusal,
    ...(Number.isSafeInteger(completenessState) && completenessState >= 0 && completenessState <= 0x7fffffff ? { nativeCompletenessState: completenessState } : {}) };
}
export function isVerifiedEmptyResponse(error, model, { allowAutoModel: _allowAutoModel = false } = {}) {
  const resolvedModel = canonicalModel(model);
  const e = error?.nativeEvidence;
  const isAuto = resolvedModel === 'gemini-auto';
  const modeOk = isAuto
    ? (e?.observedMode === null || e?.observedMode === undefined || (Number.isSafeInteger(e.observedMode) && e.observedMode >= 0 && e.observedMode <= 64))
    : (MODEL_MODES[resolvedModel] !== undefined && e?.observedMode === MODEL_MODES[resolvedModel]);
  return error?.status === 502 && error.code === 'EMPTY_NATIVE_RESPONSE' &&
    e?.phase === 'validate' && e.upstreamHttpStatus === 200 && e.grpcStatus === 0 &&
    e.wireEnded === true && e.modelCompleted === true && modeOk &&
    ['no_text', 'whitespace_only', 'thoughts_only'].includes(e.emptyResponseReason) &&
    Number.isSafeInteger(e.nativeTextBytes) && e.nativeTextBytes >= 0 && e.nativeTextBytes <= 8 * 1024 * 1024 &&
    (e.emptyResponseReason === 'whitespace_only' ? e.nativeTextBytes > 0 : e.nativeTextBytes === 0) &&
    typeof e.nativeThoughtsPresent === 'boolean' && (e.emptyResponseReason !== 'thoughts_only' || e.nativeThoughtsPresent === true) &&
    e.nativeShareableTextBytes === 0 && e.nativeStructuredOutputPresent === false && e.nativeRefusalPresent === false &&
    e.http2ResetCode === undefined &&
    (isAuto || ((e.fallback === undefined || e.fallback === 0) && (e.downgradeReason === undefined || e.downgradeReason === 0)));
}

/**
 * Shared terminal-outcome gate for interrupted turns across HTTP Gateway, Pi,
 * OpenClaw, and OpenCode. Unverified output (refusal/downgrade/missing mode)
 * and caller aborts NEVER qualify for partial-success completion.
 */
export function canCompleteInterruptedOutput({
  error,
  publishedBytes = 0,
  callCount = 0,
  hasVisibleText = false,
  prefixBytes = 2048,
  aborted = false,
  allowPrefixPartialOnTransport = false,
  salvageToolErrors = false,
  toolErrors = null,
} = {}) {
  if (aborted || error?.unverifiedOutput === true) return false;
  if (allowPrefixPartialOnTransport) {
    return (
      publishedBytes >= prefixBytes ||
      callCount > 0 ||
      (error?.postOutputIdleStall === true && hasVisibleText)
    );
  }
  const usableTimeout =
    error?.code === 'NATIVE_TURN_TIMEOUT' &&
    (callCount > 0 || (error?.postOutputIdleStall === true && hasVisibleText));
  const salvageValidatedCalls = Boolean(
    salvageToolErrors && callCount > 0 && toolErrors?.has?.(error?.code),
  );
  return usableTimeout || salvageValidatedCalls;
}
