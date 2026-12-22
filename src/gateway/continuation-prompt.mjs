import { attachmentKindForMime } from '../../native-wire/robin-current.mjs';
import { collectImageInputs, formatAttachmentMarker } from '../image-input.mjs';
import { formatCallerToolResult, buildToolInstruction } from '../tool-protocol.mjs';
import { PROMPT_MAX_BYTES, buildToolTailReminder } from '../openai-contract.mjs';

export const MEDIA_PART_TYPES = new Set([
  'image_url',
  'input_image',
  'input_audio',
  'video_url',
  'file',
  'input_file',
]);

const NO_HIT = Object.freeze({
  canHit: false,
  deltaMessages: null,
  deltaPrompt: null,
  deltaImages: null,
});

export function isMediaPart(part) {
  return typeof part?.type === 'string' && MEDIA_PART_TYPES.has(part.type);
}

function isInlineImageAllowed(att) {
  if (!att || att.url) return false;
  const kind = att.kind ?? attachmentKindForMime(att.mimeType);
  return kind === 'image' && Buffer.isBuffer(att.data);
}

function extractRawDeltaAttachments({ body, built, lastAssistantIdx, rawDelta }) {
  const hasBuiltRanges =
    built &&
    Array.isArray(built.images) &&
    Array.isArray(built.messageAttachmentRanges) &&
    Array.isArray(body?.messages) &&
    built.messageAttachmentRanges.length === body.messages.length;

  if (hasBuiltRanges) {
    const attachments = [];
    for (let msgIdx = lastAssistantIdx + 1; msgIdx < body.messages.length; msgIdx++) {
      const range = built.messageAttachmentRanges[msgIdx];
      if (!range || range.count <= 0) continue;
      for (let offset = 0; offset < range.count; offset++) {
        attachments.push(built.images[range.start + offset]);
      }
    }
    return { ok: true, attachments };
  }

  let hasMedia = false;
  for (const msg of rawDelta) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (!isMediaPart(part)) continue;
      hasMedia = true;
      // v1 delta projection only accepts validated inline images; fail closed cleanly
      // for remote URLs or non-image modalities without throwing on unnormalized inputs.
      if (part.type !== 'image_url') return { ok: false, attachments: null };
      const url = part.image_url?.url;
      if (typeof url !== 'string' || !url.startsWith('data:')) return { ok: false, attachments: null };
    }
  }
  if (!hasMedia) return { ok: true, attachments: [] };
  try {
    return { ok: true, attachments: collectImageInputs(rawDelta).images };
  } catch {
    return { ok: false, attachments: null };
  }
}

/**
 * Single-source-of-truth delta wire projection for Robin continuation hits.
 * Reuses already-validated attachment Buffers from `CANONICAL_BUILT` (zero copy,
 * zero re-decoding) and re-numbers delta attachments starting at 1 to match
 * `Query.attachments` in `native-wire/robin-current.mjs`.
 *
 * v1 boundary: inline validated images (`image/*`) hit delta; remote URLs and
 * non-image media modalities safely stay `canHit: false` (Full Replay + seed).
 */
export function buildDeltaProjection({ body, built = null, lastAssistantIdx, rawDelta, policy }) {
  if (!Array.isArray(rawDelta) || rawDelta.length === 0 || lastAssistantIdx < 0) return NO_HIT;

  const extracted = extractRawDeltaAttachments({ body, built, lastAssistantIdx, rawDelta });
  if (!extracted.ok) return NO_HIT;

  const rawAttachments = extracted.attachments;
  if (rawAttachments.some((att) => !isInlineImageAllowed(att))) return NO_HIT;

  const deltaImages = rawAttachments.map((att) => ({
    kind: 'image',
    data: att.data,
    mimeType: att.mimeType,
    ...(att.width !== undefined ? { width: att.width, height: att.height } : {}),
  }));

  const prevAssistant = body.messages[lastAssistantIdx];
  const callIndexById = new Map();
  (prevAssistant?.tool_calls ?? []).forEach((call, index) => {
    if (call?.id) callIndexById.set(call.id, { index, name: call.function?.name ?? '' });
  });

  const renderedParts = [];
  let hasToolResults = false;
  let deltaAttIdx = 0;

  for (const msg of rawDelta) {
    let content = '';
    if (typeof msg.content === 'string') {
      content = msg.content;
    } else if (Array.isArray(msg.content)) {
      const pieces = [];
      for (const part of msg.content) {
        if (isMediaPart(part)) {
          const att = deltaImages[deltaAttIdx++];
          if (!att) return NO_HIT;
          pieces.push(formatAttachmentMarker(att.kind, att.mimeType, deltaAttIdx));
        } else if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string') {
          pieces.push(part.text);
        }
      }
      content = pieces.join('');
    }
    if (msg.role === 'user') {
      renderedParts.push('[User]\n' + content);
    } else {
      hasToolResults = true;
      const linked = callIndexById.get(msg.tool_call_id);
      renderedParts.push(formatCallerToolResult({
        toolCallId: msg.tool_call_id,
        content,
        ...(linked ? { callIndex: linked.index, name: linked.name } : {}),
      }));
    }
  }

  if (deltaAttIdx !== deltaImages.length) return NO_HIT;

  const tail = policy?.enabled
    ? buildToolTailReminder(policy, false)
    : (hasToolResults ? '\n\n' + buildToolInstruction([], 'none') : '');
  const deltaPrompt = renderedParts.join('\n\n') + tail;
  if (Buffer.byteLength(deltaPrompt, 'utf8') > PROMPT_MAX_BYTES) return NO_HIT;

  return {
    canHit: true,
    deltaMessages: [{ role: 'user', content: deltaPrompt }],
    deltaPrompt,
    deltaImages,
  };
}
