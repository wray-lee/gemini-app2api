/** Phase 1 ProcessQuery submitter & strict turn-identifier extractor for native Veo video generation. */
import { parse } from '../../native-wire/protobuf.mjs';
import {
  decodeClientGenerateResponseFields,
  inspectNativeToolReports,
} from '../../native-wire/robin-current.mjs';
import { decodeGeneratedVideosDetailed } from '../../native-wire/robin-video.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.mjs';
import { uploadNativeImages as defaultUploadNativeImages } from './image-upload.mjs';
import { isValidConversationId } from './native-conversation-cleanup.mjs';
import {
  classifyNativeTurnEnd,
  extractClientGeneratePayload,
  extractModelDisplayName,
} from './native-image-generation.mjs';
import {
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  applyVideoBlockState,
  ensureCommittedError,
  reject,
  throwVideoBlockError,
} from './native-video-contract.mjs';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

export function parseStrict(bytes) {
  if (!bytes || !bytes.length) return { fields: [], malformed: false };
  try {
    return { fields: parse(bytes), malformed: false };
  } catch {
    return { fields: [], malformed: true };
  }
}

export function decodeStrictUtf8(buf) {
  if (!buf || !buf.length) return null;
  try {
    const decoded = strictUtf8.decode(buf);
    if (!Buffer.from(decoded, 'utf8').equals(buf)) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** Independently parse ClientGenerateResponse turn identifiers (field 2 -> 1: convId, 2: reqId)
 * and ModelResponse responseId (field 1 -> 1: respId) so malformed unrelated model display fields
 * can never suppress conversation identity tracking for GetConversationTurn polling.
 */
export function extractTurnIdentifiersStrict(fields) {
  let conversationId = null;
  let requestId = null;
  let responseId = null;
  let invalidConversationId = false;

  const idsField = fields.find((f) => f.number === 2 && f.wire === 2);
  if (idsField && idsField.payload.length > 0 && idsField.payload.length <= 1024) {
    const idsParsed = parseStrict(idsField.payload);
    if (!idsParsed.malformed) {
      const convField = idsParsed.fields.find((f) => f.number === 1 && f.wire === 2);
      if (convField && convField.payload.length > 0) {
        if (convField.payload.length > 256) {
          invalidConversationId = true;
        } else {
          const decoded = decodeStrictUtf8(convField.payload);
          if (!decoded || !isValidConversationId(decoded)) {
            invalidConversationId = true;
          } else {
            conversationId = decoded;
          }
        }
      }
      const reqField = idsParsed.fields.find((f) => f.number === 2 && f.wire === 2);
      if (reqField && reqField.payload.length > 0 && reqField.payload.length <= 256) {
        const decodedReq = decodeStrictUtf8(reqField.payload);
        if (decodedReq && isValidConversationId(decodedReq)) {
          requestId = decodedReq;
        }
      }
    }
  }

  for (const modelField of fields) {
    if (modelField.number !== 1 || modelField.wire !== 2) continue;
    const modelParsed = parseStrict(modelField.payload);
    if (modelParsed.malformed) continue;
    const respField = modelParsed.fields.find((f) => f.number === 1 && f.wire === 2);
    if (respField && respField.payload.length > 0 && respField.payload.length <= 256) {
      const decodedResp = decodeStrictUtf8(respField.payload);
      if (decodedResp && isValidConversationId(decodedResp)) {
        responseId = decodedResp;
        break;
      }
    }
  }

  return { conversationId, requestId, responseId, invalidConversationId };
}

/** Phase 1: Submit the native ProcessQuery Veo video-generation turn.
 * Returns either immediate `videos` or `pending` + pinned turn identifiers for polling.
 */
export async function startNativeVideoGeneration(
  accessToken,
  normalizedRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_VIDEO_GEN_TIMEOUT_MS,
    clientInstanceId = null,
    clientType = null,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    onGenerationCommitted,
    now = Date.now,
  } = {},
) {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token.', 503);
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Video generation was cancelled.', 499);
  }
  const targetFormat = normalizedRequest.format === 'gif' ? 'gif' : 'mp4';
  const effectiveDeadlineAt = Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = () => Math.floor(effectiveDeadlineAt - now());
  if (remainingMs() <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Video generation deadline expired before starting.', 504);
  }

  const referenceAttachments = [
    ...(Array.isArray(normalizedRequest.images) ? normalizedRequest.images : []),
    ...(Array.isArray(normalizedRequest.videos) ? normalizedRequest.videos : []),
  ];
  let uploadedAttachments = [];
  if (referenceAttachments.length > 0) {
    const uploadTimeoutMs = Math.max(1, Math.min(remainingMs(), 60_000));
    uploadedAttachments = await uploadImages(accessToken, referenceAttachments, {
      ...(signal ? { signal } : {}),
      timeoutMs: uploadTimeoutMs,
    });
  }

  const turnRemaining = remainingMs();
  if (turnRemaining <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Video generation deadline expired after uploading reference media.', 504);
  }

  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(accessToken, {
    messages: [{ role: 'user', content: normalizedRequest.effectivePrompt }],
    images: uploadedAttachments,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: false,
    allowNativeTools: true,
    nativeToolMode: 'video_generation',
    videoAspectRatio: normalizedRequest.aspectRatio,
    videoFormat: targetFormat,
    ...(clientInstanceId ? { clientInstanceId } : {}),
    ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
    timeoutMs: Math.max(1, Math.min(turnRemaining, 600_000)),
    signal,
  });

  let blockState = { kind: 'none', videos: [], pending: [], error: null };
  let attribution = null;
  let modelDisplayName = null;
  let conversationId = null;
  let requestId = null;
  let responseId = null;
  let conversationIdAmbiguous = false;
  let unexpectedToolSeen = null;
  let endEvent = null;
  let hadMalformedFrame = false;
  let committed = false;
  let sawTurnIds = false;
  let sawTerminalVideoEvidence = false;

  const markCommitted = () => {
    if (committed) return;
    committed = true;
    if (typeof onGenerationCommitted === 'function') {
      try { onGenerationCommitted(); } catch {}
    }
  };
  const safeCleanupId = () => (!conversationIdAmbiguous && conversationId ? conversationId : null);

  try {
    for await (const ev of turn.events) {
      if (ev.type === 'frame') {
        const extracted = extractClientGeneratePayload(ev.bytes);
        if (extracted.status === 'malformed') {
          hadMalformedFrame = true;
          continue;
        }
        if (extracted.status !== 'present') continue;
        let fields;
        try {
          fields = parse(extracted.payload);
        } catch {
          hadMalformedFrame = true;
          continue;
        }

        // 1. Independently extract & pin conversation/request/response IDs before any
        //    unrelated display-text decoding so malformed display blocks never drop cleanup IDs.
        const ids = extractTurnIdentifiersStrict(fields);
        if (ids.invalidConversationId) {
          conversationIdAmbiguous = true;
          hadMalformedFrame = true;
        } else if (ids.conversationId) {
          if (conversationId === null) {
            conversationId = ids.conversationId;
          } else if (conversationId !== ids.conversationId) {
            conversationIdAmbiguous = true;
            hadMalformedFrame = true;
          }
        }
        if (ids.requestId) {
          if (requestId === null) requestId = ids.requestId;
          else if (requestId !== ids.requestId) conversationIdAmbiguous = true;
        }
        if (ids.responseId && responseId === null) {
          responseId = ids.responseId;
        }

        // Record once upstream assigned a conversation + request ID for this Veo turn.
        // We defer marking committed until non-quota video evidence or abnormal termination
        // so a clean Phase-1 OUT_OF_QUOTA refusal (zero video started) can fail over in pools.
        if (conversationId && requestId) {
          sawTurnIds = true;
        }

        // 2. Typed native-tool isolation: fail closed if upstream reported a foreign tool.
        try {
          if (fields.some(f => f.number === 7) || inspectNativeToolReports(fields, 'video_generation').unexpected) unexpectedToolSeen = true;
        } catch { unexpectedToolSeen = true; }
        if (unexpectedToolSeen) markCommitted();

        // 3. Best-effort attribution & model display metadata (skip display text decoding
        //    so unrelated non-UTF-8 display chunks never poison video malformed state).
        try {
          const decoded = decodeClientGenerateResponseFields(fields, { includeModels: false });
          if (decoded.attribution) attribution = decoded.attribution;
        } catch {
          hadMalformedFrame = true;
        }
        const displayName = extractModelDisplayName(fields);
        if (displayName) modelDisplayName = displayName;

        // 4. Decode VideoGenerationBlock (field 38) / GIF ImageGenerationBlock (field 21) and update monotonic state.
        const detailed = decodeGeneratedVideosDetailed(fields);
        if (detailed.malformed) hadMalformedFrame = true;
        if (detailed.hasTerminalVideoEvidence || detailed.malformed) {
          sawTerminalVideoEvidence = true;
        }
        if (detailed.hasCommittedVideoEvidence || detailed.malformed) {
          markCommitted();
        }
        blockState = applyVideoBlockState(blockState, detailed, targetFormat);
      } else if (ev.type === 'end') {
        endEvent = ev;
      }
    }
  } catch (err) {
    if (sawTurnIds) markCommitted();
    const cid = safeCleanupId();
    if (cid && err && typeof err === 'object') err.conversationId = cid;
    if (committed) throw ensureCommittedError(err);
    throw err;
  } finally {
    try { turn.cancel?.(); } catch {}
  }

  const cid = safeCleanupId();
  const terminalError = classifyNativeTurnEnd(endEvent, { signal, mediaLabel: 'video' });
  if (terminalError) {
    if (sawTurnIds) markCommitted();
    if (committed) terminalError.generationCommitted = true;
    if (cid) terminalError.conversationId = cid;
    throw terminalError;
  }

  if (unexpectedToolSeen) {
    if (sawTurnIds) markCommitted();
    reject(
      'NATIVE_VIDEO_UNEXPECTED_TOOL',
      'Upstream reported an unexpected non-video native tool invocation; response withheld for safety.',
      502,
      { ...(committed ? { generationCommitted: true } : {}), ...(cid ? { conversationId: cid } : {}) },
    );
  }

  if (conversationIdAmbiguous) {
    if (sawTurnIds) markCommitted();
    reject(
      'NATIVE_VIDEO_RESPONSE_INVALID',
      'Upstream returned conflicting or invalid conversation identifiers during video generation.',
      502,
      { ...(committed ? { generationCommitted: true } : {}) },
    );
  }

  if (blockState.kind === 'error') {
    // Google often streams an early transient `video_pending` placeholder frame before
    // enforcing daily Veo quota and terminating with `OUT_OF_QUOTA` in the same turn.
    // As long as no completed video/GIF, malformed frame, or non-quota block arrived,
    // an explicit `OUT_OF_QUOTA` refusal burned zero quota and may safely fail over.
    const isUnburnedQuotaRefusal = !hadMalformedFrame && !sawTerminalVideoEvidence && blockState.error?.errorName === 'OUT_OF_QUOTA';
    if (!isUnburnedQuotaRefusal && sawTurnIds) markCommitted();
    try {
      throwVideoBlockError(blockState.error, { committed: !isUnburnedQuotaRefusal });
    } catch (err) {
      if (cid && err && typeof err === 'object') err.conversationId = cid;
      throw err;
    }
  }

  if (blockState.kind !== 'available' && blockState.kind !== 'pending') {
    if (sawTurnIds) markCommitted();
    const errExtra = {
      ...(committed ? { generationCommitted: true } : {}),
      ...(cid ? { conversationId: cid } : {}),
    };
    if (hadMalformedFrame) {
      reject(
        'NATIVE_VIDEO_RESPONSE_INVALID',
        'Upstream Gemini response contained a malformed video-generation protobuf payload.',
        502,
        errExtra,
      );
    }
    // Intentionally do not echo arbitrary unverified model chat text into public Veo errors.
    reject(
      'VIDEO_GENERATION_NO_VIDEO',
      'Gemini completed the turn without producing or starting a generated video.',
      502,
      errExtra,
    );
  }

  // Phase 1 returned available or pending video — ensure committed before returning to Phase 1b/2.
  markCommitted();

  return {
    created: Math.floor(now() / 1000),
    model: normalizedRequest.model,
    attribution: attribution || (modelDisplayName ? `Used ${modelDisplayName} model` : null),
    modelDisplayName: modelDisplayName || null,
    conversationId: cid,
    requestId,
    responseId,
    videos: blockState.kind === 'available' ? blockState.videos : [],
    pending: blockState.kind === 'pending' ? blockState.pending : [],
    hadMalformedFrame,
    sawTerminalVideoEvidence,
  };
}
