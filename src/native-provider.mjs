/** Product direct provider: bounded native turn (optional single stale-blob
 * refresh on non-continuation turns; zero retries on continuation turns),
 * owner/session-bound continuation delta support with Full Replay fallback,
 * and no tool execution or unverified output.
 * This does not change the legacy provider, shared codecs or research transport.
 */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { MAX_NATIVE_TOOL_STATUS_REPORTS, NATIVE_PERSISTENT_CLIENT_VERSION, attachmentKindForMime } from '../native-wire/robin-current.mjs';
import { ProtocolError, protocolError, compileToolPolicy, isCompiledToolPolicy, createToolCallSplitter, extractLiteralSelfLinks, validateToolCompletion } from './tool-protocol.mjs';
import { resolvePromptToolLimits } from './prompt-tool-schema.mjs';
import { MODEL_ALIASES, MODEL_ATTRIBUTION, MODEL_MODES, MODEL_SPECS, NATIVE_MODELS, ATTRIBUTION_TESTS, PROMPT_MAX_BYTES, CANONICAL_BUILT, requiresAttribution, canonicalModel, normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt, writeChatResponse, writeResponsesResponse, temporaryChatForMode } from './openai-contract.mjs';
import { RESPONSE_TOOL_IDENTITIES } from './responses-tool-namespaces.mjs';
import { safeNativeEvidence } from './gateway/native-evidence.mjs';
import { mergeQuotaObservation } from './gateway/quota.mjs';
import { uploadNativeImages, createImageBlobCache, resolveNativeImageAttachments } from './gateway/image-upload.mjs';
import { downloadRemoteImages } from './gateway/image-download.mjs';
import { quotaDowngradeCode } from './gateway/quota-failover.mjs';
import { TOOL_ERRORS, toolRecoveryInstruction } from './gateway/automatic-recovery.mjs';
import { validateStructuredOutputText } from './gateway/structured-output.mjs';
import { softErrorReason } from './gateway/soft-error.mjs';
import { observeNative } from './gateway/native-diagnostic.mjs';
import { NATIVE_RESPONSE_LIMITS as RESPONSE_LIMITS } from './gateway/native-response-limits.mjs';
import { decodeContinuationHandle, frameInfo, safeFailure } from './gateway/native-frame.mjs';
import {
  ASYNC_DEEP_THINK_PLACEHOLDER_RE,
  DEFAULT_POST_COMPLETE_GRACE_MS,
  DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS,
  resolvePostCompleteGraceMs,
  validateIdleMs,
  resolveTurnIdleConfig,
  selectIdleDeadline,
  createIdleSnapshotClassifier,
  createPreProgressWatchdog,
} from './gateway/native-idle.mjs';
import {
  commonPrefixBytes,
  failWithEvidence,
  createLiveStreamBuffer,
  createThoughtBuffer,
} from './gateway/native-stream-buffer.mjs';
export { MODEL_ALIASES, MODEL_SPECS, NATIVE_MODELS, canonicalModel, normalizeChatRequest, normalizeResponsesRequest, writeChatResponse, writeResponsesResponse };
export { DEFAULT_POST_COMPLETE_GRACE_MS, DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS, DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS, resolvePostCompleteGraceMs, selectIdleDeadline };

const fail = (code, status = 502) => { throw protocolError(code, status); };
const IDLE_TIMEOUT_SENTINEL = Symbol('IDLE_TIMEOUT_SENTINEL');
export const EXECUTE_NATIVE_TURN = Symbol('executeNativeTurn');
// Only the internal Search/YouTube transport wrapper owns report classification.
export const INSPECTED_TOOL_REPORTS = Symbol('inspectedToolReports');

export class NativeDirectProvider {
  #hasExplicitPostCompleteGraceMs = false;

  constructor(authManager, options = {}) {
    const { openTurn, uploadImages = uploadNativeImages, downloadImages = downloadRemoteImages, deleteConversation = undefined, nativeToolRunner = undefined, blobCache = createImageBlobCache(), timeoutMs = 600_000, postCompleteGraceMs = DEFAULT_POST_COMPLETE_GRACE_MS, postToolIdleMs = 6_000, postOutputIdleMs = 15_000, postOutputToolIdleMs = undefined, maxPostOutputThoughtHoldMs = undefined, modelAlias = 'gemini-neon', continuation = false, allowTextSnapshotReplacement = false, allowAutoModel = false, persistentChat = false, onConversationObserved = undefined, clientInstanceId = null } = options;
    if (!authManager || typeof authManager.getValidAccessToken !== 'function') throw new TypeError('authManager.getValidAccessToken required');
    if (typeof openTurn !== 'function') throw new TypeError('openTurn required');
    if (typeof uploadImages !== 'function') throw new TypeError('uploadImages required');
    if (typeof downloadImages !== 'function') throw new TypeError('downloadImages required');
    if (deleteConversation !== undefined && typeof deleteConversation !== 'function') throw new TypeError('deleteConversation must be a function');
    if (nativeToolRunner !== undefined && typeof nativeToolRunner !== 'function') throw new TypeError('nativeToolRunner must be a function');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new TypeError('invalid timeout');
    const resolvedPostCompleteGraceMs = validateIdleMs(postCompleteGraceMs, 'postCompleteGraceMs');
    const resolvedPostToolIdleMs = validateIdleMs(postToolIdleMs, 'postToolIdleMs');
    const resolvedPostOutputIdleMs = validateIdleMs(postOutputIdleMs, 'postOutputIdleMs');
    const resolvedPostOutputToolIdleMs = postOutputToolIdleMs === undefined
      ? undefined
      : validateIdleMs(postOutputToolIdleMs, 'postOutputToolIdleMs');
    const resolvedMaxPostOutputThoughtHoldMs = maxPostOutputThoughtHoldMs === undefined
      ? undefined
      : validateIdleMs(maxPostOutputThoughtHoldMs, 'maxPostOutputThoughtHoldMs');
    if (continuation !== false) throw protocolError('UNSUPPORTED_CONTINUATION', 400);
    if (typeof allowAutoModel !== 'boolean') throw new TypeError('invalid auto model policy');
    if (typeof persistentChat !== 'boolean') throw new TypeError('invalid persistent chat policy');
    if (onConversationObserved !== undefined && typeof onConversationObserved !== 'function') throw new TypeError('invalid conversation observer');
    const resolvedAlias = canonicalModel(modelAlias);
    const allowedModels = allowAutoModel ? [...NATIVE_MODELS, 'gemini-auto'] : NATIVE_MODELS;
    if (!allowedModels.includes(resolvedAlias)) throw protocolError('UNSUPPORTED_MODEL', 400);
    this.authManager = authManager; this.openTurn = openTurn; this.uploadImages = uploadImages; this.timeoutMs = timeoutMs;
    this.postCompleteGraceMs = resolvedPostCompleteGraceMs;
    this.#hasExplicitPostCompleteGraceMs = options.postCompleteGraceMs !== undefined;
    this.postToolIdleMs = resolvedPostToolIdleMs;
    this.postOutputIdleMs = resolvedPostOutputIdleMs;
    this.postOutputToolIdleMs = resolvedPostOutputToolIdleMs;
    this.maxPostOutputThoughtHoldMs = resolvedMaxPostOutputThoughtHoldMs;
    this.downloadImages = downloadImages;
    this.deleteConversation = deleteConversation ?? null;
    this.nativeToolRunner = nativeToolRunner ?? null;
    this.blobCache = blobCache ?? null;
    if (typeof allowTextSnapshotReplacement !== 'boolean') throw new TypeError('invalid snapshot policy');
    this.allowTextSnapshotReplacement = allowTextSnapshotReplacement;
    this.allowAutoModel = allowAutoModel;
    this.persistentChat = persistentChat;
    this.onConversationObserved = onConversationObserved ?? null;
    this.modelAlias = resolvedAlias; this.continuationEnabled = false;
    this.clientInstanceId = typeof clientInstanceId === 'string' && clientInstanceId.trim() ? clientInstanceId.trim() : null;
  }

  async #resolveImageAttachments(accountId, token, images, { signal, timeoutMs, bypassCache = false } = {}) {
    return await resolveNativeImageAttachments(token, images, {
      accountId,
      blobCache: this.blobCache,
      bypassCache,
      uploadImages: this.uploadImages,
      signal,
      timeoutMs,
      maxUploadTimeoutMs: 180_000,
    });
  }

  buildTurn(body, { nativeSearchMaxPromptBytes } = {}) {
    return buildCanonicalPrompt(
      normalizeChatRequest(body, {
        allowAutoModel: this.allowAutoModel,
        ...(nativeSearchMaxPromptBytes !== undefined ? { nativeSearchMaxPromptBytes } : {}),
      }),
      undefined,
      undefined,
      undefined,
      undefined,
      nativeSearchMaxPromptBytes,
    );
  }

  async runNativeSearch(accountId, body, onDelta, context) {
    return this.runNativeTool(accountId, body, onDelta, context);
  }

  async runNativeTool(accountId, body, onDelta, context) {
    if (!this.nativeToolRunner) throw protocolError('NATIVE_TOOL_UNSUPPORTED', 501);
    return this.nativeToolRunner({ provider: this, accountId, body, onDelta, context });
  }

  /** Product callers opt into incremental output; terminal validation still determines completion. */
  async runTurn(accountId, canonicalChatBody, onDelta = () => {}, context = {}) {
    const timeoutMs = context.timeoutMs ?? this.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('INVALID_TIMEOUT', 400);
    const resolvedContextToolLimits = context.toolLimits === undefined ? undefined : resolvePromptToolLimits(context.toolLimits);
    const effectiveToolLimits = resolvedContextToolLimits ?? canonicalChatBody?.[CANONICAL_BUILT]?.toolLimits;
    const preToolLimitsMatch =
      resolvedContextToolLimits === undefined ||
      (canonicalChatBody?.[CANONICAL_BUILT]?.toolLimits?.tools === resolvedContextToolLimits.tools &&
        canonicalChatBody?.[CANONICAL_BUILT]?.toolLimits?.declarationBytes === resolvedContextToolLimits.declarationBytes);
    const body =
      context.preNormalized === true &&
      canonicalChatBody?.[CANONICAL_BUILT]?.allowAutoModel === this.allowAutoModel &&
      preToolLimitsMatch &&
      (!canonicalChatBody.native_search ||
        context.nativeSearchMaxPromptBytes === undefined ||
        canonicalChatBody?.[CANONICAL_BUILT]?.nativeSearchMaxPromptBytes === context.nativeSearchMaxPromptBytes)
        ? canonicalChatBody
        : normalizeChatRequest(canonicalChatBody, {
            allowAutoModel: this.allowAutoModel,
            ...(context.nativeSearchMaxPromptBytes !== undefined ? { nativeSearchMaxPromptBytes: context.nativeSearchMaxPromptBytes } : {}),
            ...(effectiveToolLimits !== undefined ? { toolLimits: effectiveToolLimits } : {}),
            ...(context.defaultThinkingLevel !== undefined ? { defaultThinkingLevel: context.defaultThinkingLevel } : {}),
            ...(context.imageCache ? { _imageCache: context.imageCache } : {}),
          });
    if (body.native_search) return this.runNativeSearch(accountId, body, onDelta, { ...context, timeoutMs });
    if (body.native_youtube) return this.runNativeTool(accountId, body, onDelta, { ...context, timeoutMs });
    return this[EXECUTE_NATIVE_TURN](accountId, body, onDelta, { ...context, timeoutMs });
  }

  /** Internal turn executor shared by ordinary turns and injected native tool runners without re-dispatching. */
  async [EXECUTE_NATIVE_TURN](accountId, body, onDelta = () => {}, context = {}) {
    const timeoutMs = context.timeoutMs ?? this.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('INVALID_TIMEOUT', 400);
    const {
      postCompleteGraceMs,
      postToolIdleMs,
      postOutputIdleMs,
      postOutputToolIdleMs,
      maxPostOutputThoughtHoldMs,
    } = resolveTurnIdleConfig(context, this);
    const openTurn = typeof context.openTurn === 'function' ? context.openTurn : this.openTurn;
    const allowTextSnapshotReplacement = typeof context.allowTextSnapshotReplacement === 'boolean'
      ? context.allowTextSnapshotReplacement
      : this.allowTextSnapshotReplacement;
    const recoveryInstruction = toolRecoveryInstruction(context.recoveryCode, context.recoveryReason);
    const appendRecovery = promptMessages => {
      if (!recoveryInstruction || !promptMessages?.length) return promptMessages;
      const next = promptMessages.map(msg => ({ ...msg }));
      const last = next[next.length - 1];
      const suffix = `\n\n${recoveryInstruction}`;
      if (typeof last?.content === 'string' && Buffer.byteLength(last.content + suffix) <= PROMPT_MAX_BYTES) {
        last.content += suffix;
      }
      return next;
    };
    if (allowTextSnapshotReplacement && body.tools.length) fail('NATIVE_TEXT_SNAPSHOT_TOOLS_FORBIDDEN', 400);
    const built = body[CANONICAL_BUILT];
    const effectiveSearchMaxBytes = context.nativeSearchMaxPromptBytes ?? built?.nativeSearchMaxPromptBytes;
    const effectiveToolLimits = context.toolLimits ?? built?.toolLimits;
    const policy = isCompiledToolPolicy(built?.policy) ? built.policy : compileToolPolicy(body.tools, body.tool_choice, effectiveToolLimits);
    let { messages, images } = built ?? buildCanonicalPrompt(body, undefined, undefined, policy, undefined, effectiveSearchMaxBytes, effectiveToolLimits);
    const continuationRequest = context.continuation && Buffer.isBuffer(context.continuation.bytes) && typeof context.continuation.expectedConvId === 'string' && context.continuation.expectedConvId.length > 0
      ? context.continuation
      : null;
    // Never seed/capture continuation when a retry appended toolRecoveryInstruction,
    // because the upstream prompt diverges from the client's canonical history.
    const captureContinuation = Boolean((context.captureContinuation === true && !recoveryInstruction) || continuationRequest);
    // Native tools and account tests retain their existing conversation lifecycle.
    const persistentTurn = this.persistentChat === true && context.accountTest !== true && !body.native_search && !body.native_youtube;
    const observedConversations = new Set();
    const observeConversation = (conversationId) => {
      if (!persistentTurn || !conversationId || typeof conversationId !== 'string') return;
      if (observedConversations.has(conversationId)) return;
      observedConversations.add(conversationId);
      this.onConversationObserved?.(accountId, conversationId);
    };
    const hasDeltaWire =
      continuationRequest &&
      !recoveryInstruction &&
      context.deltaWire &&
      typeof context.deltaWire === 'object' &&
      Array.isArray(context.deltaWire.messages) &&
      context.deltaWire.messages.length === 1;
    // Compute from full canonical conversation attachments before delta-wire narrowing so
    // Turn 2+ follow-ups on a cached .xlsx conversation keep read-only data_analysis_tool allowed.
    const allowDataAnalysis = !body.native_search && !body.native_youtube &&
      images.some(img => (img?.kind ?? attachmentKindForMime(img?.mimeType)) === 'document');
    if (hasDeltaWire) {
      const deltaImages = Array.isArray(context.deltaWire.images) ? context.deltaWire.images : [];
      if (deltaImages.some(image => image?.url)) fail('UNSUPPORTED_CONTINUATION_MEDIA', 400);
      messages = context.deltaWire.messages;
      images = deltaImages;
    } else if (
      continuationRequest &&
      Array.isArray(context.wireMessages) &&
      context.wireMessages.length === 1 &&
      !recoveryInstruction
    ) {
      messages = context.wireMessages;
      images = [];
    } else {
      messages = appendRecovery(messages);
    }
    const effectivePostCompleteGraceMs = resolvePostCompleteGraceMs({
      configuredGraceMs: postCompleteGraceMs,
      hasExplicitConfig: this.#hasExplicitPostCompleteGraceMs,
      hasContextOverride: context.postCompleteGraceMs !== undefined,
      hasImages: images.length > 0,
      captureContinuation,
    });
    const postCompleteAutoWidened = effectivePostCompleteGraceMs !== postCompleteGraceMs;
    const postToolErrorCompleteCapMs = postCompleteAutoWidened
      ? postCompleteGraceMs
      : effectivePostCompleteGraceMs;
    const autoSearch = Boolean(body.native_search) && body.model === 'gemini-auto';
    const isAutoModel = body.model === 'gemini-auto';
    const modeCategory = isAutoModel ? null : MODEL_MODES[body.model];
    const isNonTemporaryTurn = !temporaryChatForMode(modeCategory);
    const modeMatches = mode => isAutoModel
      ? (mode === null || (Number.isSafeInteger(mode) && mode >= 0 && mode <= 64))
      : mode === modeCategory;
    if (context.signal?.aborted) fail('NATIVE_TURN_ABORTED', 499);
    const controller = new AbortController();
    const note = (name, values) => observeNative(context.nativeDiagnostic, 'event', name, values);
    let turn, iterator, timer, rejectDeadline;
    const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
    const stop = error => {
      note('provider_stop', { code: error?.code });
      rejectDeadline(error);
      controller.abort();
      try { turn?.cancel(); } catch {}
    };
    const abort = () => stop(context.signal?.reason?.code === 'REQUEST_DEADLINE'
      ? Object.assign(protocolError('NATIVE_TURN_TIMEOUT', 504), { requestDeadlineExceeded: true }) : protocolError('NATIVE_TURN_ABORTED', 499));
    context.signal?.addEventListener('abort', abort, { once: true });
    const turnDeadlineAt = Date.now() + timeoutMs;
    timer = setTimeout(() => stop(Object.assign(protocolError('NATIVE_TURN_TIMEOUT', 504), { turnDeadlineExceeded: true })), timeoutMs);
    const preProgress = createPreProgressWatchdog(Number.isInteger(context.preProgressTimeoutMs) && context.preProgressTimeoutMs > 0 && context.preProgressTimeoutMs < timeoutMs ? context.preProgressTimeoutMs : null,
      () => stop(Object.assign(protocolError('NATIVE_TURN_TIMEOUT', 504), { preProgressTimeout: true })));
    const bounded = promise => Promise.race([promise, deadline]);
    // Attribution requirements are declared once in openai-contract.
    const requiredAttribution = requiresAttribution(body.model) ? ATTRIBUTION_TESTS[MODEL_ATTRIBUTION[body.model]] : null;
    let rawText = '', frames = 0, received = 0, observedMode = null, observedThinking = null;
    let modelComplete = false, modelCompleteAt = null, lastTextProgressAt = null, lastGenerationProgressAt = null, ended = false, grpc = null, httpStatus = null, downgrade = false, phase = 'auth';
    const includeThoughts = context.includeThoughts === true && !body.native_search && !body.native_youtube;
    const thoughtBuffer = createThoughtBuffer({ includeThoughts });
    let observedFallback = null, downgradeReason = null, observedAttribution = null;
    const attributionMatches = value => requiredAttribution === null || requiredAttribution(value);
    const attributionVerified = () => attributionMatches(observedAttribution);
    let downgradeTrigger = null;
    // Evidence only: first proven trigger wins; gates unchanged.
    const markDowngradeTrigger = trigger => { if (downgradeTrigger === null) downgradeTrigger = trigger; };
    let snapshotId = null, revisionCount = 0, quotaObservation = null, quotaFrames = 0;
    let toolStatusCount = 0, implicitGoogleReports = 0;
    let capturedContinuation = null, observed1003ConvId = null, observed1014ConvId = null, observedConversationId = null, convIdConflict = false, continuationHandleRejection = null;
    let continuationVerified = !continuationRequest;
    const recordObservedConversationId = (incomingId) => {
      if (!isNonTemporaryTurn || !incomingId || convIdConflict) return;
      if (observedConversationId && observedConversationId !== incomingId) {
        convIdConflict = true;
        observedConversationId = null;
        return;
      }
      observedConversationId = incomingId;
    };
    let emptyResponseReason = null, outputObserved = false, responseLimitReason = null, outputFailureReason = null;
    let firstVerifiedTextMarked = false;
    const outputShape = { nativeShareableTextBytes: 0, nativeThoughtsPresent: false, nativeThoughtBytes: 0, nativeStructuredOutputPresent: false, nativeRefusalPresent: false };
    const incremental = context.incrementalOutput === true && !body.response_format;
    const identity = { id: 'chatcmpl-' + crypto.randomBytes(16).toString('hex'), created: Math.floor(Date.now() / 1000), model: body.model,
      [RESPONSE_TOOL_IDENTITIES]: body[RESPONSE_TOOL_IDENTITIES],
      requestedThinkingLevel: body.thinking_level, ignoredTokenParameters: ['max_tokens', 'max_completion_tokens'].filter(key => body[key] !== undefined),
      ...((body.reasoning_effort ?? body.reasoning?.effort) === undefined ? {} : { requestedReasoningEffort: body.reasoning_effort ?? body.reasoning?.effort }) };
    const preserveSelfLinks = policy.enabled ? extractLiteralSelfLinks(body) : null;
    const makeSplitter = () => createToolCallSplitter({ policy, stripGroundingSpans: !body.response_format, preserveSelfLinks });
    let validatedIdleOutput = null, readExit = 'none', sinkFailed = false;
    const deliver = async event => {
      try { await onDelta(event); }
      catch (error) { sinkFailed = true; throw error; }
    };
    const deliverNonIncremental = async (items, content, calls, { includeMeta = false } = {}) => {
      const extra = includeMeta ? { response: { ...identity, thinkingLevel: observedThinking } } : {};
      if (body.response_format && !calls.length) {
        if (content) await deliver({ content, ...extra });
      } else {
        for (const item of items) {
          await deliver(item.type === 'call' ? { call: item.call, ...extra } : { content: item.text, ...extra });
        }
      }
    };
    const liveStream = createLiveStreamBuffer({
      incremental,
      deferToolCalls: context.deferToolCalls === true,
      rejectParallelCallSalvage: context.rejectParallelCallSalvage === true,
      holdSoftErrorPrefix: incremental && context.holdSoftErrorPrefix === true,
      isSoftErrorText: (text, callCount) => !outputShape.nativeStructuredOutputPresent && Boolean(softErrorReason(text, body, callCount)),
      parallelToolCalls: body.parallel_tool_calls,
      postToolIdleMs,
      outputMode: context.outputMode,
      getOutputCommitState: typeof context.getOutputCommitState === 'function'
        ? () => context.getOutputCommitState()
        : null,
      makeSplitter,
      identity,
      deliver,
      isSinkFailed: () => sinkFailed,
      getSnapshotId: () => snapshotId,
      getObservedThinking: () => observedThinking,
      hasSentReasoning: () => thoughtBuffer.hasSentReasoning,
    });
    try {
      if (persistentTurn && continuationRequest) observeConversation(continuationRequest.expectedConvId);
      if (images.some(image => image.url)) {
        phase = 'upload';
        const downloadStart = performance.now();
        try {
          images = await bounded(this.downloadImages(images, { signal: controller.signal, timeoutMs: Math.min(timeoutMs, 30000) }));
        } finally {
          observeNative(context.timing, 'imageDownload', performance.now() - downloadStart);
        }
        ({ messages, images } = buildCanonicalPrompt(body, images, undefined, policy, undefined, effectiveSearchMaxBytes));
        messages = appendRecovery(messages);
      }
      phase = 'auth';
      let token;
      try { token = await bounded(this.authManager.getValidAccessToken(accountId, { accountTest: context.accountTest === true })); }
      catch (error) { if (error instanceof ProtocolError || ['NATIVE_PERMISSION_OR_AUTH','NATIVE_CREDENTIAL_REQUIRED','OAUTH_REFRESH_FAILED','ACCOUNT_LOGIN_REQUIRED'].includes(error?.code)) throw safeFailure(error); fail('NATIVE_AUTH_FAILED', 503); }
      if (controller.signal.aborted) await deadline;
      phase = 'upload';
      let attachments = [], usedCachedKeys = [];
      if (images.length) {
        const uploadStart = performance.now();
        try {
          ({ attachments, usedCachedKeys } = await bounded(this.#resolveImageAttachments(accountId, token, images, { signal: controller.signal, timeoutMs })));
        } finally {
          observeNative(context.timing, 'imageUpload', performance.now() - uploadStart);
        }
      }
      if (controller.signal.aborted) await deadline;
      // The product injects its independent transport; historical research ledgers are untouched.
      const STALE_BLOB_CODES = new Set(['NATIVE_HTTP_REJECTED', 'NATIVE_INVALID_STATUS', 'NATIVE_PRECONDITION_REQUIRED', 'NATIVE_TURN_FAILED']);
      for (let blobAttempt = 0; ; blobAttempt++) {
        toolStatusCount = 0;
        implicitGoogleReports = 0;
        phase = 'open';
        let markOpenHeaders = null;
        try { markOpenHeaders = context.timing?.openStart?.() ?? null; } catch {}
        const accountClientType = typeof this.authManager.clientTypeFor === 'function'
          ? this.authManager.clientTypeFor(accountId)
          : undefined;
        const resolvedClientInstanceId =
          (typeof context.clientInstanceId === 'string' && context.clientInstanceId.trim() ? context.clientInstanceId.trim() : null) ??
          this.clientInstanceId ??
          (typeof this.authManager?.getClientInstanceId === 'function' ? this.authManager.getClientInstanceId(accountId) : null);
        preProgress.arm();
        turn = openTurn(token, { messages, images: attachments, temporaryChat: persistentTurn ? false : temporaryChatForMode(modeCategory),
          ...(accountClientType !== undefined ? { clientType: accountClientType } : {}),
          ...(persistentTurn ? { clientVersion: NATIVE_PERSISTENT_CLIENT_VERSION } : {}),
          ...(continuationRequest ? { continuation: continuationRequest.bytes } : {}),
          modeCategory: isAutoModel ? null : modeCategory,
          thinkingLevel: isAutoModel ? null : body.thinking_level,
          ...(isAutoModel ? { smartModelSelection: true } : {}),
          ...(resolvedClientInstanceId ? { clientInstanceId: resolvedClientInstanceId } : {}),
          timeoutMs, signal: controller.signal,
          emitHeaders: incremental,
          ...(typeof markOpenHeaders === 'function' ? { onHeaders: () => { try { markOpenHeaders(); } catch {} } } : {}),
          ...(context.nativeDiagnostic ? { diagnostic: context.nativeDiagnostic } : {}) });
        iterator = turn.events[Symbol.asyncIterator]();
        try {
      const { probeFullRawText, classifyIdleSnapshot } = createIdleSnapshotClassifier({
        body,
        policy,
        outputShape,
        makeSplitter,
        getRawText: () => rawText,
        getRevisionCount: () => revisionCount,
        getModelComplete: () => modelComplete,
        getLiveIdleState: text => liveStream.inspectIdleState(text),
        getLiveCallCount: () => liveStream.calls.length,
      });
      const nextEventWithIdle = async () => {
        const verified = !downgrade && !outputShape.nativeRefusalPresent && modeMatches(observedMode) && attributionVerified();
        const snap = (verified && !liveStream.toolError) ? classifyIdleSnapshot() : { kind: 'none' };
        const hasParsedCalls = liveStream.calls.length > 0 || snap.hasCalls === true;
        const awaitingOptionalTool = policy.enabled && policy.choice === 'auto' && !hasParsedCalls;
        const requiredToolUnsatisfied = Boolean(policy.enabled && (policy.choice === 'required' || policy.forced) && !hasParsedCalls);
        const { kind: idleKind, ms: idleMs } = selectIdleDeadline({
          verified,
          hasText: rawText.trim().length > 0,
          hasLiveToolError: Boolean(liveStream.toolError),
          hasClosedToolError: snap.kind === 'closed_tool_error',
          modelComplete,
          hasLiveCalls: hasParsedCalls,
          streamingTool: snap.kind === 'streaming_tool',
          requiredToolUnsatisfied,
          cleanOutput: snap.kind === 'clean_output' && !hasParsedCalls,
          awaitingOptionalTool,
          liveToolErrorDeadline: liveStream.toolErrorDeadline,
          lastTextProgressAt,
          lastGenerationProgressAt,
          modelCompleteAt,
          turnDeadlineAt,
          postCompleteAutoWidened,
          postCompleteBaseGraceMs: postCompleteGraceMs,
          postCompleteGraceMs: effectivePostCompleteGraceMs,
          postToolErrorCompleteCapMs,
          postToolIdleMs,
          postOutputIdleMs,
          postOutputToolIdleMs,
          maxPostOutputThoughtHoldMs,
        });
        const nextPromise = iterator.next();
        if (idleMs === null) return bounded(nextPromise);
        nextPromise.catch(() => {});
        let idleTimer = null;
        try {
          return await Promise.race([
            bounded(nextPromise),
            new Promise(resolve => {
              idleTimer = setTimeout(() => resolve({ [IDLE_TIMEOUT_SENTINEL]: idleKind, verified, probeError: snap.error ?? null }), idleMs);
              idleTimer.unref?.();
            }),
          ]);
        } finally {
          if (idleTimer !== null) clearTimeout(idleTimer);
        }
      };
      for (;;) {
        phase = 'read';
        const item = await nextEventWithIdle();
        if (item && item[IDLE_TIMEOUT_SENTINEL]) {
          const idleKind = item[IDLE_TIMEOUT_SENTINEL];
          if (idleKind === 'post_complete' && item.verified && rawText.trim().length > 0) {
            note('post_complete_idle_finish', { bytes: Buffer.byteLength(rawText) });
            try { turn?.cancel(); } catch {}
            readExit = 'complete_grace';
            ended = true;
            httpStatus = httpStatus ?? 200;
            grpc = grpc ?? 0;
            break;
          }
          if (idleKind === 'post_tool_error' && item.verified && (liveStream.toolError || item.probeError)) {
            if (!liveStream.toolError) liveStream.toolError = item.probeError;
            note('post_tool_error_idle_finish', { code: liveStream.toolError.code, bytes: Buffer.byteLength(rawText) });
            try { turn?.cancel(); } catch {}
            readExit = 'deferred_tool_error';
            break;
          }
          const finalSnap = item.verified ? classifyIdleSnapshot() : { kind: 'none' };
          note(`${idleKind}_idle_timeout`, {
            frames,
            calls: liveStream.calls.length || (finalSnap.calls?.length ?? 0),
            textBytes: Buffer.byteLength(rawText),
          });
          try { turn?.cancel(); } catch {}
          const idleError = protocolError('NATIVE_TURN_TIMEOUT', 504);
          if (idleKind === 'post_tool' && item.verified && (liveStream.calls.length > 0 || finalSnap.hasCalls === true)) {
            idleError.postToolIdleStall = true;
            if (!incremental && finalSnap.kind === 'clean_output') validatedIdleOutput = finalSnap;
          }
          if (idleKind === 'post_output' && item.verified && finalSnap.kind === 'clean_output' && !finalSnap.hasCalls && liveStream.calls.length === 0) {
            idleError.postOutputIdleStall = true;
            if (!incremental) validatedIdleOutput = finalSnap;
          }
          throw idleError;
        }
        if (item.done) break;
        const event = item.value;
        if (incremental && event.type === 'headers') {
          observeNative(context.timing, 'headers');
          await deliver({ start: true, response: identity });
          continue;
        }
        if (event.type === 'frame') {
          frames++;
          received += event.bytes?.length ?? RESPONSE_LIMITS.wireBytes + 1;
          if (frames > RESPONSE_LIMITS.frames || received > RESPONSE_LIMITS.wireBytes) {
            responseLimitReason = frames > RESPONSE_LIMITS.frames ? 'frame_count' : 'wire_bytes';
            fail('NATIVE_RESPONSE_LIMIT');
          }
          phase = 'decode';
          if (captureContinuation || persistentTurn || isNonTemporaryTurn) {
            const decoded1014 = decodeContinuationHandle(event.bytes);
            const ext1014 = decoded1014.handle;
            if (captureContinuation) {
              if (decoded1014.reason) {
                // A frame carrying an unusable 1014 must fail closed: never keep an earlier
                // cursor when the upstream has moved on to a handle we cannot store.
                continuationHandleRejection = decoded1014.reason;
                capturedContinuation = null;
              }
              if (ext1014) {
                continuationHandleRejection = null;
                if (continuationRequest) {
                  if (ext1014.conversationId !== continuationRequest.expectedConvId) {
                    convIdConflict = true;
                    observedConversationId = null;
                    try { turn?.cancel(); } catch {}
                    fail('CONTINUATION_STALE_HANDLE', 502);
                  }
                  continuationVerified = true;
                }
                // Track the id separately from capturedContinuation: an unusable 1014 in
                // between two valid ones clears the captured handle but must not hide the
                // conversation switch.
                if (observed1014ConvId && observed1014ConvId !== ext1014.conversationId) {
                  convIdConflict = true;
                  observedConversationId = null;
                }
                observed1014ConvId = ext1014.conversationId;
                capturedContinuation = ext1014;
              }
            }
            if (ext1014?.conversationId) observeConversation(ext1014.conversationId);
            recordObservedConversationId(ext1014?.conversationId);
          }
          const info = frameInfo(event.bytes, {
            includeThoughts,
            preferWrappedThought: thoughtBuffer.preferWrappedThought,
            nativeToolTurn: turn[INSPECTED_TOOL_REPORTS] === true,
            allowDataAnalysis,
            toolStatusRemaining: MAX_NATIVE_TOOL_STATUS_REPORTS - toolStatusCount,
          });
          if (info?.toolStatusCount) { toolStatusCount += info.toolStatusCount; preProgress.markProgress(); }
          if (info?.implicitGoogleReports) implicitGoogleReports += info.implicitGoogleReports;
          thoughtBuffer.markWrapped(info?.thoughtWrapped);
          if (captureContinuation && info?.conversationId) {
            if (continuationRequest) {
              if (info.conversationId !== continuationRequest.expectedConvId) {
                convIdConflict = true;
                observedConversationId = null;
                try { turn?.cancel(); } catch {}
                fail('CONTINUATION_STALE_HANDLE', 502);
              }
              continuationVerified = true;
            }
            if (observed1003ConvId && observed1003ConvId !== info.conversationId) {
              convIdConflict = true;
              observedConversationId = null;
            }
            observed1003ConvId = info.conversationId;
            observeConversation(info.conversationId);
          }
          if (persistentTurn && !captureContinuation && info?.conversationId) observeConversation(info.conversationId);
          recordObservedConversationId(info?.conversationId);
          if (continuationRequest && !continuationVerified && info && ((info.text !== null && info.text.length > 0) || info.completed === true)) {
            try { turn?.cancel(); } catch {}
            fail('CONTINUATION_STALE_HANDLE', 502);
          }
          if (info?.outputShape) {
            outputObserved = true;
            outputShape.nativeShareableTextBytes = Math.max(outputShape.nativeShareableTextBytes, info.outputShape.nativeShareableTextBytes);
            outputShape.nativeThoughtBytes = Math.max(outputShape.nativeThoughtBytes, info.outputShape.nativeThoughtBytes ?? 0);
            for (const key of ['nativeThoughtsPresent', 'nativeStructuredOutputPresent', 'nativeRefusalPresent']) outputShape[key] ||= info.outputShape[key];
            if (info.outputShape.nativeCompletenessState !== undefined) outputShape.nativeCompletenessState = info.outputShape.nativeCompletenessState;
            if (outputShape.nativeThoughtBytes > 0 || outputShape.nativeShareableTextBytes > 0 || outputShape.nativeStructuredOutputPresent) preProgress.markProgress();
          }
          if (!info) continue;
          if (info.quotaObservation) {
            quotaFrames++;
            if (quotaFrames > 16) quotaObservation = null;
            else if (info.quotaObservation.source === 'official') quotaObservation = mergeQuotaObservation(quotaObservation, info.quotaObservation);
          }
          observedFallback = info.fallback ?? observedFallback;
          downgradeReason = info.downgradeReason ?? downgradeReason;
          const frameMode = info.resolvedModeCategory;
          const hasContentOrComplete = (info.text !== null && info.text.length > 0) || info.completed === true;
          const frameResolved = (frameMode !== null && frameMode !== undefined && frameMode !== 0) || hasContentOrComplete;
          if (frameMode !== null && frameMode !== undefined && (frameMode !== 0 || hasContentOrComplete || observedMode === null)) {
            observedMode = frameMode;
          }
          if (frameResolved && info.attribution !== null && info.attribution.length > 0) {
            observedAttribution = info.attribution;
            if (!attributionMatches(info.attribution)) { downgrade = true; markDowngradeTrigger('attribution'); }
          }
          // Final generate evidence must name the requested mode unless auto selection is enabled.
          // Prior proven rejection is sticky; an unresolved zero is not a proven downgrade.
          if (!isAutoModel || autoSearch) {
            if (!isAutoModel && observedMode !== null && observedMode !== 0 && observedMode !== modeCategory) { downgrade = true; markDowngradeTrigger('mode'); }
            if (info.fallback === 1) { downgrade = true; markDowngradeTrigger('fallback'); }
            if (info.downgradeReason !== null && info.downgradeReason !== undefined && info.downgradeReason !== 0) { downgrade = true; markDowngradeTrigger('reason'); }
          }
          if (info.thinkingLevel !== null && info.thinkingLevel !== undefined) {
            if (!Number.isSafeInteger(info.thinkingLevel) || info.thinkingLevel < 0 || info.thinkingLevel > 4) fail('INVALID_NATIVE_THINKING_LEVEL');
            observedThinking = info.thinkingLevel;
          }
          // Stop as soon as a wrong model is proven; do not pay for a full
          // downgraded answer that this gateway can never return as success.
          if (downgrade) {
            const quotaCode = quotaDowngradeCode(downgradeReason);
            if (quotaCode) fail(quotaCode, 429);
            fail('MODEL_DOWNGRADE_REJECTED');
          }
          if (outputShape.nativeRefusalPresent) fail('NATIVE_RESPONSE_REFUSED', 422);
          let textProgressed = false;
          let rebased = false;
          if (info.text !== null) {
            const id = info.responseId || null;
            if (allowTextSnapshotReplacement && !id) fail('INVALID_NATIVE_RESPONSE');
            if (snapshotId !== null && id !== snapshotId) fail('INVALID_NATIVE_RESPONSE');
            const extendsPrior = info.text.startsWith(rawText);
            if (!extendsPrior) {
              const committed = liveStream.committedOutput();
              // Validate identity BEFORE asking the sink to discard any buffered data.
              if (!id || snapshotId !== id) failWithEvidence('NON_MONOTONIC_NATIVE_RESPONSE', {
                phase: 'decode', nonMonotonicSite: 'snapshot_identity', sameResponseIdentity: false,
                snapshotPriorBytes: Buffer.byteLength(rawText), snapshotNextBytes: Buffer.byteLength(info.text),
                snapshotCommonPrefixBytes: commonPrefixBytes(rawText, info.text), ...committed });
              if (incremental && (committed.publishedBytes || committed.toolCallCount || committed.streamCommitted === true)) {
                if (!liveStream.tryRebaseLive(info.text)) failWithEvidence('NON_MONOTONIC_NATIVE_RESPONSE', {
                  phase: 'decode', nonMonotonicSite: 'snapshot_stream', sameResponseIdentity: true,
                  snapshotPriorBytes: Buffer.byteLength(rawText), snapshotNextBytes: Buffer.byteLength(info.text),
                  snapshotCommonPrefixBytes: commonPrefixBytes(rawText, info.text), ...committed });
                note('snapshot_rebase', { priorBytes: Buffer.byteLength(rawText), nextBytes: Buffer.byteLength(info.text) });
                rebased = true;
              } else if (incremental) {
                await liveStream.reset();
              }
            }
            if (id) snapshotId = id;
            if (!extendsPrior) {
              revisionCount++;
              thoughtBuffer.onSnapshotReset();
            }
            if (info.text !== rawText) {
              const progressAt = Date.now();
              modelComplete = info.completed;
              modelCompleteAt = modelComplete ? progressAt : null;
              lastTextProgressAt = progressAt;
              lastGenerationProgressAt = progressAt;
              thoughtBuffer.armRebase();
              textProgressed = true;
            }
            rawText = info.text;
            if (rawText.length > 0) preProgress.markProgress();
          } else if (snapshotId !== null && info.responseId && info.responseId !== snapshotId) {
            fail('INVALID_NATIVE_RESPONSE');
          }
          // Completion evidence applies ONLY after frame identity and monotonicity checks succeed.
          if (!textProgressed) {
            const wasComplete = modelComplete;
            modelComplete ||= info.completed;
            if (!wasComplete && modelComplete) modelCompleteAt = Date.now();
          }
          if (thoughtBuffer.observeFrame({
            frameThoughtBytes: info.outputShape?.nativeThoughtBytes ?? 0,
            thoughtText: info.thoughtText,
            textProgressed,
            hasTextProgress: lastTextProgressAt !== null,
          })) {
            lastGenerationProgressAt = Date.now();
          }
          const thoughtVerified =
            includeThoughts &&
            incremental &&
            !downgrade &&
            !outputShape.nativeRefusalPresent &&
            !liveStream.toolError &&
            continuationVerified &&
            (isAutoModel
              ? (observedMode !== null && observedMode > 0)
              : (modeMatches(observedMode) && attributionVerified()));
          if (thoughtVerified) {
            const delta = thoughtBuffer.consumePendingDelta();
            if (delta !== null) {
              await deliver({ reasoning_content: delta, response: { ...identity, thinkingLevel: observedThinking } });
            }
          }
          if (!firstVerifiedTextMarked && !downgrade && !outputShape.nativeRefusalPresent && modeMatches(observedMode) && attributionVerified() && rawText.trim().length > 0) {
            firstVerifiedTextMarked = true;
            observeNative(context.timing, 'firstVerifiedText');
          }
          if (incremental && !liveStream.toolError && modeMatches(observedMode) && attributionVerified() && (rebased || liveStream.syncedLength < rawText.length)) {
            if (rebased) {
              await liveStream.publish([]);
            } else {
              await liveStream.pushRawText(rawText, { deferRecoverableErrors: true });
            }
            // Once valid output or tool_call(s) have been parsed and the model begins hallucinating
            // a fake [Caller tool result], stop upstream immediately instead of waiting
            // minutes for the model to finish generating discarded text.
            if (!liveStream.toolError && liveStream.suppressed && (liveStream.calls.length > 0 || liveStream.content.trim().length > 0) && !downgrade && !outputShape.nativeRefusalPresent) {
              note('early_stop_post_tool_hallucination', { calls: liveStream.calls.length });
              try { turn?.cancel(); } catch {}
              readExit = liveStream.calls.length > 0 ? 'suppressed_after_valid_call' : 'suppressed_after_valid_text';
              ended = true;
              modelComplete = true;
              httpStatus = httpStatus ?? 200;
              grpc = grpc ?? 0;
              break;
            }
          }
          if (!incremental && !allowTextSnapshotReplacement && rawText.length > 0 && !downgrade && !outputShape.nativeRefusalPresent && modeMatches(observedMode) && attributionVerified()) {
            const snap = probeFullRawText();
            if (snap.kind === 'closed_tool_error' && snap.error?.toolProtocolReason === 'hallucinated_caller_result') {
              liveStream.toolError = snap.error;
              note('early_stop_post_tool_error', { code: liveStream.toolError.code, bytes: Buffer.byteLength(rawText) });
              try { turn?.cancel(); } catch {}
              readExit = 'deferred_tool_error';
              break;
            }
            if (snap.suppressed) {
              note('early_stop_post_tool_hallucination', { calls: snap.calls?.length ?? 0 });
              try { turn?.cancel(); } catch {}
              readExit = snap.hasCalls ? 'suppressed_after_valid_call' : 'suppressed_after_valid_text';
              ended = true;
              modelComplete = true;
              httpStatus = httpStatus ?? 200;
              grpc = grpc ?? 0;
              break;
            }
          }
          if (incremental && liveStream.toolError && !downgrade && !outputShape.nativeRefusalPresent && modeMatches(observedMode) && attributionVerified()) {
            const postErrorTail = rawText.slice(liveStream.toolErrorTailStart);
            const postErrorTailBytes = Buffer.byteLength(postErrorTail);
            const graceExpired = liveStream.toolErrorDeadline !== null && Date.now() >= liveStream.toolErrorDeadline;
            if (postErrorTail.includes('[Caller tool result]') || postErrorTailBytes > 4096 || graceExpired) {
              note('early_stop_post_tool_error', { code: liveStream.toolError.code, bytes: postErrorTailBytes });
              try { turn?.cancel(); } catch {}
              readExit = 'deferred_tool_error';
              break;
            }
          }
        } else if (event.type === 'end') {
          phase = 'end'; readExit = 'wire_end'; ended = true; grpc = event.grpcStatus; httpStatus = event.httpStatus;
          if (event.httpStatus === 429 || grpc === 8) fail('NATIVE_RATE_LIMITED', 429);
          if (event.httpStatus === 401 || grpc === 16) fail('NATIVE_AUTH_REJECTED');
          if (event.httpStatus === 403 || grpc === 7) fail('NATIVE_PERMISSION_REJECTED');
          if (event.httpStatus === 200 && grpc === 9) fail('NATIVE_PRECONDITION_REQUIRED');
          if (event.httpStatus === 503 || grpc === 14) fail('NATIVE_UPSTREAM_UNAVAILABLE', 503);
          if (event.httpStatus !== 200 || (grpc !== null && grpc !== undefined && grpc !== 0)) fail('NATIVE_TURN_FAILED');
          if (continuationRequest && !continuationVerified) fail('CONTINUATION_STALE_HANDLE', 502);
          break;
        } else fail('INVALID_NATIVE_EVENT');
      }
          break;
        } catch (turnErr) {
          const safeErr = safeFailure(turnErr);
          const isStaleBlob =
            usedCachedKeys.length > 0 &&
            frames === 0 &&
            !outputObserved &&
            !controller.signal.aborted &&
            STALE_BLOB_CODES.has(safeErr.code);
          if (isStaleBlob) {
            for (const key of usedCachedKeys) this.blobCache?.delete(key);
          }
          // Never resend a continuation handle inside the inner blob-retry loop:
          // invalidate the stale blob key and rethrow so createContinuationTurn
          // enforces single-use delta, plugin 412 no-retry, and Full Replay fallback.
          if (!isStaleBlob || blobAttempt !== 0 || continuationRequest) throw turnErr;
          try { turn?.cancel(); } catch {}
          preProgress.clear();
          turn = null; iterator = null; ended = false; grpc = null; httpStatus = null;
          phase = 'upload';
          observeNative(context.timing, 'blobRetry');
          const retryUploadStart = performance.now();
          try {
            ({ attachments, usedCachedKeys } = await bounded(this.#resolveImageAttachments(accountId, token, images, { signal: controller.signal, timeoutMs, bypassCache: true })));
          } finally {
            observeNative(context.timing, 'imageUpload', performance.now() - retryUploadStart);
          }
          if (controller.signal.aborted) await deadline;
        }
      }
      phase = 'validate';
      if (downgrade) fail('MODEL_DOWNGRADE_REJECTED');
      if (outputShape.nativeRefusalPresent) fail('NATIVE_RESPONSE_REFUSED', 422);
      if (readExit === 'deferred_tool_error' && liveStream.toolError) {
        if (!modeMatches(observedMode)) fail('MISSING_NATIVE_MODE_EVIDENCE');
        if (!attributionVerified()) { markDowngradeTrigger('missing_attribution'); fail('MODEL_DOWNGRADE_REJECTED'); }
        throw liveStream.toolError;
      }
      if (!ended) fail('INCOMPLETE_NATIVE_RESPONSE');
      // An ordinary RPC close is not model completion. Async UI placeholders
      // must be non-retryable or PI will repeatedly submit fresh generations.
      if (ASYNC_DEEP_THINK_PLACEHOLDER_RE.test(rawText)) fail('NATIVE_ASYNC_RESPONSE_UNSUPPORTED', 422);
      if (!modelComplete) fail('INCOMPLETE_NATIVE_RESPONSE');
      if (!modeMatches(observedMode)) fail('MISSING_NATIVE_MODE_EVIDENCE');
      if (!attributionVerified()) { markDowngradeTrigger('missing_attribution'); fail('MODEL_DOWNGRADE_REJECTED'); }
      if (!rawText.trim()) {
        if (outputShape.nativeShareableTextBytes || outputShape.nativeStructuredOutputPresent) fail('NATIVE_OUTPUT_NOT_TEXT', 422);
        emptyResponseReason = rawText.length ? 'whitespace_only' : outputShape.nativeThoughtsPresent ? 'thoughts_only' : 'no_text';
        fail('EMPTY_NATIVE_RESPONSE');
      }
      let items;
      let outputSuppressed = false;
      if (incremental) {
        if (liveStream.toolError) throw liveStream.toolError;
        await liveStream.pushRawText(rawText);
        await liveStream.flush({ final: true });
        outputSuppressed = liveStream.suppressed;
        items = liveStream.items;
      }
      else {
        const splitter = makeSplitter();
        items = [...splitter.push(rawText), ...splitter.flush()];
        outputSuppressed = Boolean(splitter.suppressed);
      }
      const calls = items.filter(item => item.type === 'call').map(item => item.call);
      let content = items.filter(item => item.type === 'content').map(item => item.text).join('');
      if (!outputShape.nativeStructuredOutputPresent) {
        outputFailureReason = softErrorReason(content, body, calls.length);
        if (outputFailureReason) fail('NATIVE_SOFT_ERROR_RESPONSE');
      }
      if (body.parallel_tool_calls === false && calls.length > 1) fail('PARALLEL_TOOL_CALLS_DISABLED');
      validateToolCompletion(calls, policy);
      if (!calls.length && !content.trim()) { emptyResponseReason = 'post_parse_empty'; fail('EMPTY_NATIVE_RESPONSE'); }
      if (body.response_format && !calls.length) {
        content = validateStructuredOutputText(content, body.response_format);
      }
      const cleanWireComplete =
        captureContinuation &&
        readExit === 'wire_end' &&
        !outputSuppressed &&
        ended === true &&
        modelComplete === true &&
        httpStatus === 200 &&
        (grpc === 0 || grpc === null || grpc === undefined) &&
        !convIdConflict &&
        capturedContinuation !== null &&
        (!observed1003ConvId || observed1003ConvId === capturedContinuation.conversationId) &&
        (!continuationRequest || (continuationVerified && continuationRequest.expectedConvId === capturedContinuation.conversationId));
      // A valid 1014 handle can still be withheld locally (suppressed trailing output,
      // conversation-id conflict, or a non-wire-end finish). Naming that keeps
      // "Google sent no handle" distinct from "we declined to commit it".
      const withheldHandleRejection =
        cleanWireComplete || continuationHandleRejection || !capturedContinuation
          ? continuationHandleRejection
          : convIdConflict || (observed1003ConvId && observed1003ConvId !== capturedContinuation.conversationId)
            ? 'conv_mismatch'
            : outputSuppressed
              ? 'output_suppressed'
              : 'incomplete';
      const reasoningContent = thoughtBuffer.reasoningContent;
      const result = {
        ...identity,
        resolvedModeCategory: observedMode,
        ...(observedAttribution !== null ? { attribution: observedAttribution } : {}),
        ...(includeThoughts && reasoningContent ? { reasoning_content: reasoningContent } : {}),
        content,
        calls,
        frames,
        thinkingLevel: observedThinking,
        continued: Boolean(continuationRequest),
        ...(cleanWireComplete ? { continuationHandle: { conversationId: capturedContinuation.conversationId, bytes: Buffer.from(capturedContinuation.bytes) } } : {}),
        ...(persistentTurn ? { persistentConversationIds: [...observedConversations] } : {}),
        ...(!cleanWireComplete && withheldHandleRejection ? { continuationHandleRejection: withheldHandleRejection } : {}),
      };
      if (!convIdConflict && observedConversationId) {
        Object.defineProperty(result, 'conversationId', { value: observedConversationId, enumerable: false, configurable: true });
      }
      const effort = body.reasoning_effort ?? body.reasoning?.effort;
      if (effort !== undefined) result.requestedReasoningEffort = effort;
      result.ignoredTokenParameters = ['max_tokens', 'max_completion_tokens'].filter(key => body[key] !== undefined);
      if (quotaObservation) result.quotaObservation = { ...quotaObservation, observedModel: body.model };
      if (snapshotId !== null) { result.revisionCount = revisionCount; result.textSnapshotPolicy = 'same-id-whole-text-replacement'; }
      result.nativeEvidence = safeNativeEvidence({ phase: 'validate', upstreamHttpStatus: httpStatus, grpcStatus: grpc,
        wireEnded: readExit === 'wire_end', modelCompleted: modelComplete, frameCount: frames, receivedBytes: received,
        observedMode, observedThinking, fallback: observedFallback, downgradeReason,
        attributionPresent: observedAttribution !== null && observedAttribution.length > 0, attributionVerified: attributionVerified(), downgradeTrigger, readExit,
        nativeTextBytes: Buffer.byteLength(rawText), ...outputShape,
        ...(implicitGoogleReports > 0 ? { implicitGoogleReports } : {}),
        nativeResponseRevisions: revisionCount, nativeResponseIdentityVerified: snapshotId !== null });
      phase = 'output';
      if (incremental) {
        await liveStream.publish([], { final: true, releaseSoftErrorHold: true });
      }
      if (!incremental && includeThoughts && reasoningContent && context.incrementalOutput === true) {
        await deliver({ reasoning_content: reasoningContent, response: { ...identity, thinkingLevel: observedThinking } });
      }
      if (!incremental) await deliverNonIncremental(items, content, calls, { includeMeta: context.incrementalOutput === true || calls.length > 0 });
      note('provider_success', implicitGoogleReports > 0 ? { implicitGoogleReports } : undefined);
      return result;
    } catch (error) {
      const toolRejected = error?.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' || error?.code === 'UNSUPPORTED_NATIVE_TOOL_EVENT';
      const modeVerified = !toolRejected && !downgrade && !outputShape.nativeRefusalPresent && modeMatches(observedMode) && attributionVerified();
      // Only an accepted snapshot may authorize releasing held tool calls; a rejected
      // frame (wrong identity or failed rebase) must never promote old draft calls.
      const snapshotAccepted = !['NON_MONOTONIC_NATIVE_RESPONSE', 'INVALID_NATIVE_RESPONSE'].includes(error?.code);
      const isSoftError = error?.code === 'NATIVE_SOFT_ERROR_RESPONSE';
      const releaseHeld = snapshotAccepted && (error?.postToolIdleStall === true || modelComplete || error?.code === 'NATIVE_TURN_TIMEOUT');
      const releaseSoftErrorMode = releaseHeld && !isSoftError ? 'if_not_soft_error' : false;
      if (incremental && !isSoftError && !liveStream.toolError && modeVerified && !sinkFailed) {
        try { await liveStream.flush({ interrupted: true, final: releaseHeld, releaseSoftErrorHold: releaseSoftErrorMode, releaseTail: snapshotAccepted }); }
        catch (flushError) {
          if (sinkFailed || flushError?.code === 'PARALLEL_TOOL_CALLS_DISABLED' || flushError?.code === 'TOOL_CALL_LIMIT') error = flushError;
          else if (releaseHeld && liveStream.deferCalls) {
            try { await liveStream.publish([], { final: true, releaseSoftErrorHold: releaseSoftErrorMode }); } catch (releaseError) { if (sinkFailed || releaseError?.code === 'PARALLEL_TOOL_CALLS_DISABLED' || releaseError?.code === 'TOOL_CALL_LIMIT') error = releaseError; }
          }
          /* Otherwise (e.g. TRUNCATED_TOOL_CALL / parse error): retain already-published text without releasing an invalid/incomplete tool body. */
        }
      }
      // Deferred tool-protocol errors (or transport reset/timeout after a bad tail) leave
      // earlier validated calls from the same accepted snapshot eligible for salvage,
      // except turn-level batch cardinality violations (TOOL_CALL_LIMIT / PARALLEL_TOOL_CALLS_DISABLED).
      const isBatchViolation = (c) => c === 'TOOL_CALL_LIMIT' || c === 'PARALLEL_TOOL_CALLS_DISABLED';
      const noBatchSalvage = isBatchViolation(error?.code) || isBatchViolation(liveStream.toolError?.code);
      if (liveStream.deferCalls && modeVerified && !sinkFailed && snapshotAccepted && liveStream.publishedCalls < liveStream.calls.length &&
          !noBatchSalvage && (TOOL_ERRORS.has(error?.code) || releaseHeld)) {
        try { await liveStream.publish([], { final: true }); } catch (releaseError) { if (sinkFailed || isBatchViolation(releaseError?.code)) error = releaseError; }
      }
      if (incremental && error?.postToolIdleStall && liveStream.publishedCalls === 0) delete error.postToolIdleStall;
      if (incremental && error?.postOutputIdleStall && !liveStream.publishedContent.trim().length) delete error.postOutputIdleStall;
      let nonIncrementalDelivered = null;
      if (!incremental && !liveStream.toolError && modeVerified && !sinkFailed &&
          (error?.postOutputIdleStall || error?.postToolIdleStall) &&
          validatedIdleOutput && (validatedIdleOutput.content.length || validatedIdleOutput.calls.length)) {
        try {
          await deliverNonIncremental(validatedIdleOutput.items, validatedIdleOutput.content, validatedIdleOutput.calls, { includeMeta: true });
          nonIncrementalDelivered = validatedIdleOutput;
        } catch (sinkError) {
          error = sinkError;
        }
      }
      const safe = safeFailure(error);
      if (persistentTurn && observedConversations.size) safe.persistentConversationIds = [...observedConversations];
      if (safe.code === 'NATIVE_TURN_TIMEOUT') {
        safe.hadGenerationProgress = preProgress.hasProgress;
        if (context.signal?.reason?.code === 'REQUEST_DEADLINE' || error?.requestDeadlineExceeded === true) safe.requestDeadlineExceeded = true;
        if (error?.turnDeadlineExceeded === true) safe.turnDeadlineExceeded = true;
      }
      if (!modeVerified) safe.unverifiedOutput = true;
      note('provider_failure', { code: safe.code, ...(implicitGoogleReports > 0 ? { implicitGoogleReports } : {}) });
      let transport = {};
      try { transport = turn?.getSafeStatus?.() ?? {}; } catch {}
      const committedOnFailure = liveStream.committedOutput();
      safe.nativeEvidence = safeNativeEvidence({
        // Keep guard-site diagnostics raised deeper in this turn; they are byte counts only.
        ...((committedOnFailure.publishedBytes > 0 || committedOnFailure.toolCallCount > 0 || TOOL_ERRORS.has(safe.code)) ? committedOnFailure : {}),
        ...(error.nativeEvidence ?? {}),
        phase, upstreamHttpStatus: transport.httpStatus ?? httpStatus,
        grpcStatus: transport.grpcStatus ?? grpc,
        http2ResetCode: transport.http2ResetCode,
        http2GoawayCode: transport.http2GoawayCode,
        http2GoawayReason: transport.http2GoawayReason,
        http2FailureScope: transport.http2FailureScope,
        pingSentCount: transport.pingSentCount,
        lastApplicationDataAgoMs: transport.lastApplicationDataAgoMs,
        transportElapsedMs: transport.transportElapsedMs,
        connectionEndObserved: transport.connectionEndObserved,
        streamCloseCode: transport.streamCloseCode,
        upstreamMessage: transport.grpcMessage,
        wireEnded: transport.ended ?? (readExit === 'wire_end'), modelCompleted: modelComplete,
        frameCount: frames, receivedBytes: transport.receivedBytes ?? received,
        observedMode, observedThinking,
        fallback: observedFallback, downgradeReason,
        attributionPresent: observedAttribution !== null && observedAttribution.length > 0, attributionVerified: attributionVerified(), downgradeTrigger, readExit,
        toolProtocolReason: safe.toolProtocolReason,
        ...((readExit === 'deferred_tool_error' || (readExit === 'complete_grace' && phase === 'validate' && TOOL_ERRORS.has(safe.code))) ? { toolErrorEarlyStop: true } : {}),
        ...(outputObserved ? { nativeTextBytes: Buffer.byteLength(rawText), ...outputShape,
          nativeResponseRevisions: revisionCount, nativeResponseIdentityVerified: snapshotId !== null } : {}),
        ...(responseLimitReason ? { nativeResponseLimitReason: responseLimitReason } : {}),
        ...(outputFailureReason ? { outputFailureReason, outputFailureSource: 'exact_text_signature', outputToolCalls: 0 } : {}),
        ...(emptyResponseReason ? { emptyResponseReason } : {}),
        ...(implicitGoogleReports > 0 ? { implicitGoogleReports } : {}),
      });
      if (incremental && modeVerified && (liveStream.publishedContent.length || liveStream.publishedCalls)) safe.partialResult = { ...identity, content: liveStream.publishedContent, calls: liveStream.getPublishedCallsSlice(),
        thinkingLevel: observedThinking, resolvedModeCategory: observedMode, ...(observedAttribution !== null ? { attribution: observedAttribution } : {}), nativeEvidence: safe.nativeEvidence };
      else if (nonIncrementalDelivered) safe.partialResult = { ...identity, content: nonIncrementalDelivered.content, calls: nonIncrementalDelivered.calls,
        thinkingLevel: observedThinking, resolvedModeCategory: observedMode, ...(observedAttribution !== null ? { attribution: observedAttribution } : {}), nativeEvidence: safe.nativeEvidence };
      if (quotaObservation && (safe.code === 'NATIVE_QUOTA_EXHAUSTED' || safe.code === 'NATIVE_QUOTA_INSUFFICIENT')) {
        safe.quotaObservation = { ...quotaObservation, observedModel: body.model };
      }
      if (!convIdConflict && observedConversationId) {
        Object.defineProperty(safe, 'conversationId', { value: observedConversationId, enumerable: false, configurable: true });
      }
      throw safe;
    }
    finally {
      note('provider_cleanup');
      clearTimeout(timer);
      preProgress.clear();
      context.signal?.removeEventListener('abort', abort);
      try { turn?.cancel(); } catch {}
      controller.abort();
      // Do not wait for a stuck async generator on timeout/cancellation.
      try { Promise.resolve(iterator?.return?.()).catch(() => {}); } catch {}
    }
  }

  /** Legacy method retained, but even SSE headers wait for verification. New
   * gateway calls normalizer -> runTurn -> writer itself. */
  async executeChatCompletion(accountId, payload, res, context = {}) {
    try {
      const body = normalizeChatRequest(
        payload,
        context.nativeSearchMaxPromptBytes !== undefined
          ? { nativeSearchMaxPromptBytes: context.nativeSearchMaxPromptBytes }
          : undefined,
      );
      const result = await this.runTurn(accountId, body, () => {}, context);
      writeChatResponse(res, result, { stream: body.stream, includeUsage: body.stream_options?.include_usage ?? false });
    } catch (error) {
      const safe = safeFailure(error);
      res.writeHead(safe.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: safe.code, type: safe.type, message: safe.message } }));
    }
  }
}
