import { TOOL_ERRORS } from '../../src/gateway/automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from '../../src/gateway/output-recovery.mjs';
import { estimateUsage } from '../../src/openai-usage.mjs';
import { toChatAnnotations } from '../../src/openai-contract.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import { jsonErrorResponse } from './fetch-http.js';

export const KEEPALIVE_INTERVAL_MS = 15_000;
export const DEFAULT_SSE_HIGH_WATER_BYTES = 256 * 1024;
export const DEFAULT_SSE_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

// Streaming SSE response: defer HTTP 200 headers until first verified output (or completion)
// so pre-output validation / auth / upstream errors return genuine 4xx/5xx JSON responses,
// and link ReadableStream.cancel() to abort the underlying Google HTTP/2 turn.
export async function createOpenCodeSseResponse({
  runWithRetry,
  rawBody,
  requestedModel,
  magpieEffort = '',
  callerSignal,
  timeoutMs,
  keepaliveMs = KEEPALIVE_INTERVAL_MS,
  sseHighWaterBytes = DEFAULT_SSE_HIGH_WATER_BYTES,
  sseMaxBufferedBytes = DEFAULT_SSE_MAX_BUFFERED_BYTES,
  streamThoughts = false,
  includeUsage = false,
  promptChars = 0,
  imageCount = 0,
  created,
  completionId,
  resolveEffectivePromptChars,
  reconcileObservedConversations,
}) {
  let effectiveModel = requestedModel;
  const encoder = new TextEncoder();
  const streamAbort = new AbortController();
  const onCallerAbort = () => streamAbort.abort(callerSignal?.reason || new Error('Aborted'));
  if (callerSignal) {
    if (callerSignal.aborted) streamAbort.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let resolveStart;
  let rejectStart;
  let startSettled = false;
  const startGate = new Promise((resolve, reject) => {
    resolveStart = () => {
      if (!startSettled) {
        startSettled = true;
        resolve();
      }
    };
    rejectStart = (err) => {
      if (!startSettled) {
        startSettled = true;
        reject(err);
      }
    };
  });

  const highWaterBytes = Number.isSafeInteger(sseHighWaterBytes) && sseHighWaterBytes > 0
    ? sseHighWaterBytes
    : DEFAULT_SSE_HIGH_WATER_BYTES;
  const maxBufferedBytes = Number.isSafeInteger(sseMaxBufferedBytes) && sseMaxBufferedBytes >= highWaterBytes
    ? sseMaxBufferedBytes
    : Math.max(DEFAULT_SSE_MAX_BUFFERED_BYTES, highWaterBytes);

  const pendingChunks = [];
  let pendingHead = 0;
  let pendingBytes = 0;
  let streamController = null;
  let streamReady = false;
  let streamEnded = false;
  let streamClosed = false;
  let streamError = null;
  let drainWaiters = [];
  let publishedBytes = 0;
  let publishedThoughtBytes = 0;
  let toolCallCount = 0;
  let sentRole = false;
  let emittedAny = false;
  let keepaliveTimer = null;
  let deadlineTimer = null;

  const currentQueuedBytes = () => {
    const ctrlQueued = streamController
      ? Math.max(0, highWaterBytes - (streamController.desiredSize ?? highWaterBytes))
      : 0;
    return pendingBytes + ctrlQueued;
  };

  const wakeDrainWaiters = () => {
    if (!drainWaiters.length) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const cleanup = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    streamAbort.signal.removeEventListener('abort', wakeDrainWaiters);
  };
  streamAbort.signal.addEventListener('abort', wakeDrainWaiters, { once: true });
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    deadlineTimer = setTimeout(() => {
      streamAbort.abort(
        Object.assign(new Error('OpenCode stream timeout'), { code: 'REQUEST_DEADLINE', status: 504 }),
      );
    }, timeoutMs);
    deadlineTimer.unref?.();
  }

  const abortSlowConsumer = (err) => {
    if (!streamClosed) {
      streamClosed = true;
      streamError = err;
      pendingChunks.length = 0;
      pendingHead = 0;
      pendingBytes = 0;
      cleanup();
      if (streamController) {
        try {
          streamController.error(err);
        } catch {}
      }
      streamAbort.abort(err);
    }
    wakeDrainWaiters();
  };

  const flushPending = () => {
    while (
      streamController &&
      !streamClosed &&
      pendingHead < pendingChunks.length &&
      (streamController.desiredSize ?? 1) > 0
    ) {
      const chunk = pendingChunks[pendingHead];
      pendingChunks[pendingHead++] = undefined;
      pendingBytes = Math.max(0, pendingBytes - chunk.byteLength);
      try {
        streamController.enqueue(chunk);
      } catch {
        streamClosed = true;
        pendingChunks.length = 0;
        pendingHead = 0;
        pendingBytes = 0;
        cleanup();
        streamAbort.abort(new Error('Stream consumer closed'));
        break;
      }
    }
    if (pendingHead >= pendingChunks.length) {
      pendingChunks.length = 0;
      pendingHead = 0;
    } else if (pendingHead > 64 && pendingHead * 2 >= pendingChunks.length) {
      pendingChunks.splice(0, pendingHead);
      pendingHead = 0;
    }
    if (streamEnded && !streamClosed && streamController && pendingHead >= pendingChunks.length) {
      streamClosed = true;
      try {
        streamController.close();
      } catch {}
    }
    if (streamClosed || currentQueuedBytes() < highWaterBytes) {
      wakeDrainWaiters();
    }
  };

  const waitForDrain = () => {
    if (streamClosed || !streamReady || streamAbort.signal.aborted || currentQueuedBytes() < highWaterBytes) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      drainWaiters.push(resolve);
    });
  };

  const pushSse = (text, { keepalive = false } = {}) => {
    if (streamClosed) return Promise.resolve();
    if (keepalive && currentQueuedBytes() > 0) {
      // Coalesce/skip keepalive comments when data or a prior keepalive is already buffered.
      return Promise.resolve();
    }
    const bytes = encoder.encode(text);
    if (!keepalive && currentQueuedBytes() + bytes.byteLength > maxBufferedBytes) {
      const err = Object.assign(
        new Error(`SSE consumer buffer exceeded ${maxBufferedBytes} byte limit`),
        { code: 'SLOW_CONSUMER_BUFFER_LIMIT', status: 503 },
      );
      abortSlowConsumer(err);
      throw err;
    }
    if (streamController && pendingHead >= pendingChunks.length && (streamController.desiredSize ?? 1) > 0) {
      try {
        streamController.enqueue(bytes);
      } catch {
        streamClosed = true;
        cleanup();
        streamAbort.abort(new Error('Stream consumer closed'));
        wakeDrainWaiters();
        return Promise.resolve();
      }
    } else {
      pendingChunks.push(bytes);
      pendingBytes += bytes.byteLength;
      if (streamController) flushPending();
    }
    return keepalive ? Promise.resolve() : waitForDrain();
  };

  const finishSse = () => {
    cleanup();
    streamEnded = true;
    if (streamController) {
      flushPending();
    }
    wakeDrainWaiters();
  };

  const sendDeltaChunk = (delta, finishReason = null, extra = {}) => {
    const chunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: effectiveModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(includeUsage ? { usage: null } : {}),
      ...extra,
    };
    return pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const sendUsageChunk = (usage) => {
    const chunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: effectiveModel,
      choices: [],
      usage,
    };
    return pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const ensureRoleSent = () => {
    if (!sentRole) {
      sendDeltaChunk({ role: 'assistant' }, null);
      sentRole = true;
      resolveStart();
      if (keepaliveMs > 0 && !keepaliveTimer) {
        keepaliveTimer = setInterval(() => {
          pushSse(': keepalive\n\n', { keepalive: true });
        }, keepaliveMs);
        keepaliveTimer.unref?.();
      }
    }
  };

  let activeStreamContinuationTurn = null;
  let effectiveStreamPromptChars = promptChars;
  const observedStreamConversations = new Set();
  let latestStreamCred = null;

  (async () => {
    try {
      const { result, continuationTurn, canonicalPromptChars } = await runWithRetry({
        rawBody,
        requestedModel,
        magpieEffort,
        signal: streamAbort.signal,
        getOutputCommitState: () => ({ publishedBytes, toolCallCount, streamCommitted: sentRole }),
        onModelResolved: (m) => { effectiveModel = m; },
        onContinuationTurn: (t, canonicalChars) => {
          activeStreamContinuationTurn = t;
          effectiveStreamPromptChars = resolveEffectivePromptChars(t, canonicalChars);
        },
        onObservedConversation: (convId) => { observedStreamConversations.add(convId); },
        onResolvedCredential: (credSnap) => { latestStreamCred = credSnap; },
        onDelta: async (ev) => {
          if (!ev || typeof ev !== 'object') return;
          if (ev.reset) {
            if (!emittedAny && !sentRole) return;
            throw Object.assign(
              new Error('Upstream stream reset after output already started'),
              { code: 'NON_MONOTONIC_NATIVE_RESPONSE' },
            );
          }
          if (streamThoughts && typeof ev.reasoning_content === 'string' && ev.reasoning_content.length > 0) {
            ensureRoleSent();
            emittedAny = true;
            publishedThoughtBytes += Buffer.byteLength(ev.reasoning_content, 'utf8');
            await sendDeltaChunk({ reasoning_content: ev.reasoning_content }, null);
          }
          if (typeof ev.content === 'string' && ev.content.length > 0) {
            ensureRoleSent();
            emittedAny = true;
            publishedBytes += Buffer.byteLength(ev.content, 'utf8');
            await sendDeltaChunk({ content: ev.content }, null);
          }
          if (ev.call) {
            ensureRoleSent();
            emittedAny = true;
            const index = toolCallCount++;
            publishedBytes += Buffer.byteLength(JSON.stringify(ev.call), 'utf8');
            await sendDeltaChunk({ tool_calls: [{ index, ...ev.call }] }, null);
          }
        },
      });
      activeStreamContinuationTurn = continuationTurn;
      effectiveStreamPromptChars = resolveEffectivePromptChars(continuationTurn, canonicalPromptChars);

      ensureRoleSent();
      const finishReason = toolCallCount > 0 || result.calls?.length ? 'tool_calls' : 'stop';
      const annotations = result.annotations?.length ? toChatAnnotations(result.annotations) : null;
      await sendDeltaChunk(annotations ? { annotations } : {}, finishReason);
      if (includeUsage) {
        const usage = estimateUsage({
          promptChars: effectiveStreamPromptChars,
          imageCount,
          outputBytes: publishedBytes + publishedThoughtBytes,
          cachedPromptChars: continuationTurn?.cachedPromptChars ?? 0,
          cachedImageCount: continuationTurn?.cachedImageCount ?? 0,
        });
        await sendUsageChunk(usage);
      }
      await pushSse('data: [DONE]\n\n');
      if (!streamClosed && !streamError && !streamAbort.signal.aborted && !result.incomplete) {
        continuationTurn?.commit(result, { incomplete: false });
      }
      if (result?.continuationHandle?.conversationId) {
        observedStreamConversations.add(result.continuationHandle.conversationId);
      }
    } catch (err) {
      if (!startSettled) {
        rejectStart(streamError || err);
        cleanup();
        streamEnded = true;
        streamClosed = true;
        wakeDrainWaiters();
        return;
      }
      if (streamClosed || err?.code === 'SLOW_CONSUMER_BUFFER_LIMIT') {
        return;
      }
      try {
        const isClientAborted =
          Boolean(callerSignal?.aborted) ||
          (streamAbort.signal.aborted === true && streamAbort.signal.reason?.code !== 'REQUEST_DEADLINE');
        if (
          canCompleteInterruptedOutput({
            error: err,
            publishedBytes,
            callCount: toolCallCount,
            hasVisibleText: publishedBytes > 0,
            aborted: isClientAborted,
            allowPrefixPartialOnTransport: false,
            salvageToolErrors: true,
            toolErrors: TOOL_ERRORS,
          })
        ) {
          await sendDeltaChunk({}, toolCallCount > 0 ? 'tool_calls' : 'stop', { incomplete: true });
          if (includeUsage) {
            const usage = estimateUsage({
              promptChars: effectiveStreamPromptChars,
              imageCount,
              outputBytes: publishedBytes + publishedThoughtBytes,
              cachedPromptChars: activeStreamContinuationTurn?.cachedPromptChars ?? 0,
              cachedImageCount: activeStreamContinuationTurn?.cachedImageCount ?? 0,
            });
            await sendUsageChunk(usage);
          }
          await pushSse('data: [DONE]\n\n');
        } else {
          const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
          const errCode = err?.code || 'UPSTREAM_ERROR';
          await pushSse(
            `data: ${JSON.stringify({
              error: {
                code: errCode,
                message: upstreamMessage
                  ? `${errCode} (upstream: ${upstreamMessage})`
                  : err?.message || 'Generation failed',
              },
              incomplete: true,
            })}\n\n`,
          );
          await pushSse('data: [DONE]\n\n');
        }
      } catch {
        // Slow consumer overflow or closed stream already transitioned streamController/streamAbort.
      }
    } finally {
      activeStreamContinuationTurn?.dispose();
      reconcileObservedConversations(observedStreamConversations, latestStreamCred);
      finishSse();
    }
  })();

  try {
    await startGate;
  } catch (err) {
    return jsonErrorResponse(err);
  }

  const sseStream = new ReadableStream(
    {
      start(controller) {
        streamController = controller;
        streamReady = true;
        if (streamError) {
          try {
            controller.error(streamError);
          } catch {}
          return;
        }
        flushPending();
      },
      pull() {
        flushPending();
      },
      cancel(reason) {
        streamClosed = true;
        pendingChunks.length = 0;
        pendingHead = 0;
        pendingBytes = 0;
        cleanup();
        streamAbort.abort(reason instanceof Error ? reason : new Error('Stream cancelled by consumer'));
        wakeDrainWaiters();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: highWaterBytes }),
  );

  const sseHeaders = {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  };
  if (activeStreamContinuationTurn?.status) {
    sseHeaders['x-gemini-prefix-cache'] = activeStreamContinuationTurn.status;
    if (activeStreamContinuationTurn.status === 'bypass' && activeStreamContinuationTurn.bypassReason) {
      sseHeaders['x-gemini-prefix-cache-reason'] = activeStreamContinuationTurn.bypassReason;
    }
  }

  return new Response(sseStream, {
    status: 200,
    headers: sseHeaders,
  });
}
