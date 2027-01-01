/** Gemini native HTTP/2 protobuf wire codec (ROBINRequestMetadata & ClientGenerate).
 * Pure message framing and field serialization; zero network, credential or IPC I/O.
 */
import { lengthDelimited as message, varintField, varint, parse, MAX_MESSAGE_BYTES } from './protobuf.mjs';
import { TextDecoder } from 'node:util';
import zlib from 'node:zlib';

export const NATIVE_VERSION = '1.159.4.1815';
export const NATIVE_PERSISTENT_CLIENT_VERSION = NATIVE_VERSION;
const utf8 = new TextDecoder('utf-8', { fatal: true });
function text(value) {
  if (typeof value !== 'string') throw new TypeError('Expected string');
  const bytes = Buffer.from(value);
  if (bytes.length > MAX_MESSAGE_BYTES) throw new RangeError('Text exceeds message budget');
  return bytes;
}
const string = (field, value) => message(field, text(value));
function scalar(fields, number) {
  const found = fields.filter(field => field.number === number);
  if (found.length > 1) throw new Error(`Duplicate scalar ${number}`);
  if (!found.length) return null;
  if (found[0].wire !== 0) throw new Error(`Invalid scalar wire type ${number}`);
  let value = 0n, shift = 0n;
  for (const byte of found[0].payload) {
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
    shift += 7n;
  }
  throw new Error('Truncated scalar');
}
function field(fields, number) {
  const found = fields.filter(value => value.number === number);
  if (found.length > 1) throw new Error(`Duplicate message ${number}`);
  if (found[0] && found[0].wire !== 2) throw new Error(`Invalid message wire type ${number}`);
  return found[0]?.payload;
}
const stringValue = (fields, number) => {
  const value = field(fields, number);
  return value === undefined ? null : utf8.decode(value);
};
export const IMAGE_GENERATION_CAPABILITIES = Object.freeze([1, 374, 579]);
export const MUSIC_GENERATION_CAPABILITIES = Object.freeze([1, 374, 579, 615, 647]);
export const VIDEO_GENERATION_CAPABILITIES = Object.freeze([
  1, 346, 363, 374, 418, 429, 430, 435, 455, 529, 550, 579, 591, 639, 641, 667, 705, 732, 738, 822, 824,
]);
export const VIDEO_ASPECT_RATIO_COMPANION_IDS = Object.freeze({
  '16:9': 16,
  '9:16': 17,
});
export const VIDEO_FORMAT_COMPANION_IDS = Object.freeze({
  mp4: null,
  gif: 66,
});
export const VIDEO_AUTO_MODEL_ID = '8c46e95b1a07cecc';
export const FEATURE_MODE_MUSIC_GENERATION = 21;
export const MUSIC_DESKTOP_CAPABILITIES = Object.freeze([362, 373]);

/** Native ROBINRequestMetadata subset. No device IDs or hardware attestation. */
export function buildRequestMetadata({ clientType, languageCode, interfaceLanguageCode, clientVersion, clientInstanceId, triggerType, uiSource, clientFunctionCapabilities = false, subscriptionTierCapability = false, imageGenerationCapabilities = false, musicGenerationCapabilities = false, videoGenerationCapabilities = false } = {}) {
  if (!Number.isSafeInteger(clientType) || clientType < 0 || clientType > 255) throw new Error('Explicit client type required');
  if (typeof clientFunctionCapabilities !== 'boolean') throw new TypeError('Invalid client-function capabilities');
  if (typeof subscriptionTierCapability !== 'boolean') throw new TypeError('Invalid subscription-tier capability');
  if (typeof imageGenerationCapabilities !== 'boolean') throw new TypeError('Invalid image-generation capabilities');
  if (typeof musicGenerationCapabilities !== 'boolean') throw new TypeError('Invalid music-generation capabilities');
  if (typeof videoGenerationCapabilities !== 'boolean') throw new TypeError('Invalid video-generation capabilities');
  const fields = [];
  if (triggerType !== undefined) {if (!Number.isSafeInteger(triggerType)||triggerType<0)throw new Error('Invalid trigger');fields.push(message(1,varintField(1,triggerType)));}
  if (interfaceLanguageCode !== undefined) fields.push(message(2, string(1, interfaceLanguageCode)));
  if (clientVersion !== undefined) fields.push(message(3, string(1, clientVersion)));
  fields.push(varintField(4, clientType));
  if (languageCode !== undefined) fields.push(string(7, languageCode));
  if (uiSource !== undefined) {if (!Number.isSafeInteger(uiSource)||uiSource<0)throw new Error('Invalid UI source');fields.push(varintField(5,uiSource));}
  // Metadata CapabilityType values (field 6.2), distinct from DesktopInfo capability enum (362/373/379).
  // 1/374/579 = IMAGE_GENERATION / IMAGE_GENERATION_ASPECT_RATIO / IMAGE_GENERATION_GEMPIX2;
  // 346/429/435/550/705 = VIDEO_GENERATION / VEO3 / GENERIC_ASYNC_HANDLING / INPUT_COMPANIONS / AI_CREDITS;
  // 529 = ENABLE_USER_SUBSCRIPTION_TIER; 615/647 = KALLO / KALLO_DOWNLOAD_OPTIONS (Lyria music gen);
  // 668/669 = CLIENT_TOOLS / ROBIN_OP_CLIENT_FUNCTION_CALL.
  const capabilities = [];
  const pushCap = (cap) => { if (!capabilities.includes(cap)) capabilities.push(cap); };
  if (imageGenerationCapabilities) for (const cap of IMAGE_GENERATION_CAPABILITIES) pushCap(cap);
  if (musicGenerationCapabilities) for (const cap of MUSIC_GENERATION_CAPABILITIES) pushCap(cap);
  if (videoGenerationCapabilities) for (const cap of VIDEO_GENERATION_CAPABILITIES) pushCap(cap);
  if (subscriptionTierCapability) pushCap(529);
  if (clientFunctionCapabilities) { pushCap(668); pushCap(669); }
  if (capabilities.length) fields.push(message(6, message(2, Buffer.concat(capabilities.map(varint)))));
  if (clientInstanceId !== undefined) fields.push(string(23, clientInstanceId));
  return Buffer.concat(fields);
}
// Query.attachments (field 3) -> Attachment.blob (field 1), name (field 2).
// Blob fields: ID (1), type (2 = 1), MIME (3), source (4 = 1).
// Upload completes beforehand; raw media bytes are never inline-encoded here.
export const MAX_NATIVE_IMAGE_ATTACHMENTS = 256;
export const NATIVE_ATTACHMENT_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/mpeg': 'mpeg',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'text/html': 'html',
  'application/xml': 'xml',
  'text/xml': 'xml',
});
export function attachmentKindForMime(mimeType) {
  if (typeof mimeType !== 'string' || !Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType)) return null;
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  return 'document';
}
function imageAttachments(images) {
  if (!Array.isArray(images) || images.length > MAX_NATIVE_IMAGE_ATTACHMENTS) throw new TypeError('Invalid native images');
  return images.map((image, index) => {
    const mimeType = image?.mimeType;
    const extension = typeof mimeType === 'string' && Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType) ? NATIVE_ATTACHMENT_EXTENSIONS[mimeType] : null;
    const kind = attachmentKindForMime(mimeType);
    const id = image?.blobId;
    if (!extension || !kind || Object.hasOwn(image, 'data') || typeof id !== 'string' || !id.length || Buffer.byteLength(id) > 4096 || /\s|[\x00-\x1f\x7f]/u.test(id) || !id.isWellFormed()) throw new TypeError('Invalid native image');
    // Verified UserQueryAttachment.Blob.FileType: FILE_TYPE_PDF/XLSX = 11, FILE_TYPE_IMAGE/DEFAULT = 1.
    const fileType = mimeType === 'application/pdf' || mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ? 11 : 1;
    const blob = Buffer.concat([string(1, id), varintField(2, fileType), string(3, mimeType), varintField(4, 1)]);
    return message(3, Buffer.concat([message(1, blob), string(2, `${kind}-${index + 1}.${extension}`)]));
  });
}

/** Construct a fresh inner ClientGenerateRequest payload.
 * Model IDs and mode numbers are passed explicitly by caller policy.
 * Built-in tools, overage credits and smart model selection default off.
 */
export function buildClientGenerate({ userText, images = [], systemText, modelId, identifiers, clientMetadata, includePolicyFlags = true, temporaryChat = false, smartModelSelection = false, disableNativeTools = true, generateMessageTree = false, musicGeneration = false, videoGeneration = false, videoAspectRatio = '16:9', videoFormat = 'mp4' } = {}) {
  if (typeof smartModelSelection !== 'boolean') throw new TypeError('Invalid smart model selection');
  if (typeof disableNativeTools !== 'boolean') throw new TypeError('Invalid native tools flag');
  if (typeof generateMessageTree !== 'boolean') throw new TypeError('Invalid generate message tree flag');
  if (typeof musicGeneration !== 'boolean') throw new TypeError('Invalid music generation flag');
  if (typeof videoGeneration !== 'boolean') throw new TypeError('Invalid video generation flag');
  if (musicGeneration && videoGeneration) throw new Error('Cannot enable both musicGeneration and videoGeneration');
  let videoCompanionIds = null;
  if (videoGeneration) {
    if (!Object.hasOwn(VIDEO_ASPECT_RATIO_COMPANION_IDS, videoAspectRatio)) {
      throw new RangeError(`Unsupported video aspect ratio: ${videoAspectRatio}`);
    }
    if (!Object.hasOwn(VIDEO_FORMAT_COMPANION_IDS, videoFormat)) {
      throw new RangeError(`Unsupported video format: ${videoFormat}`);
    }
    videoCompanionIds = [VIDEO_ASPECT_RATIO_COMPANION_IDS[videoAspectRatio]];
    const formatCompanionId = VIDEO_FORMAT_COMPANION_IDS[videoFormat];
    if (formatCompanionId !== null) videoCompanionIds.push(formatCompanionId);
  }
  const queryParts = [string(1, userText), ...imageAttachments(images)];
  // Query.user_query_attached_context (5) -> media_gen_context (5) -> music_gen (3) or video_gen (1) + source (11=3)
  if (musicGeneration) {
    queryParts.push(message(5, message(5, message(3, Buffer.alloc(0)))));
  } else if (videoGeneration) {
    queryParts.push(message(5, message(5, Buffer.concat([message(1, Buffer.alloc(0)), varintField(11, 3)]))));
  }
  const fields = [message(1, Buffer.concat(queryParts))];
  const effectiveModelId = modelId !== undefined ? modelId : (videoGeneration ? VIDEO_AUTO_MODEL_ID : undefined);
  if (effectiveModelId !== undefined) fields.push(message(3, string(2, effectiveModelId)));
  if (identifiers !== undefined) {
    const ids = [];
    for (const [name, number] of [['conversationId', 1], ['parentRequestId', 2], ['parentResponseId', 3]]) {
      if (identifiers[name] !== undefined) ids.push(string(number, identifiers[name]));
    }
    fields.push(message(4, Buffer.concat(ids)));
  }
  fields.push(varintField(5, 1));
  if (generateMessageTree) fields.push(message(8, varintField(1, 1)));
  if (clientMetadata !== undefined) fields.push(message(13, buildRequestMetadata(clientMetadata)));
  fields.push(varintField(15, disableNativeTools ? 1 : 0));
  if (videoGeneration) {
    // Verified mobile Veo wire contract: requested_bard_mode (17)=2, robin_mode (18)=1 (CLASSIC),
    // client_input_companion_selection (35)={1: [16|17]} (Landscape/Portrait), intentionally omitting field 26.
    fields.push(varintField(17, 2), varintField(18, 1));
  }
  if (musicGeneration) fields.push(varintField(26, FEATURE_MODE_MUSIC_GENERATION));
  if (systemText !== undefined) fields.push(message(29, string(4, systemText)));
  // Temporary chat keeps the turn out of the account's saved conversation history.
  if (temporaryChat) fields.push(varintField(31, 1));
  if (videoCompanionIds !== null) fields.push(message(35, message(1, Buffer.concat(videoCompanionIds.map(varint)))));
  // Request-scoped protection, independent of temporary chat, tools and account preferences.
  fields.push(varintField(39, 1)); // isPersonalContextDisabled
  if (includePolicyFlags) fields.push(varintField(55, 0), varintField(56, smartModelSelection ? 1 : 0));
  const output = Buffer.concat(fields);
  if (output.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  return output;
}

const MAX_THOUGHT_SUMMARY_BYTES = 16384;
// Gemini 4 Neon emits non-tool thought-summary entries on field 6/8 when answering
// without invoking a tool: strictly { 1: <utf8 text>, 6: { 1: <identical utf8 text> } }
// with no field-2 ToolInvocation. Recognize only that exact benign shape where supported.
function isThoughtSummaryStatus(statusFields) {
  if (statusFields.length !== 2) return false;
  const label = statusFields.find((field) => field.number === 1 && field.wire === 2);
  const wrapper = statusFields.find((field) => field.number === 6 && field.wire === 2);
  if (
    !label ||
    label.payload.length === 0 ||
    label.payload.length > MAX_THOUGHT_SUMMARY_BYTES ||
    !wrapper || wrapper.payload.length > label.payload.length + 16
  ) {
    return false;
  }
  try {
    const text = utf8.decode(label.payload);
    if (
      !text.trim() ||
      !Buffer.from(text, "utf8").equals(label.payload) ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u.test(text) ||
      !/[^\s\p{Cf}]/u.test(text)
    ) {
      return false;
    }
    const wrapped = parse(wrapper.payload);
    return (
      wrapped.length === 1 &&
      wrapped[0].number === 1 &&
      wrapped[0].wire === 2 &&
      wrapped[0].payload.equals(label.payload)
    );
  } catch {
    return false;
  }
}

// ClientGenerateResponse uses 6/8. SavedGenerateResponse (Veo polling) uses repeated 5/6.
// No permission is inferred from the requested model, mode or a human-readable label.
const VIDEO_TOOL_IDS = new Set(['video_generation', 'video_generation_tool', 'veo', 'veo_tool', 'generate_video']);
function expectedInvocation(mode, toolId, final, { allowDataAnalysis = false, hasImage = false } = {}) {
  switch (mode) {
    case 'google': return toolId === 'google' || (allowDataAnalysis && toolId === 'data_analysis_tool');
    case 'youtube_tool': return toolId === mode;
    case 'video_generation': return VIDEO_TOOL_IDS.has(toolId);
    // Lyria may report its own image/music generator progress; a final track is
    // still required, so only provisional progress is tolerated.
    case 'music_generation': return toolId === 'music_gen' || (!final && toolId === 'music_generation_tool');
    // Nano Banana 3 reports data_analysis_tool progress; newer turns also report its
    // own image_generation_tool progress. A final image_generation_tool report is only
    // the completion status of the asset decoded from the same frame, so it is tolerated
    // solely when that frame carries a validated image. Every path still requires a
    // validated generated image, and a rejected turn never releases analysis text.
    case 'image_generation':
      if (toolId === 'data_analysis_tool') return !final;
      return toolId === 'image_generation_tool' && (!final || hasImage);
    default: return false;
  }
}
export const MAX_NATIVE_TOOL_STATUS_REPORTS = 256;
export function inspectNativeToolReports(fields, mode = null, remaining = MAX_NATIVE_TOOL_STATUS_REPORTS, { saved = false, hasImage = false, allowDataAnalysis = false } = {}) {
  const progressField = saved ? 5 : 6, finalField = saved ? 6 : 8;
  const events = [];
  let count = 0, unexpected = 0, unexpectedToolInvocations = 0;
  const invalid = () => { throw Object.assign(new Error(), { code: 'INVALID_NATIVE_RESPONSE' }); };
  const unique = (list, n, wire = 2) => {
    const matches = list.filter(f => f.number === n);
    if (matches.length > 1 || (matches.length && matches[0].wire !== wire)) invalid();
    return matches[0];
  };
  if (!saved) unique(fields, progressField);
  for (const status of fields) {
    if (status.number !== progressField && status.number !== finalField) continue;
    if (++count > remaining) throw Object.assign(new Error(), { code: 'NATIVE_TOOL_STATUS_LIMIT' });
    if (status.wire !== 2) invalid();
    const final = status.number === finalField;
    const parts = parse(status.payload);
    const mutation = unique(parts, 4, 0); // LAMDAStatusUpdateResponse.mutatingOpStarted
    if (mutation && (mutation.payload.length !== 1 || mutation.payload[0] !== 0)) {
      unexpected++;
      if (mutation.payload.length === 1 && mutation.payload[0] === 1) unexpectedToolInvocations++;
    }
    const invocation = unique(parts, 2);
    if (!invocation) {
      // Nano Banana 3 ends its asset frame with an empty text marker (8.1).
      // No tool identity or other status field can be hidden in this exact shape.
      const imageEnd = mode === 'image_generation' && hasImage && parts.length === 1 &&
        parts[0].number === 1 && parts[0].wire === 2 && parts[0].payload.length === 0;
      if (final && !imageEnd && (mode === 'youtube_tool' || !isThoughtSummaryStatus(parts))) unexpected++;
      continue;
    }
    const tool = parse(invocation.payload), id = unique(tool, 1), state = unique(tool, 3, 0);
    if (id?.payload.length > 128) invalid();
    const toolId = id ? utf8.decode(id.payload) : null;
    const validToolId = Boolean(toolId && Buffer.from(toolId, 'utf8').equals(id.payload));
    if (!validToolId || !expectedInvocation(mode, toolId, final, { allowDataAnalysis, hasImage })) {
      unexpected++;
      if (validToolId) unexpectedToolInvocations++;
      continue;
    }
    const stateEnum = state ? scalar(tool, 3) : null;
    if (state && (!Number.isSafeInteger(stateEnum) || stateEnum > 0x7fffffff)) invalid();
    events.push({ channel: final ? 'finalToolInvocations' : 'statusUpdate', toolId, stateEnum });
  }
  return { count, unexpected, unexpectedToolInvocations, events };
}

/** Decode already-parsed ClientGenerateResponse fields (single-pass helper). */
export function decodeClientGenerateResponseFields(fields, { includeModels = true } = {}) {
  const ids = field(fields, 2);
  const models = [];
  if (includeModels) {
    for (const model of fields.filter(value => value.number === 1)) {
      if (model.wire !== 2) throw new Error('Invalid model response');
      const item = parse(model.payload), display = field(item, 2);
      models.push({ responseId: stringValue(item, 1), text: display === undefined ? null : stringValue(parse(display), 1) });
    }
  }
  const responseIds = ids === undefined ? [] : parse(ids);
  return {
    models, conversationId: stringValue(responseIds, 1), requestId: stringValue(responseIds, 2),
    completed: scalar(fields, 9) === 1,
    fallback: scalar(fields, 11), attribution: stringValue(fields, 30),
    downgradeReason: scalar(fields, 31), resolvedModeCategory: scalar(fields, 41),
    thinkingLevel: scalar(fields, 42), modeVariantId: stringValue(fields, 39),
    routingVariantId: stringValue(fields, 40),
    hasToolOperations: fields.some(value => value.number === 7),
    unknownFieldNumbers: fields.filter(value => ![1, 2, 7, 9, 11, 30, 31, 39, 40, 41, 42].includes(value.number)).map(value => value.number)
  };
}

/** Decode inner ClientGenerateResponse. Thought contents are not exported.
 * Model identity fields are recorded as evidence and verified by caller policy.
 */
export function decodeClientGenerateResponse(bytes) {
  return decodeClientGenerateResponseFields(parse(bytes));
}

/** Extension 1014 wrapper field 1 -> streaming ContinuationIdentifiers
 * consumed by InitialRequest field 6. Treat opaque token bytes as private session state.
 */
export function decodeContinuationResponse(bytes) {
  const wrapper = parse(bytes), raw = field(wrapper, 1);
  if (raw === undefined) return null;
  const ids = parse(raw), conversationId = stringValue(ids, 1), token = field(ids, 2);
  if (!conversationId) return null;
  // Proto fields are optional: a conversation-only continuation is valid.
  return { conversationId, sessionContinuationToken: token === undefined ? null : Buffer.from(token), bytes: Buffer.from(raw) };
}

export function frameGrpcMessage(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected Buffer');
  if (bytes.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  const header = Buffer.alloc(5); header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

/** Portable streaming frame reader. No network, token, App or IPC dependencies. */
export class GrpcMessageReader {
  constructor({ maxBytes = MAX_MESSAGE_BYTES, maxDecodedBytes = maxBytes } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_MESSAGE_BYTES) throw new RangeError('Invalid frame budget');
    if (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes < 1 || maxDecodedBytes > MAX_MESSAGE_BYTES) throw new RangeError('Invalid decoded frame budget');
    this.maxBytes = maxBytes;
    this.maxDecodedBytes = maxDecodedBytes;
    this.header = Buffer.allocUnsafe(5);
    this.headerBytes = 0;
    this.expectedLength = null;
    this.expectedCompressed = false;
    this.payloadChunks = [];
    this.payloadBytes = 0;
    this.closed = false;
  }
  push(bytes) {
    if (this.closed) throw new Error('Reader already closed');
    if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected Buffer');
    const frames = [];
    let decodedBytes = 0;
    const decode = payload => {
      const out = this.#decodeFrame(payload, this.maxDecodedBytes - decodedBytes);
      if (this.expectedCompressed) decodedBytes += out.length;
      return out;
    };
    let offset = 0;
    while (offset < bytes.length) {
      if (this.expectedLength === null) {
        const take = Math.min(5 - this.headerBytes, bytes.length - offset);
        bytes.copy(this.header, this.headerBytes, offset, offset + take);
        this.headerBytes += take;
        offset += take;
        if (this.headerBytes < 5) continue;
        const flag = this.header[0];
        if (flag !== 0 && flag !== 1) throw new Error('Invalid gRPC frame flag');
        this.expectedCompressed = flag === 1;
        const length = this.header.readUInt32BE(1);
        if (length > this.maxBytes) throw new RangeError('gRPC frame exceeds budget');
        if (length === 0) {
          frames.push(decode(Buffer.alloc(0)));
          this.headerBytes = 0;
          this.expectedCompressed = false;
          continue;
        }
        this.expectedLength = length;
        continue;
      }
      const needed = this.expectedLength - this.payloadBytes;
      const take = Math.min(needed, bytes.length - offset);
      const slice = bytes.subarray(offset, offset + take);
      offset += take;
      this.payloadBytes += take;
      const owned = Buffer.from(slice);
      if (this.payloadChunks.length === 0 && this.payloadBytes === this.expectedLength) {
        frames.push(decode(owned));
        this.headerBytes = 0;
        this.expectedLength = null;
        this.expectedCompressed = false;
        this.payloadBytes = 0;
        continue;
      }
      this.payloadChunks.push(owned);
      if (this.payloadBytes === this.expectedLength) {
        frames.push(decode(Buffer.concat(this.payloadChunks, this.expectedLength)));
        this.headerBytes = 0;
        this.expectedLength = null;
        this.expectedCompressed = false;
        this.payloadChunks = [];
        this.payloadBytes = 0;
      }
    }
    return frames;
  }
  /** gzip-compressed gRPC message payloads stay bounded per frame and per push() output budget. */
  #decodeFrame(payload, remainingBytes) {
    if (!this.expectedCompressed) return payload;
    if (payload.length === 0) throw new Error('Compressed gRPC frame is empty');
    if (remainingBytes < 1) throw new RangeError('gRPC decoded frame budget exceeded');
    return zlib.gunzipSync(payload, { maxOutputLength: remainingBytes });
  }
  finish() {
    this.closed = true;
    if (this.headerBytes > 0 || this.expectedLength !== null) throw new Error('Truncated gRPC stream');
  }
}
