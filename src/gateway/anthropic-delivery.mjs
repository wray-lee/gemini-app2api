// Anthropic Messages API response delivery (JSON + SSE) with 2,048-byte pre-commit
// prefix hold, verified thinking block streaming, and fail-closed error framing.
import crypto from 'node:crypto';
import { parseBoundedJson, protocolError as fault } from '../tool-protocol.mjs';
import { estimateUsage as estimateTokenUsage } from '../openai-usage.mjs';
import { TOOL_ERRORS } from './automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from './output-recovery.mjs';
import { anthropicErrorPayload, errorResponseHeaders, json } from './http-utils.mjs';

const MAX = 8 * 1024 * 1024;
const PREFIX_BYTES = 2048;
const PING_FRAME = 'event: ping\ndata: {"type":"ping"}\n\n';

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

export function toAnthropicUsage(rawUsage) {
  const prompt = rawUsage?.prompt_tokens ?? 0;
  const output = rawUsage?.completion_tokens ?? 0;
  const cacheRead = rawUsage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    input_tokens: Math.max(0, prompt - cacheRead),
    output_tokens: output,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cacheRead,
  };
}

export function buildAnthropicMessagePayload({
  id, model, content = '', reasoning = '', includeAnthropicThinking = false, calls = [], usage,
}) {
  const blocks = [];
  if (includeAnthropicThinking && reasoning.length > 0) {
    blocks.push({ type: 'thinking', thinking: reasoning, signature: '' });
  }
  if (content.length > 0 || (blocks.length === 0 && calls.length === 0)) {
    blocks.push({ type: 'text', text: content });
  }
  for (const call of calls) {
    const parsed = parseBoundedJson(call.function.arguments, { status: 502 });
    blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(JSON.stringify(parsed)) });
  }
  return {
    id, type: 'message', role: 'assistant', model, content: blocks,
    stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: toAnthropicUsage(usage),
  };
}

export function createAnthropicDelivery(
  res,
  {
    stream = false, model, responseModel, includeAnthropicThinking = false, thinkingLevel, reasoningEffort,
    ignoredTokenParameters = [], promptChars = 0, imageCount = 0, deferEmptyStart = false, signal = null,
    writeTimeoutMs = 30000, keepaliveMs = 15000, keepaliveHeadersDelayMs = 45000, onFirstPublishedText = null,
  } = {},
) {
  const displayModel = responseModel || model;
  const msgId = 'msg_' + crypto.randomBytes(12).toString('hex');
  let meta = {
    id: msgId, model, requestedThinkingLevel: thinkingLevel,
    ...(reasoningEffort === undefined ? {} : { requestedReasoningEffort: reasoningEffort }),
    ...(Array.isArray(ignoredTokenParameters) && ignoredTokenParameters.length ? { ignoredTokenParameters: [...ignoredTokenParameters] } : {}),
  };

  let wirePhase = 'pending', eventsEverStarted = false, content = '', reasoning = '', calls = [];
  let bytes = 0, thoughtBytes = 0, publishedLength = 0, publishedBytes = 0, publishedThoughtBytes = 0;
  let nextBlockIndex = 0, activeBlock = null, firstTextPublished = false;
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
    if (keepaliveTimer !== null) clearTimeout(keepaliveTimer);
    keepaliveTimer = setTimeout(() => {
      keepaliveTimer = null;
      if (isSettled() || res.destroyed || res.writableEnded) { stopKeepalive(); return; }
      if (!res.writableNeedDrain) {
        try {
          if (typeof res.writeKeepalive === 'function') res.writeKeepalive(PING_FRAME);
          else res.write(PING_FRAME);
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
    ...(meta.requestedReasoningEffort === undefined ? {} : { 'X-Reasoning-Effort': meta.requestedReasoningEffort }),
    ...(meta.ignoredTokenParameters?.length
      ? { 'X-Gemini-Token-Limit': 'not-enforced', 'X-Gemini-Ignored-Parameters': meta.ignoredTokenParameters.join(', ') }
      : {}),
  });

  const writeSseHeaders = (extraHeaders = {}) => {
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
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
      writeSseHeaders({ 'X-Gemini-Keepalive-Headers': '1' });
      wirePhase = 'comments_only';
      if (!res.writableNeedDrain) {
        if (typeof res.writeKeepalive === 'function') res.writeKeepalive(PING_FRAME);
        else res.write(PING_FRAME);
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

  const sendSse = async (event, data, onWrite = null) => {
    await writeChunk(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, signal, writeTimeoutMs, onWrite);
    armKeepalive();
  };

  async function closeActiveBlock() {
    if (!activeBlock) return;
    const { index, type } = activeBlock;
    activeBlock = null;
    if (type === 'thinking') {
      await sendSse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: '' } });
    }
    await sendSse('content_block_stop', { type: 'content_block_stop', index });
  }

  async function start(identity) {
    if (isSettled()) return;
    if (wirePhase !== 'events_started' && identity) meta = { ...meta, ...identity };
    if (!stream || wirePhase === 'events_started') return;
    stopDeferredHeaderTimer();
    wirePhase = 'events_started';
    eventsEverStarted = true;
    writeSseHeaders();
    res.off?.('close', stopKeepalive); res.off?.('error', stopKeepalive);
    res.once?.('close', stopKeepalive); res.once?.('error', stopKeepalive);
    armKeepalive();
    const initialUsage = toAnthropicUsage(estimateUsage(0));
    await sendSse('message_start', {
      type: 'message_start',
      message: {
        id: msgId, type: 'message', role: 'assistant', model: displayModel,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { ...initialUsage, output_tokens: 0 },
      },
    });
  }

  async function emitThinkingDelta(delta) {
    if (!stream || !delta || !includeAnthropicThinking) return;
    if (activeBlock && activeBlock.type !== 'thinking') await closeActiveBlock();
    if (!activeBlock) {
      const index = nextBlockIndex++;
      activeBlock = { index, type: 'thinking' };
      await sendSse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } });
    }
    await sendSse('content_block_delta', { type: 'content_block_delta', index: activeBlock.index, delta: { type: 'thinking_delta', thinking: delta } });
    publishedThoughtBytes += Buffer.byteLength(delta);
  }

  async function emitTextDelta(delta) {
    if (!stream || !delta) return;
    if (activeBlock && activeBlock.type !== 'text') await closeActiveBlock();
    if (!activeBlock) {
      const index = nextBlockIndex++;
      activeBlock = { index, type: 'text' };
      await sendSse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    }
    await sendSse('content_block_delta', { type: 'content_block_delta', index: activeBlock.index, delta: { type: 'text_delta', text: delta } }, noteFirstPublishedText);
    publishedBytes += Buffer.byteLength(delta);
  }

  async function emitHeld() {
    if (!stream || content.length <= publishedLength) return;
    const delta = content.slice(publishedLength);
    publishedLength = content.length;
    await emitTextDelta(delta);
  }

  async function emitToolCallBlock(call) {
    if (!stream) return;
    await emitHeld();
    await closeActiveBlock();
    const index = nextBlockIndex++;
    await sendSse('content_block_start', {
      type: 'content_block_start', index,
      content_block: { type: 'tool_use', id: call.id, name: call.function.name, input: {} },
    });
    await sendSse('content_block_delta', {
      type: 'content_block_delta', index,
      delta: { type: 'input_json_delta', partial_json: call.function.arguments },
    });
    await sendSse('content_block_stop', { type: 'content_block_stop', index });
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
      publishedLength = 0; publishedBytes = 0; publishedThoughtBytes = 0; nextBlockIndex = 0; activeBlock = null;
      return;
    }
    if (event.start) {
      if (deferEmptyStart && wirePhase !== 'events_started') meta = { ...meta, ...event.response };
      else await start(event.response);
      return;
    }
    if (event.response && wirePhase !== 'events_started') meta = { ...meta, ...event.response };
    if (includeAnthropicThinking && typeof event.reasoning_content === 'string' && event.reasoning_content.length > 0) {
      const deltaBytes = Buffer.byteLength(event.reasoning_content);
      if (bytes + thoughtBytes + deltaBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      reasoning += event.reasoning_content;
      thoughtBytes += deltaBytes;
      if (stream) {
        await start(event.response);
        await emitHeld();
        await emitThinkingDelta(event.reasoning_content);
      }
    }
    if (typeof event.content === 'string' && event.content.length > 0) {
      const nextBytes = bytes + Buffer.byteLength(event.content);
      if (nextBytes + thoughtBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      bytes = nextBytes;
      const holdPrefix = stream && deferEmptyStart && wirePhase !== 'events_started' && !publishedLength && nextBytes < PREFIX_BYTES;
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
      await emitToolCallBlock(event.call);
    }
  }

  async function complete(result) {
    if (isSettled()) return;
    stopDeferredHeaderTimer();
    const resultCalls = Array.isArray(result.calls) ? result.calls : [];
    const resultContent = typeof result.content === 'string' ? result.content : '';
    const resultReasoning = includeAnthropicThinking && typeof result.reasoning_content === 'string' ? result.reasoning_content : '';

    if (!stream) {
      const outputBytes = Buffer.byteLength(resultContent) + Buffer.byteLength(resultReasoning) +
        resultCalls.reduce((total, call) => total + Buffer.byteLength(JSON.stringify(call)), 0);
      if (resultCalls.length > 32 || outputBytes > MAX) throw fault('RESPONSE_TOO_LARGE', 502);
      if (result.thinkingLevel !== undefined) meta.thinkingLevel = result.thinkingLevel;
      if (result.resolvedModeCategory !== undefined) meta.resolvedModeCategory = result.resolvedModeCategory;
      wirePhase = 'settled'; stopKeepalive();
      json(res, buildAnthropicMessagePayload({
        id: msgId, model: displayModel, content: resultContent, reasoning: resultReasoning,
        includeAnthropicThinking, calls: resultCalls, usage: estimateUsage(outputBytes),
      }), 200, diagnosticHeaders());
      if (resultContent.length > 0) noteFirstPublishedText();
      return;
    }

    if (wirePhase !== 'events_started') meta = { ...meta, ...result };
    else for (const key of ['thinkingLevel', 'resolvedModeCategory']) if (result[key] !== undefined) meta[key] = result[key];

    if (includeAnthropicThinking && resultReasoning.length > reasoning.length && resultReasoning.startsWith(reasoning) && publishedBytes === 0 && calls.length === 0) {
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
    if (resultContent.length > content.length) await accept({ content: resultContent.slice(content.length), response: meta });
    for (const call of resultCalls) if (!calls.some((prior) => prior.id === call.id)) await accept({ call, response: meta });
    if (calls.length !== resultCalls.length || calls.some((call, i) => JSON.stringify(call) !== JSON.stringify(resultCalls[i]))) {
      throw fault('INVALID_NATIVE_RESPONSE', 502);
    }

    await start(meta);
    await emitHeld();
    if (nextBlockIndex === 0) {
      const index = nextBlockIndex++;
      await sendSse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      await sendSse('content_block_stop', { type: 'content_block_stop', index });
    } else {
      await closeActiveBlock();
    }
    const finalUsage = toAnthropicUsage(estimateUsage());
    await sendSse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: finalUsage.output_tokens },
    });
    await sendSse('message_stop', { type: 'message_stop' });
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
    if (wirePhase === 'comments_only') {
      await sendSse('error', anthropicErrorPayload(error, errStatus));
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
          await emitToolCallBlock(call);
        }
      }
      await closeActiveBlock();
      const finalUsage = toAnthropicUsage(estimateUsage());
      await sendSse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: finalUsage.output_tokens },
      });
      await sendSse('message_stop', { type: 'message_stop' });
      wirePhase = 'settled'; stopKeepalive(); res.end(); return true;
    }
    if (activeBlock) await closeActiveBlock();
    await sendSse('error', anthropicErrorPayload(error, errStatus));
    wirePhase = 'settled'; stopKeepalive(); res.end(); return true;
  }

  async function failDelivery(error) {
    if (await interrupt(error)) return true;
    if (res.destroyed || res.writableEnded) return false;
    const errStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
    if (!res.headersSent) {
      wirePhase = 'settled';
      json(res, anthropicErrorPayload(error, errStatus), errStatus, errorResponseHeaders(error, errStatus));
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
    publishedLength = 0; publishedBytes = 0; publishedThoughtBytes = 0; nextBlockIndex = 0; activeBlock = null;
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
