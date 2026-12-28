// Google Gemini Native REST API (/v1beta/models/*) response delivery:
// - Non-streaming JSON GenerateContentResponse
// - ?alt=sse streaming (`text/event-stream`, `data: <JSON>\r\n\r\n`)
// - omitted / ?alt=json streaming (`application/json`, chunked JSON array `[\n<JSON>,\n...\n]`)
// Preserves the 2,048-byte pre-commit prefix hold when thoughts aren't streaming so
// pre-commit soft-error and failover recovery never splice output.
import crypto from 'node:crypto';
import { parseBoundedJson, plainObject, protocolError as fault } from '../tool-protocol.mjs';
import { estimateUsage as estimateTokenUsage } from '../openai-usage.mjs';
import { TOOL_ERRORS } from './automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from './output-recovery.mjs';
import { errorResponseHeaders, geminiErrorPayload, json } from './http-utils.mjs';

const MAX = 8 * 1024 * 1024;
const PREFIX_BYTES = 2048;
const SSE_KEEPALIVE_FRAME = ': keepalive\r\n\r\n';
const JSON_KEEPALIVE_FRAME = ' ';

const commonPrefixBytes = (prior, next) => {
  const limit = Math.min(prior.length, next.length);
  let i = 0;
  while (i < limit && prior.charCodeAt(i) === next.charCodeAt(i)) i++;
  return Buffer.byteLength(prior.slice(0, i));
};

const abortReasonFault = (signal) =>
  signal?.reason?.code === 'REQUEST_DEADLINE' ? fault('NATIVE_TURN_TIMEOUT', 504) : fault('REQUEST_CANCELLED', 499);

async function writeChunk(res, chunk, signal = null, writeTimeoutMs = 30000, onWrite = null) {
  if (res.destroyed || res.writableEnded) throw fault('REQUEST_CANCELLED', 499);
  const flushed = res.write(chunk);
  if (typeof onWrite === 'function') try { onWrite(); } catch {}
  if (flushed !== false) return;
  if (signal?.aborted) {
    if (!res.destroyed && !res.writableEnded) res.destroy?.();
    throw abortReasonFault(signal);
  }
  await new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      res.off('drain', drain); res.off('close', close); res.off('error', close);
      signal?.removeEventListener('abort', onAbort);
    };
    const drain = () => { cleanup(); resolve(); };
    const close = () => { cleanup(); reject(fault('REQUEST_CANCELLED', 499)); };
    const onAbort = () => {
      cleanup();
      if (!res.destroyed && !res.writableEnded) res.destroy?.();
      reject(abortReasonFault(signal));
    };
    const onTimeout = () => {
      cleanup();
      if (!res.destroyed && !res.writableEnded) res.destroy?.();
      reject(fault('NATIVE_TURN_TIMEOUT', 504));
    };
    res.once('drain', drain); res.once('close', close); res.once('error', close);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(writeTimeoutMs) && writeTimeoutMs > 0) timer = setTimeout(onTimeout, writeTimeoutMs);
    if (res.destroyed || res.writableEnded) close();
    else if (signal?.aborted) onAbort();
  });
}

export function toGeminiUsageMetadata(rawUsage) {
  const promptTokenCount = rawUsage?.prompt_tokens ?? 0;
  const candidatesTokenCount = rawUsage?.completion_tokens ?? 0;
  const cached = rawUsage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    promptTokenCount,
    candidatesTokenCount,
    totalTokenCount: rawUsage?.total_tokens ?? (promptTokenCount + candidatesTokenCount),
    ...(cached > 0 ? { cachedContentTokenCount: cached } : {}),
  };
}

export function toGeminiGroundingMetadata(result) {
  const rawSources = Array.isArray(result?.nativeSearch?.sources) && result.nativeSearch.sources.length
    ? result.nativeSearch.sources
    : Array.isArray(result?.annotations)
      ? result.annotations
      : [];
  if (!rawSources.length) {
    return result?.nativeSearch ? { groundingChunks: [] } : null;
  }
  const seen = new Set();
  const groundingChunks = [];
  for (const item of rawSources) {
    const uri = typeof item?.url === 'string' ? item.url : null;
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    const title = typeof item?.title === 'string' && item.title ? item.title : uri;
    groundingChunks.push({ web: { uri, title } });
  }
  return { groundingChunks };
}

function toGeminiFunctionCallPart(call) {
  const parsed = parseBoundedJson(call.function.arguments, { status: 502 });
  if (!plainObject(parsed)) throw fault('INVALID_TOOL_ARGUMENTS', 502);
  return {
    functionCall: {
      id: call.id,
      name: call.function.name,
      args: JSON.parse(JSON.stringify(parsed)),
    },
  };
}

export function buildGeminiGenerateContentPayload({
  responseId,
  model,
  content = '',
  reasoning = '',
  includeGeminiThoughts = false,
  calls = [],
  usage,
  groundingMetadata = null,
}) {
  const parts = [];
  if (includeGeminiThoughts && reasoning.length > 0) {
    parts.push({ text: reasoning, thought: true });
  }
  if (content.length > 0 || (parts.length === 0 && calls.length === 0)) {
    parts.push({ text: content });
  }
  for (const call of calls) {
    parts.push(toGeminiFunctionCallPart(call));
  }
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason: 'STOP',
        index: 0,
        ...(groundingMetadata ? { groundingMetadata } : {}),
      },
    ],
    usageMetadata: toGeminiUsageMetadata(usage),
    modelVersion: model,
    responseId,
  };
}

export function createGeminiDelivery(
  res,
  {
    stream = false,
    streamFormat = 'json',
    model,
    responseModel,
    includeGeminiThoughts = false,
    thinkingLevel,
    reasoningEffort,
    ignoredTokenParameters = [],
    promptChars = 0,
    imageCount = 0,
    deferEmptyStart = false,
    signal = null,
    writeTimeoutMs = 30000,
    keepaliveMs = 15000,
    keepaliveHeadersDelayMs = 45000,
    onFirstPublishedText = null,
  } = {},
) {
  const isSse = streamFormat === 'sse';
  const keepaliveFrame = isSse ? SSE_KEEPALIVE_FRAME : JSON_KEEPALIVE_FRAME;
  const displayModel = responseModel || model;
  const respId = 'gem_' + crypto.randomBytes(12).toString('hex');
  let meta = {
    id: respId,
    model,
    requestedThinkingLevel: thinkingLevel,
    ...(reasoningEffort === undefined ? {} : { requestedReasoningEffort: reasoningEffort }),
    ...(Array.isArray(ignoredTokenParameters) && ignoredTokenParameters.length
      ? { ignoredTokenParameters: [...ignoredTokenParameters] }
      : {}),
  };

  let wirePhase = 'pending', eventsEverStarted = false, content = '', reasoning = '', calls = [];
  let bytes = 0, thoughtBytes = 0, publishedLength = 0, publishedBytes = 0, publishedThoughtBytes = 0;
  let emittedChunkCount = 0, emittedPartCount = 0, firstTextPublished = false;
  let keepaliveTimer = null, deferredHeaderTimer = null;

  const noteFirstPublishedText = () => {
    if (firstTextPublished) return;
    firstTextPublished = true;
    if (typeof onFirstPublishedText === 'function') try { onFirstPublishedText(); } catch {}
  };
  const isSettled = () => wirePhase === 'settled';
  const hasWireHeaders = () => wirePhase === 'comments_only' || wirePhase === 'events_started';
  const stopDeferredHeaderTimer = () => {
    if (deferredHeaderTimer !== null) { clearTimeout(deferredHeaderTimer); deferredHeaderTimer = null; }
  };
  const stopKeepalive = () => {
    stopDeferredHeaderTimer();
    if (keepaliveTimer !== null) { clearTimeout(keepaliveTimer); keepaliveTimer = null; }
    res.off?.('close', stopKeepalive); res.off?.('error', stopKeepalive);
    signal?.removeEventListener?.('abort', stopKeepalive);
  };
  const armKeepalive = () => {
    if (!stream || isSettled() || !hasWireHeaders() || !Number.isFinite(keepaliveMs) || keepaliveMs <= 0) return;
    // In JSON array mode, safe whitespace keepalive is valid before '[' (comments_only)
    // and between elements (events_started before trailing '\n]\n').
    if (keepaliveTimer !== null) clearTimeout(keepaliveTimer);
    keepaliveTimer = setTimeout(() => {
      keepaliveTimer = null;
      if (isSettled() || res.destroyed || res.writableEnded) { stopKeepalive(); return; }
      if (!res.writableNeedDrain) {
        try {
          if (typeof res.writeKeepalive === 'function') res.writeKeepalive(keepaliveFrame);
          else res.write(keepaliveFrame);
        } catch { stopKeepalive(); return; }
      }
      armKeepalive();
    }, keepaliveMs);
    keepaliveTimer.unref?.();
  };

  const diagnosticHeaders = () => ({
    'X-Gemini-Usage': 'estimated',
    'X-Requested-Thinking-Level': String(meta.requestedThinkingLevel ?? ''),
    ...(Number.isSafeInteger(meta.thinkingLevel) ? { 'X-Thinking-Level': String(meta.thinkingLevel) } : {}),
    ...(Number.isSafeInteger(meta.resolvedModeCategory) ? { 'X-Native-Mode': String(meta.resolvedModeCategory) } : {}),
    ...(typeof meta.nativeSearch?.grounding_verified === 'boolean'
      ? { 'X-Gemini-Grounding-Verified': String(meta.nativeSearch.grounding_verified) }
      : {}),
    ...(meta.requestedReasoningEffort === undefined ? {} : { 'X-Reasoning-Effort': meta.requestedReasoningEffort }),
    ...(meta.ignoredTokenParameters?.length
      ? { 'X-Gemini-Token-Limit': 'not-enforced', 'X-Gemini-Ignored-Parameters': meta.ignoredTokenParameters.join(', ') }
      : {}),
  });

  const writeStreamHeaders = (extraHeaders = {}) => {
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': isSse ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...diagnosticHeaders(),
        ...extraHeaders,
      });
      res.flushHeaders?.();
    }
  };

  const flushKeepaliveHeaders = () => {
    deferredHeaderTimer = null;
    if (!stream || !deferEmptyStart || wirePhase !== 'pending' || res.headersSent || res.destroyed || res.writableEnded || signal?.aborted) return;
    try {
      for (const h of ['X-Gemini-Provider-Attempts', 'X-Gemini-Failover-Count', 'X-Gemini-Failover-Reason', 'X-Gemini-Recovery-Errors', 'X-Gemini-Prefix-Cache', 'X-Gemini-Prefix-Cache-Reason']) {
        res.removeHeader?.(h);
      }
      writeStreamHeaders({ 'X-Gemini-Keepalive-Headers': '1' });
      wirePhase = 'comments_only';
      if (!res.writableNeedDrain) {
        if (typeof res.writeKeepalive === 'function') res.writeKeepalive(keepaliveFrame);
        else res.write(keepaliveFrame);
      }
      armKeepalive();
    } catch { stopKeepalive(); }
  };

  if (stream && deferEmptyStart && Number.isFinite(keepaliveHeadersDelayMs) && keepaliveHeadersDelayMs > 0) {
    res.once?.('close', stopKeepalive); res.once?.('error', stopKeepalive);
    signal?.addEventListener?.('abort', stopKeepalive, { once: true });
    deferredHeaderTimer = setTimeout(flushKeepaliveHeaders, keepaliveHeadersDelayMs);
    deferredHeaderTimer.unref?.();
  }

  let cachedPromptChars = 0, cachedImageCount = 0;
  const setCachedPromptChars = (chars, images = 0) => {
    cachedPromptChars = Number.isFinite(chars) && chars > 0 ? Math.floor(chars) : 0;
    cachedImageCount = Number.isInteger(images) && images > 0 ? images : 0;
  };
  const estimateUsage = (outputBytes = bytes + thoughtBytes) =>
    estimateTokenUsage({ promptChars, imageCount, outputBytes, cachedPromptChars, cachedImageCount });

  async function sendStreamItem(payload, onWrite = null) {
    const serialized = JSON.stringify(payload);
    if (isSse) {
      await writeChunk(res, `data: ${serialized}\r\n\r\n`, signal, writeTimeoutMs, onWrite);
    } else {
      const prefix = emittedChunkCount === 0 ? '[\n' : ',\n';
      await writeChunk(res, `${prefix}${serialized}`, signal, writeTimeoutMs, onWrite);
    }
    emittedChunkCount++;
    armKeepalive();
  }

  function makeChunkPayload(parts, { finishReason = null, groundingMetadata = null, outputBytes = undefined } = {}) {
    return {
      candidates: [
        {
          content: { role: 'model', parts },
          ...(finishReason ? { finishReason } : {}),
          index: 0,
          ...(groundingMetadata ? { groundingMetadata } : {}),
        },
      ],
      usageMetadata: toGeminiUsageMetadata(estimateUsage(outputBytes)),
      modelVersion: displayModel,
      responseId: respId,
    };
  }

  async function start(identity) {
    if (isSettled()) return;
    if (wirePhase !== 'events_started' && identity) meta = { ...meta, ...identity };
    if (!stream || wirePhase === 'events_started') return;
    stopDeferredHeaderTimer();
    wirePhase = 'events_started';
    eventsEverStarted = true;
    writeStreamHeaders();
    res.off?.('close', stopKeepalive); res.off?.('error', stopKeepalive);
    res.once?.('close', stopKeepalive); res.once?.('error', stopKeepalive);
    armKeepalive();
  }

  async function emitThoughtDelta(delta) {
    if (!stream || !delta || !includeGeminiThoughts) return;
    emittedPartCount++;
    await sendStreamItem(makeChunkPayload([{ text: delta, thought: true }]));
    publishedThoughtBytes += Buffer.byteLength(delta);
  }

  async function emitTextDelta(delta) {
    if (!stream || !delta) return;
    emittedPartCount++;
    await sendStreamItem(makeChunkPayload([{ text: delta }]), noteFirstPublishedText);
    publishedBytes += Buffer.byteLength(delta);
  }

  async function emitHeld() {
    if (!stream || content.length <= publishedLength) return;
    const delta = content.slice(publishedLength);
    publishedLength = content.length;
    await emitTextDelta(delta);
  }

  async function emitToolCall(call) {
    if (!stream) return;
    await emitHeld();
    const part = toGeminiFunctionCallPart(call);
    emittedPartCount++;
    await sendStreamItem(makeChunkPayload([part]));
  }

  async function accept(event) {
    if (isSettled()) throw fault('OUTPUT_ALREADY_FINISHED', 502);
    if (event.reset) {
      if (event.sameResponseIdentity !== true || (stream && (publishedBytes > 0 || calls.length > 0 || publishedThoughtBytes > 0 || wirePhase === 'events_started'))) {
        throw Object.assign(fault('NON_MONOTONIC_NATIVE_RESPONSE', 502), {
          nativeEvidence: {
            phase: 'output', nonMonotonicSite: 'delivery_reset', sameResponseIdentity: event.sameResponseIdentity === true,
            snapshotPriorBytes: Buffer.byteLength(content), snapshotNextBytes: 0, snapshotCommonPrefixBytes: 0,
            publishedBytes, toolCallCount: calls.length,
          },
        });
      }
      content = ''; reasoning = ''; calls = []; bytes = 0; thoughtBytes = 0;
      publishedLength = 0; publishedBytes = 0; publishedThoughtBytes = 0;
      emittedChunkCount = 0; emittedPartCount = 0;
      return;
    }
    if (event.start) {
      if (deferEmptyStart && wirePhase !== 'events_started') meta = { ...meta, ...event.response };
      else await start(event.response);
      return;
    }
    if (event.response && wirePhase !== 'events_started') meta = { ...meta, ...event.response };
    if (includeGeminiThoughts && typeof event.reasoning_content === 'string' && event.reasoning_content.length > 0) {
      const deltaBytes = Buffer.byteLength(event.reasoning_content);
      if (bytes + thoughtBytes + deltaBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      reasoning += event.reasoning_content;
      thoughtBytes += deltaBytes;
      if (stream) {
        await start(event.response);
        await emitHeld();
        await emitThoughtDelta(event.reasoning_content);
      }
    }
    if (typeof event.content === 'string' && event.content.length > 0) {
      const nextBytes = bytes + Buffer.byteLength(event.content);
      if (nextBytes + thoughtBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      bytes = nextBytes;
      const holdPrefix = stream && deferEmptyStart && wirePhase !== 'events_started' && !publishedLength && publishedThoughtBytes === 0 && nextBytes < PREFIX_BYTES;
      if (!holdPrefix) await start(event.response);
      content += event.content;
      if (!stream || (!publishedLength && publishedThoughtBytes === 0 && bytes < PREFIX_BYTES)) return;
      await emitHeld();
    }
    if (event.call) {
      const nextBytes = bytes + Buffer.byteLength(JSON.stringify(event.call));
      if (calls.length >= 32 || nextBytes + thoughtBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      bytes = nextBytes;
      await start(event.response);
      calls.push(event.call);
      if (!stream) return;
      await emitToolCall(event.call);
    }
  }

  async function complete(result) {
    if (isSettled()) return;
    stopDeferredHeaderTimer();
    const resultCalls = Array.isArray(result.calls) ? result.calls : [];
    const resultContent = typeof result.content === 'string' ? result.content : '';
    const resultReasoning = includeGeminiThoughts && typeof result.reasoning_content === 'string' ? result.reasoning_content : '';
    const groundingMetadata = toGeminiGroundingMetadata(result);

    if (!stream) {
      const outputBytes = Buffer.byteLength(resultContent) + Buffer.byteLength(resultReasoning) +
        resultCalls.reduce((total, call) => total + Buffer.byteLength(JSON.stringify(call)), 0);
      if (resultCalls.length > 32 || outputBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      if (result.thinkingLevel !== undefined) meta.thinkingLevel = result.thinkingLevel;
      if (result.resolvedModeCategory !== undefined) meta.resolvedModeCategory = result.resolvedModeCategory;
      if (result.nativeSearch !== undefined) meta.nativeSearch = result.nativeSearch;
      wirePhase = 'settled'; stopKeepalive();
      json(res, buildGeminiGenerateContentPayload({
        responseId: respId, model: displayModel, content: resultContent, reasoning: resultReasoning,
        includeGeminiThoughts, calls: resultCalls, usage: estimateUsage(outputBytes), groundingMetadata,
      }), 200, diagnosticHeaders());
      if (resultContent.length > 0) noteFirstPublishedText();
      return;
    }

    if (wirePhase !== 'events_started') meta = { ...meta, ...result };
    else for (const key of ['thinkingLevel', 'resolvedModeCategory', 'nativeSearch', 'annotations']) {
      if (result[key] !== undefined) meta[key] = result[key];
    }

    if (includeGeminiThoughts && resultReasoning.length > reasoning.length && resultReasoning.startsWith(reasoning) && publishedBytes === 0 && calls.length === 0) {
      await accept({ reasoning_content: resultReasoning.slice(reasoning.length), response: meta });
    }
    if (!resultContent.startsWith(content)) {
      const sameResponse = result.id === meta.id && result.nativeEvidence?.nativeResponseIdentityVerified === true;
      if (publishedBytes > 0 || publishedThoughtBytes > 0 || calls.length > 0 || wirePhase === 'events_started' || !sameResponse) {
        throw Object.assign(fault('NON_MONOTONIC_NATIVE_RESPONSE', 502), {
          nativeEvidence: {
            phase: 'output', nonMonotonicSite: 'delivery_final', sameResponseIdentity: sameResponse,
            snapshotPriorBytes: Buffer.byteLength(content), snapshotNextBytes: Buffer.byteLength(resultContent),
            snapshotCommonPrefixBytes: commonPrefixBytes(content, resultContent), publishedBytes, toolCallCount: calls.length,
          },
        });
      }
      content = ''; bytes = 0; publishedLength = 0;
    }
    if (resultContent.length > content.length) {
      const extra = resultContent.slice(content.length);
      const nextBytes = bytes + Buffer.byteLength(extra);
      if (nextBytes + thoughtBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      bytes = nextBytes;
      content = resultContent;
    }

    const pendingNewCalls = resultCalls.filter((call) => !calls.some((prior) => prior.id === call.id));
    if (pendingNewCalls.length > 0) {
      await start(meta);
      await emitHeld();
      for (const call of pendingNewCalls) await accept({ call, response: meta });
    }
    if (calls.length !== resultCalls.length || calls.some((call, i) => JSON.stringify(call) !== JSON.stringify(resultCalls[i]))) {
      throw fault('INVALID_NATIVE_RESPONSE', 502);
    }

    await start(meta);
    const remainingText = content.length > publishedLength ? content.slice(publishedLength) : '';
    const finalParts = [];
    if (remainingText.length > 0) {
      publishedLength = content.length;
      publishedBytes += Buffer.byteLength(remainingText);
      finalParts.push({ text: remainingText });
    } else if (emittedPartCount === 0) {
      finalParts.push({ text: '' });
    }
    emittedPartCount += finalParts.length;
    await sendStreamItem(
      makeChunkPayload(finalParts, { finishReason: 'STOP', groundingMetadata }),
      remainingText.length > 0 ? noteFirstPublishedText : null,
    );
    if (!isSse) {
      await writeChunk(res, '\n]\n', signal, writeTimeoutMs);
    }
    wirePhase = 'settled'; stopKeepalive(); res.end();
  }

  async function interrupt(error) {
    stopDeferredHeaderTimer();
    if (isSettled() || res.destroyed || res.writableEnded) { stopKeepalive(); return false; }
    if (error?.unverifiedOutput === true) {
      if (wirePhase !== 'events_started') {
        discard();
        if (wirePhase === 'pending') { stopKeepalive(); return false; }
      }
      content = content.slice(0, publishedLength);
      bytes = Buffer.byteLength(content) + calls.reduce((total, call) => total + Buffer.byteLength(JSON.stringify(call)), 0);
    }
    const partial = error?.partialResult ?? { ...meta, content, calls };
    const partialCalls = Array.isArray(partial.calls) ? partial.calls : [];
    const partialBytes = Buffer.byteLength(partial.content ?? '') +
      partialCalls.reduce((total, call) => total + Buffer.byteLength(JSON.stringify(call)), 0);
    if (partialCalls.length > 32 || partialBytes > MAX) {
      if (wirePhase !== 'events_started') discard();
      stopKeepalive();
      throw fault('RESPONSE_TOO_LARGE', 502);
    }
    const salvageableCalls = partialCalls.length > 0 && canCompleteInterruptedOutput({
      error, publishedBytes, callCount: partialCalls.length, hasVisibleText: content.trim().length > 0,
      prefixBytes: PREFIX_BYTES, allowPrefixPartialOnTransport: stream, salvageToolErrors: true, toolErrors: TOOL_ERRORS,
    });
    if (wirePhase === 'pending' && !res.headersSent) {
      if (salvageableCalls) {
        res.incomplete = true;
        await complete({ ...partial, content: typeof partial.content === 'string' ? partial.content : content, reasoning_content: reasoning, calls: partialCalls });
        return true;
      }
      discard(); stopKeepalive(); return false;
    }
    res.incomplete = true;
    const errStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
    if (!stream) { stopKeepalive(); return false; }

    const errPayload = geminiErrorPayload(error, errStatus);
    if (wirePhase === 'comments_only') {
      if (isSse) {
        await writeChunk(res, `data: ${JSON.stringify(errPayload)}\r\n\r\n`, signal, writeTimeoutMs);
      } else {
        await writeChunk(res, `[\n${JSON.stringify(errPayload)}\n]\n`, signal, writeTimeoutMs);
      }
      wirePhase = 'settled'; stopKeepalive(); res.end(); return true;
    }

    if (salvageableCalls) {
      const targetText = typeof partial.content === 'string' && partial.content.startsWith(content) ? partial.content : content;
      if (targetText.length > content.length) {
        content = targetText;
        bytes = Buffer.byteLength(content) + calls.reduce((total, c) => total + Buffer.byteLength(JSON.stringify(c)), 0);
      }
      await emitHeld();
      for (const call of partialCalls) {
        if (!calls.some((prior) => prior.id === call.id)) {
          calls.push(call); bytes += Buffer.byteLength(JSON.stringify(call));
          await emitToolCall(call);
        }
      }
      await sendStreamItem(makeChunkPayload([], { finishReason: 'STOP' }));
      if (!isSse) await writeChunk(res, '\n]\n', signal, writeTimeoutMs);
      wirePhase = 'settled'; stopKeepalive(); res.end(); return true;
    }

    if (isSse) {
      await writeChunk(res, `data: ${JSON.stringify(errPayload)}\r\n\r\n`, signal, writeTimeoutMs);
    } else {
      const prefix = emittedChunkCount === 0 ? '[\n' : ',\n';
      await writeChunk(res, `${prefix}${JSON.stringify(errPayload)}\n]\n`, signal, writeTimeoutMs);
      emittedChunkCount++;
    }
    wirePhase = 'settled'; stopKeepalive(); res.end(); return true;
  }

  async function failDelivery(error) {
    if (await interrupt(error)) return true;
    if (res.destroyed || res.writableEnded) return false;
    const errStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
    if (!res.headersSent) {
      wirePhase = 'settled';
      json(res, geminiErrorPayload(error, errStatus), errStatus, errorResponseHeaders(error, errStatus));
      return true;
    }
    res.end();
    return true;
  }

  function discard() {
    if (isSettled()) return;
    if (!stream || res.destroyed || res.writableEnded) stopKeepalive();
    cachedPromptChars = 0; cachedImageCount = 0;
    content = ''; reasoning = ''; calls = []; bytes = 0; thoughtBytes = 0;
    publishedLength = 0; publishedBytes = 0; publishedThoughtBytes = 0;
    emittedChunkCount = 0; emittedPartCount = 0;
  }

  function attemptDisposition(error) {
    const replayBlocked = (res.headersSent === true && wirePhase !== 'comments_only') ||
      wirePhase === 'events_started' || wirePhase === 'settled' ||
      publishedBytes > 0 || publishedThoughtBytes > 0 || calls.length > 0 || res.destroyed === true;
    const shortOutput = !replayBlocked && !error?.unverifiedOutput && !error?.postOutputIdleStall && bytes > 0 && bytes < PREFIX_BYTES;
    return { replayBlocked, shortOutput };
  }

  return {
    accept, complete, fail: failDelivery, interrupt, discard, setCachedPromptChars, close: stopKeepalive,
    outputCommitState: () => ({
      publishedBytes, toolCallCount: stream ? calls.length : 0,
      ...(stream && (publishedThoughtBytes > 0 || wirePhase === 'events_started') ? { streamCommitted: true } : {}),
    }),
    attemptDisposition,
    get wirePhase() { return wirePhase; },
    get started() { return wirePhase === 'events_started' || (wirePhase === 'settled' && eventsEverStarted); },
    get keepaliveOnlyHeaders() { return wirePhase === 'comments_only'; },
    get hasContent() { return content.length > 0 || calls.length > 0; },
    get callCount() { return calls.length; },
    get publishedBytes() { return publishedBytes; },
    get retryableShortfall() {
      return !isSettled() && calls.length === 0 && publishedBytes === 0 && publishedThoughtBytes === 0 && bytes > 0 && bytes < PREFIX_BYTES;
    },
  };
}
