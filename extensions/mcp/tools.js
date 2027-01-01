import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { downloadGeneratedImage as defaultDownloadGeneratedImage } from '../../src/gateway/native-image-generation.mjs';
import { downloadGeneratedMusic as defaultDownloadGeneratedMusic } from '../../src/gateway/native-music-generation.mjs';
import {
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
} from '../../src/gateway/native-video-generation.mjs';
import {
  deleteNativeConversation as defaultDeleteNativeConversation,
  listAllNativeConversations as defaultListAllNativeConversations,
  clearAllNativeConversations as defaultClearAllNativeConversations,
} from '../../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.mjs';
import { parseOptOutBooleanEnv } from '../../src/gateway/continuation-turn.mjs';
import { createValidatedImageCache } from '../../src/image-input.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { applyAskGeminiThinking } from '../../src/gateway/mcp-core.mjs';
import { isUnsupportedNativeToolError } from '../../src/gateway/native-tool-guidance.mjs';
import { createUpdateChecker } from '../../src/gateway/update-check.mjs';
import {
  ACCOUNT_APP_URI,
  ACCOUNT_APP_MIME_TYPE,
  ACCOUNT_APP_RESOURCE,
  renderAccountAppHtml,
} from './account-app.js';
import {
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
  DEFAULT_WORKER_MODEL_AUTO,
  FEATURE_BY_TOOL,
  createMcpFeatureSettingsStore,
} from './settings.js';
import { createGatewayClient } from './gateway-client.js';
import {
  createAntigravityRoutingManager,
  validateAntigravityGatewayUrl,
} from './antigravity-routing.js';
import {
  probeDirectBridge as defaultProbeDirectBridge,
  readDirectBridgeConfig as defaultReadDirectBridgeConfig,
  resolveDirectBridgeConfigPath,
} from './direct-bridge-config.js';
import {
  createAttachmentByteBudget,
  loadLocalOrInlineFileParts,
  loadLocalOrInlineFilePartsAsync,
  loadLocalOrInlineImageParts,
  loadLocalOrInlineImagePartsAsync,
  loadLocalOrInlineDocumentParts,
  loadLocalOrInlineDocumentPartsAsync,
} from './tools-attachments.js';
import { createAntigravityUiActions } from './tools-antigravity.js';
import {
  DEFAULT_TIMEOUT_MS,
  buildStandaloneToolDefinitions,
  formatFriendlyMcpError,
} from './tools-definitions.js';
import {
  HISTORY_RPC_TIMEOUT_MS,
  createPrivacyUiActions,
} from './tools-privacy.js';
import { createConversationUiActions } from './tools-conversations.js';
import { createChatToolHandlers } from './tools-chat.js';
import { createMediaToolHandlers } from './tools-media.js';
import { createAccountToolHandlers } from './tools-account.js';
import { createAccountUiActionHandler } from './tools-account-ui.js';

export {
  MCP_TOOL_DEFINITIONS,
  parseMcpNativeYoutubeEnv,
} from './tools-definitions.js';
export {
  preflightGeneratedImageOutputPath,
  saveGeneratedMediaFile,
  saveGeneratedImageFile,
} from './tools-attachments.js';

export function createMcpToolHandlers({
  authManager,
  clientLabel = 'mcp-gemini-app',
  loginCommand = 'npx mcp-gemini-app login',
  errorSurface = 'mcp',
  openTurn = defaultOpenDirectTurn,
  uploadImages,
  downloadGeneratedImage = defaultDownloadGeneratedImage,
  downloadGeneratedMusic = defaultDownloadGeneratedMusic,
  downloadGeneratedVideo = defaultDownloadGeneratedVideo,
  pollVideoTurn = defaultPollVideoTurn,
  videoPollIntervalMs,
  defaultOutputDir = path.join(os.tmpdir(), 'gemini-app-images'),
  defaultMusicOutputDir = path.join(os.tmpdir(), 'gemini-app-music'),
  defaultVideoOutputDir = path.join(os.tmpdir(), 'gemini-app-videos'),
  deleteConversation,
  listAllConversations = defaultListAllNativeConversations,
  clearAllConversations = defaultClearAllNativeConversations,
  fetchGoogleUsageInfo,
  fetchGoogleSubscription,
  fetchGoogleHistory,
  updateGoogleHistory,
  fetchGoogleMemory,
  updateGoogleMemory,
  fetchGoogleWatermark,
  updateGoogleWatermark,
  decodeUsageInfo = defaultDecodeUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now,
  checkUpdates = createUpdateChecker('mcp'),
  autoCheckUpdates = process.env.GEMINI_APP_CHECK_UPDATES === '1',
  enableYoutube = false,
  featureSettings,
  gatewayFetch,
  antigravityRoutingManager,
  directBridgeConfigPath,
  probeDirectBridge = defaultProbeDirectBridge,
  readDirectBridgeConfig = defaultReadDirectBridgeConfig,
  directBridgeSupervisor = null,
  directBridgeHooks = null,
  env = process.env,
} = {}) {
  const youtubeEnabled = enableYoutube === true;
  let activeDirectTurns = 0;
  let lastGatewayProbe = null;
  const autoDeleteConversations = parseOptOutBooleanEnv(env?.GEMINI_AUTO_DELETE_CONVERSATIONS);
  const effectiveDeleteConversation =
    deleteConversation ??
    (openTurn === defaultOpenDirectTurn ? defaultDeleteNativeConversation : async () => ({ ok: true }));
  const conversationAutoCleanup = createConversationAutoCleanup({
    enabled: autoDeleteConversations,
    deleteConversation: effectiveDeleteConversation,
  });
  const autoCleanupAccountId = (cred) =>
    Number.isSafeInteger(cred?.accountEpoch) ? `epoch:${cred.accountEpoch}` : 'default';
  const getAutoCleanupAccessToken = async (accountId) => {
    try {
      const match = /^epoch:(\d+)$/.exec(String(accountId || ''));
      const expectedAccountEpoch = match ? Number(match[1]) : undefined;
      const c = await authManager.getValidCredential(
        expectedAccountEpoch !== undefined ? { expectedAccountEpoch } : {},
      );
      return typeof c?.access === 'string' && c.access ? c.access : null;
    } catch {
      return null;
    }
  };
  const triggerAutoCleanupSweep = () => {
    if (!autoDeleteConversations) return;
    try {
      void conversationAutoCleanup.triggerSweep({ getAccessToken: getAutoCleanupAccessToken }).catch(() => {});
    } catch {}
  };
  const gatewayClient = createGatewayClient({ fetchImpl: gatewayFetch || fetch });
  const routingManager = antigravityRoutingManager ?? createAntigravityRoutingManager({ env });
  const serverInstanceId = crypto.randomBytes(8).toString('hex');
  const imageBlobCache = createImageBlobCache();
  const toolsChangedListeners = new Set();
  const emitToolsChanged = () => {
    for (const listener of toolsChangedListeners) {
      try {
        listener();
      } catch {}
    }
  };
  const settingsStore = featureSettings ?? createMcpFeatureSettingsStore({
    persist: false,
    youtubeDefault: youtubeEnabled,
  });
  const directTools = buildStandaloneToolDefinitions({
    includeYoutube: true,
    gatewayMode: false,
  });
  const gatewayTools = buildStandaloneToolDefinitions({
    includeYoutube: true,
    gatewayMode: true,
  });
  function getTools() {
    const state = settingsStore.readState();
    const isGw = !state.corrupt && state.connectionMode === CONNECTION_MODE_GATEWAY;
    const list = isGw ? gatewayTools : directTools;
    return list.filter((tool) => settingsStore.isToolEnabled(tool.name, state));
  }
  function enabledToolsSignature() {
    const state = settingsStore.readState();
    const mode = !state.corrupt && state.connectionMode === CONNECTION_MODE_GATEWAY ? CONNECTION_MODE_GATEWAY : CONNECTION_MODE_DIRECT;
    return `${mode}:${getTools().map((tool) => tool.name).join(',')}`;
  }
  function onToolsChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    toolsChangedListeners.add(listener);
    return () => {
      toolsChangedListeners.delete(listener);
    };
  }
  const resources = Object.freeze([ACCOUNT_APP_RESOURCE]);

  function readResource(uri) {
    if (uri !== ACCOUNT_APP_URI) return null;
    return {
      contents: [
        {
          uri: ACCOUNT_APP_URI,
          mimeType: ACCOUNT_APP_MIME_TYPE,
          text: renderAccountAppHtml({ autoCheckUpdates }),
          _meta: ACCOUNT_APP_RESOURCE._meta,
        },
      ],
    };
  }

  function gatewayConfigFingerprint(gw) {
    if (!gw?.url) return null;
    return crypto
      .createHash('sha256')
      .update(`${gw.url}\0${gw.apiKey || ''}`)
      .digest('hex');
  }

  function isGatewayModeActive() {
    const state = settingsStore.readState();
    return !state.corrupt && state.connectionMode === CONNECTION_MODE_GATEWAY;
  }

  function resolveRequestRoute(state = settingsStore.readState()) {
    if (state.corrupt) {
      const code = state.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
      throw Object.assign(
        new Error(state.errorMessage || 'Settings file is unreadable or corrupt; reset settings in the Gemini App panel before running tools.'),
        { code },
      );
    }
    if (state.connectionMode === CONNECTION_MODE_GATEWAY) {
      if (!state.gateway?.url) {
        throw Object.assign(
          new Error('Gateway connection mode is active, but no Gateway URL is configured. Open the Gemini App panel to configure your Gateway URL and API key, or switch back to Direct OAuth mode.'),
          { code: 'GATEWAY_NOT_CONFIGURED', fromGateway: true },
        );
      }
      return Object.freeze({
        mode: CONNECTION_MODE_GATEWAY,
        gateway: Object.freeze({
          url: state.gateway.url,
          apiKey: state.gateway.apiKey || null,
          defaultModel: state.gateway.defaultModel || DEFAULT_WORKER_MODEL_AUTO,
          fingerprint: gatewayConfigFingerprint(state.gateway),
        }),
      });
    }
    return Object.freeze({
      mode: CONNECTION_MODE_DIRECT,
      defaultModel: state.defaultModel || DEFAULT_WORKER_MODEL_AUTO,
    });
  }

  function assertRouteUnchanged(expectedRoute) {
    const current = resolveRequestRoute();
    if (current.mode !== expectedRoute.mode) {
      throw Object.assign(
        new Error('Connection mode changed while preparing request attachments; please retry.'),
        { code: 'GATEWAY_ROUTE_CHANGED', fromGateway: expectedRoute.mode === CONNECTION_MODE_GATEWAY },
      );
    }
    if (
      expectedRoute.mode === CONNECTION_MODE_GATEWAY &&
      current.gateway.fingerprint !== expectedRoute.gateway.fingerprint
    ) {
      throw Object.assign(
        new Error('Gateway destination changed while preparing request attachments; refusing to send to a different Gateway. Please retry.'),
        { code: 'GATEWAY_ROUTE_CHANGED', fromGateway: true },
      );
    }
  }

  function assertDirectAccountActionAllowed(actionName) {
    const state = settingsStore.readState();
    if (state.corrupt) {
      const code = state.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
      throw Object.assign(
        new Error(state.errorMessage || 'Settings file is unreadable or corrupt; reset settings before managing Google OAuth sign-in.'),
        { code },
      );
    }
    if (state.connectionMode === CONNECTION_MODE_GATEWAY) {
      throw Object.assign(
        new Error(`Direct Google OAuth action "${actionName}" is disabled while Gateway connection mode is active. Switch back to Direct OAuth mode first.`),
        { code: 'GATEWAY_MODE_ACTIVE', fromGateway: true },
      );
    }
    return state;
  }

  function getActiveGatewayConfig() {
    const route = resolveRequestRoute();
    return route.mode === CONNECTION_MODE_GATEWAY ? route.gateway : null;
  }

  async function probeActiveGateway({ gw: explicitGw, signal, timeoutMs: reqTimeoutMs = 10_000 } = {}) {
    const gw = explicitGw || getActiveGatewayConfig();
    if (!gw) {
      throw Object.assign(
        new Error('Gateway connection mode is not active.'),
        { code: 'GATEWAY_NOT_CONFIGURED', fromGateway: true },
      );
    }
    try {
      const res = await gatewayClient.testConnection({
        url: gw.url,
        apiKey: gw.apiKey,
        signal,
        timeoutMs: reqTimeoutMs,
      });
      const probe = {
        ...res,
        fingerprint: gw.fingerprint,
        checkedAt: new Date().toISOString(),
      };
      // Only commit probe cache if the configured Gateway did not change while in flight.
      const currentFp = gatewayConfigFingerprint(settingsStore.readState().gateway);
      if (currentFp === gw.fingerprint) {
        lastGatewayProbe = probe;
      }
      return probe;
    } catch (err) {
      if (!signal?.aborted) {
        const currentFp = gatewayConfigFingerprint(settingsStore.readState().gateway);
        if (currentFp === gw.fingerprint) {
          lastGatewayProbe = {
            ok: false,
            fingerprint: gw.fingerprint,
            error: formatFriendlyMcpError(err, loginCommand),
            checkedAt: new Date().toISOString(),
          };
        }
      }
      throw err;
    } finally {
      triggerAutoCleanupSweep();
    }
  }

  function resolveGatewayAutoModel(probe, fallback = 'gemini-neon') {
    if (probe?.ok && Array.isArray(probe.models) && probe.models.length > 0) {
      if (fallback && probe.models.includes(fallback)) return fallback;
      return probe.models[0];
    }
    return fallback;
  }

  async function executeGatewayChat(payload, { gw: explicitGw, signal, onTextDelta, timeoutMs: reqTimeoutMs, modelExplicit = true } = {}) {
    const gw = explicitGw || getActiveGatewayConfig();
    if (!gw) {
      throw Object.assign(
        new Error('Gateway connection mode is not active.'),
        { code: 'GATEWAY_NOT_CONFIGURED', fromGateway: true },
      );
    }
    const isNativeTool = Boolean(payload?.native_search || payload?.native_youtube);
    const matchedProbe = lastGatewayProbe && lastGatewayProbe.fingerprint === gw.fingerprint && lastGatewayProbe.ok
      ? lastGatewayProbe
      : null;
    const effectiveModel =
      !modelExplicit && !isNativeTool
        ? gw.defaultModel && gw.defaultModel !== DEFAULT_WORKER_MODEL_AUTO
          ? gw.defaultModel
          : resolveGatewayAutoModel(matchedProbe, payload.model)
        : payload.model;
    const gwPayload = applyAskGeminiThinking({ ...payload, model: effectiveModel }, effectiveModel, { nativeTool: isNativeTool });
    return gatewayClient.runChatCompletion({
      url: gw.url,
      apiKey: gw.apiKey,
      payload: gwPayload,
      signal,
      timeoutMs: reqTimeoutMs ?? timeoutMs,
      onTextDelta,
    });
  }

  const {
    fetchLiveQuotaSnapshot,
    buildAccountStructuredState,
    handleGeminiQuota,
    runAccountLogin,
    handleGeminiAccount,
  } = createAccountToolHandlers({
    authManager,
    settingsStore,
    serverInstanceId,
    loginCommand,
    fetchGoogleUsageInfo,
    fetchGoogleSubscription,
    decodeUsageInfo,
    decodeSubscription,
    gatewayConfigFingerprint,
    getLastGatewayProbe: () => lastGatewayProbe,
    resolveGatewayAutoModel,
    resolveRequestRoute,
    assertRouteUnchanged,
    assertDirectAccountActionAllowed,
    probeActiveGateway,
  });

  const conversationActions = createConversationUiActions({
    authManager,
    settingsStore,
    serverInstanceId,
    assertDirectAccountActionAllowed,
    buildAccountStructuredState,
    listAllConversations,
    clearAllConversations,
    conversationAutoCleanup,
    autoCleanupAccountId,
    getActiveDirectTurns: () => activeDirectTurns,
    rpcTimeoutMs: HISTORY_RPC_TIMEOUT_MS,
    now,
  });

  if (directBridgeHooks && typeof directBridgeHooks === 'object') {
    directBridgeHooks.isBusy = () => conversationActions.isBusy();
    directBridgeHooks.onTurnStart = () => {
      activeDirectTurns += 1;
    };
    directBridgeHooks.onTurnEnd = () => {
      activeDirectTurns = Math.max(0, activeDirectTurns - 1);
    };
  }

  const privacyActions = createPrivacyUiActions({
    authManager,
    settingsStore,
    serverInstanceId,
    assertDirectAccountActionAllowed,
    buildAccountStructuredState,
    fetchGoogleHistory,
    updateGoogleHistory,
    fetchGoogleMemory,
    updateGoogleMemory,
    fetchGoogleWatermark,
    updateGoogleWatermark,
    now,
  });

  const antigravityActions = createAntigravityUiActions({
    routingManager,
    settingsStore,
    serverInstanceId,
    gatewayConfigFingerprint,
    resolveRequestRoute,
    probeActiveGateway,
    assertRouteUnchanged,
    buildAccountStructuredState,
    formatFriendlyMcpError,
    loginCommand,
    validateAntigravityGatewayUrl,
    authManager,
    env,
    directBridgeConfigPath: directBridgeConfigPath ?? resolveDirectBridgeConfigPath({ env }),
    probeDirectBridge,
    readDirectBridgeConfig,
    directBridgeSupervisor,
  });

  const {
    runAskGemini,
    runChatTurn,
    runGeminiSearch,
    runGeminiYoutube,
    handleAskGemini,
    handleGeminiSearch,
    handleGeminiYoutube,
  } = createChatToolHandlers({
    authManager,
    clientLabel,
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
    isConversationsBusy: () => conversationActions.isBusy(),
    onDirectTurnStart: () => {
      activeDirectTurns += 1;
    },
    onDirectTurnEnd: () => {
      activeDirectTurns = Math.max(0, activeDirectTurns - 1);
    },
    timeoutMs,
  });

  const {
    runGeminiGenerateImage,
    handleGeminiGenerateImage,
    runGeminiGenerateMusic,
    handleGeminiGenerateMusic,
    runGeminiGenerateVideo,
    handleGeminiGenerateVideo,
  } = createMediaToolHandlers({
    authManager,
    openTurn,
    uploadImages,
    downloadGeneratedImage,
    downloadGeneratedMusic,
    downloadGeneratedVideo,
    pollVideoTurn,
    videoPollIntervalMs,
    defaultOutputDir,
    defaultMusicOutputDir,
    defaultVideoOutputDir,
    effectiveDeleteConversation,
    imageBlobCache,
    gatewayClient,
    resolveRequestRoute,
    assertRouteUnchanged,
    timeoutMs,
  });

  const { handleGeminiAccountUiAction } = createAccountUiActionHandler({
    authManager,
    settingsStore,
    serverInstanceId,
    loginCommand,
    checkUpdates,
    enabledToolsSignature,
    emitToolsChanged,
    isGatewayModeActive,
    assertDirectAccountActionAllowed,
    probeActiveGateway,
    clearLastGatewayProbe: () => {
      lastGatewayProbe = null;
    },
    buildAccountStructuredState,
    fetchLiveQuotaSnapshot,
    runAccountLogin,
    handleGeminiAccount,
    historyStatusSnapshot: privacyActions.historyStatusSnapshot,
    memoryStatusSnapshot: privacyActions.memoryStatusSnapshot,
    watermarkStatusSnapshot: privacyActions.watermarkStatusSnapshot,
    handleHistoryCheck: privacyActions.handleHistoryCheck,
    handlePrivacyCheck: privacyActions.handlePrivacyCheck,
    handleSetHistory: privacyActions.handleSetHistory,
    handleSetMemory: privacyActions.handleSetMemory,
    handleSetWatermark: privacyActions.handleSetWatermark,
    conversationsStatusSnapshot: conversationActions.conversationsStatusSnapshot,
    clearConversationsSnapshot: conversationActions.clearSnapshot,
    handleCountConversations: conversationActions.handleCountConversations,
    handleClearAllConversations: conversationActions.handleClearAllConversations,
    antigravityRoutingSnapshot: antigravityActions.antigravityRoutingSnapshot,
    handleRefreshAntigravityRouting: antigravityActions.handleRefreshAntigravityRouting,
    handleEnableAntigravityRouting: antigravityActions.handleEnableAntigravityRouting,
    handleDisableAntigravityRouting: antigravityActions.handleDisableAntigravityRouting,
    conversationAutoCleanup,
    autoCleanupAccountId,
  });

  function featureDisabledResult(toolName) {
    const def = FEATURE_BY_TOOL[toolName];
    if (!def) return null;
    const state = settingsStore.readState();
    if (state.corrupt) {
      const code = state.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `[${code}] ${state.errorMessage || 'Settings file is unreadable or corrupt; reset settings in the Gemini App panel before running tools.'}`,
          },
        ],
      };
    }
    if (settingsStore.isToolEnabled(toolName, state)) return null;
    if (toolName === 'gemini_youtube') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: '[FEATURE_DISABLED] (NATIVE_YOUTUBE_DISABLED) YouTube Summary is disabled in Gemini App settings. Enable it in the Gemini App panel under Tool Routing (or set GEMINI_MCP_NATIVE_YOUTUBE=1 / --enable-youtube).',
          },
        ],
      };
    }
    if (toolName === 'ask_gemini') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `[FEATURE_DISABLED] ${def.label} is disabled in Gemini App settings. Enable it in the Gemini App panel under Worker Subagent.`,
          },
        ],
      };
    }
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `[FEATURE_DISABLED] ${def.label} is disabled in Gemini App settings. Enable it in the Gemini App panel under Tool Routing, or fall back to built-in tools.`,
        },
      ],
    };
  }

  async function callTool(name, args, { signal, clientSupportsMcpApps = false } = {}) {
    try {
      const disabled = featureDisabledResult(name);
      if (disabled) return disabled;
      if (name === 'ask_gemini') return await handleAskGemini(args, { signal });
      if (name === 'gemini_search') return await handleGeminiSearch(args, { signal });
      if (name === 'gemini_youtube') return await handleGeminiYoutube(args, { signal });
      if (name === 'gemini_generate_image') return await handleGeminiGenerateImage(args, { signal });
      if (name === 'gemini_generate_music') return await handleGeminiGenerateMusic(args, { signal });
      if (name === 'gemini_generate_video') return await handleGeminiGenerateVideo(args, { signal });
      if (name === 'gemini_quota') return await handleGeminiQuota(args, { signal });
      if (name === 'gemini_account') return await handleGeminiAccount(args, { signal });
      if (name === 'gemini_account_ui_action') {
        if (!clientSupportsMcpApps) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Tool `gemini_account_ui_action` is only available from an interactive MCP App UI.' }],
          };
        }
        return await handleGeminiAccountUiAction(args, { signal });
      }
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      };
    } catch (err) {
      const committed = err?.generationCommitted === true;
      const nonRetryable = committed || err?.retryable === false || isUnsupportedNativeToolError(err);
      const baseText = formatFriendlyMcpError(err, loginCommand, {
        surface: errorSurface,
        nativeToolTurn: name !== 'ask_gemini',
      });
      const text = committed
        ? `${baseText} (Generation already committed upstream; do not blindly retry.)`
        : baseText;
      return {
        isError: true,
        content: [{ type: 'text', text }],
        ...(nonRetryable
          ? { _meta: { retryable: false, ...(committed ? { generationCommitted: true } : {}) } }
          : {}),
      };
    }
  }

  function dispose() {
    authManager.dispose?.();
    try {
      Promise.resolve(directBridgeSupervisor?.dispose?.()).catch(() => {});
    } catch {}
  }

  return {
    get tools() {
      return getTools();
    },
    getTools,
    onToolsChanged,
    featureSettings: settingsStore,
    resources,
    readResource,
    callTool,
    dispose,
    runAskGemini,
    runChatTurn,
    runGeminiSearch,
    runGeminiYoutube,
    runGeminiGenerateImage,
    runGeminiGenerateMusic,
    runGeminiGenerateVideo,
    handleAskGemini,
    handleGeminiSearch,
    handleGeminiYoutube,
    handleGeminiGenerateImage,
    handleGeminiGenerateMusic,
    handleGeminiGenerateVideo,
    handleGeminiQuota,
    handleGeminiAccount,
    handleGeminiAccountUiAction,
    loadLocalOrInlineFileParts,
    loadLocalOrInlineFilePartsAsync,
    loadLocalOrInlineImageParts,
    loadLocalOrInlineImagePartsAsync,
    loadLocalOrInlineDocumentParts,
    loadLocalOrInlineDocumentPartsAsync,
    createAttachmentByteBudget,
    createImageCache: createValidatedImageCache,
    formatError: (err, opts) => formatFriendlyMcpError(err, loginCommand, { surface: errorSurface, ...(opts || {}) }),
  };
}
