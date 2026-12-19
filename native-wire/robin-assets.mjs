// Image/music response decoders are only needed by the Gateway, MCP and CLI.
import { parse } from './protobuf.mjs';
const utf8 = new TextDecoder('utf-8', { fatal: true });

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

/** Optional diagnostic metadata must never change URL selection or asset validity. */
function generatedImageSize(fields, ...path) {
  for (const n of path) fields = firstMessageFieldsStrict(fields, n).fields;
  const width = optionalScalar(fields, 1), height = optionalScalar(fields, 2);
  return width > 0 && height > 0 && width <= 65535 && height <= 65535 ? { width, height } : null;
}

// Opaque, turn-local Google download tickets must not end up in public assets,
// telemetry or serialized error objects. Only retain a bounded copy of field 3.
const imageDownloadTickets = new WeakMap();
export const imageDownloadTicket = asset => imageDownloadTickets.get(asset);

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
            // GeneratedImage: imageSize (14), fileAttachment (8), downloadFileAttachment (9).
            // Keep these separate from the downloadRequestPayload dimensions (3) below.
            const imageSize = generatedImageSize(img, 14);
            const displaySize = generatedImageSize(fileMeta8.fields, 16);
            const downloadSize = generatedImageSize(img, 9, 16);
            images.push({
              url,
              ...(imageSize && { imageSize }),
              ...(displaySize && { displaySize }),
              ...(downloadSize && { downloadSize }),
              ...(altDownloadUrl && altDownloadUrl !== url && { distinctDownloadUrl: true }),
              ...(mimeType ? { mimeType } : {}),
              ...(imageId ? { imageId } : {}),
              ...(generator ? { generator } : {}),
              ...(Number.isSafeInteger(width) && width > 0 ? { width } : {}),
              ...(Number.isSafeInteger(height) && height > 0 ? { height } : {}),
              ...(Number.isSafeInteger(fileSize) && fileSize > 0 ? { fileSize } : {}),
            });
            const tickets = img.filter(f => f.number === 3);
            if (tickets.length === 1 && tickets[0].wire === 2 && tickets[0].payload.length && tickets[0].payload.length <= 128 * 1024) {
              imageDownloadTickets.set(images.at(-1), Buffer.from(tickets[0].payload));
            }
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
