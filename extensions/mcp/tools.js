import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { NativeDirectProvider } from '../../src/native-provider.mjs';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.mjs';
import {
  runNativeImageGeneration,
  downloadGeneratedImage as defaultDownloadGeneratedImage,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-image-generation.mjs';
import {
  runNativeMusicGeneration,
  downloadGeneratedMusic as defaultDownloadGeneratedMusic,
} from '../../src/gateway/native-music-generation.mjs';
import {
  runNativeVideoGeneration,
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-video-generation.mjs';
import { automaticRecoveryKind } from '../../src/gateway/automatic-recovery.mjs';
import { FREE_TIER_MODELS, MODEL_MODES, MODEL_SPECS, canonicalModel, freeTierEffectiveModel, temporaryChatForMode } from '../../src/openai-contract.mjs';
import {
  deleteNativeConversation as defaultDeleteNativeConversation,
  listAllNativeConversations as defaultListAllNativeConversations,
  clearAllNativeConversations as defaultClearAllNativeConversations,
} from '../../src/gateway/native-conversation-cleanup.mjs';
import { createConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.mjs';
import { parseOptOutBooleanEnv } from '../../src/gateway/continuation-turn.mjs';
import {
  createValidatedImageCache,
} from '../../src/image-input.mjs';
import {
  detectImageMime,
  readLocalImageBounded,
  readLocalImageBoundedAsync,
  validateImageEntryList,
  parseImageEntry,
  createAttachmentByteBudget,
  consumeAttachmentBytes,
  loadLocalOrInlineImageParts,
  loadLocalOrInlineImagePartsAsync,
  validateDocumentEntryList,
  parseDocumentEntry,
  loadLocalOrInlineDocumentParts,
  loadLocalOrInlineDocumentPartsAsync,
  loadReferenceImagesAsync,
  preflightGeneratedImageOutputPath,
  saveGeneratedMediaFile,
  saveGeneratedImageFile,
} from './tools-attachments.js';
import { createAntigravityUiActions } from './tools-antigravity.js';

export {
  preflightGeneratedImageOutputPath,
  saveGeneratedMediaFile,
  saveGeneratedImageFile,
} from './tools-attachments.js';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import {
  fetchGoogleSubscription as defaultFetchGoogleSubscription,
  fetchGoogleHistory as defaultFetchGoogleHistory,
  updateGoogleHistory as defaultUpdateGoogleHistory,
  fetchGoogleMemory as defaultFetchGoogleMemory,
  updateGoogleMemory as defaultUpdateGoogleMemory,
} from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo, sortQuotaUsageRows } from '../../src/gateway/quota.mjs';
import {
  decodeSubscription as defaultDecodeSubscription,
  isNeonExcludedTier,
  isModelExcludedForTier,
  isStandardImageTier,
  isHighResImageTier,
} from '../../src/gateway/subscription.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import {
  buildMcpToolDefinitions,
  normalizeAskGeminiArgs,
  applyAskGeminiThinking,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  formatMcpCitationsMarkdown,
  MAX_MCP_TOOL_IMAGES,
} from '../../src/gateway/mcp-core.mjs';
import { formatQuotaDisplay, SUBSCRIPTION_LABELS } from '../pi/provider.js';
import {
  ACCOUNT_APP_URI,
  ACCOUNT_APP_MIME_TYPE,
  ACCOUNT_APP_RESOURCE,
  renderAccountAppHtml,
} from './account-app.js';
import {
  ALLOWED_CONNECTION_MODES,
  ALLOWED_WORKER_DEFAULT_MODELS,
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
  DEFAULT_WORKER_MODEL_AUTO,
  FEATURE_BY_TOOL,
  FEATURE_DEFINITIONS,
  SAFE_GATEWAY_MODEL_RE,
  createMcpFeatureSettingsStore,
  normalizeConnectionMode,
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
import { createUpdateChecker } from '../../src/gateway/update-check.mjs';

const DEFAULT_TIMEOUT_MS = 180_000;
const STREAM_PREFIX_BYTES = 2048;
const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));
// Gemini History (field 5, explicit confirmed ON/OFF) & Memory (field 78, explicit confirmed OFF):
// Direct OAuth UI-only checks with 30s throttle, bounded deadlines, and memory-only snapshots.
const HISTORY_RPC_TIMEOUT_MS = 15_000;
const HISTORY_CHECK_THROTTLE_MS = 30_000;
const HISTORY_CHECK_DEADLINE_MS = 15_000;
const PREFERENCE_WRITE_DEADLINE_MS = 30_000;

const ACCOUNT_UI_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
});
const ACCOUNT_ENTRYPOINT_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Gemini App' },
      { type: 'global', title: 'Gemini App' },
    ],
  },
});

function buildStandaloneToolDefinitions({ includeYoutube = false, gatewayMode = false } = {}) {
  const base = buildMcpToolDefinitions({
    allowLocalImagePaths: true,
    allowOutputPath: true,
    includeYoutube,
    models: ALLOWED_DIRECT_MODELS,
  }).map((tool) => {
    if (tool.name === 'gemini_quota') {
      return Object.freeze({ ...tool, _meta: ACCOUNT_UI_META });
    }
    if (gatewayMode && tool.name === 'ask_gemini') {
      const nextProps = {
        ...tool.inputSchema.properties,
        model: {
          type: 'string',
          description: 'Model ID supported by the configured Gateway (omit to use the Gateway default model).',
        },
      };
      return Object.freeze({
        ...tool,
        inputSchema: { ...tool.inputSchema, properties: nextProps },
      });
    }
    return tool;
  });
  return Object.freeze([
    ...base,
    Object.freeze({
      name: 'gemini_account',
      description: 'Open the Gemini App account/quota panel, check status/quota, or start/cancel OAuth sign-in.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'refresh_quota', 'login', 'cancel_login'],
            description: '"status" (default), "login", "refresh_quota", or "cancel_login".',
          },
          flow_id: {
            type: 'string',
            description: 'Pending sign-in flow ID from action="login".',
          },
          refresh_quota: {
            type: 'boolean',
            description: 'Fetch live quota windows with status.',
          },
        },
      },
      _meta: ACCOUNT_ENTRYPOINT_META,
    }),
    Object.freeze({
      name: 'gemini_account_ui_action',
      description: 'App-UI-only account/settings actions.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'poll',
              'refresh_quota',
              'login',
              'complete_callback',
              'cancel_login',
              'logout',
              'accept_terms',
              'set_feature',
              'set_default_model',
              'reset_features',
              'set_connection_mode',
              'save_gateway_config',
              'test_gateway_connection',
              'clear_gateway_config',
              'check_history',
              'check_privacy',
              'set_history',
              'set_memory',
              'count_conversations',
              'clear_all_conversations',
              'check_updates',
              'enable_antigravity_routing',
              'disable_antigravity_routing',
              'refresh_antigravity_routing',
            ],
          },
          manual: { type: 'boolean' },
          accept_terms: { type: 'boolean' },
          confirmed: { type: 'boolean' },
          force: { type: 'boolean' },
          expected_account_epoch: { type: 'integer', minimum: 0 },
          expected_server_instance_id: { type: 'string' },
          expected_connection_mode: {
            type: 'string',
            enum: ALLOWED_CONNECTION_MODES,
          },
          expected_gateway_fingerprint: { type: 'string' },
          expected_managed_fingerprint: { type: 'string' },
          expected_ownership_state: { type: 'string' },
          flow_id: { type: 'string' },
          callback_url: { type: 'string' },
          feature: {
            type: 'string',
            enum: FEATURE_DEFINITIONS.map((f) => f.id),
          },
          enabled: { type: 'boolean' },
          model: gatewayMode
            ? { type: 'string' }
            : {
                type: 'string',
                enum: ALLOWED_WORKER_DEFAULT_MODELS,
              },
          connection_mode: {
            type: 'string',
            enum: ALLOWED_CONNECTION_MODES,
          },
          gateway_url: { type: 'string' },
          gateway_api_key: { type: 'string' },
          clear_api_key: { type: 'boolean' },
          test_connection: { type: 'boolean' },
        },
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    }),
  ]);
}

function eligibleModelsForTier(tier, subscriptionRpc) {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'free') return FREE_TIER_MODELS.filter((model) => ALLOWED_DIRECT_MODELS.includes(model));
  if (confirmed === 'unknown') return [];
  return ALLOWED_DIRECT_MODELS.filter((model) => !isModelExcludedForTier(model, confirmed));
}

function autoResolvedModelForTier(tier, subscriptionRpc) {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'unknown') return null;
  if (confirmed === 'free') return FREE_TIER_MODELS[0];
  return isModelExcludedForTier('gemini-neon', confirmed) ? 'gemini-helium' : 'gemini-neon';
}

function toStructuredQuotaRows(usageInfo) {
  if (!Array.isArray(usageInfo?.usageRows)) return [];
  return sortQuotaUsageRows(usageInfo.usageRows).slice(0, 32).map((row) => {
    const hasPct = typeof row?.providerPercent === 'number' && Number.isFinite(row.providerPercent);
    const usedPercent = hasPct ? Math.max(0, Math.min(100, Math.round(row.providerPercent))) : null;
    const remainingPercent = usedPercent === null ? null : Math.max(0, Math.min(100, 100 - usedPercent));
    return {
      label: typeof row?.label === 'string' && row.label ? row.label : 'Usage window',
      remainingPercent,
      usedPercent,
      resetText: typeof row?.providerTimestamp === 'string' && row.providerTimestamp ? row.providerTimestamp : null,
      valueText: remainingPercent === null ? 'N/A' : null,
    };
  });
}

function splitCompleteCodePoints(str) {
  if (!str) return { ready: '', trailing: '' };
  const last = str.charCodeAt(str.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    const head = str.slice(0, -1);
    return {
      ready: head.isWellFormed() ? head : head.toWellFormed(),
      trailing: str.slice(-1),
    };
  }
  return {
    ready: str.isWellFormed() ? str : str.toWellFormed(),
    trailing: '',
  };
}

export const MCP_TOOL_DEFINITIONS = buildStandaloneToolDefinitions({
  includeYoutube: false,
});

export function parseMcpNativeYoutubeEnv(raw) {
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw Object.assign(
    new Error('Invalid GEMINI_MCP_NATIVE_YOUTUBE value; expected "0" or "1".'),
    { code: 'INVALID_NATIVE_YOUTUBE' },
  );
}

function formatFriendlyMcpError(err, loginCommand = 'npx mcp-gemini-app login') {
  const code = err?.code || '';
  if (code === 'MCP_AUTH_REQUIRED') {
    return `[MCP_AUTH_REQUIRED] ${err.message}`;
  }
  if (err?.fromGateway === true) {
    const msg = err?.publicMessage || err?.message || 'Gateway request failed.';
    return code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
  }
  if (
    code === 'NATIVE_PERMISSION_OR_AUTH' ||
    code === 'NATIVE_AUTH_REJECTED' ||
    code === 'NATIVE_PERMISSION_REJECTED' ||
    code === 'OAUTH_REFRESH_FAILED' ||
    code === 'QUOTA_AUTH_REJECTED'
  ) {
    return `Google authentication failed (${code}). Run \`${loginCommand}\` to sign in again.`;
  }
  if (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'QUOTA_RATE_LIMITED') {
    return `Google Gemini quota exhausted or rate-limited (${code}). Try \`gemini-helium\` or wait for quota reset.`;
  }
  if (code === 'MODEL_DOWNGRADE_REJECTED') {
    return `Google downgraded the requested model to Auto (${code}). Ensure Gemini History is enabled at https://myactivity.google.com/product/gemini (Google forces Auto when History is off), check account plan eligibility, or use \`gemini-auto\`.`;
  }
  const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    const detail = upstreamMessage ? ` (upstream: ${upstreamMessage})` : '';
    return `Google rejected the request (${code})${detail}. Check account/model eligibility, or if native Gemini Terms of Service have not been accepted yet, open "Troubleshooting & Gemini Terms" in the Gemini App panel or reconnect with \`${loginCommand} --accept-terms\`.`;
  }
  const msg = err?.publicMessage || err?.message || String(err || 'Unknown error');
  const base = code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
  return upstreamMessage ? `${base} (upstream: ${upstreamMessage})` : base;
}

const MAX_INLINE_MCP_IMAGE_BYTES = 512 * 1024;

export function createMcpToolHandlers({
  authManager,
  clientLabel = 'mcp-gemini-app',
  loginCommand = 'npx mcp-gemini-app login',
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
  const usageFetch = fetchGoogleUsageInfo || defaultFetchGoogleUsageInfo;
  const subFetch = fetchGoogleSubscription || (fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscription);
  const historyFetch = fetchGoogleHistory || defaultFetchGoogleHistory;
  const historyUpdate = updateGoogleHistory || defaultUpdateGoogleHistory;
  const memoryFetch = fetchGoogleMemory || defaultFetchGoogleMemory;
  const memoryUpdate = updateGoogleMemory || defaultUpdateGoogleMemory;
  // Gemini History and Memory snapshots live in memory only, scoped to one Direct account epoch.
  let historySnapshot = null; // { accountEpoch, enabled: boolean|null, checkedAt: string }
  let historyBusy = false;
  let historyAttempt = null; // { accountEpoch, at } — throttles repeat Google reads
  let memorySnapshot = null; // { accountEpoch, enabled: boolean|null, checkedAt: string }
  let memoryBusy = false;
  let memoryAttempt = null; // { accountEpoch, at } — throttles repeat Google reads
  let conversationsSnapshot = null; // { accountEpoch, checked, count, truncated, checkedAt, lastClear }
  let conversationsBusy = false;
  let activeDirectTurns = 0;
  if (directBridgeHooks && typeof directBridgeHooks === 'object') {
    directBridgeHooks.isBusy = () => conversationsBusy;
    directBridgeHooks.onTurnStart = () => {
      activeDirectTurns += 1;
    };
    directBridgeHooks.onTurnEnd = () => {
      activeDirectTurns = Math.max(0, activeDirectTurns - 1);
    };
  }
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
  let accountStateSeq = 0;
  let lastGatewayProbe = null;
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

  function resolveGatewayAllowedModels(rawModel) {
    if (typeof rawModel !== 'string' || !rawModel.trim()) return ALLOWED_DIRECT_MODELS;
    const trimmed = canonicalModel(rawModel.trim());
    if (ALLOWED_DIRECT_MODELS.includes(trimmed)) return ALLOWED_DIRECT_MODELS;
    if (SAFE_GATEWAY_MODEL_RE.test(trimmed)) return [...ALLOWED_DIRECT_MODELS, trimmed];
    return ALLOWED_DIRECT_MODELS;
  }

  function toDataUrlList(refImages) {
    if (!Array.isArray(refImages) || !refImages.length) return [];
    return refImages.map((img) => `data:${img.mimeType};base64,${img.data.toString('base64')}`);
  }

  async function callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true } = {}) {
    if (conversationsBusy) {
      throw Object.assign(
        new Error('Cannot start a direct Gemini generation while Clear ALL conversations is running; retry once cleanup completes.'),
        { code: 'CONVERSATIONS_BUSY', status: 409 },
      );
    }
    activeDirectTurns += 1;
    try {
      return await callDirectNativeInner(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
    } finally {
      activeDirectTurns = Math.max(0, activeDirectTurns - 1);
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
      loadImages: () => [],
      loadDocuments: () => [],
      deferThinking: true,
    });
    let imageCache;
    let loadedAttachmentsAsync = false;
    if (args?.images !== undefined || args?.documents !== undefined) {
      const imgList = validateImageEntryList(args?.images);
      const docList = validateDocumentEntryList(args?.documents);
      if ((imgList?.length ?? 0) + (docList?.length ?? 0) > MAX_MCP_TOOL_IMAGES) {
        throw Object.assign(
          new Error(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined images and PDF documents)`),
          { code: 'IMAGE_COUNT_EXCEEDED' },
        );
      }
      imageCache = createValidatedImageCache();
      const byteBudget = createAttachmentByteBudget();
      const preloadedImages = imgList
        ? await loadLocalOrInlineImagePartsAsync(imgList, { imageCache, byteBudget })
        : [];
      const preloadedDocuments = docList
        ? await loadLocalOrInlineDocumentPartsAsync(docList, { imageCache, byteBudget })
        : [];
      loadedAttachmentsAsync = true;
      if (preloadedImages.length > 0 || preloadedDocuments.length > 0) {
        payload = normalizeAskGeminiArgs(args, {
          allowedModels,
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

  async function fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs } = {}) {
    const quotaTimeoutMs = reqTimeoutMs ?? 10_000;
    const cred = await authManager.getValidCredential({ signal });
    const fetchSubOnly = async (accessToken) => {
      if (!subFetch) return { subscriptionInfo: null, subAuthRejected: false };
      try {
        const res = await subFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs });
        if (res?.payload) {
          try {
            return { subscriptionInfo: decodeSubscription(res.payload), subAuthRejected: false };
          } catch {}
        }
        return { subscriptionInfo: null, subAuthRejected: false };
      } catch (err) {
        if (signal?.aborted) throw err;
        return { subscriptionInfo: null, subAuthRejected: err?.code === 'SUBSCRIPTION_AUTH_REJECTED' };
      }
    };
    const fetchOnce = async (accessToken) => {
      const [usageResult, subOutcome] = await Promise.all([
        usageFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs }).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        ),
        fetchSubOnly(accessToken),
      ]);
      if (!usageResult.ok) throw usageResult.error;
      const usageInfo = decodeUsageInfo(usageResult.value.payload);
      return { usageInfo, subscriptionInfo: subOutcome.subscriptionInfo, subAuthRejected: subOutcome.subAuthRejected };
    };
    let quota;
    let refreshedOnce = false;
    try {
      quota = await fetchOnce(cred.access);
    } catch (err) {
      if (err?.code === 'QUOTA_AUTH_REJECTED' && !signal?.aborted) {
        refreshedOnce = true;
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          expectedAccountEpoch: cred.accountEpoch,
        });
        quota = await fetchOnce(refreshed.access);
      } else {
        throw err;
      }
    }
    if (quota.subAuthRejected && !refreshedOnce && !signal?.aborted) {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      const retrySub = await fetchSubOnly(refreshed.access);
      quota = { ...quota, subscriptionInfo: retrySub.subscriptionInfo };
    }
    const liveTier = quota.subscriptionInfo?.tier;
    if (typeof liveTier === 'string' && liveTier && liveTier !== 'unknown') {
      authManager.recordVerifiedSubscription?.(liveTier, { expectedAccountEpoch: cred.accountEpoch });
    }
    return { ...quota, accountEpoch: cred.accountEpoch };
  }

  function buildAccountStructuredState({
    quota = null,
    quotaError = null,
    quotaErrorEpoch = undefined,
    gatewayProbe = undefined,
    gatewayError = null,
    notice = null,
    noticeKind = 'info',
    errorMessage = null,
    includeLoginUrl = false,
    settingsState: explicitSettingsState = null,
  } = {}) {
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl }) : { signedIn: false };
    const settingsState = explicitSettingsState || settingsStore.readState();
    const featuresSnap = settingsStore.snapshotForUi();
    const connectionMode = settingsState.corrupt ? CONNECTION_MODE_DIRECT : settingsState.connectionMode;
    const activeGwFingerprint = gatewayConfigFingerprint(settingsState.gateway);
    const candidateProbe = gatewayProbe !== undefined ? gatewayProbe : lastGatewayProbe;
    const matchedGatewayProbe = Boolean(
      candidateProbe &&
      activeGwFingerprint &&
      candidateProbe.fingerprint === activeGwFingerprint,
    )
      ? candidateProbe
      : null;
    const gatewayStatus = {
      configured: Boolean(settingsState.gateway?.url),
      url: settingsState.gateway?.url || null,
      hasApiKey: Boolean(settingsState.gateway?.apiKey),
      apiKeyMask: featuresSnap.gateway?.apiKeyMask || null,
      defaultModel: settingsState.gateway?.defaultModel || DEFAULT_WORKER_MODEL_AUTO,
      autoResolvedModel: matchedGatewayProbe?.ok
        ? resolveGatewayAutoModel(matchedGatewayProbe, 'gemini-neon')
        : null,
      connected: Boolean(matchedGatewayProbe?.ok),
      models: matchedGatewayProbe?.ok && Array.isArray(matchedGatewayProbe.models) ? matchedGatewayProbe.models : [],
      routableModels: matchedGatewayProbe?.ok && Array.isArray(matchedGatewayProbe.routableModels)
        ? matchedGatewayProbe.routableModels
        : null,
      mcpAvailable: matchedGatewayProbe?.ok ? Boolean(matchedGatewayProbe.mcpAvailable) : null,
      mcpNote: matchedGatewayProbe?.ok ? (matchedGatewayProbe.mcpNote || null) : null,
      quotaParsed: matchedGatewayProbe?.ok ? (matchedGatewayProbe.quotaParsed || null) : null,
      quotaUpdatedAt: matchedGatewayProbe?.ok ? (matchedGatewayProbe.checkedAt || null) : null,
      error: gatewayError || (matchedGatewayProbe && !matchedGatewayProbe.ok ? (matchedGatewayProbe.error || null) : null),
    };
    const suppressDirectIdentity = connectionMode === CONNECTION_MODE_GATEWAY || settingsState.corrupt;
    if (suppressDirectIdentity) {
      return {
        stateSeq: ++accountStateSeq,
        serverInstanceId,
        connectionMode,
        directAccountPreserved: Boolean(st.signedIn),
        gateway: gatewayStatus,
        signedIn: false,
        readOnlyExternal: false,
        accountEpoch: 0,
        accountEmail: null,
        termsAccepted: false,
        termsVersion: null,
        termsAcceptedAt: null,
        subscriptionTier: 'unknown',
        tierLabel: 'Unknown',
        tierConfirmed: false,
        availableModels: [...ALLOWED_DIRECT_MODELS],
        eligibleModels: [],
        autoResolvedModel: null,
        quotaIncluded: false,
        quotaRows: [],
        quotaError: null,
        quotaUpdatedAt: null,
        pendingLogin: null,
        lastLoginOutcome: null,
        features: featuresSnap,
        ...(notice ? { notice, noticeKind } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      };
    }
    const quotaMatchesEpoch = Boolean(
      quota &&
      st.signedIn &&
      (st.accountEpoch === undefined || quota.accountEpoch === undefined || quota.accountEpoch === st.accountEpoch),
    );
    const matchedQuota = quotaMatchesEpoch ? quota : null;
    const quotaErrorMatchesEpoch = Boolean(
      quotaError &&
      st.signedIn &&
      (st.accountEpoch === undefined || quotaErrorEpoch === undefined || quotaErrorEpoch === st.accountEpoch),
    );
    const matchedQuotaError = quotaErrorMatchesEpoch ? quotaError : null;
    const quotaIncluded = Boolean(matchedQuota || matchedQuotaError);
    const tier = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? matchedQuota.subscriptionInfo.tier
      : (st.subscriptionTier || 'unknown');
    const subRpc = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? 'GetUserStatus'
      : (st.subscriptionRpc || null);
    const tierLabel = SUBSCRIPTION_LABELS[tier] || (tier === 'unknown' ? 'Unknown' : tier);
    const derivedError =
      errorMessage ||
      (!notice && !st.signedIn && !st.pendingLogin && st.lastLoginOutcome && (st.lastLoginOutcome.state === 'failed' || st.lastLoginOutcome.state === 'expired')
        ? st.lastLoginOutcome.errorMessage || 'Google OAuth sign-in did not complete.'
        : null);
    return {
      stateSeq: ++accountStateSeq,
      serverInstanceId,
      connectionMode,
      directAccountPreserved: Boolean(st.signedIn),
      gateway: gatewayStatus,
      signedIn: Boolean(st.signedIn),
      readOnlyExternal: Boolean(st.readOnlyExternal),
      accountEpoch: typeof st.accountEpoch === 'number' ? st.accountEpoch : 0,
      accountEmail: st.signedIn && typeof st.accountEmail === 'string' && st.accountEmail ? st.accountEmail : null,
      termsAccepted: Boolean(st.signedIn && st.termsAccepted),
      termsVersion: st.signedIn && typeof st.termsVersion === 'number' ? st.termsVersion : null,
      termsAcceptedAt: st.signedIn && typeof st.termsAcceptedAt === 'string' ? st.termsAcceptedAt : null,
      subscriptionTier: tier,
      tierLabel,
      tierConfirmed: subRpc === 'GetUserStatus' && tier !== 'unknown',
      availableModels: [...ALLOWED_DIRECT_MODELS],
      eligibleModels: st.signedIn ? eligibleModelsForTier(tier, subRpc) : [],
      autoResolvedModel: st.signedIn ? autoResolvedModelForTier(tier, subRpc) : null,
      quotaIncluded,
      quotaRows: matchedQuota ? toStructuredQuotaRows(matchedQuota.usageInfo) : [],
      quotaError: matchedQuotaError || null,
      quotaUpdatedAt: matchedQuota ? new Date().toISOString() : null,
      pendingLogin: st.pendingLogin || null,
      lastLoginOutcome: st.lastLoginOutcome || null,
      features: featuresSnap,
      ...(notice ? { notice, noticeKind } : {}),
      ...(derivedError ? { errorMessage: derivedError } : {}),
    };
  }

  async function runGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const route = resolveRequestRoute();
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeout;
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const gw = route.gateway;
      const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_IMAGE_GEN_REFERENCE_IMAGES);
      if (args?.images !== undefined) assertRouteUnchanged(route);
      const explicitModel = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : null;
      const normalized = normalizeGeminiGenerateImageArgs(
        { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
        {
          allowOutputPath: true,
          allowAutoModel: true,
          defaultModel: explicitModel || 'nano-banana',
          loadReferenceImages: (items) => items,
        },
      );
      const refDataUrls = toDataUrlList(normalized.images);
      const generated = await gatewayClient.runImageGeneration({
        url: gw.url,
        apiKey: gw.apiKey,
        body: {
          prompt: normalized.prompt,
          ...(explicitModel ? { model: normalized.model } : {}),
          ...(normalized.aspectRatio ? { aspect_ratio: normalized.aspectRatio } : {}),
          ...(args?.quality !== undefined ? { quality: normalized.quality } : {}),
          response_format: 'b64_json',
          ...(refDataUrls.length ? { images: refDataUrls } : {}),
        },
        signal,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
      });
      return {
        ...generated,
        outputPath: normalized.outputPath,
      };
    }
    const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_IMAGE_GEN_REFERENCE_IMAGES);
    if (args?.images !== undefined) assertRouteUnchanged(route);
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'nano-banana';
    const requestedModel = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : defaultModel;
    const normalized = normalizeGeminiGenerateImageArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      {
        allowOutputPath: true,
        allowAutoModel: true,
        defaultModel: requestedModel,
        loadReferenceImages: (items) => items,
      },
    );
    const assertDirectImageQualityEligible = (quality, credential) => {
      if (quality !== 'high') return;
      const tier = credential?.subscriptionRpc === 'GetUserStatus' ? credential.subscriptionTier : 'unknown';
      if (isHighResImageTier(tier)) return;
      if (isStandardImageTier(tier)) {
        throw Object.assign(
          new Error(
            `Image quality "high" requires a confirmed Google AI Pro or Ultra account; current account is confirmed "${tier}". Use quality="standard" or "auto" instead.`,
          ),
          { code: 'IMAGE_QUALITY_REQUIRES_PRO', status: 403 },
        );
      }
      throw Object.assign(
        new Error(
          'Image quality "high" requires a confirmed Google AI Pro or Ultra subscription; current account tier is unconfirmed. Refresh sign-in or use quality="auto".',
        ),
        { code: 'IMAGE_QUALITY_TIER_UNCONFIRMED', status: 403 },
      );
    };

    const refreshSameAccountCred = async () =>
      await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });

    const refreshDownloadAccessToken = async () => (await refreshSameAccountCred()).access;

    const runOnce = (credential, allowDownloadRefresh) => {
      assertDirectImageQualityEligible(normalized.quality, credential);
      return runNativeImageGeneration(credential.access, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        accountId: credential.accountKey || 'mcp',
        blobCache: imageBlobCache,
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshDownloadAccessToken } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        downloadImage: downloadGeneratedImage,
      });
    };

    let result;
    try {
      result = await runOnce(cred, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const refreshedCred = await refreshSameAccountCred();
        result = await runOnce(refreshedCred, false);
      } else {
        throw err;
      }
    }

    const first = result.images[0];
    return {
      data: first.data,
      mimeType: first.mimeType,
      width: first.width,
      height: first.height,
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      ...(first.imageId ? { imageId: first.imageId } : {}),
      ...(first.generator ? { generator: first.generator } : {}),
    };
  }

  async function handleGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    if (typeof args?.output_path === 'string' && args.output_path.trim()) {
      preflightGeneratedImageOutputPath(args.output_path.trim());
    }
    const generated = await runGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    try {
      savedPath = await saveGeneratedImageFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultOutputDir,
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
      throw saveErr;
    }
    const dimPrefix = generated.width && generated.height ? `${generated.width}x${generated.height} ` : '';
    const lines = [
      `Generated image saved to: ${savedPath}`,
      `Dimensions: ${dimPrefix}(${generated.mimeType}, ${generated.data.length} bytes)`.replace('Dimensions: (', 'Image: ('),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (generated.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.data.toString('base64'),
        mimeType: generated.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        mimeType: generated.mimeType,
        width: generated.width,
        height: generated.height,
        bytes: generated.data.length,
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs, allowModel = false } = {}) {
    const route = resolveRequestRoute();
    const effectiveTimeoutMs = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const gw = route.gateway;
      const normalized = normalizeGeminiGenerateMusicArgs(
        args,
        {
          allowOutputPath: true,
          allowModel,
          allowAutoModel: true,
          defaultModel: 'lyria',
        },
      );
      const generated = await gatewayClient.runMusicGeneration({
        url: gw.url,
        apiKey: gw.apiKey,
        body: {
          prompt: normalized.prompt,
          format: normalized.format,
          include_cover: normalized.includeCover,
          ...(allowModel && args?.model ? { model: normalized.model } : {}),
        },
        signal,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
      });
      return {
        ...generated,
        outputPath: normalized.outputPath,
        coverOutputPath: normalized.coverOutputPath,
      };
    }
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'lyria';
    const normalized = normalizeGeminiGenerateMusicArgs(
      args,
      {
        allowOutputPath: true,
        allowModel,
        allowAutoModel: true,
        defaultModel,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken, allowDownloadRefresh) =>
      runNativeMusicGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        openTurn,
        downloadMusic: downloadGeneratedMusic,
        downloadCover: downloadGeneratedImage,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.tracks[0];
    return {
      data: first.data,
      format: first.format,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.cover ? { cover: first.cover } : {}),
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      coverOutputPath: normalized.coverOutputPath,
    };
  }

  async function handleGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const preflightOut = typeof args?.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightCover = typeof args?.cover_output_path === 'string' && args.cover_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.cover_output_path.trim())
      : null;
    if (preflightOut && preflightCover && preflightOut === preflightCover) {
      throw Object.assign(new Error('`output_path` and `cover_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Music generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    try {
      savedPath = await saveGeneratedMediaFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultMusicOutputDir,
        { filenamePrefix: 'gemini-music', mediaLabel: 'music', saveErrorCode: 'MUSIC_SAVE_FAILED' },
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
      throw saveErr;
    }
    let savedCoverPath = null;
    let coverWarning = null;
    if (generated.cover && (generated.coverOutputPath || args?.include_cover === true)) {
      try {
        savedCoverPath = await saveGeneratedMediaFile(
          generated.cover.data,
          generated.cover.mimeType,
          generated.coverOutputPath,
          defaultMusicOutputDir,
          { filenamePrefix: 'gemini-music-cover', mediaLabel: 'cover art', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (coverSaveErr) {
        // Supplemental cover save failure must never discard or obscure the saved primary track.
        coverWarning = `Failed to save optional cover art: ${coverSaveErr?.message || coverSaveErr}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const lines = [
      `Generated music track saved to: ${savedPath}`,
      `Track: ${generated.filename} (${generated.mimeType}, ${generated.data.length} bytes${durSec ? `, ${durSec}` : ''})`,
      ...(savedCoverPath
        ? [
            `Cover art saved to: ${savedCoverPath}${
              generated.cover.width && generated.cover.height
                ? ` (${generated.cover.width}x${generated.cover.height})`
                : ''
            }`,
          ]
        : []),
      ...(coverWarning ? [`Warning: ${coverWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (generated.cover && generated.cover.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.cover.data.toString('base64'),
        mimeType: generated.cover.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedCoverPath ? { coverPath: savedCoverPath } : {}),
        ...(coverWarning ? { coverWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs, allowModel = false } = {}) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const route = resolveRequestRoute();
    const effectiveTimeoutMs = reqTimeoutMs ?? Math.max(timeoutMs, DEFAULT_VIDEO_GEN_TIMEOUT_MS);
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const gw = route.gateway;
      const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_VIDEO_GEN_REFERENCE_IMAGES);
      if (args?.images !== undefined) assertRouteUnchanged(route);
      const normalized = normalizeGeminiGenerateVideoArgs(
        { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
        {
          allowOutputPath: true,
          allowModel,
          defaultModel: 'veo',
          loadReferenceImages: (items) => items,
        },
      );
      const refDataUrls = toDataUrlList(normalized.images);
      const generated = await gatewayClient.runVideoGeneration({
        url: gw.url,
        apiKey: gw.apiKey,
        body: {
          prompt: normalized.prompt,
          ...(allowModel && args?.model ? { model: normalized.model } : {}),
          aspect_ratio: normalized.aspectRatio,
          format: normalized.format,
          include_thumbnail: normalized.includeThumbnail,
          ...(refDataUrls.length ? { images: refDataUrls } : {}),
        },
        signal,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
      });
      return {
        ...generated,
        outputPath: normalized.outputPath,
        thumbnailOutputPath: normalized.thumbnailOutputPath,
      };
    }
    const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_VIDEO_GEN_REFERENCE_IMAGES);
    if (args?.images !== undefined) assertRouteUnchanged(route);
    const cred = await authManager.getValidCredential({ signal });
    const normalized = normalizeGeminiGenerateVideoArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      {
        allowOutputPath: true,
        allowModel,
        defaultModel: 'veo',
        loadReferenceImages: (items) => items,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken, allowDownloadRefresh) =>
      runNativeVideoGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        pollTurn: pollVideoTurn,
        downloadVideo: downloadGeneratedVideo,
        downloadThumbnail: downloadGeneratedImage,
        deleteConversation: effectiveDeleteConversation,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-commit auth failures; never replay a committed Veo job.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.videos[0];
    return {
      data: first.data,
      format: first.format,
      aspectRatio: first.aspectRatio || normalized.aspectRatio,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.width ? { width: first.width } : {}),
      ...(first.height ? { height: first.height } : {}),
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.thumbnail ? { thumbnail: first.thumbnail } : {}),
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      thumbnailOutputPath: normalized.thumbnailOutputPath,
    };
  }

  async function handleGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const preflightOut = typeof args?.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightThumb = typeof args?.thumbnail_output_path === 'string' && args.thumbnail_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.thumbnail_output_path.trim())
      : null;
    if (preflightOut && preflightThumb && preflightOut === preflightThumb) {
      throw Object.assign(new Error('`output_path` and `thumbnail_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    const isGif = generated.format === 'gif';
    try {
      savedPath = await saveGeneratedMediaFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultVideoOutputDir,
        { filenamePrefix: isGif ? 'gemini-gif' : 'gemini-video', mediaLabel: isGif ? 'GIF' : 'video', saveErrorCode: 'VIDEO_SAVE_FAILED' },
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
      throw saveErr;
    }
    let savedThumbnailPath = null;
    let thumbnailWarning = null;
    if (generated.thumbnail && (generated.thumbnailOutputPath || args?.include_thumbnail === true)) {
      try {
        savedThumbnailPath = await saveGeneratedMediaFile(
          generated.thumbnail.data,
          generated.thumbnail.mimeType,
          generated.thumbnailOutputPath,
          defaultVideoOutputDir,
          { filenamePrefix: 'gemini-video-thumb', mediaLabel: 'thumbnail', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (thumbSaveErr) {
        thumbnailWarning = `Failed to save optional thumbnail: ${thumbSaveErr?.message || thumbSaveErr}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const dims = generated.width && generated.height ? `${generated.width}x${generated.height}` : null;
    const lines = [
      `Generated video saved to: ${savedPath}`,
      `Video: ${generated.filename} (${generated.mimeType}, ${generated.data.length} bytes${dims ? `, ${dims}` : ''}${durSec ? `, ${durSec}` : ''})`,
      ...(savedThumbnailPath
        ? [
            `Thumbnail saved to: ${savedThumbnailPath}${
              generated.thumbnail.width && generated.thumbnail.height
                ? ` (${generated.thumbnail.width}x${generated.thumbnail.height})`
                : ''
            }`,
          ]
        : []),
      ...(thumbnailWarning ? [`Warning: ${thumbnailWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (isGif && generated.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.data.toString('base64'),
        mimeType: generated.mimeType,
      });
    } else if (generated.thumbnail && generated.thumbnail.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.thumbnail.data.toString('base64'),
        mimeType: generated.thumbnail.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedThumbnailPath ? { thumbnailPath: savedThumbnailPath } : {}),
        ...(thumbnailWarning ? { thumbnailWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.width ? { width: generated.width } : {}),
        ...(generated.height ? { height: generated.height } : {}),
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function handleGeminiQuota(_args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const route = resolveRequestRoute();
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const probe = await probeActiveGateway({ gw: route.gateway, signal, timeoutMs: reqTimeoutMs ?? 10_000 });
      assertRouteUnchanged(route);
      const structuredContent = buildAccountStructuredState({
        gatewayProbe: probe,
        includeLoginUrl: false,
      });
      const text = probe.quotaText
        ? `Gateway: ${probe.url}\n${probe.quotaText}`
        : `Gateway: ${probe.url}\nConnected (${probe.models.length} model(s) via /v1/models).\n${probe.mcpNote || 'Pool quota summary (/mcp) is unavailable on this gateway.'}`;
      return {
        content: [{ type: 'text', text }],
        structuredContent,
        _meta: {
          connectionMode: CONNECTION_MODE_GATEWAY,
          gatewayUrl: probe.url,
          mcpAvailable: probe.mcpAvailable,
          modelCount: probe.models.length,
        },
      };
    }
    const stBefore = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const backfillEmail =
      stBefore.signedIn && !stBefore.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal }).catch(() => null)
        : Promise.resolve(null);
    const [quota] = await Promise.all([
      fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs }),
      backfillEmail,
    ]);
    const tierLabel = SUBSCRIPTION_LABELS[quota.subscriptionInfo?.tier] || quota.subscriptionInfo?.tier || 'Unknown';
    const structuredContent = buildAccountStructuredState({ quota, includeLoginUrl: false });
    if (
      stBefore.signedIn &&
      quota.accountEpoch !== undefined &&
      (!structuredContent.signedIn || structuredContent.accountEpoch !== quota.accountEpoch)
    ) {
      throw Object.assign(new Error('Google Gemini account changed while fetching quota; please retry.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    const quotaText = formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo);
    const text = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n${quotaText}` : quotaText;
    return {
      content: [{ type: 'text', text }],
      structuredContent,
      _meta: {
        subscriptionTier: quota.subscriptionInfo?.tier || 'unknown',
        tierLabel,
        ...(structuredContent.accountEmail ? { accountEmail: structuredContent.accountEmail } : {}),
      },
    };
  }

  async function runAccountLogin({ acceptTerms = false } = {}) {
    assertDirectAccountActionAllowed('login');
    if (typeof authManager.beginLogin !== 'function') {
      throw Object.assign(new Error(`Interactive OAuth login is unavailable. Run \`${loginCommand}\` in your terminal.`), {
        code: 'OAUTH_LOGIN_FAILED',
      });
    }
    const flow = await authManager.beginLogin({ acceptTerms: acceptTerms === true });
    const afterState = settingsStore.readState();
    if (afterState.corrupt || afterState.connectionMode === CONNECTION_MODE_GATEWAY) {
      authManager.cancelLogin?.(flow?.flowId);
      assertDirectAccountActionAllowed('login');
    }
    const structuredContent = buildAccountStructuredState({
      notice: 'Google OAuth sign-in ready. Click "Open Google Sign-In" or "Copy Link" to continue in your browser.',
      noticeKind: 'info',
      includeLoginUrl: true,
      settingsState: afterState,
    });
    structuredContent.pendingLogin = flow;
    return {
      content: [
        {
          type: 'text',
          text: `Google Gemini OAuth Sign-In started.\nOpen this URL in your browser to sign in:\n${flow.authorizationUrl}\n\nFlow ID: ${flow.flowId}\n(For headless/SSH environments without a local browser, open the Gemini App UI panel to paste the redirect URL, or run \`${loginCommand} --remote\` in your terminal.)`,
        },
      ],
      structuredContent,
    };
  }

  async function handleGeminiAccount(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'status';
    if (!['status', 'refresh_quota', 'login', 'cancel_login'].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }

    if (action === 'login') {
      // Model-visible login NEVER silently submits legal terms acceptance; terms opt-in is strictly UI/CLI only.
      return await runAccountLogin({ acceptTerms: false });
    }

    if (action === 'cancel_login') {
      const directState = assertDirectAccountActionAllowed('cancel_login');
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      authManager.cancelLogin?.(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
        settingsState: directState,
      });
      return {
        content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }],
        structuredContent,
      };
    }

    const settingsState = settingsStore.readState();
    if (settingsState.corrupt) {
      const code = settingsState.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
      const msg = settingsState.errorMessage || 'Settings file is unreadable or corrupt; open the Gemini App panel to reset settings.';
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: false,
        settingsState,
      });
      return {
        content: [{ type: 'text', text: `[${code}] ${msg}` }],
        structuredContent,
      };
    }

    if (settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      const configured = Boolean(settingsState.gateway?.url);
      const route = configured ? resolveRequestRoute(settingsState) : null;
      const wantProbe = Boolean(route) && (action === 'refresh_quota' || args?.refresh_quota === true || Object.keys(args || {}).length === 0);
      let gatewayProbe;
      let gatewayError = null;
      if (wantProbe) {
        try {
          gatewayProbe = await probeActiveGateway({ gw: route.gateway, signal, timeoutMs: 10_000 });
        } catch (err) {
          if (signal?.aborted) throw err;
          gatewayProbe = undefined;
          gatewayError = formatFriendlyMcpError(err, loginCommand);
        }
        assertRouteUnchanged(route);
      }
      const afterGwState = settingsStore.readState();
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        includeLoginUrl: false,
        settingsState: afterGwState,
      });
      const gw = structuredContent.gateway;
      const summaryText = !gw.configured
        ? 'Gateway connection mode is active, but no Gateway URL is configured yet. Open the Gemini App panel to enter your Gateway URL and API key.'
        : gw.connected
          ? gatewayProbe?.quotaText
            ? `Gateway: ${gw.url}\n${gatewayProbe.quotaText}`
            : `Connected to Gateway (${gw.url}) with ${gw.models.length} model(s).${gw.mcpNote ? `\nNote: ${gw.mcpNote}` : ''}`
          : gatewayError
            ? `Gateway (${gw.url}) connection error: ${gatewayError}`
            : `Gateway mode configured (${gw.url}). Refresh to verify connection and pool status.`;
      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent,
      };
    }

    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const wantQuota = st.signedIn && (action === 'refresh_quota' || args?.refresh_quota === true || Object.keys(args || {}).length === 0);
    const backfillEmail =
      st.signedIn && !st.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal, force: action === 'refresh_quota' }).catch(() => null)
        : Promise.resolve(null);
    let quota = null;
    let quotaError = null;
    if (wantQuota) {
      const [quotaRes] = await Promise.all([
        fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 }).then(
          (val) => ({ ok: true, val }),
          (err) => ({ ok: false, err }),
        ),
        backfillEmail,
      ]);
      if (quotaRes.ok) {
        quota = quotaRes.val;
      } else {
        if (signal?.aborted) throw quotaRes.err;
        quotaError = formatFriendlyMcpError(quotaRes.err, loginCommand);
      }
    } else {
      await backfillEmail;
    }
    const structuredContent = buildAccountStructuredState({
      quota,
      quotaError,
      quotaErrorEpoch: st.accountEpoch,
      includeLoginUrl: false,
    });
    const quotaMatched = Boolean(quota && structuredContent.quotaUpdatedAt);
    const emailPrefix = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n` : '';
    const emailClause = structuredContent.accountEmail ? ` as ${structuredContent.accountEmail}` : '';
    const summaryText = structuredContent.pendingLogin?.state === 'pending'
      ? `Google Gemini sign-in is pending (flow ${structuredContent.pendingLogin.flowId}). Complete sign-in in your browser or open the Gemini App panel.`
      : structuredContent.signedIn
        ? quotaMatched
          ? `${emailPrefix}${formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo)}`
          : `Signed in to Google Gemini${emailClause} (${structuredContent.tierLabel}).${structuredContent.eligibleModels.length ? ` Eligible models: ${structuredContent.eligibleModels.join(', ')}.` : ''}${quotaError ? `\nQuota refresh note: ${quotaError}` : ''}`
        : `Not signed in to Google Gemini. Open the Gemini App panel to click "Sign in with Google", call gemini_account with action="login" to get a browser sign-in link, or run \`${loginCommand}\`.`;
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent,
    };
  }

  // ---- Gemini chat history (Direct OAuth only, app-UI-only boundary) ----
  // The panel never reads or changes a Google account in Gateway mode, never queries
  // history on ordinary requests, and never stores the setting on disk.
  function historyStatusSnapshot() {
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt || settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    if (!st.signedIn) return { checked: false, enabled: null, checkedAt: null };
    const epoch = Number.isSafeInteger(st.accountEpoch) ? st.accountEpoch : 0;
    if (!historySnapshot || historySnapshot.accountEpoch !== epoch) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    return { checked: true, enabled: historySnapshot.enabled, checkedAt: historySnapshot.checkedAt };
  }

  function historyAccountEpoch() {
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    return {
      st,
      epochKnown: Number.isSafeInteger(st?.accountEpoch),
      epoch: Number.isSafeInteger(st?.accountEpoch) ? st.accountEpoch : 0,
    };
  }

  function historyDirectRouteActive() {
    const state = settingsStore.readState();
    return !state.corrupt && state.connectionMode !== CONNECTION_MODE_GATEWAY;
  }

  function historyStopSignal(signal) {
    const deadline = AbortSignal.timeout(HISTORY_CHECK_DEADLINE_MS);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  }

  function gatewayHistoryResult(settingsState = settingsStore.readState()) {
    const msg = `Gemini chat history for Gateway pool accounts is checked in the Gateway Admin Panel → Accounts. While Gateway connection mode is active this panel does not query any Google account.`;
    return {
      isError: true,
      content: [{ type: 'text', text: `[GATEWAY_MODE_ACTIVE] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function historyBusyResult(settingsState) {
    const msg = 'Another Gemini chat history check is still running. Wait for it to finish, then check again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[PREFERENCE_BUSY] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function historyAccountChangedResult(message, settingsState) {
    const msg = message || 'Active Google account or connection route changed. Review the signed-in account, then check the Gemini chat history setting again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function preferenceFailure(prefix, label, err, signal, stop, write = false) {
    if (err?.code === `${prefix}_UPDATE_UNCONFIRMED`) return err;
    const cancelled = signal?.aborted === true;
    const timedOut = !cancelled && stop?.aborted === true;
    if (cancelled) {
      return Object.assign(
        new Error(write ? `${label} update was cancelled.` : `${label} check was cancelled.`),
        { code: write ? `${prefix}_UPDATE_CANCELLED` : `${prefix}_CHECK_CANCELLED`, status: 499 },
      );
    }
    if (timedOut) {
      return Object.assign(
        new Error(
          write
            ? `Google did not confirm the ${label} change in time. Check again later.`
            : `Google did not answer the ${label} check in time. Check again later.`,
        ),
        { code: write ? `${prefix}_UPDATE_TIMEOUT` : `${prefix}_CHECK_TIMEOUT`, status: 504 },
      );
    }
    return Object.assign(
      new Error(
        write
          ? `Google did not confirm the ${label} change. Check again later.`
          : `Google did not return the ${label} setting. Check again later.`,
      ),
      { code: write ? `${prefix}_UPDATE_FAILED` : `${prefix}_CHECK_FAILED`, status: 502 },
    );
  }

  function historyFailure(err, signal, stop, write = false) {
    return preferenceFailure('HISTORY', 'Gemini chat history', err, signal, stop, write);
  }

  async function handleHistoryCheck({ signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayHistoryResult(settingsState);
    }
    assertDirectAccountActionAllowed('check_history');
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so the Gemini chat history setting cannot be checked.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (historyBusy) return historyBusyResult(settingsState);
    const nowMs = now();
    const withinThrottle = Boolean(
      historyAttempt && historyAttempt.accountEpoch === epoch && nowMs - historyAttempt.at < HISTORY_CHECK_THROTTLE_MS,
    );
    if (withinThrottle) {
      const cached = Boolean(historySnapshot && historySnapshot.accountEpoch === epoch);
      const notice = cached
        ? 'Showing the Gemini chat history status checked moments ago. Wait 30 seconds before querying Google again.'
        : 'A Gemini chat history check was attempted moments ago. Wait 30 seconds before querying Google again.';
      return {
        content: [{ type: 'text', text: notice }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, notice, noticeKind: 'info' }),
      };
    }
    historyBusy = true;
    historyAttempt = { accountEpoch: epoch, at: nowMs };
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini chat history check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || (epochKnown && (!before.epochKnown || before.epoch !== epoch))) {
        historySnapshot = null;
        return historyAccountChangedResult(null, settingsStore.readState());
      }
      const stop = historyStopSignal(signal);
      let enabled;
      try {
        enabled = await historyFetch(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS });
      } catch (err) {
        throw historyFailure(err, signal, stop);
      }
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini chat history check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !after.st.signedIn || (epochKnown && (!after.epochKnown || after.epoch !== epoch))) {
        historySnapshot = null;
        return historyAccountChangedResult(
          'Active Google account or connection route changed while checking the Gemini chat history setting. Check the current account again.',
          settingsStore.readState(),
        );
      }
      const normalized = typeof enabled === 'boolean' ? enabled : null;
      historySnapshot = { accountEpoch: epoch, enabled: normalized, checkedAt: new Date(now()).toISOString() };
      const text = normalized === true
        ? 'Gemini chat history is ON for the signed-in Google account (explicit models work normally).'
        : normalized === false
          ? 'Warning: Gemini chat history is OFF for the signed-in Google account. Google forces Auto model selection while History is off, so explicit models (Neon, Helium, Carbon) and YouTube summary will fail until turned on at Google Gemini Activity (gemini-auto, Search, Image, Music and Video still work).'
          : 'Gemini chat history setting is unknown: Google did not report a saved preference for this account.';
      return {
        content: [{ type: 'text', text }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          notice: text,
          noticeKind: normalized === true ? 'ok' : normalized === false ? 'err' : 'info',
        }),
      };
    } finally {
      historyBusy = false;
    }
  }

  function memoryStatusSnapshot() {
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt || settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    if (!st.signedIn) return { checked: false, enabled: null, checkedAt: null };
    const epoch = Number.isSafeInteger(st.accountEpoch) ? st.accountEpoch : 0;
    if (!memorySnapshot || memorySnapshot.accountEpoch !== epoch) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    return { checked: true, enabled: memorySnapshot.enabled, checkedAt: memorySnapshot.checkedAt };
  }

  function memoryStopSignal(signal, deadlineMs = HISTORY_CHECK_DEADLINE_MS) {
    const deadline = AbortSignal.timeout(deadlineMs);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  }

  function memoryFailure(err, signal, stop, write = false) {
    return preferenceFailure('MEMORY', 'Gemini Memory', err, signal, stop, write);
  }

  async function handlePrivacyCheck({ signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayHistoryResult(settingsState);
    }
    assertDirectAccountActionAllowed('check_privacy');
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so Gemini account settings cannot be checked.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    const nowMs = now();
    const canFetchHistory = !historyBusy && !(historyAttempt && historyAttempt.accountEpoch === epoch && nowMs - historyAttempt.at < HISTORY_CHECK_THROTTLE_MS);
    const canFetchMemory = !memoryBusy && !(memoryAttempt && memoryAttempt.accountEpoch === epoch && nowMs - memoryAttempt.at < HISTORY_CHECK_THROTTLE_MS);
    if (!canFetchHistory && !canFetchMemory) {
      return {
        content: [{ type: 'text', text: 'Showing Gemini History and Memory status checked moments ago.' }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false }),
      };
    }
    if (canFetchHistory) {
      historyBusy = true;
      historyAttempt = { accountEpoch: epoch, at: nowMs };
    }
    if (canFetchMemory) {
      memoryBusy = true;
      memoryAttempt = { accountEpoch: epoch, at: nowMs };
    }
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini account settings check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || (epochKnown && (!before.epochKnown || before.epoch !== epoch))) {
        historySnapshot = null;
        memorySnapshot = null;
        return historyAccountChangedResult(null, settingsStore.readState());
      }
      const stop = memoryStopSignal(signal, HISTORY_CHECK_DEADLINE_MS);
      const [histOutcome, memOutcome] = await Promise.allSettled([
        canFetchHistory ? historyFetch(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS }) : Promise.resolve(undefined),
        canFetchMemory ? memoryFetch(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS }) : Promise.resolve(undefined),
      ]);
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini account settings check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !after.st.signedIn || (epochKnown && (!after.epochKnown || after.epoch !== epoch))) {
        historySnapshot = null;
        memorySnapshot = null;
        return historyAccountChangedResult(
          'Active Google account or connection route changed while checking Gemini settings. Check the current account again.',
          settingsStore.readState(),
        );
      }
      const checkedAt = new Date(now()).toISOString();
      if (canFetchHistory && histOutcome.status === 'fulfilled') {
        const normalized = typeof histOutcome.value === 'boolean' ? histOutcome.value : null;
        historySnapshot = { accountEpoch: epoch, enabled: normalized, checkedAt };
      }
      if (canFetchMemory && memOutcome.status === 'fulfilled') {
        const normalized = typeof memOutcome.value === 'boolean' ? memOutcome.value : null;
        memorySnapshot = { accountEpoch: epoch, enabled: normalized, checkedAt };
      }
      const attemptedFailed =
        (!canFetchHistory || histOutcome.status === 'rejected') &&
        (!canFetchMemory || memOutcome.status === 'rejected');
      if (attemptedFailed) {
        if (canFetchHistory && histOutcome.status === 'rejected') {
          throw historyFailure(histOutcome.reason, signal, stop);
        }
        throw memoryFailure(memOutcome.reason, signal, stop, false);
      }
      const h = historyStatusSnapshot();
      const m = memoryStatusSnapshot();
      const parts = [];
      if (h.checked) parts.push(`History: ${h.enabled === true ? 'ON' : h.enabled === false ? 'OFF' : 'unknown'}`);
      if (m.checked) parts.push(`Memory: ${m.enabled === true ? 'ON' : m.enabled === false ? 'OFF' : 'unknown'}`);
      return {
        content: [{ type: 'text', text: parts.length ? `Gemini settings checked (${parts.join(', ')}).` : 'Gemini settings check completed.' }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
        }),
      };
    } finally {
      if (canFetchHistory) historyBusy = false;
      if (canFetchMemory) memoryBusy = false;
    }
  }

  async function handleSetPreference(spec, args = {}, { signal } = {}) {
    const {
      actionName,
      codePrefix,
      label,
      allowEnable,
      updateFn,
      fetchFn,
      failureFn,
      isBusy,
      setBusy,
      setSnapshot,
      setAttempt,
      successText,
    } = spec;
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayHistoryResult(settingsState);
    }
    assertDirectAccountActionAllowed(actionName);
    if (args?.confirmed !== true) {
      throw Object.assign(new Error(`Explicit user confirmation (\`confirmed: true\`) is required to change ${label}.`), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    const targetEnabled = args?.enabled;
    if (allowEnable ? typeof targetEnabled !== 'boolean' : targetEnabled !== false) {
      throw Object.assign(
        new Error(
          allowEnable
            ? `MCP \`${actionName}\` requires a boolean \`enabled\` value (\`true\` or \`false\`).`
            : `MCP \`${actionName}\` only supports turning ${label} OFF (\`enabled: false\`).`,
        ),
        { code: `INVALID_${codePrefix}_SETTING` },
      );
    }
    const expectedAccountEpoch = args?.expected_account_epoch;
    if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
      throw Object.assign(new Error(`Expected account snapshot (\`expected_account_epoch\`) is required to change ${label}.`), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    const expectedServerInstanceId = args?.expected_server_instance_id;
    if (typeof expectedServerInstanceId !== 'string' || !expectedServerInstanceId) {
      throw Object.assign(new Error(`Expected MCP server snapshot (\`expected_server_instance_id\`) is required to change ${label}.`), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    if (expectedServerInstanceId !== serverInstanceId) {
      const msg = 'MCP server reconnected since this panel loaded. Review the active account and try again.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = `Not signed in to Google Gemini, so ${label} cannot be changed.`;
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (!epochKnown) {
      throw Object.assign(new Error('Active Google account snapshot is unavailable; refresh the panel and try again.'), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    if (epoch !== expectedAccountEpoch) {
      setSnapshot(null);
      return historyAccountChangedResult(`Active Google account changed before ${label} could be updated. Review the current account and try again.`, settingsState);
    }
    if (isBusy()) return historyBusyResult(settingsState);
    setBusy(true);
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error(`${label} update was cancelled.`), { code: `${codePrefix}_UPDATE_CANCELLED`, status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || !before.epochKnown || before.epoch !== epoch) {
        setSnapshot(null);
        return historyAccountChangedResult(`Active Google account changed before ${label} could be updated.`, settingsStore.readState());
      }
      const stop = memoryStopSignal(signal, PREFERENCE_WRITE_DEADLINE_MS);
      // Invalidate any cached snapshot as soon as we commit to dispatching the mutation
      // so an unconfirmed/timed-out write never leaves stale state behind.
      setSnapshot(null);
      let verified;
      try {
        await updateFn(cred.access, targetEnabled, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS });
      } catch (err) {
        throw failureFn(err, signal, stop, true);
      }
      if (signal?.aborted) {
        throw Object.assign(new Error(`${label} update was cancelled.`), { code: `${codePrefix}_UPDATE_CANCELLED`, status: 499 });
      }
      const mid = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !mid.st.signedIn || !mid.epochKnown || mid.epoch !== epoch) {
        setSnapshot(null);
        return historyAccountChangedResult(`Active Google account or connection route changed while updating ${label}. Verify the current account setting.`, settingsStore.readState());
      }
      try {
        verified = await fetchFn(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS });
      } catch (err) {
        throw failureFn(err, signal, stop, true);
      }
      if (signal?.aborted) {
        throw Object.assign(new Error(`${label} update was cancelled.`), { code: `${codePrefix}_UPDATE_CANCELLED`, status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !after.st.signedIn || !after.epochKnown || after.epoch !== epoch) {
        setSnapshot(null);
        return historyAccountChangedResult(`Active Google account changed while updating ${label}.`, settingsStore.readState());
      }
      if (verified !== targetEnabled) {
        setSnapshot(
          typeof verified === 'boolean'
            ? { accountEpoch: epoch, enabled: verified, checkedAt: new Date(now()).toISOString() }
            : null,
        );
        throw Object.assign(new Error(`Google did not confirm the requested ${label} setting after read-back.`), {
          code: `${codePrefix}_UPDATE_UNCONFIRMED`,
          status: 502,
        });
      }
      const checkedAt = new Date(now()).toISOString();
      setSnapshot({ accountEpoch: epoch, enabled: verified, checkedAt });
      setAttempt({ accountEpoch: epoch, at: now() });
      const text = successText(verified);
      return {
        content: [{ type: 'text', text }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          notice: text,
          noticeKind: 'ok',
        }),
      };
    } finally {
      setBusy(false);
    }
  }

  async function handleSetHistory(args = {}, opts = {}) {
    return await handleSetPreference(
      {
        actionName: 'set_history',
        codePrefix: 'HISTORY',
        label: 'Gemini chat history',
        allowEnable: true,
        updateFn: historyUpdate,
        fetchFn: historyFetch,
        failureFn: historyFailure,
        isBusy: () => historyBusy,
        setBusy: (v) => { historyBusy = v; },
        setSnapshot: (v) => { historySnapshot = v; },
        setAttempt: (v) => { historyAttempt = v; },
        successText: (verified) =>
          verified === true
            ? 'Gemini chat history is now ON for the signed-in Google account.'
            : 'Gemini chat history is now OFF for the signed-in Google account. Google forces Auto model selection while History is off.',
      },
      args,
      opts,
    );
  }

  async function handleSetMemory(args = {}, opts = {}) {
    return await handleSetPreference(
      {
        actionName: 'set_memory',
        codePrefix: 'MEMORY',
        label: 'Gemini Memory',
        allowEnable: false,
        updateFn: memoryUpdate,
        fetchFn: memoryFetch,
        failureFn: memoryFailure,
        isBusy: () => memoryBusy,
        setBusy: (v) => { memoryBusy = v; },
        setSnapshot: (v) => { memorySnapshot = v; },
        setAttempt: (v) => { memoryAttempt = v; },
        successText: (verified) =>
          verified === false
            ? 'Gemini Memory (Personal Intelligence) is now OFF for the signed-in Google account.'
            : 'Gemini Memory (Personal Intelligence) is now ON for the signed-in Google account.',
      },
      args,
      opts,
    );
  }

  function conversationsStatusSnapshot() {
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt || settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    }
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    if (!st.signedIn) return { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    const epoch = Number.isSafeInteger(st.accountEpoch) ? st.accountEpoch : 0;
    if (!conversationsSnapshot || conversationsSnapshot.accountEpoch !== epoch) {
      return { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    }
    return {
      checked: conversationsSnapshot.checked === true,
      count: typeof conversationsSnapshot.count === 'number' ? conversationsSnapshot.count : null,
      truncated: Boolean(conversationsSnapshot.truncated),
      checkedAt: conversationsSnapshot.checkedAt || null,
      lastClear: conversationsSnapshot.lastClear || null,
    };
  }

  function gatewayConversationsResult(settingsState = settingsStore.readState()) {
    const msg = 'Gemini conversations for Gateway pool accounts are managed in the Gateway Admin Panel → Accounts. While Gateway connection mode is active this panel does not query or clear any Google account.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[GATEWAY_MODE_ACTIVE] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function conversationsBusyResult(settingsState, message) {
    const msg = message || 'Another Gemini conversations operation is still running. Wait for it to finish, then try again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[CONVERSATIONS_BUSY] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function conversationsAccountChangedResult(message, settingsState) {
    const msg = message || 'Active Google account or connection route changed. Review the signed-in account and try again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  async function handleCountConversations({ signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayConversationsResult(settingsState);
    }
    assertDirectAccountActionAllowed('count_conversations');
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so Gemini conversations cannot be counted.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (conversationsBusy) return conversationsBusyResult(settingsState);
    if (activeDirectTurns > 0) {
      return conversationsBusyResult(
        settingsState,
        'Cannot count conversations while a direct Gemini generation is active; wait for it to finish and retry.',
      );
    }
    conversationsBusy = true;
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini conversations count was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || (epochKnown && (!before.epochKnown || before.epoch !== epoch))) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(null, settingsStore.readState());
      }
      const res = await listAllConversations(cred.access, { signal, timeoutMs: HISTORY_RPC_TIMEOUT_MS });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini conversations count was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !after.st.signedIn || (epochKnown && (!after.epochKnown || after.epoch !== epoch))) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(
          'Active Google account or connection route changed while counting Gemini conversations. Check the current account again.',
          settingsStore.readState(),
        );
      }
      if (!res?.ok) {
        const code = typeof res?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(res.code) ? res.code : 'CLEANUP_LIST_FAILED';
        throw Object.assign(new Error(`Gemini conversations could not be listed (${code}).`), { code, status: 502 });
      }
      const count = Array.isArray(res.conversations) ? res.conversations.length : 0;
      const truncated = Boolean(res.truncated);
      const checkedAt = new Date(now()).toISOString();
      conversationsSnapshot = {
        accountEpoch: epoch,
        checked: true,
        count,
        truncated,
        checkedAt,
        lastClear: null,
      };
      const notice = `Saved Gemini conversations on this Google account: ${count}${truncated ? ' (listing truncated at limit)' : ''}.`;
      return {
        content: [{ type: 'text', text: notice }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          notice,
          noticeKind: 'info',
        }),
      };
    } finally {
      conversationsBusy = false;
    }
  }

  async function handleClearAllConversations(args = {}, { signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayConversationsResult(settingsState);
    }
    assertDirectAccountActionAllowed('clear_all_conversations');
    if (args?.confirmed !== true) {
      throw Object.assign(new Error('Explicit user confirmation (`confirmed: true`) is required to clear all Gemini conversations.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    const expectedAccountEpoch = args?.expected_account_epoch;
    if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
      throw Object.assign(new Error('Expected account snapshot (`expected_account_epoch`) is required to clear all Gemini conversations.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    const expectedServerInstanceId = args?.expected_server_instance_id;
    if (typeof expectedServerInstanceId !== 'string' || !expectedServerInstanceId) {
      throw Object.assign(new Error('Expected MCP server snapshot (`expected_server_instance_id`) is required to clear all Gemini conversations.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    if (expectedServerInstanceId !== serverInstanceId) {
      const msg = 'MCP server reconnected since this panel loaded. Review the active account and try again.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so conversations cannot be cleared.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (!epochKnown) {
      throw Object.assign(new Error('Active Google account snapshot is unavailable; refresh the panel and try again.'), {
        code: 'INVALID_CONVERSATIONS_CONFIRMATION',
      });
    }
    if (epoch !== expectedAccountEpoch) {
      conversationsSnapshot = null;
      return conversationsAccountChangedResult(
        'Active Google account changed before conversations could be cleared. Review the current account and try again.',
        settingsState,
      );
    }
    if (conversationsBusy) return conversationsBusyResult(settingsState);
    if (activeDirectTurns > 0) {
      return conversationsBusyResult(
        settingsState,
        'Cannot clear all conversations while a direct Gemini generation is active; wait for it to finish and retry.',
      );
    }
    conversationsBusy = true;
    try {
      const cred = await authManager.getValidCredential({ signal, expectedAccountEpoch: epoch });
      if (signal?.aborted) {
        throw Object.assign(new Error('Clearing Gemini conversations was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || !before.epochKnown || before.epoch !== epoch) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(
          'Active Google account changed before conversations could be cleared.',
          settingsStore.readState(),
        );
      }
      conversationsSnapshot = null;
      const res = await clearAllConversations({
        getAccessToken: async () => {
          const latest = historyAccountEpoch();
          if (!historyDirectRouteActive() || !latest.st.signedIn || !latest.epochKnown || latest.epoch !== epoch) {
            return null;
          }
          const latestCred = await authManager.getValidCredential({ signal, expectedAccountEpoch: epoch });
          const mismatch = Number.isSafeInteger(latestCred?.accountEpoch) && latestCred.accountEpoch !== epoch;
          return !mismatch && typeof latestCred?.access === 'string' && latestCred.access ? latestCred.access : null;
        },
        signal,
        timeoutMs: HISTORY_RPC_TIMEOUT_MS,
      });
      if (signal?.aborted) {
        throw Object.assign(new Error('Clearing Gemini conversations was cancelled.'), { code: 'CLEANUP_ABORTED', status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || !after.st.signedIn || !after.epochKnown || after.epoch !== epoch) {
        conversationsSnapshot = null;
        return conversationsAccountChangedResult(
          'Active Google account or connection route changed while clearing Gemini conversations. Verify the current account.',
          settingsStore.readState(),
        );
      }
      const discovered = res?.discovered ?? 0;
      const attempted = res?.attempted ?? 0;
      const deleted = res?.deleted ?? 0;
      const skippedActive = res?.skippedActive ?? 0;
      const failed = res?.failed ?? 0;
      const remaining = res?.remaining ?? 0;
      const verified = Boolean(res?.verified);
      const truncated = Boolean(res?.truncated);
      const ok = res?.ok === true;
      const code = typeof res?.code === 'string' && res.code ? res.code : null;
      const checkedAt = new Date(now()).toISOString();
      conversationsSnapshot = {
        accountEpoch: epoch,
        checked: verified,
        count: verified ? remaining : null,
        truncated,
        checkedAt,
        lastClear: {
          ok,
          discovered,
          attempted,
          deleted,
          skippedActive,
          failed,
          remaining,
          verified,
          truncated,
          code,
          at: checkedAt,
        },
      };
      if (ok) {
        conversationAutoCleanup.removeAccount(autoCleanupAccountId({ accountEpoch: epoch }));
        const notice = `Cleared Gemini conversations: deleted ${deleted}, failed ${failed}, remaining ${remaining}, verified ${verified}.`;
        return {
          content: [{ type: 'text', text: notice }],
          structuredContent: buildAccountStructuredState({
            settingsState: settingsStore.readState(),
            includeLoginUrl: false,
            notice,
            noticeKind: 'ok',
          }),
        };
      }
      const errCode = code && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'CLEANUP_FAILED';
      const msg = `Failed to clear all Gemini conversations (${errCode}): deleted ${deleted}, failed ${failed}, remaining ${remaining}, verified ${verified}.`;
      return {
        isError: true,
        content: [{ type: 'text', text: `[${errCode}] ${msg}` }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          errorMessage: msg,
        }),
      };
    } finally {
      conversationsBusy = false;
    }
  }

  const {
    antigravityRoutingSnapshot,
    handleRefreshAntigravityRouting,
    handleEnableAntigravityRouting,
    handleDisableAntigravityRouting,
  } = createAntigravityUiActions({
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

  async function runAccountUiAction(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : '';
    if (![
      'poll',
      'refresh_quota',
      'login',
      'complete_callback',
      'cancel_login',
      'logout',
      'accept_terms',
      'set_feature',
      'set_default_model',
      'reset_features',
      'set_connection_mode',
      'save_gateway_config',
      'test_gateway_connection',
      'clear_gateway_config',
      'check_history',
      'check_privacy',
      'set_history',
      'set_memory',
      'count_conversations',
      'clear_all_conversations',
      'enable_antigravity_routing',
      'disable_antigravity_routing',
      'refresh_antigravity_routing',
    ].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account_ui_action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }
    if (action === 'refresh_antigravity_routing') return await handleRefreshAntigravityRouting(args, { signal });
    if (action === 'enable_antigravity_routing') return await handleEnableAntigravityRouting(args, { signal });
    if (action === 'disable_antigravity_routing') return await handleDisableAntigravityRouting(args, { signal });
    if (action === 'check_history') return await handleHistoryCheck({ signal });
    if (action === 'check_privacy') return await handlePrivacyCheck({ signal });
    if (action === 'set_history') return await handleSetHistory(args, { signal });
    if (action === 'set_memory') return await handleSetMemory(args, { signal });
    if (action === 'count_conversations') return await handleCountConversations({ signal });
    if (action === 'clear_all_conversations') return await handleClearAllConversations(args, { signal });
    function checkAntigravityModeSwitchLock(currentState) {
      const agy = antigravityRoutingSnapshot(currentState);
      if (agy?.supported === true && agy.modeSwitchLocked === true) {
        const msg = '[ANTIGRAVITY_ROUTING_ACTIVE] Antigravity Global Model Routing is currently active. Click Disable & Restore before switching connection mode.';
        const structuredContent = buildAccountStructuredState({
          errorMessage: msg,
          includeLoginUrl: true,
        });
        structuredContent.antigravityRouting = agy;
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent,
        };
      }
      return null;
    }
    if (action === 'set_connection_mode') {
      const currentState = settingsStore.readState();
      const rawMode = typeof args?.connection_mode === 'string' ? args.connection_mode.trim() : args?.connection_mode;
      const targetMode = normalizeConnectionMode(rawMode);
      if (targetMode !== currentState.connectionMode) {
        const locked = checkAntigravityModeSwitchLock(currentState);
        if (locked) return locked;
      }
      const beforeSig = enabledToolsSignature();
      const next = settingsStore.setConnectionMode(targetMode);
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      let gatewayProbe;
      let gatewayError = null;
      if (next.connectionMode === CONNECTION_MODE_GATEWAY && next.gateway?.url) {
        try {
          gatewayProbe = await probeActiveGateway({ signal, timeoutMs: 10_000 });
        } catch (err) {
          if (signal?.aborted) throw err;
          gatewayProbe = undefined;
          gatewayError = formatFriendlyMcpError(err, loginCommand);
        }
      }
      const modeLabel = next.connectionMode === CONNECTION_MODE_GATEWAY ? 'Gateway' : 'Direct OAuth';
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        notice: gatewayError ? null : `Switched connection mode to ${modeLabel}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `Connection mode set to ${modeLabel}.` }],
        structuredContent,
      };
    }
    if (action === 'save_gateway_config') {
      const currentState = settingsStore.readState();
      if (currentState.connectionMode !== CONNECTION_MODE_GATEWAY) {
        const locked = checkAntigravityModeSwitchLock(currentState);
        if (locked) return locked;
      }
      const beforeSig = enabledToolsSignature();
      const rawUrl = typeof args?.gateway_url === 'string' ? args.gateway_url : '';
      const rawKey = typeof args?.gateway_api_key === 'string' ? args.gateway_api_key : '';
      const clearKey = args?.clear_api_key === true;
      const saved = settingsStore.setGatewayConfig({
        url: rawUrl,
        apiKey: rawKey.trim() ? rawKey : undefined,
        clearApiKey: clearKey,
        mode: CONNECTION_MODE_GATEWAY,
      });
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      lastGatewayProbe = null;
      const shouldTest = args?.test_connection !== false;
      let gatewayProbe;
      let gatewayError = null;
      if (shouldTest) {
        try {
          gatewayProbe = await probeActiveGateway({ signal, timeoutMs: 10_000 });
        } catch (err) {
          if (signal?.aborted) throw err;
          gatewayProbe = undefined;
          gatewayError = formatFriendlyMcpError(err, loginCommand);
        }
      }
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        notice: gatewayError
          ? null
          : shouldTest
            ? `Connected to Gateway (${saved.gateway.url}) · ${gatewayProbe.models.length} model(s).`
            : `Gateway settings saved (${saved.gateway.url}).`,
        noticeKind: 'ok',
        ...(gatewayError ? { errorMessage: `Gateway settings saved, but connection check failed: ${gatewayError}` } : {}),
        includeLoginUrl: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: gatewayError
              ? `Gateway settings saved (${saved.gateway.url}), but connection test failed: ${gatewayError}`
              : `Connected to Gateway (${saved.gateway.url}).`,
          },
        ],
        structuredContent,
      };
    }
    if (action === 'test_gateway_connection') {
      let gatewayProbe;
      let gatewayError = null;
      try {
        gatewayProbe = await probeActiveGateway({ signal, timeoutMs: 10_000 });
      } catch (err) {
        if (signal?.aborted) throw err;
        gatewayProbe = undefined;
        gatewayError = formatFriendlyMcpError(err, loginCommand);
      }
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        notice: gatewayError
          ? null
          : `Gateway connected (${gatewayProbe.url}) · ${gatewayProbe.models.length} model(s).`,
        noticeKind: 'ok',
        ...(gatewayError ? { errorMessage: gatewayError } : {}),
        includeLoginUrl: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: gatewayError || `Gateway connected (${gatewayProbe.url}).`,
          },
        ],
        structuredContent,
      };
    }
    if (action === 'clear_gateway_config') {
      const beforeSig = enabledToolsSignature();
      lastGatewayProbe = null;
      settingsStore.clearGatewayConfig({ resetModeToDirect: false });
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const structuredContent = buildAccountStructuredState({
        gatewayProbe: null,
        notice: 'Gateway configuration cleared.',
        noticeKind: 'info',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: 'Gateway configuration cleared.' }],
        structuredContent,
      };
    }
    if (action === 'set_default_model') {
      const modelId = typeof args?.model === 'string' ? args.model.trim() : '';
      if (!modelId) {
        throw Object.assign(
          new Error(`Invalid default model. Supported values: ${ALLOWED_WORKER_DEFAULT_MODELS.join(', ')}`),
          { code: 'INVALID_MODEL' },
        );
      }
      if (isGatewayModeActive()) {
        const next = settingsStore.setGatewayDefaultModel(modelId);
        const savedGwModel = next.gateway?.defaultModel || DEFAULT_WORKER_MODEL_AUTO;
        const label = savedGwModel === DEFAULT_WORKER_MODEL_AUTO ? 'Auto (Gateway default)' : savedGwModel;
        const structuredContent = buildAccountStructuredState({
          notice: `Gateway default model set to ${label}.`,
          noticeKind: 'ok',
          includeLoginUrl: true,
        });
        return {
          content: [{ type: 'text', text: `Gateway default model is now ${label}.` }],
          structuredContent,
        };
      }
      const next = settingsStore.setDefaultModel(modelId);
      const label = next.defaultModel === DEFAULT_WORKER_MODEL_AUTO ? 'Auto (by plan)' : next.defaultModel;
      const structuredContent = buildAccountStructuredState({
        notice: `Worker default model set to ${label}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `Worker default model is now ${label}.` }],
        structuredContent,
      };
    }
    if (action === 'accept_terms') {
      assertDirectAccountActionAllowed('accept_terms');
      if (args?.confirmed !== true) {
        throw Object.assign(new Error('Explicit user confirmation (`confirmed: true`) is required to accept Gemini Terms of Service.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      const expectedAccountEpoch = args?.expected_account_epoch;
      if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
        throw Object.assign(new Error('Expected account snapshot (`expected_account_epoch`) is required to confirm Terms of Service acceptance.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      if (
        args?.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      if (typeof authManager.acceptTermsNow !== 'function') {
        throw Object.assign(new Error('Gemini Terms of Service acceptance is unavailable.'), {
          code: 'TOS_COMPLETION_FAILED',
        });
      }
      let receipt;
      try {
        receipt = await authManager.acceptTermsNow({ signal, expectedAccountEpoch });
      } catch (err) {
        if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
          const msg = 'Active Google account changed before Terms acceptance completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${err.code}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: receipt.version
          ? `Gemini Terms of Service accepted (v${receipt.version}).`
          : 'Gemini Terms of Service accepted.',
        noticeKind: 'ok',
      });
      return {
        content: [{ type: 'text', text: structuredContent.notice }],
        structuredContent,
      };
    }
    if (action === 'set_feature') {
      const featureId = typeof args?.feature === 'string' ? args.feature.trim() : '';
      const enabled = args?.enabled;
      const beforeSig = enabledToolsSignature();
      const next = settingsStore.setFeature(featureId, enabled);
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const def = FEATURE_DEFINITIONS.find((f) => f.id === featureId);
      const label = def ? def.label : featureId;
      const structuredContent = buildAccountStructuredState({
        notice: `${label} ${next.features[featureId] ? 'enabled' : 'disabled'}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `${label} is now ${next.features[featureId] ? 'enabled' : 'disabled'}.` }],
        structuredContent,
      };
    }
    if (action === 'reset_features') {
      const beforeSig = enabledToolsSignature();
      settingsStore.resetFeatures();
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const structuredContent = buildAccountStructuredState({
        notice: 'Feature settings reset to defaults.',
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: 'Feature settings reset to defaults.' }],
        structuredContent,
      };
    }
    if (action === 'login') {
      return await runAccountLogin({ acceptTerms: args?.accept_terms === true });
    }
    if (action === 'cancel_login') {
      const directState = assertDirectAccountActionAllowed('cancel_login');
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      authManager.cancelLogin?.(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
        settingsState: directState,
      });
      return { content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }], structuredContent };
    }
    if (action === 'complete_callback') {
      assertDirectAccountActionAllowed('complete_callback');
      if (typeof authManager.completeLoginCallback !== 'function') {
        throw Object.assign(new Error('Interactive OAuth callback completion is unavailable.'), {
          code: 'OAUTH_LOGIN_FAILED',
        });
      }
      const callbackUrl = typeof args?.callback_url === 'string' ? args.callback_url.trim() : '';
      if (!callbackUrl) {
        throw Object.assign(new Error('Invalid localhost redirect URL.'), { code: 'INVALID_CALLBACK_URL' });
      }
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      const flow = await authManager.completeLoginCallback(flowId, callbackUrl);
      if (flow?.state === 'failed' || flow?.state === 'expired' || flow?.state === 'cancelled') {
        const structuredContent = buildAccountStructuredState({
          errorMessage: flow.errorMessage || 'Google OAuth sign-in did not complete.',
        });
        return {
          isError: true,
          content: [{ type: 'text', text: structuredContent.errorMessage }],
          structuredContent,
        };
      }
      let quota = null;
      let quotaError = null;
      try {
        quota = await fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 });
      } catch (err) {
        if (!signal?.aborted) quotaError = formatFriendlyMcpError(err, loginCommand);
      }
      const afterState = settingsStore.readState();
      if (afterState.corrupt || afterState.connectionMode === CONNECTION_MODE_GATEWAY) {
        const structuredContent = buildAccountStructuredState({
          notice: 'Google OAuth sign-in completed in the background.',
          noticeKind: 'ok',
          settingsState: afterState,
        });
        return {
          content: [{ type: 'text', text: 'Google OAuth sign-in completed.' }],
          structuredContent,
        };
      }
      const stAfterLogin = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : {};
      const signedInNotice = stAfterLogin.accountEmail
        ? `Signed in to Google Gemini as ${stAfterLogin.accountEmail}.`
        : 'Signed in to Google Gemini.';
      const structuredContent = buildAccountStructuredState({
        quota,
        quotaError,
        quotaErrorEpoch: stAfterLogin.accountEpoch,
        notice: signedInNotice,
        noticeKind: 'ok',
        settingsState: afterState,
      });
      return {
        content: [{ type: 'text', text: `${signedInNotice} (${structuredContent.tierLabel}).` }],
        structuredContent,
      };
    }
    if (action === 'logout') {
      assertDirectAccountActionAllowed('logout');
      if (
        args?.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm sign-out again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      const expectedAccountEpoch = args?.expected_account_epoch;
      if (
        expectedAccountEpoch !== undefined &&
        (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0)
      ) {
        throw Object.assign(new Error('Invalid expected account snapshot (`expected_account_epoch`) for sign-out.'), {
          code: 'INVALID_ACCOUNT_SNAPSHOT',
        });
      }
      const st = typeof authManager.status === 'function' ? authManager.status() : { signedIn: false };
      if (st.readOnlyExternal) {
        const msg = 'Cannot sign out of a read-only external auth file (GEMINI_MCP_AUTH_PATH).';
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      try {
        authManager.logout?.(
          expectedAccountEpoch !== undefined ? { expectedAccountEpoch } : undefined,
        );
      } catch (err) {
        if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
          const msg =
            err.code === 'OAUTH_LOGGED_OUT'
              ? 'Google Gemini session was already signed out.'
              : 'Active Google account changed before sign-out completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${err.code}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: 'Signed out of Google Gemini.',
        noticeKind: 'info',
      });
      conversationsSnapshot = null;
      conversationAutoCleanup.removeAccount(autoCleanupAccountId(st));
      return {
        content: [{ type: 'text', text: 'Signed out of Google Gemini.' }],
        structuredContent,
      };
    }
    if (action === 'refresh_quota') {
      return await handleGeminiAccount({ action: 'refresh_quota' }, { signal });
    }
    // action === 'poll'
    const structuredContent = buildAccountStructuredState({ includeLoginUrl: true });
    return {
      content: [
        {
          type: 'text',
          text: structuredContent.connectionMode === CONNECTION_MODE_GATEWAY
            ? (structuredContent.gateway?.connected ? 'Gateway connected.' : 'Gateway mode active.')
            : (structuredContent.signedIn ? 'Signed in.' : 'Not signed in.'),
        },
      ],
      structuredContent,
    };
  }

  // App-only boundary: every `gemini_account_ui_action` result carries the in-memory
  // Gemini History snapshot and Antigravity config.json routing state for the panel UI.
  // Ordinary model-callable tools (`gemini_account`, `gemini_quota`, generation tools) never include them.
  async function handleGeminiAccountUiAction(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' ? args.action.trim() : '';
    if (action === 'check_updates') {
      if (args.manual !== undefined && typeof args.manual !== 'boolean') {
        throw Object.assign(new Error('Invalid `manual` flag: expected a boolean.'), { code: 'INVALID_ARGUMENTS' });
      }
      const update = await checkUpdates({ manual: args.manual === true });
      return { content: [], structuredContent: { update } };
    }
    const result = await runAccountUiAction(args, { signal });
    if (
      result &&
      typeof result === 'object' &&
      result.structuredContent &&
      typeof result.structuredContent === 'object'
    ) {
      const next = { ...result.structuredContent };
      if (!Object.hasOwn(next, 'history')) next.history = historyStatusSnapshot();
      if (!Object.hasOwn(next, 'memory')) next.memory = memoryStatusSnapshot();
      if (!Object.hasOwn(next, 'conversations')) next.conversations = conversationsStatusSnapshot();
      if (!Object.hasOwn(next, 'antigravityRouting')) next.antigravityRouting = antigravityRoutingSnapshot();
      result.structuredContent = next;
    }
    return result;
  }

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
      const nonRetryable = committed || err?.retryable === false;
      const baseText = formatFriendlyMcpError(err, loginCommand);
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
    loadLocalOrInlineImageParts,
    loadLocalOrInlineImagePartsAsync,
    loadLocalOrInlineDocumentParts,
    loadLocalOrInlineDocumentPartsAsync,
    createAttachmentByteBudget,
    createImageCache: createValidatedImageCache,
    formatError: (err) => formatFriendlyMcpError(err, loginCommand),
  };
}
