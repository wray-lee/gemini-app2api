/** Pure idle deadline selection, grace-window resolution, and snapshot
 * classification for NativeDirectProvider turns.
 */
import { validateToolCompletion } from '../tool-protocol.mjs';
import { TOOL_ERRORS } from './automatic-recovery.mjs';
import { validateStructuredOutputText } from './structured-output.mjs';
import { softErrorReason } from './soft-error.mjs';

export const ASYNC_DEEP_THINK_PLACEHOLDER_RE = /^\s*I'm on it\.\s*Responses with Deep Think can take some time, so check back in a bit\.\s*https?:\/\/googleusercontent\.com\/agentic_processing_chip\/\d+\s*$/i;

/** Pure idle deadline selector for NativeDirectProvider.runTurn().
 * Preserves strict priority: an enabled lower-priority timer never runs while
 * a higher-priority condition matches with its own deadline disabled (null). */
export const DEFAULT_POST_COMPLETE_GRACE_MS = 2_000;
export const DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS = 15_000;
export const DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS = DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS;
export const DEFAULT_PRE_PROGRESS_TIMEOUT_MS = 60_000;
export const MIN_PRE_PROGRESS_BUDGET_MS = 20_000;

export function resolvePreProgressTimeoutMs(attemptTimeoutMs, { attempt = 0, allowRetry = false } = {}) {
  if (!allowRetry || attempt !== 0 || !Number.isFinite(attemptTimeoutMs) || attemptTimeoutMs < MIN_PRE_PROGRESS_BUDGET_MS) return null;
  return Math.min(DEFAULT_PRE_PROGRESS_TIMEOUT_MS, Math.floor(attemptTimeoutMs / 2));
}

export function createPreProgressWatchdog(timeoutMs, onTimeout) {
  const limitMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : null;
  let hasProgress = false;
  let timer = null;
  const clear = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  return {
    get hasProgress() { return hasProgress; },
    arm() {
      clear();
      if (hasProgress || limitMs === null) return;
      timer = setTimeout(() => { timer = null; if (!hasProgress) onTimeout(); }, limitMs);
      timer.unref?.();
    },
    markProgress() { if (!hasProgress) { hasProgress = true; clear(); } },
    clear,
  };
}

/** Continuation-captured turns (text or multimodal) can take several seconds after
 * modelComplete for Google Robin to persist the turn and emit HTTP/2 END_STREAM.
 * Widen the default 2s grace window to 15s only when continuation capture is armed
 * and no explicit constructor/context override was supplied, so turns seed cleanly
 * without stalling non-capture turns or explicit/short-timer configurations.
 */
export function resolvePostCompleteGraceMs({
  configuredGraceMs = DEFAULT_POST_COMPLETE_GRACE_MS,
  hasExplicitConfig = false,
  hasContextOverride = false,
  hasImages: _hasImages = false,
  captureContinuation = false,
} = {}) {
  if (
    configuredGraceMs !== null &&
    captureContinuation &&
    !hasContextOverride &&
    !hasExplicitConfig &&
    configuredGraceMs === DEFAULT_POST_COMPLETE_GRACE_MS
  ) {
    return DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS;
  }
  return configuredGraceMs;
}

export const validateIdleMs = (value, name) => {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 1 || value > 600_000) throw new TypeError(`invalid ${name}`);
  return value;
};

export function resolveTurnIdleConfig(context, defaults) {
  const postCompleteGraceMs = context.postCompleteGraceMs === undefined
    ? defaults.postCompleteGraceMs
    : validateIdleMs(context.postCompleteGraceMs, 'postCompleteGraceMs');
  const postToolIdleMs = context.postToolIdleMs === undefined
    ? defaults.postToolIdleMs
    : validateIdleMs(context.postToolIdleMs, 'postToolIdleMs');
  const postOutputIdleMs = context.postOutputIdleMs === undefined
    ? defaults.postOutputIdleMs
    : validateIdleMs(context.postOutputIdleMs, 'postOutputIdleMs');
  const configuredPostOutputToolIdleMs = context.postOutputToolIdleMs !== undefined
    ? validateIdleMs(context.postOutputToolIdleMs, 'postOutputToolIdleMs')
    : defaults.postOutputToolIdleMs;
  const postOutputToolIdleMs = configuredPostOutputToolIdleMs !== undefined
    ? configuredPostOutputToolIdleMs
    : (postOutputIdleMs === null ? null : Math.max(postOutputIdleMs, 45_000));
  const maxPostOutputThoughtHoldMs = context.maxPostOutputThoughtHoldMs !== undefined
    ? validateIdleMs(context.maxPostOutputThoughtHoldMs, 'maxPostOutputThoughtHoldMs')
    : defaults.maxPostOutputThoughtHoldMs !== undefined
      ? defaults.maxPostOutputThoughtHoldMs
      : (postOutputToolIdleMs === null ? null : Math.min(600_000, postOutputToolIdleMs * 3));
  return {
    postCompleteGraceMs,
    postToolIdleMs,
    postOutputIdleMs,
    postOutputToolIdleMs,
    maxPostOutputThoughtHoldMs,
  };
}

export function selectIdleDeadline(facts, now = Date.now()) {
  if (!facts?.verified) return { kind: null, ms: null };
  const elapsed = anchor => (anchor !== null && anchor !== undefined ? Math.max(0, now - anchor) : 0);
  let completeRemaining = (facts.modelComplete && facts.postCompleteGraceMs !== null)
    ? Math.max(0, facts.postCompleteGraceMs - elapsed(facts.modelCompleteAt))
    : null;
  if (completeRemaining !== null && facts.postCompleteAutoWidened && Number.isFinite(facts.turnDeadlineAt)) {
    const baseGraceMs = facts.postCompleteBaseGraceMs ?? DEFAULT_POST_COMPLETE_GRACE_MS;
    const baseRemaining = Math.max(0, baseGraceMs - elapsed(facts.modelCompleteAt));
    const budgetRemaining = Math.max(0, facts.turnDeadlineAt - now - 250);
    completeRemaining = Math.min(completeRemaining, Math.max(baseRemaining, budgetRemaining));
  }
  if (facts.hasLiveToolError || facts.hasClosedToolError) {
    const errorCapMs = facts.postToolErrorCompleteCapMs ?? facts.postCompleteGraceMs;
    const errorCompleteRemaining = (facts.modelComplete && errorCapMs !== null)
      ? Math.max(0, errorCapMs - elapsed(facts.modelCompleteAt))
      : null;
    const toolErrorRemaining = facts.hasLiveToolError
      ? (facts.postToolIdleMs === null ? null : Math.max(0, (facts.liveToolErrorDeadline ?? now) - now))
      : (facts.postToolIdleMs === null ? null : Math.max(0, facts.postToolIdleMs - elapsed(facts.lastTextProgressAt)));
    if (toolErrorRemaining !== null && (errorCompleteRemaining === null || toolErrorRemaining <= errorCompleteRemaining)) {
      return { kind: 'post_tool_error', ms: toolErrorRemaining };
    }
    if (errorCompleteRemaining !== null) {
      return { kind: 'post_tool_error', ms: errorCompleteRemaining };
    }
    return { kind: null, ms: null };
  }
  if (facts.modelComplete && facts.hasText) {
    const capMs = (facts.streamingTool || facts.requiredToolUnsatisfied)
      ? (facts.postToolErrorCompleteCapMs ?? facts.postCompleteGraceMs)
      : null;
    const effectiveCompleteRemaining = (capMs !== null && completeRemaining !== null)
      ? Math.min(completeRemaining, Math.max(0, capMs - elapsed(facts.modelCompleteAt)))
      : completeRemaining;
    return { kind: 'post_complete', ms: effectiveCompleteRemaining };
  }
  if (facts.hasLiveCalls && !facts.streamingTool) {
    return {
      kind: 'post_tool',
      ms: facts.postToolIdleMs === null ? null : Math.max(0, facts.postToolIdleMs - elapsed(facts.lastTextProgressAt)),
    };
  }
  if (facts.cleanOutput) {
    if (facts.awaitingOptionalTool) {
      const toolBudgetMs = facts.postOutputToolIdleMs === undefined ? facts.postOutputIdleMs : facts.postOutputToolIdleMs;
      if (toolBudgetMs === null) return { kind: 'post_output', ms: null };
      const progressAnchor = facts.lastGenerationProgressAt ?? facts.lastTextProgressAt;
      const idleRemaining = Math.max(0, toolBudgetMs - elapsed(progressAnchor));
      const maxHoldMs = facts.maxPostOutputThoughtHoldMs;
      const capRemaining = (maxHoldMs !== null && maxHoldMs !== undefined && facts.lastTextProgressAt !== null && facts.lastTextProgressAt !== undefined)
        ? Math.max(0, maxHoldMs - elapsed(facts.lastTextProgressAt))
        : null;
      return {
        kind: 'post_output',
        ms: capRemaining === null ? idleRemaining : Math.min(idleRemaining, capRemaining),
      };
    }
    return {
      kind: 'post_output',
      ms: facts.postOutputIdleMs === null ? null : Math.max(0, facts.postOutputIdleMs - elapsed(facts.lastTextProgressAt)),
    };
  }
  return { kind: null, ms: null };
}

export function createIdleSnapshotClassifier({
  body,
  policy,
  outputShape,
  makeSplitter,
  getRawText,
  getRevisionCount,
  getModelComplete,
  getLiveIdleState,
  getLiveCallCount,
}) {
  let cachedFallbackText = null;
  let cachedFallbackRevision = -1;
  let cachedFallbackComplete = null;
  let cachedFallbackResult = { kind: 'none' };

  const probeFullRawText = () => {
    const rawText = getRawText();
    const revisionCount = getRevisionCount();
    const modelComplete = getModelComplete();
    if (cachedFallbackText === rawText && cachedFallbackRevision === revisionCount && cachedFallbackComplete === modelComplete) {
      return cachedFallbackResult;
    }
    cachedFallbackText = rawText;
    cachedFallbackRevision = revisionCount;
    cachedFallbackComplete = modelComplete;
    if (!rawText.trim() || ASYNC_DEEP_THINK_PLACEHOLDER_RE.test(rawText)) {
      return (cachedFallbackResult = { kind: 'none' });
    }
    let probeItems;
    let probeSuppressed = false;
    try {
      const probe = makeSplitter();
      probeItems = [...probe.push(rawText), ...probe.flush({ interrupted: !modelComplete })];
      probeSuppressed = probe.suppressed;
    } catch (probeError) {
      if (probeError?.code === 'TRUNCATED_TOOL_CALL') return (cachedFallbackResult = { kind: 'streaming_tool' });
      if (TOOL_ERRORS.has(probeError?.code)) return (cachedFallbackResult = { kind: 'closed_tool_error', error: probeError });
      return (cachedFallbackResult = { kind: 'none' });
    }
    if (getLiveCallCount() > 0) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
    try {
      const probeCalls = probeItems.filter(it => it.type === 'call').map(it => it.call);
      let probeContent = probeItems.filter(it => it.type === 'content').map(it => it.text).join('');
      if (!outputShape.nativeStructuredOutputPresent && softErrorReason(probeContent, body, probeCalls.length)) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
      if (body.parallel_tool_calls === false && probeCalls.length > 1) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
      validateToolCompletion(probeCalls, policy);
      if (!probeCalls.length && !probeContent.trim()) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
      if (body.response_format && !probeCalls.length) probeContent = validateStructuredOutputText(probeContent, body.response_format);
      return (cachedFallbackResult = { kind: 'clean_output', hasCalls: probeCalls.length > 0, suppressed: probeSuppressed, content: probeContent, calls: probeCalls, items: probeItems });
    } catch {
      return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
    }
  };

  // O(1) incremental idle classification for streaming turns via liveSplitter.state;
  // only falls back to full probe when a pending closing fence lacks trailing LF or !incremental.
  const classifyIdleSnapshot = () => {
    const rawText = getRawText();
    if (!rawText.trim() || ASYNC_DEEP_THINK_PLACEHOLDER_RE.test(rawText)) return { kind: 'none' };
    const liveState = getLiveIdleState(rawText);
    if (!liveState || liveState.action === 'probe') return probeFullRawText();
    if (liveState.action === 'streaming_tool') return { kind: 'streaming_tool' };
    if (liveState.action === 'none') return { kind: 'none' };
    if (policy.choice === 'required' || policy.forced) return { kind: 'none' };
    const candidateText = liveState.getCandidateText();
    if (!candidateText.trim()) return { kind: 'none' };
    if (!outputShape.nativeStructuredOutputPresent && softErrorReason(candidateText, body, 0)) return { kind: 'none' };
    return { kind: 'clean_output', hasCalls: false };
  };

  return { probeFullRawText, classifyIdleSnapshot };
}
