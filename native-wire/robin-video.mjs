/** Pure Veo video-generation wire helpers:
 * - ClientGetConversationTurnRequest builder (/assistant.mobile.robin.RobinService/GetConversationTurn)
 * - VideoGenerationBlock (MessageNode field 38) response decoder for ProcessQuery & GetConversationTurn
 * Kept separate from robin-current.mjs so chat-only extension packages (Pi, OpenClaw, OpenCode)
 * stay compact without bundling unused Veo polling/response codecs.
 */
import { lengthDelimited as message, parse, varintField, MAX_MESSAGE_BYTES } from './protobuf.mjs';
import { buildRequestMetadata, inspectNativeToolReports } from './robin-current.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export const VIDEO_ERROR_TYPES = Object.freeze({
  0: 'UNSPECIFIED',
  1: 'FIRST_PARTY_ERROR',
  2: 'UNSAFE_QUERY_FOR_VIDEO_GEN',
  3: 'UNSAFE_VIDEO_GENERATED',
  4: 'STORAGE_ERROR',
  5: 'OUT_OF_QUOTA',
  6: 'GENERATION_CANCELED',
});

function string(number, value) {
  if (typeof value !== 'string') throw new TypeError('Expected string');
  if (!value.isWellFormed()) throw new Error('Invalid UTF-16');
  return message(number, Buffer.from(value, 'utf8'));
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

/** Build ClientGetConversationTurnRequest for polling async video generation turns
 * via /assistant.mobile.robin.RobinService/GetConversationTurn.
 */
export function buildGetConversationTurnRequest({
  conversationId,
  requestId,
  responseId,
  clientMetadata,
  generateMessageTree = true,
  temporaryChat = false,
} = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new TypeError('conversationId is required');
  }
  if (typeof requestId !== 'string' || !requestId.trim()) {
    throw new TypeError('requestId is required');
  }
  const fields = [string(1, conversationId.trim()), string(2, requestId.trim())];
  if (typeof responseId === 'string' && responseId.trim()) {
    fields.push(string(3, responseId.trim()));
  }
  if (generateMessageTree) {
    fields.push(message(4, varintField(1, 1)));
  }
  if (clientMetadata !== undefined) {
    fields.push(message(6, buildRequestMetadata(clientMetadata)));
  }
  if (temporaryChat) {
    fields.push(varintField(8, 1));
  }
  const output = Buffer.concat(fields);
  if (output.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds budget');
  return output;
}

/** Extract Veo video and animated GIF blocks from ClientGenerateResponse (or ConversationTurn.response)
 * -> ModelResponse (field 1) -> message_tree (field 5) -> MessageNode (field 1):
 *   - field 38: VideoGenerationBlock -> GeneratedVideo (field 1):
 *     - field 1: video_available (1: serving_url, 2: thumbnail_url, 3: video_metadata, 4: generated_video_metadata, 9: animated_image)
 *     - field 2: video_pending (1: status_message)
 *     - field 3: video_error (1: error_type, 2: user_message)
 *   - field 21: ImageGenerationBlock -> GeneratedImage (field 1) when completed GIF is delivered as image/gif:
 *     - field 1: preview url, field 2: full-res download_url, field 8: file_attachment (12: mime_type),
 *       field 11: content_metadata (1: generated_animated_image URI), field 13: download/attachment metadata, field 14: image_size (1: w, 2: h)
 */
const VIDEO_TOOL_IDS = new Set(['video_generation', 'video_generation_tool', 'veo', 'veo_tool', 'generate_video']);

function hasVideoToolQuotaLimit(fields, { saved = false } = {}) {
  const reportFieldNumber = saved ? 6 : 8;
  for (const repField of fields) {
    if (repField.number !== reportFieldNumber || repField.wire !== 2) continue;
    const repParsed = parseMessageStrict(repField.payload);
    if (repParsed.malformed) continue;
    for (const inner of repParsed.fields) {
      if (inner.number !== 2 || inner.wire !== 2) continue;
      const innerParsed = parseMessageStrict(inner.payload);
      if (innerParsed.malformed) continue;
      const toolId = optionalString(innerParsed.fields, 1);
      if (!toolId || !VIDEO_TOOL_IDS.has(toolId)) continue;
      const toolStatus = optionalScalar(innerParsed.fields, 3);
      if (toolStatus !== 4) continue;
      const f4 = firstMessageFieldsStrict(innerParsed.fields, 4);
      const f42 = firstMessageFieldsStrict(f4.fields, 2);
      const f429 = firstMessageFieldsStrict(f42.fields, 9);
      if (optionalScalar(f429.fields, 1) === 1) return true;
    }
  }
  return false;
}

export function decodeGeneratedVideosDetailed(fields, { saved = false } = {}) {
  const videos = [];
  const gifs = [];
  const pending = [];
  const errors = [];
  const seenUrls = new Set();
  const seenGifUrls = new Set();
  let malformed = false;
  let sawVideoBlock = false;
  let hasGeneratedVideoEvidence = false;
  let hasCommittedVideoEvidence = false;
  let hasTerminalVideoEvidence = false;

  for (const model of fields) {
    if (model.number !== 1) continue;
    if (model.wire !== 2) { malformed = true; continue; }
    const modelParsed = parseMessageStrict(model.payload);
    if (modelParsed.malformed) { malformed = true; continue; }
    for (const treeField of modelParsed.fields) {
      if (treeField.number !== 5) continue;
      if (treeField.wire !== 2) { malformed = true; continue; }
      const treeParsed = parseMessageStrict(treeField.payload);
      if (treeParsed.malformed) { malformed = true; continue; }
      for (const nodeField of treeParsed.fields) {
        if (nodeField.number !== 1) continue;
        if (nodeField.wire !== 2) { malformed = true; continue; }
        const nodeParsed = parseMessageStrict(nodeField.payload);
        if (nodeParsed.malformed) { malformed = true; continue; }
        for (const blockField of nodeParsed.fields) {
          if (blockField.number === 21) {
            if (blockField.wire !== 2) { malformed = true; continue; }
            const imgBlockParsed = parseMessageStrict(blockField.payload);
            if (imgBlockParsed.malformed) { malformed = true; continue; }
            for (const imgField of imgBlockParsed.fields) {
              if (imgField.number !== 1) continue;
              if (imgField.wire !== 2) { malformed = true; continue; }
              const imgParsed = parseMessageStrict(imgField.payload);
              if (imgParsed.malformed) { malformed = true; continue; }
              const gf = imgParsed.fields;
              const previewRes = optionalStringStrict(gf, 1);
              const downloadRes = optionalStringStrict(gf, 2);
              const att8 = firstMessageFieldsStrict(gf, 8);
              const att8MimeRes = optionalStringStrict(att8.fields, 12);
              const att8NameRes = optionalStringStrict(att8.fields, 3);
              const att8UrlRes = optionalStringStrict(att8.fields, 4);
              const contentMeta11 = firstMessageFieldsStrict(gf, 11);
              const contentUriRes = optionalStringStrict(contentMeta11.fields, 1);
              const editMeta13 = firstMessageFieldsStrict(gf, 13);
              const editMeta132 = firstMessageFieldsStrict(editMeta13.fields, 2);
              const att1324 = firstMessageFieldsStrict(editMeta132.fields, 4);
              const att1324NameRes = optionalStringStrict(att1324.fields, 3);
              const att1324UrlRes = optionalStringStrict(att1324.fields, 4);
              const att1324MimeRes = optionalStringStrict(att1324.fields, 12);
              const size14 = firstMessageFieldsStrict(gf, 14);
              if (
                previewRes.malformed || downloadRes.malformed ||
                att8.malformed || att8MimeRes.malformed || att8NameRes.malformed || att8UrlRes.malformed ||
                contentMeta11.malformed || contentUriRes.malformed ||
                editMeta13.malformed || editMeta132.malformed || att1324.malformed ||
                att1324NameRes.malformed || att1324UrlRes.malformed || att1324MimeRes.malformed ||
                size14.malformed
              ) {
                malformed = true;
              }
              const mimeRaw = (att8MimeRes.value || att1324MimeRes.value || '').trim().toLowerCase();
              const contentUri = contentUriRes.value || '';
              const isGifArtifact =
                mimeRaw === 'image/gif' ||
                contentUri.startsWith('http://googleusercontent.com/generated_animated_image/') ||
                contentUri.startsWith('https://googleusercontent.com/generated_animated_image/');
              if (!isGifArtifact) continue;
              sawVideoBlock = true;
              hasGeneratedVideoEvidence = true;
              hasCommittedVideoEvidence = true;
              hasTerminalVideoEvidence = true;
              const gifUrl = downloadRes.value || att8UrlRes.value || att1324UrlRes.value || previewRes.value;
              if (!gifUrl || seenGifUrls.has(gifUrl)) continue;
              seenGifUrls.add(gifUrl);
              const width = optionalScalar(size14.fields, 1);
              const height = optionalScalar(size14.fields, 2);
              const gifFilename = att8NameRes.value || att1324NameRes.value || null;
              gifs.push({
                url: gifUrl,
                mimeType: 'image/gif',
                ...(gifFilename ? { filename: gifFilename } : {}),
                ...(Number.isSafeInteger(width) && width > 0 ? { width } : {}),
                ...(Number.isSafeInteger(height) && height > 0 ? { height } : {}),
              });
            }
            continue;
          }
          if (blockField.number !== 38) continue;
          sawVideoBlock = true;
          if (blockField.wire !== 2) { malformed = true; hasCommittedVideoEvidence = true; hasTerminalVideoEvidence = true; continue; }
          const blockParsed = parseMessageStrict(blockField.payload);
          if (blockParsed.malformed) { malformed = true; hasCommittedVideoEvidence = true; hasTerminalVideoEvidence = true; continue; }
          let sawRecognizedStateInBlock = false;
          for (const vidField of blockParsed.fields) {
            if (vidField.number !== 1) continue;
            if (vidField.wire !== 2) { malformed = true; hasCommittedVideoEvidence = true; hasTerminalVideoEvidence = true; continue; }
            const vidParsed = parseMessageStrict(vidField.payload);
            if (vidParsed.malformed) { malformed = true; hasCommittedVideoEvidence = true; hasTerminalVideoEvidence = true; continue; }
            for (const stateField of vidParsed.fields) {
              if (stateField.number === 1) {
                sawRecognizedStateInBlock = true;
                hasCommittedVideoEvidence = true;
                hasTerminalVideoEvidence = true;
                if (stateField.wire !== 2) { malformed = true; continue; }
                const availParsed = parseMessageStrict(stateField.payload);
                if (availParsed.malformed) { malformed = true; continue; }
                const av = availParsed.fields;
                const urlRes = optionalStringStrict(av, 1);
                const thumbRes = optionalStringStrict(av, 2);
                if (urlRes.malformed || thumbRes.malformed) malformed = true;
                const servingUrl = urlRes.value;
                const thumbnailUrl = thumbRes.value;
                const meta3Field = av.find(f => f.number === 3);
                const meta3 = !meta3Field
                  ? { fields: [], malformed: false }
                  : meta3Field.wire === 2
                    ? parseMessageStrict(meta3Field.payload)
                    : { fields: [], malformed: true };
                const dur31 = firstMessageFieldsStrict(meta3.fields, 1);
                const genMeta4 = firstMessageFieldsStrict(av, 4);
                const animImg9 = firstMessageFieldsStrict(av, 9);
                const animAtt91 = firstMessageFieldsStrict(animImg9.fields, 1);
                const animUrlRes = optionalStringStrict(animAtt91.fields, 4);
                const animNameRes = optionalStringStrict(animAtt91.fields, 3);
                const animMimeRes = optionalStringStrict(animAtt91.fields, 12);
                if (
                  meta3.malformed || dur31.malformed || genMeta4.malformed ||
                  animImg9.malformed || animAtt91.malformed ||
                  animUrlRes.malformed || animNameRes.malformed || animMimeRes.malformed
                ) {
                  malformed = true;
                }
                const durationSec = optionalScalar(dur31.fields, 1);
                const durationNanos = optionalScalar(dur31.fields, 2);
                const durationMs = Number.isSafeInteger(durationSec) && durationSec >= 0
                  ? Math.round(durationSec * 1000 + (Number.isSafeInteger(durationNanos) && durationNanos >= 0 ? durationNanos / 1e6 : 0))
                  : null;
                const width = optionalScalar(meta3.fields, 2);
                const height = optionalScalar(meta3.fields, 3);
                const veoMode = optionalScalar(genMeta4.fields, 2);
                const animUrl = animUrlRes.value;
                const animMime = (animMimeRes.value || '').trim().toLowerCase();
                const hasRecognized = Boolean(
                  servingUrl ||
                  thumbnailUrl ||
                  animUrl ||
                  (Number.isSafeInteger(durationMs) && durationMs > 0) ||
                  (Number.isSafeInteger(width) && width > 0) ||
                  (Number.isSafeInteger(height) && height > 0),
                );
                if (hasRecognized) hasGeneratedVideoEvidence = true;
                if (animUrl && (!animMime || animMime === 'image/gif') && !seenGifUrls.has(animUrl)) {
                  seenGifUrls.add(animUrl);
                  gifs.push({
                    url: animUrl,
                    mimeType: 'image/gif',
                    ...(animNameRes.value ? { filename: animNameRes.value } : {}),
                    ...(thumbnailUrl ? { thumbnailUrl } : {}),
                    ...(Number.isSafeInteger(width) && width > 0 ? { width } : {}),
                    ...(Number.isSafeInteger(height) && height > 0 ? { height } : {}),
                    ...(Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}),
                  });
                }
                if (!servingUrl || seenUrls.has(servingUrl)) continue;
                seenUrls.add(servingUrl);
                videos.push({
                  url: servingUrl,
                  mimeType: 'video/mp4',
                  ...(thumbnailUrl ? { thumbnailUrl } : {}),
                  ...(Number.isSafeInteger(width) && width > 0 ? { width } : {}),
                  ...(Number.isSafeInteger(height) && height > 0 ? { height } : {}),
                  ...(Number.isSafeInteger(durationMs) && durationMs > 0 ? { durationMs } : {}),
                  ...(Number.isSafeInteger(veoMode) && veoMode > 0 ? { veoMode } : {}),
                });
              } else if (stateField.number === 2) {
                sawRecognizedStateInBlock = true;
                hasCommittedVideoEvidence = true;
                if (stateField.wire !== 2) { malformed = true; continue; }
                hasGeneratedVideoEvidence = true;
                const pendParsed = parseMessageStrict(stateField.payload);
                if (pendParsed.malformed) {
                  malformed = true;
                  pending.push({ statusMessage: null });
                } else {
                  const msgRes = optionalStringStrict(pendParsed.fields, 1);
                  if (msgRes.malformed) malformed = true;
                  pending.push({ statusMessage: msgRes.value || null });
                }
              } else if (stateField.number === 3) {
                sawRecognizedStateInBlock = true;
                if (stateField.wire !== 2) { malformed = true; hasCommittedVideoEvidence = true; hasTerminalVideoEvidence = true; continue; }
                hasGeneratedVideoEvidence = true;
                const errParsed = parseMessageStrict(stateField.payload);
                if (errParsed.malformed) {
                  malformed = true;
                  hasCommittedVideoEvidence = true;
                  hasTerminalVideoEvidence = true;
                  errors.push({ errorType: 0, errorName: 'UNSPECIFIED', userMessage: null });
                } else {
                  const errorType = optionalScalar(errParsed.fields, 1) ?? 0;
                  const msgRes = optionalStringStrict(errParsed.fields, 2);
                  if (msgRes.malformed) {
                    malformed = true;
                    hasCommittedVideoEvidence = true;
                    hasTerminalVideoEvidence = true;
                  }
                  const errorName = VIDEO_ERROR_TYPES[errorType] || 'UNSPECIFIED';
                  if (errorName !== 'OUT_OF_QUOTA') {
                    hasCommittedVideoEvidence = true;
                    hasTerminalVideoEvidence = true;
                  }
                  errors.push({
                    errorType,
                    errorName,
                    userMessage: msgRes.value || null,
                  });
                }
              } else {
                hasCommittedVideoEvidence = true;
                hasTerminalVideoEvidence = true;
              }
            }
          }
          if (!sawRecognizedStateInBlock) {
            hasCommittedVideoEvidence = true;
            hasTerminalVideoEvidence = true;
          }
        }
      }
    }
  }

  if (errors.length === 0 && videos.length === 0 && gifs.length === 0 && pending.length === 0 && hasVideoToolQuotaLimit(fields, { saved })) {
    errors.push({
      errorType: 5,
      errorName: 'OUT_OF_QUOTA',
      userMessage: 'Google Gemini video generation quota is temporarily exhausted.',
    });
  }

  return { videos, gifs, pending, errors, malformed, sawVideoBlock, hasGeneratedVideoEvidence, hasCommittedVideoEvidence, hasTerminalVideoEvidence };
}

/** Decode ClientGetConversationTurnResponse (field 1 = ConversationTurn -> field 4 = response)
 * into Veo video/GIF blocks + attribution/text metadata.
 */
export function decodeConversationTurnVideosDetailed(bytes) {
  const top = parseMessageStrict(bytes);
  if (top.malformed) {
    return { videos: [], gifs: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const turnField = top.fields.find(f => f.number === 1);
  if (!turnField) {
    return { videos: [], gifs: [], pending: [], errors: [], malformed: false, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  if (turnField.wire !== 2) {
    return { videos: [], gifs: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const turnParsed = parseMessageStrict(turnField.payload);
  if (turnParsed.malformed) {
    return { videos: [], gifs: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const respField = turnParsed.fields.find(f => f.number === 4);
  if (!respField) {
    return { videos: [], gifs: [], pending: [], errors: [], malformed: false, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  if (respField.wire !== 2) {
    return { videos: [], gifs: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  const respParsed = parseMessageStrict(respField.payload);
  if (respParsed.malformed) {
    return { videos: [], gifs: [], pending: [], errors: [], malformed: true, sawVideoBlock: false, hasGeneratedVideoEvidence: false, attribution: null, modelDisplayName: null, text: '' };
  }
  // A saved response has different status tags than a live generation. Never
  // release its text, download links or media after an unexpected invocation.
  let unsafe = true;
  try {
    unsafe = inspectNativeToolReports(respParsed.fields, 'video_generation', 256, { saved: true }).unexpected > 0;
  } catch { /* malformed tool metadata */ }
  if (unsafe) return { unexpectedTool: true, videos: [], gifs: [], pending: [], errors: [], text: '' };
  const detailed = decodeGeneratedVideosDetailed(respParsed.fields, { saved: true });
  const attribution = optionalString(respParsed.fields, 17);
  const modelDisplayName = optionalString(respParsed.fields, 30);
  let text = '';
  const mr = firstMessageFieldsStrict(respParsed.fields, 1);
  if (!mr.malformed) {
    const display = firstMessageFieldsStrict(mr.fields, 2);
    if (!display.malformed) {
      text = optionalString(display.fields, 1) || '';
    }
  }
  return {
    ...detailed,
    attribution: attribution || null,
    modelDisplayName: modelDisplayName || null,
    text,
  };
}
