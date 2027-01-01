/** Incremental live stream buffer (splitter, rebase, publish, commit boundary)
 * and bounded thought/reasoning buffer for NativeDirectProvider turns.
 */
import { protocolError } from '../tool-protocol.mjs';
import { TOOL_ERRORS } from './automatic-recovery.mjs';
import { couldBeSoftErrorPrefix } from './soft-error.mjs';

export const MAX_THOUGHT_STREAM_BYTES = 1024 * 1024;
// Gemini App may rewrite the last bytes of a same-id snapshot after the sink already
// received them (a revised formula, a corrected word). Bytes handed to the client can
// never be retracted, so the live stream keeps the newest tail unpublished until the
// turn is final. A rewrite that lands inside that window is absorbed by tryRebaseLive
// instead of failing the whole turn as NON_MONOTONIC_NATIVE_RESPONSE.
export const LIVE_TAIL_HOLD_BYTES = 512;
// Holdback starts as soon as the 2048-byte prefix gate can be crossed, but never withholds so
// much that the published prefix drops below that gate: a 2.0-2.5 KiB answer used to publish
// in full and then fail on a rewrite 70 bytes from its end (live traffic did exactly that).
export const LIVE_TAIL_HOLD_MIN_BYTES = 2048;
// Observed same-id rewrites (9 live turns) landed 1-186 bytes from the end, so a flat
// 512-byte window leaves only ~2.7x headroom. Scale the window with the published
// output, capped, and always keep a small output publishing on the flat window.
export const LIVE_TAIL_HOLD_MAX_BYTES = 2048;
/** Window size for a given text length: 512 up to 8 KiB of prose, then 1/16 capped. */
export const tailHoldBytes = (textLength) =>
  Math.min(LIVE_TAIL_HOLD_MAX_BYTES, Math.max(LIVE_TAIL_HOLD_BYTES, Math.floor(textLength / 16)));

/** Cut point that never splits a UTF-16 surrogate pair. */
const safeCut = (text, cut) => {
  if (cut <= 0 || cut >= text.length) return cut;
  const code = text.charCodeAt(cut - 1);
  return code >= 0xd800 && code <= 0xdbff ? cut - 1 : cut;
};
export const CLOSING_FENCE_LINE_RE = /^ {0,3}`{3,}/;
export const PENDING_TOOL_OPEN_RE = /^ {0,3}`{3,}[ \t]*t(?:o(?:o(?:l(?:_(?:c(?:a(?:l(?:l)?)?)?)?)?)?)?)?[ \t]*$/;

// Diagnosis only: identifies which guard produced a non-monotonic failure. Byte counts
// and booleans travel with the error; no text and no identifiers.
export const commonPrefixBytes = (prior, next) => {
  const limit = Math.min(prior.length, next.length);
  let i = 0;
  while (i < limit && prior.charCodeAt(i) === next.charCodeAt(i)) i++;
  return Buffer.byteLength(prior.slice(0, i));
};

export const failWithEvidence = (code, evidence) => {
  throw Object.assign(protocolError(code, 502), { nativeEvidence: evidence });
};

export function createLiveStreamBuffer({
  incremental,
  deferToolCalls = false,
  rejectParallelCallSalvage = false,
  holdSoftErrorPrefix = false,
  isSoftErrorText = null,
  parallelToolCalls,
  postToolIdleMs,
  outputMode,
  getOutputCommitState,
  makeSplitter,
  identity,
  deliver,
  isSinkFailed,
  getSnapshotId,
  getObservedThinking,
  hasSentReasoning,
}) {
  // Gemini App may revise a same-id snapshot mid-stream, including inside tool_call
  // bodies. With deferToolCalls, calls (and any text after the first call) are held
  // until the turn is final so callers never receive draft calls that upstream rewrites.
  const deferCalls = incremental && deferToolCalls === true;
  let liveSplitter = incremental ? makeSplitter() : null;
  let liveItems = [];
  let liveContent = '';
  let livePreCallContent = '';
  let liveCalls = [];
  let publishedContent = '';
  let publishedCalls = 0;
  let liveSyncedLength = 0;
  let liveToolError = null;
  let liveToolErrorTailStart = 0;
  let liveToolErrorDeadline = null;

  const setDeferredToolError = (error, fallbackTailStart) => {
    liveToolError = error;
    liveToolErrorTailStart = Number.isInteger(error.postFenceOffset) ? error.postFenceOffset : fallbackTailStart;
    liveToolErrorDeadline = postToolIdleMs === null ? null : Date.now() + postToolIdleMs;
  };

  // The sink owns the commit boundary: provider-published text may still be held.
  // Missing/invalid feedback is conservative for streaming callers.
  const committedOutput = () => {
    if (typeof getOutputCommitState === 'function') try {
      const state = getOutputCommitState();
      if (Number.isSafeInteger(state?.publishedBytes) && state.publishedBytes >= 0 &&
          Number.isSafeInteger(state?.toolCallCount) && state.toolCallCount >= 0) return state;
    } catch { /* Fall back to the stricter provider-published boundary. */ }
    return outputMode === 'buffered'
      ? { publishedBytes: 0, toolCallCount: 0, streamCommitted: false }
      : {
          publishedBytes: Buffer.byteLength(publishedContent),
          toolCallCount: publishedCalls,
          streamCommitted: hasSentReasoning(),
        };
  };

  const visibleText = (hasCalls, preCallContent, content, splitter, final) => {
    if (!deferCalls || final) return content + splitter.preview();
    if (hasCalls) return preCallContent;
    return preCallContent + splitter.preview();
  };

  // Same-id revision after output was committed: accept it only if replaying the new
  // snapshot reproduces everything already delivered (visible text prefix + identical calls).
  // A recoverable TOOL_ERRORS failure in an unpublished tail is deferred so a subsequent
  // same-id revision can still repair the draft without leaking old held calls.
  const tryRebaseLive = nextText => {
    let splitter = makeSplitter();
    let items;
    let rebaseToolError = null;
    try {
      items = splitter.push(nextText);
    } catch (splitError) {
      if (!TOOL_ERRORS.has(splitError?.code)) return false;
      const replay = makeSplitter();
      items = [];
      for (let pos = 0; pos < nextText.length;) {
        const nl = nextText.indexOf('\n', pos);
        const end = nl < 0 ? nextText.length : nl + 1;
        try {
          items.push(...replay.push(nextText.slice(pos, end)));
        } catch (lineErr) {
          if (!TOOL_ERRORS.has(lineErr?.code)) return false;
          rebaseToolError = lineErr;
          break;
        }
        pos = end;
      }
      if (!rebaseToolError) return false;
      splitter = replay;
    }
    let content = '';
    let preCallContent = '';
    const calls = [];
    for (const item of items) {
      if (item.type === 'content') {
        content += item.text;
        if (calls.length === 0) preCallContent += item.text;
      } else calls.push(item.call);
    }
    if (calls.length < publishedCalls) return false;
    // A same-ID rewrite may restate a call that is already on the wire. Live evidence shows
    // such rewrites landing inside a published fence while the prose before it stays intact:
    // the client already holds the delivered arguments and they cannot be retracted, so the
    // delivered call is kept as-is and only the not-yet-sent remainder is rebased. A changed
    // tool name is a semantic substitution, not a refinement, and still fails closed.
    for (let i = 0; i < publishedCalls; i++) {
      if (calls[i].function.name !== liveCalls[i].function.name) return false;
    }
    if (!visibleText(calls.length > 0, preCallContent, content, splitter, false).startsWith(publishedContent)) return false;
    // Preserve IDs of calls that were already delivered.
    let callIndex = 0;
    for (const item of items) {
      if (item.type === 'call') {
        if (callIndex < publishedCalls) item.call = liveCalls[callIndex];
        calls[callIndex] = item.call;
        callIndex++;
      }
    }
    liveSplitter = splitter;
    liveItems = items;
    liveContent = content;
    livePreCallContent = preCallContent;
    liveCalls = calls;
    liveSyncedLength = nextText.length;
    if (rebaseToolError) {
      setDeferredToolError(rebaseToolError, nextText.length);
    } else {
      liveToolError = null;
      liveToolErrorTailStart = 0;
      liveToolErrorDeadline = null;
    }
    return true;
  };

  const publish = async (items, { final = false, releaseSoftErrorHold = false, interrupted = false } = {}) => {
    for (const item of items) {
      liveItems.push(item);
      if (item.type === 'content') {
        liveContent += item.text;
        if (liveCalls.length === 0) livePreCallContent += item.text;
      } else {
        liveCalls.push(item.call);
      }
    }
    const text = visibleText(liveCalls.length > 0, livePreCallContent, liveContent, liveSplitter, final);
    if (!text.startsWith(publishedContent)) {
      const committed = committedOutput();
      const snapshotId = getSnapshotId();
      if (snapshotId === null || committed.publishedBytes || committed.toolCallCount || committed.streamCommitted === true) failWithEvidence('NON_MONOTONIC_NATIVE_RESPONSE', {
        phase: 'output', nonMonotonicSite: 'provider_publish', sameResponseIdentity: snapshotId !== null,
        snapshotPriorBytes: Buffer.byteLength(publishedContent), snapshotNextBytes: Buffer.byteLength(text),
        snapshotCommonPrefixBytes: commonPrefixBytes(publishedContent, text), ...committed });
      await deliver({ reset: true, sameResponseIdentity: true, response: identity });
      publishedContent = ''; publishedCalls = 0;
    }
    const callsCommittedOrFinal = publishedCalls > 0 || (liveCalls.length > 0 && (!deferCalls || final));
    const holdForSoftErrorCheck =
      holdSoftErrorPrefix &&
      publishedContent.length === 0 &&
      !callsCommittedOrFinal &&
      (releaseSoftErrorHold === false
        ? couldBeSoftErrorPrefix(text)
        : releaseSoftErrorHold === 'if_not_soft_error'
          ? Boolean(isSoftErrorText?.(text, liveCalls.length))
          : false);
    // Hold the newest tail unpublished until the turn is final so a same-id rewrite
    // of the last bytes is still recoverable instead of failing as non-monotonic.
    const publishLimit = final || interrupted || text.length <= LIVE_TAIL_HOLD_MIN_BYTES
      ? text.length
      : safeCut(text, Math.max(LIVE_TAIL_HOLD_MIN_BYTES, text.length - tailHoldBytes(text.length)));
    const publishTarget = Math.max(publishedContent.length, publishLimit);
    if (!holdForSoftErrorCheck && publishTarget > publishedContent.length) {
      const content = text.slice(publishedContent.length, publishTarget);
      await deliver({ content, response: { ...identity, thinkingLevel: getObservedThinking() } });
      publishedContent = text.slice(0, publishTarget);
    }
    if (rejectParallelCallSalvage && (!deferCalls || final) && parallelToolCalls === false && liveCalls.length > 1) {
      throw protocolError('PARALLEL_TOOL_CALLS_DISABLED', 502);
    }
    while ((!deferCalls || final) && publishedCalls < liveCalls.length) {
      if (parallelToolCalls === false && publishedCalls >= 1) throw protocolError('PARALLEL_TOOL_CALLS_DISABLED', 502);
      const call = liveCalls[publishedCalls];
      await deliver({ call, response: { ...identity, thinkingLevel: getObservedThinking() } });
      publishedCalls++;
    }
  };

  const reset = async () => {
    if (liveSyncedLength > 0) await deliver({ reset: true, sameResponseIdentity: true, response: identity });
    liveSplitter = makeSplitter();
    liveItems = [];
    liveContent = '';
    livePreCallContent = '';
    liveCalls = [];
    publishedContent = '';
    publishedCalls = 0;
    liveSyncedLength = 0;
    liveToolError = null;
    liveToolErrorTailStart = 0;
    liveToolErrorDeadline = null;
  };

  const pushRawText = async (rawText, { deferRecoverableErrors = false } = {}) => {
    if (liveSyncedLength >= rawText.length) return;
    const delta = rawText.slice(liveSyncedLength);
    liveSyncedLength = rawText.length;
    if (!deferRecoverableErrors) {
      await publish(liveSplitter.push(delta));
      return;
    }
    try {
      await publish(liveSplitter.push(delta));
    } catch (splitError) {
      // Defer recoverable tool-protocol errors briefly until stream completion so
      // upstream completion/downgrade/refusal evidence is fully verified and
      // automatic tool_protocol recovery (or same-ID revision) can run cleanly.
      if (!isSinkFailed() && TOOL_ERRORS.has(splitError?.code)) {
        setDeferredToolError(splitError, rawText.length);
      } else {
        throw splitError;
      }
    }
  };

  const flush = async ({ interrupted = false, final = true, releaseSoftErrorHold = false } = {}) => {
    await publish(liveSplitter.flush(interrupted ? { interrupted: true } : undefined), { final, releaseSoftErrorHold, interrupted });
  };

  const inspectIdleState = rawText => {
    if (!liveSplitter) return null;
    const state = liveSplitter.state;
    const lastLf = rawText.lastIndexOf('\n');
    const trailingLine = lastLf < 0 ? rawText : rawText.slice(lastLf + 1);
    if (state === 'tool_fence') {
      if (trailingLine && CLOSING_FENCE_LINE_RE.test(trailingLine)) return { action: 'probe' };
      return { action: 'streaming_tool' };
    }
    if (state === 'text' && trailingLine && PENDING_TOOL_OPEN_RE.test(trailingLine)) {
      return { action: 'streaming_tool' };
    }
    if (liveCalls.length > 0) return { action: 'none' };
    return {
      action: 'check_candidate',
      getCandidateText: () => liveContent + liveSplitter.preview(),
    };
  };

  return {
    get deferCalls() { return deferCalls; },
    get items() { return liveItems; },
    get content() { return liveContent; },
    get calls() { return liveCalls; },
    get publishedContent() { return publishedContent; },
    get publishedCalls() { return publishedCalls; },
    get syncedLength() { return liveSyncedLength; },
    get suppressed() { return Boolean(liveSplitter?.suppressed); },
    get toolError() { return liveToolError; },
    set toolError(err) { liveToolError = err; },
    get toolErrorTailStart() { return liveToolErrorTailStart; },
    get toolErrorDeadline() { return liveToolErrorDeadline; },
    committedOutput,
    visibleText,
    tryRebaseLive,
    publish,
    reset,
    pushRawText,
    flush,
    inspectIdleState,
    getPublishedCallsSlice() { return liveCalls.slice(0, publishedCalls); },
  };
}

export function createThoughtBuffer({ includeThoughts = false } = {}) {
  let thoughtHighWaterBytes = 0;
  let allowThoughtRebase = false;
  let reasoningContent = '';
  let thoughtSnapshot = '';
  let reasoningBytes = 0;
  let sentReasoningLength = 0;
  let thoughtEmissionDisabled = false;
  let thoughtWrapped12_1_1 = false;

  return {
    get preferWrappedThought() { return thoughtWrapped12_1_1; },
    get hasSentReasoning() { return sentReasoningLength > 0; },
    get reasoningContent() { return reasoningContent; },
    markWrapped(wrapped) {
      if (wrapped) thoughtWrapped12_1_1 = true;
    },
    onSnapshotReset() {
      thoughtHighWaterBytes = 0;
      allowThoughtRebase = false;
      if (sentReasoningLength === 0) {
        reasoningContent = '';
        thoughtSnapshot = '';
        reasoningBytes = 0;
        thoughtEmissionDisabled = false;
      }
    },
    armRebase() {
      allowThoughtRebase = true;
    },
    /** Updates high-water tracking and thought text buffer for a frame.
     * Returns true when post-text thought progress should advance lastGenerationProgressAt. */
    observeFrame({ frameThoughtBytes = 0, thoughtText = null, textProgressed = false, hasTextProgress = false }) {
      const hadAllowThoughtRebase = allowThoughtRebase;
      let thoughtAdvancedAfterText = false;
      if (textProgressed) {
        // Keep allowThoughtRebase armed if this text-progress frame also carried the tail
        // of pre-text thoughts; if a smaller post-text block already started here, rebase now.
        if (frameThoughtBytes > thoughtHighWaterBytes) thoughtHighWaterBytes = frameThoughtBytes;
        else if (frameThoughtBytes > 0 && frameThoughtBytes < thoughtHighWaterBytes) {
          thoughtHighWaterBytes = frameThoughtBytes;
          allowThoughtRebase = false;
        }
      } else if (frameThoughtBytes > 0) {
        if (frameThoughtBytes > thoughtHighWaterBytes) {
          thoughtHighWaterBytes = frameThoughtBytes;
          allowThoughtRebase = false;
          if (hasTextProgress) thoughtAdvancedAfterText = true;
        } else if (frameThoughtBytes < thoughtHighWaterBytes && allowThoughtRebase) {
          // Post-text new thought block restarted at a smaller byte count: rebase once
          // without advancing the clock; a subsequent strictly larger frame must prove progress.
          thoughtHighWaterBytes = frameThoughtBytes;
          allowThoughtRebase = false;
        }
      }
      if (includeThoughts && !thoughtEmissionDisabled && typeof thoughtText === 'string' && thoughtText.length > 0 && thoughtText !== thoughtSnapshot) {
        if (sentReasoningLength === 0 && !hasTextProgress) {
          // Nothing has been emitted yet and no visible text has progressed:
          // replace the uncommitted thought buffer cleanly so pre-verification rewrites
          // or retractions never leak discarded draft thoughts or silence verified ones.
          const nextBytes = Buffer.byteLength(thoughtText, 'utf8');
          if (nextBytes <= MAX_THOUGHT_STREAM_BYTES) {
            reasoningContent = thoughtText;
            reasoningBytes = nextBytes;
            thoughtSnapshot = thoughtText;
          } else {
            reasoningContent = '';
            thoughtSnapshot = '';
            reasoningBytes = 0;
            thoughtEmissionDisabled = true;
          }
        } else {
          let thoughtDelta = '';
          if (thoughtText.startsWith(thoughtSnapshot)) {
            thoughtDelta = thoughtText.slice(thoughtSnapshot.length);
          } else if (thoughtSnapshot.startsWith(thoughtText)) {
            // Shorter echo of already-seen thought snapshot: ignore without retracting.
            thoughtDelta = '';
          } else if (hadAllowThoughtRebase && hasTextProgress) {
            thoughtDelta = (reasoningContent ? '\n\n' : '') + thoughtText;
          } else {
            thoughtEmissionDisabled = true;
          }
          if (thoughtDelta) {
            const deltaBytes = Buffer.byteLength(thoughtDelta, 'utf8');
            if (reasoningBytes + deltaBytes <= MAX_THOUGHT_STREAM_BYTES) {
              reasoningContent += thoughtDelta;
              reasoningBytes += deltaBytes;
              thoughtSnapshot = thoughtText;
            } else {
              thoughtEmissionDisabled = true;
            }
          }
        }
      }
      return thoughtAdvancedAfterText;
    },
    consumePendingDelta() {
      if (reasoningContent.length <= sentReasoningLength) return null;
      const delta = reasoningContent.slice(sentReasoningLength);
      sentReasoningLength = reasoningContent.length;
      return delta;
    },
  };
}
