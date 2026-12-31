/** Native protobuf frame decoding, continuation handle classification, and
 * transport/protocol error normalization for NativeDirectProvider.
 */
import { parse } from '../../native-wire/protobuf.mjs';
import {
  decodeClientGenerateResponseFields,
  decodeContinuationResponse,
  inspectNativeToolReports,
  MAX_NATIVE_TOOL_STATUS_REPORTS,
} from '../../native-wire/robin-current.mjs';
import { ProtocolError, protocolError } from '../tool-protocol.mjs';
import {
  NATIVE_RESPONSE_LIMITS as RESPONSE_LIMITS,
  MAX_CONTINUATION_BYTES,
  MAX_CONVERSATION_ID_LENGTH,
} from './native-response-limits.mjs';
import { decodePassiveQuota } from './quota.mjs';
import { inspectNativeOutput } from './output-recovery.mjs';

const fail = (code, status = 502) => { throw protocolError(code, status); };
const utf8 = new TextDecoder('utf-8', { fatal: true });

function one(fields, number) {
  const found = fields.filter(field => field.number === number);
  if (found.length > 1) fail('INVALID_NATIVE_RESPONSE');
  return found[0];
}

// Bounded, privacy-safe classification of why a 1014 continuation handle was
// unusable. Long conversations grow the opaque payload past the 4 KiB cap, which
// used to look exactly like "the upstream sent no handle at all" (seeds stay 0).
export function decodeContinuationHandle(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > RESPONSE_LIMITS.frameBytes) return { handle: null, reason: null };
  let outer;
  try { outer = parse(bytes); } catch { return { handle: null, reason: null }; }
  const ext = outer.find(field => field.number === 1014 && field.wire === 2);
  if (!ext) return { handle: null, reason: null };
  let decoded;
  try { decoded = decodeContinuationResponse(ext.payload); } catch { return { handle: null, reason: 'malformed_handle' }; }
  if (!decoded || !Buffer.isBuffer(decoded.bytes)) return { handle: null, reason: 'malformed_handle' };
  if (typeof decoded.conversationId !== 'string' || decoded.conversationId.length === 0 || decoded.conversationId.length > MAX_CONVERSATION_ID_LENGTH) {
    return { handle: null, reason: 'invalid_conv_id' };
  }
  if (decoded.bytes.length === 0) return { handle: null, reason: 'malformed_handle' };
  if (decoded.bytes.length > MAX_CONTINUATION_BYTES) return { handle: null, reason: 'handle_too_large' };
  return { handle: { conversationId: decoded.conversationId, bytes: decoded.bytes }, reason: null };
}

export function frameInfo(bytes, { includeThoughts = false, preferWrappedThought = false, nativeToolTurn = false, allowDataAnalysis = false, toolStatusRemaining = MAX_NATIVE_TOOL_STATUS_REPORTS } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length > RESPONSE_LIMITS.frameBytes) fail('INVALID_NATIVE_RESPONSE');
  const wrapper = one(parse(bytes), 1003);
  if (!wrapper) return null; // Opaque continuation handles deliberately ignored.
  const client = one(parse(wrapper.payload), 1);
  if (!client) return null;
  const fields = parse(client.payload);
  // Ambiguous evidence must not be resolved by a decoder's first/last field rule.
  for (const n of [1, 9, 11, 30, 31, 41, 42]) one(fields, n);
  const attribution = one(fields, 30);
  if (attribution) {
    if (attribution.wire !== 2 || attribution.payload.length > 4096) fail('INVALID_NATIVE_RESPONSE');
    try { utf8.decode(attribution.payload); } catch { fail('INVALID_NATIVE_RESPONSE'); }
  }
  const info = decodeClientGenerateResponseFields(fields, { includeModels: false });
  if (info.hasToolOperations) {
    const err = protocolError('UNSUPPORTED_NATIVE_TOOL_EVENT', 502);
    if (nativeToolTurn) err.nativeToolTurn = true;
    throw err;
  }
  // Search/YouTube inspect typed reports in their buffered wrapper. Ordinary turns
  // still request disableNativeTools (field 15=1) and isPersonalContextDisabled
  // (field 39=1), but tolerate typed `google` grounding reports with no observed
  // mutation or field-7 tool operations while rejecting all other native tools.
  let toolStatusCount = 0;
  let implicitGoogleReports = 0;
  if (!nativeToolTurn && fields.some(f => f.number === 6 || f.number === 8)) {
    let reports;
    try { reports = inspectNativeToolReports(fields, 'google', toolStatusRemaining, { allowDataAnalysis }); }
    catch (reportErr) {
      const err = protocolError('UNSUPPORTED_NATIVE_TOOL_REPORT', 502);
      err.nativeToolReportReason = reportErr?.code === 'NATIVE_TOOL_STATUS_LIMIT' ? 'report_limit' : 'invalid_report';
      throw err;
    }
    if (reports.unexpected > 0) {
      const err = protocolError('UNSUPPORTED_NATIVE_TOOL_REPORT', 502);
      err.nativeToolReportReason = reports.unexpectedToolInvocations > 0 ? 'unexpected_tool' : 'unverified_report';
      throw err;
    }
    toolStatusCount = reports.count;
    implicitGoogleReports = reports.events.filter(e => e.toolId === 'google').length;
  }
  info.toolStatusCount = toolStatusCount;
  info.implicitGoogleReports = implicitGoogleReports;
  for (const n of [9, 11]) {
    const flag = one(fields, n);
    if (flag && (flag.wire !== 0 || flag.payload.length !== 1 || flag.payload[0] > 1)) fail('INVALID_NATIVE_RESPONSE');
  }
  info.text = null;
  info.responseId = null;
  const model = one(fields, 1);
  let modelFields = null;
  if (model) {
    if (model.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
    modelFields = parse(model.payload);
    const responseId = one(modelFields, 1);
    if (responseId) {
      if (responseId.wire !== 2 || responseId.payload.length > 4096) fail('INVALID_NATIVE_RESPONSE');
      info.responseId = utf8.decode(responseId.payload);
    }
    const display = one(modelFields, 2);
    if (display) {
      if (display.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
      const text = one(parse(display.payload), 1);
      if (text) {
        if (text.wire !== 2) fail('INVALID_NATIVE_RESPONSE');
        info.text = utf8.decode(text.payload);
      }
    }
    info.models = [{ responseId: info.responseId, text: info.text }];
  }
  let thoughtText = null;
  let thoughtWrapped = false;
  info.outputShape = inspectNativeOutput(
    fields,
    modelFields,
    includeThoughts
      ? {
          includeThoughts: true,
          preferWrappedThought,
          onThoughtText: (value, meta) => {
            thoughtText = value;
            if (meta?.wrapped) thoughtWrapped = true;
          },
        }
      : undefined,
  );
  if (thoughtText !== null) {
    info.thoughtText = thoughtText;
    if (thoughtWrapped) info.thoughtWrapped = true;
  }
  info.quotaObservation = decodePassiveQuota(client.payload, undefined, fields);
  return info;
}

export const TRANSPORT_ERRORS = new Set([
  'NATIVE_CONNECTION_FAILED',
  'NATIVE_STREAM_FAILED',
  'NATIVE_STREAM_RESET',
  'NATIVE_STREAM_CLOSED_EARLY',
  'NATIVE_HTTP_REJECTED',
  'NATIVE_INVALID_STATUS',
  'NATIVE_RECEIVE_LIMIT',
  'NATIVE_FRAME_REJECTED',
  'NATIVE_READER_BUSY',
]);

export function safeFailure(error) {
  if (error instanceof ProtocolError) return error;
  if (error?.code === 'NATIVE_QUOTA_EXHAUSTED') return protocolError('NATIVE_QUOTA_EXHAUSTED', 429);
  if (error?.code === 'NATIVE_PERMISSION_OR_AUTH') return protocolError('NATIVE_PERMISSION_OR_AUTH', 403);
  if (error?.code === 'NATIVE_CREDENTIAL_REQUIRED') return protocolError('NATIVE_CREDENTIAL_REQUIRED', 503);
  if (error?.code === 'NATIVE_UPSTREAM_UNAVAILABLE') return protocolError('NATIVE_UPSTREAM_UNAVAILABLE', 503);
  if (error?.code === 'ACCOUNT_LOGIN_REQUIRED') return protocolError('ACCOUNT_LOGIN_REQUIRED', 401);
  if (error?.code === 'OAUTH_REFRESH_FAILED') return protocolError('OAUTH_REFRESH_FAILED', 502);
  if (error?.code === 'REQUEST_CANCELLED') return protocolError('NATIVE_TURN_ABORTED', 499);
  if (error?.code === 'NATIVE_TRANSPORT_ABORTED' || error?.name === 'AbortError') return protocolError('NATIVE_TURN_ABORTED', 499);
  if (error?.code === 'NATIVE_TRANSPORT_TIMEOUT' || error?.code === 'NATIVE_TURN_TIMEOUT') return protocolError('NATIVE_TURN_TIMEOUT', 504);
  if (error?.code === 'RESPONSE_TOO_LARGE') return protocolError('RESPONSE_TOO_LARGE', 502);
  return protocolError(TRANSPORT_ERRORS.has(error?.code) ? error.code : 'NATIVE_TURN_FAILED', 502);
}
