/** Gemini native HTTP/2 protobuf wire codec (ROBINRequestMetadata & ClientGenerate).
 * Pure message framing and field serialization; zero network, credential or IPC I/O.
 */
import { lengthDelimited as message, varintField, varint, parse, MAX_MESSAGE_BYTES } from './protobuf.mjs';
import { TextDecoder } from 'node:util';

export const NATIVE_VERSION = '1.135.1.1291';
// Current macOS Gemini app version (Google Omaha feed, checked 2026-12-19). Used only
// on the opt-in persistent-chat path: non-temporary turns need a current client
// version or upstream lands them on the Legacy route.
export const NATIVE_PERSISTENT_CLIENT_VERSION = '1.159.4.1815';
export const GATEWAY_USER_AGENT = 'node';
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
});
export function attachmentKindForMime(mimeType) {
  if (typeof mimeType !== 'string' || !Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType)) return null;
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType === 'application/pdf') return 'document';
  return null;
}
function imageAttachments(images) {
  if (!Array.isArray(images) || images.length > MAX_NATIVE_IMAGE_ATTACHMENTS) throw new TypeError('Invalid native images');
  return images.map((image, index) => {
    const mimeType = image?.mimeType;
    const extension = typeof mimeType === 'string' && Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType) ? NATIVE_ATTACHMENT_EXTENSIONS[mimeType] : null;
    const kind = attachmentKindForMime(mimeType);
    const id = image?.blobId;
    if (!extension || !kind || Object.hasOwn(image, 'data') || typeof id !== 'string' || !id.length || Buffer.byteLength(id) > 4096 || /\s|[\x00-\x1f\x7f]/u.test(id) || !id.isWellFormed()) throw new TypeError('Invalid native image');
    // Verified UserQueryAttachment.Blob.FileType: FILE_TYPE_PDF = 11, FILE_TYPE_IMAGE = 1.
    const fileType = mimeType === 'application/pdf' ? 11 : 1;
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
  if (includePolicyFlags) fields.push(varintField(55, 0), varintField(56, smartModelSelection ? 1 : 0));
  const output = Buffer.concat(fields);
  if (output.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  return output;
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

function optionalString(fields, number) {
  const found = fields.find(f => f.number === number && f.wire === 2);
  if (!found || !found.payload.length) return null;
  try { return utf8.decode(found.payload); } catch { return null; }
}

function optionalStringStrict(fields, number) {
  const found = fields.find(f => f.number === number);
  if (!found) return { value: null, malformed: false };
  if (found.wire !== 2) return { value: null, malformed: true };
  if (!found.payload.length) return { value: null, malformed: false };
  try {
    return { value: utf8.decode(found.payload), malformed: false };
  } catch {
    return { value: null, malformed: true };
  }
}

function optionalScalar(fields, number) {
  const found = fields.find(f => f.number === number && f.wire === 0);
  if (!found) return null;
  let value = 0n, shift = 0n;
  for (const byte of found.payload) {
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
    shift += 7n;
  }
  return null;
}

function parseMessageStrict(bytes) {
  if (!bytes || !bytes.length) return { fields: [], malformed: false };
  try { return { fields: parse(bytes), malformed: false }; } catch { return { fields: [], malformed: true }; }
}

function firstMessageFieldsStrict(fields, number) {
  const found = fields.find(f => f.number === number && f.wire === 2);
  return found ? parseMessageStrict(found.payload) : { fields: [], malformed: false };
}

/** Extract generated images from ClientGenerateResponse -> ModelResponse.message_tree (field 5)
 * -> MessageNode (field 1) -> ImageGenerationBlock (field 21) -> GeneratedImage (field 1).
 * Distinguishes absent fields from malformed nested protobuf payloads.
 */
export function decodeGeneratedImagesDetailed(fields) {
  const images = [];
  const seenUrls = new Set();
  let malformed = false;
  let hasGeneratedImageEvidence = false;
  for (const model of fields) {
    if (model.number !== 1 || model.wire !== 2) continue;
    const modelParsed = parseMessageStrict(model.payload);
    if (modelParsed.malformed) { malformed = true; continue; }
    for (const treeField of modelParsed.fields) {
      if (treeField.number !== 5 || treeField.wire !== 2) continue;
      const treeParsed = parseMessageStrict(treeField.payload);
      if (treeParsed.malformed) { malformed = true; continue; }
      for (const nodeField of treeParsed.fields) {
        if (nodeField.number !== 1 || nodeField.wire !== 2) continue;
        const nodeParsed = parseMessageStrict(nodeField.payload);
        if (nodeParsed.malformed) { malformed = true; continue; }
        for (const blockField of nodeParsed.fields) {
          if (blockField.number !== 21 || blockField.wire !== 2) continue;
          const blockParsed = parseMessageStrict(blockField.payload);
          if (blockParsed.malformed) { malformed = true; continue; }
          for (const imgField of blockParsed.fields) {
            if (imgField.number !== 1 || imgField.wire !== 2) continue;
            const imgParsed = parseMessageStrict(imgField.payload);
            if (imgParsed.malformed) { malformed = true; continue; }
            const img = imgParsed.fields;
            const payload3 = firstMessageFieldsStrict(img, 3);
            const content31 = firstMessageFieldsStrict(payload3.fields, 1);
            const wrap311 = firstMessageFieldsStrict(content31.fields, 1);
            const asset3114 = firstMessageFieldsStrict(wrap311.fields, 4);
            const meta314 = firstMessageFieldsStrict(content31.fields, 4);
            const dims = firstMessageFieldsStrict(asset3114.fields, 16);
            const fileMeta8 = firstMessageFieldsStrict(img, 8);
            if (
              payload3.malformed ||
              content31.malformed ||
              wrap311.malformed ||
              asset3114.malformed ||
              meta314.malformed ||
              dims.malformed ||
              fileMeta8.malformed
            ) {
              malformed = true;
            }
            const url = optionalString(img, 1) || optionalString(asset3114.fields, 4);
            const altDownloadUrl = optionalString(img, 2);
            const mimeType = optionalString(fileMeta8.fields, 12) || optionalString(asset3114.fields, 12);
            const imageId = optionalString(img, 10) || optionalString(content31.fields, 9);
            const generator = optionalString(meta314.fields, 19);
            const width = optionalScalar(dims.fields, 1);
            const height = optionalScalar(dims.fields, 2);
            const fileSize = optionalScalar(dims.fields, 3);
            // Any recognized non-empty image attribute proves upstream started/committed
            // an image generation (even if URL is absent or in an unrecognized field),
            // preventing quota double-burn on transient retry.
            if (
              url ||
              altDownloadUrl ||
              imageId ||
              generator ||
              mimeType ||
              (Number.isSafeInteger(width) && width > 0) ||
              (Number.isSafeInteger(height) && height > 0) ||
              (Number.isSafeInteger(fileSize) && fileSize > 0)
            ) {
              hasGeneratedImageEvidence = true;
            }
            if (!url || seenUrls.has(url)) continue;
            seenUrls.add(url);
            images.push({
              url,
              ...(mimeType ? { mimeType } : {}),
              ...(imageId ? { imageId } : {}),
              ...(generator ? { generator } : {}),
              ...(Number.isSafeInteger(width) && width > 0 ? { width } : {}),
              ...(Number.isSafeInteger(height) && height > 0 ? { height } : {}),
              ...(Number.isSafeInteger(fileSize) && fileSize > 0 ? { fileSize } : {}),
            });
          }
        }
      }
    }
  }
  return { images, malformed, hasGeneratedImageEvidence };
}

export function decodeGeneratedImagesFromResponseFields(fields) {
  return decodeGeneratedImagesDetailed(fields).images;
}

export function decodeGeneratedImagesFromClientGenerateResponse(bytes) {
  return decodeGeneratedImagesDetailed(parse(bytes)).images;
}

/** Extract generated music tracks (Lyria / KALLO) from ClientGenerateResponse ->
 * ModelResponse.message_tree (field 5) -> MessageNode (field 1) -> MusicGenerationBlock (field 38)
 * -> wrapper (field 1) -> track (field 1).
 * Distinguishes absent fields from malformed nested protobuf payloads.
 */
export function decodeGeneratedMusicDetailed(fields) {
  const tracks = [];
  const seenKeys = new Set();
  let malformed = false;
  let hasGeneratedTrackEvidence = false;
  for (const model of fields) {
    if (model.number !== 1 || model.wire !== 2) continue;
    const modelParsed = parseMessageStrict(model.payload);
    if (modelParsed.malformed) { malformed = true; continue; }
    for (const treeField of modelParsed.fields) {
      if (treeField.number !== 5 || treeField.wire !== 2) continue;
      const treeParsed = parseMessageStrict(treeField.payload);
      if (treeParsed.malformed) { malformed = true; continue; }
      for (const nodeField of treeParsed.fields) {
        if (nodeField.number !== 1 || nodeField.wire !== 2) continue;
        const nodeParsed = parseMessageStrict(nodeField.payload);
        if (nodeParsed.malformed) { malformed = true; continue; }
        for (const blockField of nodeParsed.fields) {
          if (blockField.number !== 38) continue;
          if (blockField.wire !== 2) { malformed = true; continue; }
          const blockParsed = parseMessageStrict(blockField.payload);
          if (blockParsed.malformed) { malformed = true; continue; }
          for (const wrapField of blockParsed.fields) {
            if (wrapField.number !== 1) continue;
            if (wrapField.wire !== 2) { malformed = true; continue; }
            const wrapParsed = parseMessageStrict(wrapField.payload);
            if (wrapParsed.malformed) { malformed = true; continue; }
            for (const trackField of wrapParsed.fields) {
              if (trackField.number !== 1) continue;
              if (trackField.wire !== 2) { malformed = true; continue; }
              const trackParsed = parseMessageStrict(trackField.payload);
              if (trackParsed.malformed) { malformed = true; continue; }
              const trk = trackParsed.fields;
              const primaryUrlRes = optionalStringStrict(trk, 1);
              const coverUrlRes = optionalStringStrict(trk, 2);
              const primaryUrl = primaryUrlRes.value;
              const coverUrl = coverUrlRes.value;
              if (primaryUrlRes.malformed || coverUrlRes.malformed) malformed = true;
              const meta3Field = trk.find(f => f.number === 3);
              const meta3 = !meta3Field
                ? { fields: [], malformed: false }
                : meta3Field.wire === 2
                  ? parseMessageStrict(meta3Field.payload)
                  : { fields: [], malformed: true };
              const dur31 = firstMessageFieldsStrict(meta3.fields, 1);
              const opts8Field = trk.find(f => f.number === 8);
              const opts8 = !opts8Field
                ? { fields: [], malformed: false }
                : opts8Field.wire === 2
                  ? parseMessageStrict(opts8Field.payload)
                  : { fields: [], malformed: true };
              if (meta3.malformed || dur31.malformed || opts8.malformed) {
                malformed = true;
              }
              const durationSec = optionalScalar(dur31.fields, 1);
              const durationNanos = optionalScalar(dur31.fields, 2);
              const durationMs = Number.isSafeInteger(durationSec) && durationSec >= 0
                ? Math.round(durationSec * 1000 + (Number.isSafeInteger(durationNanos) && durationNanos >= 0 ? durationNanos / 1e6 : 0))
                : null;
              const coverWidth = optionalScalar(meta3.fields, 2);
              const coverHeight = optionalScalar(meta3.fields, 3);

              // Any recognized non-empty track attribute proves upstream generated a track
              // (even if download options are malformed or missing), preventing quota double-burn.
              const trackHasRecognizedFields = Boolean(
                primaryUrl ||
                coverUrl ||
                (Number.isSafeInteger(durationMs) && durationMs > 0) ||
                (Number.isSafeInteger(coverWidth) && coverWidth > 0) ||
                (Number.isSafeInteger(coverHeight) && coverHeight > 0) ||
                opts8.fields.some(f => f.number === 1),
              );
              if (trackHasRecognizedFields) {
                hasGeneratedTrackEvidence = true;
              }

              let exactAudio = null;
              let kindAudio = null;
              let exactVideo = null;
              let kindVideo = null;

              for (const optField of opts8.fields) {
                if (optField.number !== 1) continue;
                if (optField.wire !== 2) { malformed = true; continue; }
                const optParsed = parseMessageStrict(optField.payload);
                if (optParsed.malformed) { malformed = true; continue; }
                const opt = optParsed.fields;
                const optUrlRes = optionalStringStrict(opt, 1);
                if (optUrlRes.malformed) { malformed = true; continue; }
                const optUrl = optUrlRes.value;
                const optMime = optionalString(opt, 6);
                const optKind = optionalScalar(opt, 7);
                const optFilename = optionalString(opt, 8);
                if (!optUrl) continue;
                const mimeLower = typeof optMime === 'string' ? optMime.trim().toLowerCase() : '';
                // Exact MIME match always wins; optKind is only a fallback when MIME is absent.
                // Never let an explicit incompatible MIME (e.g. audio/wav) clobber audio/mpeg.
                if (mimeLower === 'audio/mpeg') {
                  if (!exactAudio) exactAudio = { url: optUrl, mimeType: 'audio/mpeg', filename: optFilename };
                } else if (mimeLower === 'video/mp4') {
                  if (!exactVideo) exactVideo = { url: optUrl, mimeType: 'video/mp4', filename: optFilename };
                } else if (!mimeLower) {
                  if (optKind === 2 && !kindAudio) {
                    kindAudio = { url: optUrl, mimeType: 'audio/mpeg', filename: optFilename };
                  } else if (optKind === 1 && !kindVideo) {
                    kindVideo = { url: optUrl, mimeType: 'video/mp4', filename: optFilename };
                  }
                }
              }

              const chosenAudio = exactAudio || kindAudio;
              const chosenVideo = exactVideo || kindVideo;
              const audioUrl = chosenAudio?.url || null;
              const audioMimeType = chosenAudio?.mimeType || null;
              const audioFilename = chosenAudio?.filename || null;
              let videoUrl = chosenVideo?.url || null;
              let videoMimeType = chosenVideo?.mimeType || null;
              const videoFilename = chosenVideo?.filename || null;

              if (!videoUrl && primaryUrl) {
                videoUrl = primaryUrl;
                videoMimeType = 'video/mp4';
              }

              const dedupeKey = audioUrl || videoUrl;
              if (!dedupeKey || seenKeys.has(dedupeKey)) continue;
              seenKeys.add(dedupeKey);
              tracks.push({
                ...(audioUrl ? { audioUrl, audioMimeType: audioMimeType || 'audio/mpeg' } : {}),
                ...(audioFilename ? { audioFilename } : {}),
                ...(videoUrl ? { videoUrl, videoMimeType: videoMimeType || 'video/mp4' } : {}),
                ...(videoFilename ? { videoFilename } : {}),
                ...(coverUrl ? { coverUrl } : {}),
                ...(Number.isSafeInteger(coverWidth) && coverWidth > 0 ? { coverWidth } : {}),
                ...(Number.isSafeInteger(coverHeight) && coverHeight > 0 ? { coverHeight } : {}),
                ...(Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}),
              });
            }
          }
        }
      }
    }
  }
  return { tracks, malformed, hasGeneratedTrackEvidence };
}

export function decodeGeneratedMusicFromResponseFields(fields) {
  return decodeGeneratedMusicDetailed(fields).tracks;
}

export function decodeGeneratedMusicFromClientGenerateResponse(bytes) {
  return decodeGeneratedMusicDetailed(parse(bytes)).tracks;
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
  constructor({ maxBytes = MAX_MESSAGE_BYTES } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_MESSAGE_BYTES) throw new RangeError('Invalid frame budget');
    this.maxBytes = maxBytes;
    this.header = Buffer.allocUnsafe(5);
    this.headerBytes = 0;
    this.expectedLength = null;
    this.payloadChunks = [];
    this.payloadBytes = 0;
    this.closed = false;
  }
  push(bytes) {
    if (this.closed) throw new Error('Reader already closed');
    if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected Buffer');
    const frames = [];
    let offset = 0;
    while (offset < bytes.length) {
      if (this.expectedLength === null) {
        const take = Math.min(5 - this.headerBytes, bytes.length - offset);
        bytes.copy(this.header, this.headerBytes, offset, offset + take);
        this.headerBytes += take;
        offset += take;
        if (this.headerBytes < 5) continue;
        if (this.header[0] !== 0) throw new Error('Compressed gRPC messages not supported');
        const length = this.header.readUInt32BE(1);
        if (length > this.maxBytes) throw new RangeError('gRPC frame exceeds budget');
        if (length === 0) {
          frames.push(Buffer.alloc(0));
          this.headerBytes = 0;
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
        frames.push(owned);
        this.headerBytes = 0;
        this.expectedLength = null;
        this.payloadBytes = 0;
        continue;
      }
      this.payloadChunks.push(owned);
      if (this.payloadBytes === this.expectedLength) {
        frames.push(Buffer.concat(this.payloadChunks, this.expectedLength));
        this.headerBytes = 0;
        this.expectedLength = null;
        this.payloadChunks = [];
        this.payloadBytes = 0;
      }
    }
    return frames;
  }
  finish() {
    this.closed = true;
    if (this.headerBytes > 0 || this.expectedLength !== null) throw new Error('Truncated gRPC stream');
  }
}
