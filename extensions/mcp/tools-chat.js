import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.mjs';
import { automaticRecoveryKind } from '../../src/gateway/automatic-recovery.mjs';
import {
  MODEL_MODES,
  canonicalModel,
  freeTierEffectiveModel,
  temporaryChatForMode,
} from '../../src/openai-contract.mjs';
import { createValidatedImageCache } from '../../src/image-input.mjs';
import { isModelExcludedForTier } from '../../src/gateway/subscription.mjs';
import {
  normalizeAskGeminiArgs,
  applyAskGeminiThinking,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  formatMcpCitationsMarkdown,
  MAX_MCP_TOOL_IMAGES,
} from '../../src/gateway/mcp-core.mjs';
import {
  CONNECTION_MODE_GATEWAY,
  DEFAULT_WORKER_MODEL_AUTO,
  SAFE_GATEWAY_MODEL_RE,
} from './settings.js';
import {
  validateFileEntryList,
  validateImageEntryList,
  createAttachmentByteBudget,
  loadLocalOrInlineFilePartsAsync,
  loadLocalOrInlineImagePartsAsync,
  validateDocumentEntryList,
  loadLocalOrInlineDocumentPartsAsync,
} from './tools-attachments.js';
import {
  ALLOWED_DIRECT_MODELS,
  DEFAULT_TIMEOUT_MS,
  STREAM_PREFIX_BYTES,
  splitCompleteCodePoints,
} from './tools-definitions.js';

export function createChatToolHandlers({
  authManager,
  clientLabel = 'mcp-gemini-app',
  openTurn,
  uploadImages,
  deleteConversation,
  settingsStore,
  imageBlobCache,
  conversationAutoCleanup,
  autoCleanupAccountId,
  triggerAutoCleanupSweep,
  resolveRequestRoute,
  assertRouteUnchanged,
  executeGatewayChat,
  isConversationsBusy = () => false,
  onDirectTurnStart = () => {},
  onDirectTurnEnd = () => {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  function resolveGatewayAllowedModels(rawModel) {
    if (typeof rawModel !== 'string' || !rawModel.trim()) return ALLOWED_DIRECT_MODELS;
    const trimmed = canonicalModel(rawModel.trim());
    if (ALLOWED_DIRECT_MODELS.includes(trimmed)) return ALLOWED_DIRECT_MODELS;
    if (SAFE_GATEWAY_MODEL_RE.test(trimmed)) return [...ALLOWED_DIRECT_MODELS, trimmed];
    return ALLOWED_DIRECT_MODELS;
  }

  async function callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    if (isConversationsBusy()) {
      throw Object.assign(
        new Error('Cannot start a direct Gemini generation while Clear ALL conversations is running; retry once cleanup completes.'),
        { code: 'CONVERSATIONS_BUSY', status: 409 },
      );
    }
    onDirectTurnStart();
    try {
      return await callDirectNativeInner(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
    } finally {
      onDirectTurnEnd();
    }
  }

  async function callDirectNativeInner(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const configuredDefault =
      !modelExplicit && typeof settingsStore?.readState === 'function'
        ? settingsStore.readState().defaultModel
        : DEFAULT_WORKER_MODEL_AUTO;
    const baseModel =
      !modelExplicit && configuredDefault && configuredDefault !== DEFAULT_WORKER_MODEL_AUTO
        ? configuredDefault
        : payload.model;
    const effectiveModel = !payload.native_search && !payload.native_youtube
      ? confirmedTier === 'free'
        ? freeTierEffectiveModel(baseModel)
        : !modelExplicit && isModelExcludedForTier(baseModel, confirmedTier)
          ? 'gemini-helium'
          : baseModel
      : payload.model;
    const effectivePayload = applyAskGeminiThinking(
      { ...payload, model: effectiveModel },
      effectiveModel,
      { nativeTool: Boolean(payload.native_search || payload.native_youtube) },
    );
    const isTemporaryTurn = Boolean(
      effectivePayload.native_search ||
      effectivePayload.native_youtube ||
      effectiveModel === 'gemini-auto' ||
      temporaryChatForMode(MODEL_MODES[effectiveModel]),
    );
    triggerAutoCleanupSweep();
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = effectiveTimeout > 0 ? Date.now() + effectiveTimeout : null;
    const remainingTimeoutMs = () => {
      if (deadlineAt === null) return effectiveTimeout;
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        throw Object.assign(new Error('Direct Gemini request timed out'), { code: 'REQUEST_TIMEOUT' });
      }
      return Math.max(1, left);
    };
    const hasTools = Array.isArray(effectivePayload.tools) && effectivePayload.tools.length > 0;
    const wantStream =
      typeof onTextDelta === 'function' &&
      !effectivePayload.native_search &&
      !effectivePayload.native_youtube &&
      !effectivePayload.response_format &&
      !hasTools;
    let publishedToCallback = false;

    const invoke = async (accessToken, { recoveryCode, recoveryReason } = {}) => {
      const attemptTimeout = remainingTimeoutMs();
      let textBuffer = '';
      let pendingSurrogate = '';
      let committed = false;
      let publishedBytes = 0;

      const emitReady = (delta) => {
        if (!delta) return;
        const { ready, trailing } = splitCompleteCodePoints(pendingSurrogate + delta);
        pendingSurrogate = trailing;
        if (ready) {
          onTextDelta(ready);
          publishedBytes += Buffer.byteLength(ready, 'utf8');
          publishedToCallback = true;
        }
      };

      const onDelta = wantStream
        ? (event) => {
            if (!event || typeof event !== 'object') return;
            if (event.reset) {
              if (!committed) {
                textBuffer = '';
                pendingSurrogate = '';
                return;
              }
              throw Object.assign(
                new Error('Upstream stream reset after output already started'),
                { code: 'NON_MONOTONIC_NATIVE_RESPONSE' },
              );
            }
            if (typeof event.content === 'string' && event.content.length > 0) {
              if (committed) {
                emitReady(event.content);
              } else {
                textBuffer += event.content;
                const { ready } = splitCompleteCodePoints(textBuffer);
                if (Buffer.byteLength(ready, 'utf8') >= STREAM_PREFIX_BYTES) {
                  committed = true;
                  const toFlush = textBuffer;
                  textBuffer = '';
                  emitReady(toFlush);
                }
              }
            }
          }
        : () => {};

      const provider = new NativeDirectProvider(
        { getValidAccessToken: async () => accessToken },
        {
          openTurn,
          ...(uploadImages ? { uploadImages } : {}),
          ...(deleteConversation ? { deleteConversation } : {}),
          nativeToolRunner: runNativeToolTurn,
          blobCache: imageBlobCache,
          ...(typeof authManager.getClientInstanceId === 'function' ? { clientInstanceId: authManager.getClientInstanceId() } : {}),
          modelAlias: effectiveModel,
          allowAutoModel: effectiveModel === 'gemini-auto',
          timeoutMs: attemptTimeout,
        },
      );
      let turnResult;
      try {
        turnResult = await provider.runTurn(clientLabel, effectivePayload, onDelta, {
          incrementalOutput: wantStream,
          captureContinuation: !isTemporaryTurn,
          ...(wantStream
            ? {
                getOutputCommitState: () => ({
                  publishedBytes: committed ? publishedBytes : 0,
                  toolCallCount: 0,
                }),
              }
            : {}),
          ...(recoveryCode ? { recoveryCode, recoveryReason } : {}),
          ...(imageCache?.size ? { imageCache } : {}),
          signal,
          timeoutMs: attemptTimeout,
        });
      } catch (err) {
        if (!isTemporaryTurn) {
          const errConvId = err?.conversationId ?? err?.partialResult?.conversationId ?? null;
          if (errConvId) {
            conversationAutoCleanup.enqueue(autoCleanupAccountId(cred), errConvId);
          }
        }
        throw err;
      }
      if (!isTemporaryTurn) {
        const resultConvId = turnResult?.conversationId ?? turnResult?.continuationHandle?.conversationId ?? null;
        if (resultConvId) {
          conversationAutoCleanup.enqueue(autoCleanupAccountId(cred), resultConvId);
        }
      }
      const content = typeof turnResult?.content === 'string' ? turnResult.content : '';
      const toolCalls = Array.isArray(turnResult?.calls) ? turnResult.calls : [];
      const incomplete = Boolean(turnResult?.incomplete);
      if (wantStream && !incomplete) {
        if (textBuffer.length > 0) {
          committed = true;
          const toFlush = textBuffer;
          textBuffer = '';
          emitReady(toFlush);
        } else if (!committed && !publishedToCallback && content.length > 0) {
          committed = true;
          emitReady(content);
        }
        if (pendingSurrogate) {
          onTextDelta('\uFFFD');
          publishedBytes += Buffer.byteLength('\uFFFD', 'utf8');
          publishedToCallback = true;
          pendingSurrogate = '';
        }
      }
      return {
        content,
        toolCalls,
        model: turnResult?.model || effectiveModel,
        annotations: Array.isArray(turnResult?.annotations) ? turnResult.annotations : [],
        ...(turnResult?.nativeYoutube ? { nativeYoutube: turnResult.nativeYoutube } : {}),
        usage: turnResult?.usage ?? null,
        incomplete,
        incompleteReason: turnResult?.outputError?.code || turnResult?.incompleteDetails?.reason || null,
        streamed: publishedToCallback,
      };
    };

    const canRecoverProtocol = hasTools || Boolean(effectivePayload.response_format);
    const invokeWithRecovery = async (accessToken) => {
      try {
        return await invoke(accessToken);
      } catch (err) {
        const kind = canRecoverProtocol && !publishedToCallback && !signal?.aborted
          ? automaticRecoveryKind(err, effectiveModel, { allowAutoModel: effectiveModel === 'gemini-auto' })
          : null;
        if (kind === 'structured_output' || kind === 'tool_protocol') {
          return await invoke(accessToken, {
            recoveryCode: err.code,
            recoveryReason: err.toolProtocolReason ?? err.nativeEvidence?.toolProtocolReason ?? null,
          });
        }
        throw err;
      }
    };

    try {
      return await invokeWithRecovery(cred.access);
    } catch (err) {
      if (
        !publishedToCallback &&
        (err?.code === 'NATIVE_PERMISSION_OR_AUTH' ||
          err?.code === 'NATIVE_AUTH_REJECTED' ||
          err?.code === 'NATIVE_PERMISSION_REJECTED') &&
        !signal?.aborted
      ) {
        // Pin retry strictly to the original request's account epoch so switching accounts
        // between attempt 1 and retry can never send Account A's prompt/images to Account B.
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          ...(cred.accountEpoch !== undefined ? { expectedAccountEpoch: cred.accountEpoch } : {}),
        });
        return await invokeWithRecovery(refreshed.access);
      }
      throw err;
    } finally {
      triggerAutoCleanupSweep();
    }
  }

  async function runAskGemini(args, { signal, onTextDelta, timeoutMs: reqTimeoutMs, responseFormat } = {}) {
    const route = resolveRequestRoute();
    const gatewayMode = route.mode === CONNECTION_MODE_GATEWAY;
    const allowedModels = gatewayMode ? resolveGatewayAllowedModels(args?.model) : ALLOWED_DIRECT_MODELS;
    // Validate non-attachment args synchronously first so argument/model errors precede filesystem reads.
    let payload = normalizeAskGeminiArgs(args, {
      allowedModels,
      loadFiles: () => [],
      loadImages: () => [],
      loadDocuments: () => [],
      deferThinking: true,
    });
    let imageCache;
    let loadedAttachmentsAsync = false;
    if (args?.files !== undefined || args?.images !== undefined || args?.documents !== undefined) {
      const fileList = validateFileEntryList(args?.files);
      const imgList = validateImageEntryList(args?.images);
      const docList = validateDocumentEntryList(args?.documents);
      if ((fileList?.length ?? 0) + (imgList?.length ?? 0) + (docList?.length ?? 0) > MAX_MCP_TOOL_IMAGES) {
        throw Object.assign(
          new Error(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined files, images, and documents)`),
          { code: 'IMAGE_COUNT_EXCEEDED' },
        );
      }
      imageCache = createValidatedImageCache();
      const byteBudget = createAttachmentByteBudget();
      const preloadedFiles = fileList
        ? await loadLocalOrInlineFilePartsAsync(fileList, { imageCache, byteBudget })
        : [];
      const preloadedImages = imgList
        ? await loadLocalOrInlineImagePartsAsync(imgList, { imageCache, byteBudget })
        : [];
      const preloadedDocuments = docList
        ? await loadLocalOrInlineDocumentPartsAsync(docList, { imageCache, byteBudget })
        : [];
      loadedAttachmentsAsync = true;
      if (preloadedFiles.length > 0 || preloadedImages.length > 0 || preloadedDocuments.length > 0) {
        payload = normalizeAskGeminiArgs(args, {
          allowedModels,
          loadFiles: () => preloadedFiles,
          loadImages: () => preloadedImages,
          loadDocuments: () => preloadedDocuments,
          deferThinking: true,
        });
      }
    }
    if (loadedAttachmentsAsync) {
      assertRouteUnchanged(route);
    }
    if (responseFormat) payload.response_format = responseFormat;
    const modelExplicit = args?.model !== undefined;
    if (gatewayMode) {
      return executeGatewayChat(payload, {
        gw: route.gateway,
        signal,
        onTextDelta,
        timeoutMs: reqTimeoutMs,
        modelExplicit,
      });
    }
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runChatTurn(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    const route = resolveRequestRoute();
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      return executeGatewayChat(payload, {
        gw: route.gateway,
        signal,
        onTextDelta,
        timeoutMs: reqTimeoutMs,
        modelExplicit,
      });
    }
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runGeminiSearch(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const route = resolveRequestRoute();
    const payload = normalizeGeminiSearchArgs(args);
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const res = await executeGatewayChat(payload, { gw: route.gateway, signal, timeoutMs: reqTimeoutMs });
      if (res.nativeSearch ? res.nativeSearch.googleToolReported !== true : (!Array.isArray(res.annotations) || res.annotations.length === 0)) {
        throw Object.assign(
          new Error('Configured Gateway did not confirm native Google Search grounding (missing native_search metadata and citations); refusing ungrounded reply.'),
          { code: 'GATEWAY_UNSUPPORTED_ENDPOINT', status: 502, fromGateway: true },
        );
      }
      return res;
    }
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function runGeminiYoutube(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const route = resolveRequestRoute();
    const payload = normalizeGeminiYoutubeArgs(args);
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const res = await executeGatewayChat(payload, { gw: route.gateway, signal, timeoutMs: reqTimeoutMs });
      const yt = res.nativeYoutube;
      const validYoutubeEvidence =
        Boolean(yt && typeof yt === 'object') &&
        yt.youtubeToolReported === true &&
        yt.evidence === 'upstream_final_tool_invocation' &&
        Number.isInteger(yt.youtubeFinalInvocationCount) &&
        yt.youtubeFinalInvocationCount > 0;
      if (!validYoutubeEvidence) {
        throw Object.assign(
          new Error('Configured Gateway did not confirm native YouTube analysis (missing verified native_youtube invocation metadata); refusing ungrounded reply.'),
          { code: 'GATEWAY_UNSUPPORTED_ENDPOINT', status: 502, fromGateway: true },
        );
      }
      return res;
    }
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function handleAskGemini(args, { signal } = {}) {
    const result = await runAskGemini(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, ...(result.usage ? { usage: result.usage } : {}) },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiSearch(args, { signal } = {}) {
    const result = await runGeminiSearch(args, { signal });
    const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
    const text = (result.content || '(empty response)') + sourcesMd;
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, citations: result.annotations.length },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        citations: result.annotations.length,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiYoutube(args, { signal } = {}) {
    const result = await runGeminiYoutube(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.nativeYoutube ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  return {
    callDirectNative,
    callDirectNativeInner,
    resolveGatewayAllowedModels,
    runAskGemini,
    runChatTurn,
    runGeminiSearch,
    runGeminiYoutube,
    handleAskGemini,
    handleGeminiSearch,
    handleGeminiYoutube,
  };
}
