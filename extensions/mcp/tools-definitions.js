import { FREE_TIER_MODELS, MODEL_SPECS } from '../../src/openai-contract.mjs';
import { sortQuotaUsageRows } from '../../src/gateway/quota.mjs';
import { isModelExcludedForTier } from '../../src/gateway/subscription.mjs';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.mjs';
import {
  formatUnsupportedNativeToolGuidance,
  isUnsupportedNativeToolCode,
} from '../../src/gateway/native-tool-guidance.mjs';
import { buildMcpToolDefinitions } from '../../src/gateway/mcp-core.mjs';
import { ACCOUNT_APP_URI } from './account-app.js';
import {
  ALLOWED_CONNECTION_MODES,
  ALLOWED_WORKER_DEFAULT_MODELS,
  FEATURE_DEFINITIONS,
} from './settings.js';

export const DEFAULT_TIMEOUT_MS = 180_000;
export const STREAM_PREFIX_BYTES = 2048;
export const MAX_INLINE_MCP_IMAGE_BYTES = 512 * 1024;
export const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));

export const ACCOUNT_UI_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
});

export const ACCOUNT_ENTRYPOINT_META = Object.freeze({
  ui: { resourceUri: ACCOUNT_APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Gemini App' },
      { type: 'global', title: 'Gemini App' },
    ],
  },
});

export function buildStandaloneToolDefinitions({ includeYoutube = false, gatewayMode = false } = {}) {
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

export function eligibleModelsForTier(tier, subscriptionRpc) {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'free') return FREE_TIER_MODELS.filter((model) => ALLOWED_DIRECT_MODELS.includes(model));
  if (confirmed === 'unknown') return [];
  return ALLOWED_DIRECT_MODELS.filter((model) => !isModelExcludedForTier(model, confirmed));
}

export function autoResolvedModelForTier(tier, subscriptionRpc) {
  const confirmed = subscriptionRpc === 'GetUserStatus' ? tier : 'unknown';
  if (confirmed === 'unknown') return null;
  if (confirmed === 'free') return FREE_TIER_MODELS[0];
  return isModelExcludedForTier('gemini-neon', confirmed) ? 'gemini-helium' : 'gemini-neon';
}

export function toStructuredQuotaRows(usageInfo) {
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

export function splitCompleteCodePoints(str) {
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

export function toDataUrlList(refImages) {
  if (!Array.isArray(refImages) || !refImages.length) return [];
  return refImages.map((img) => `data:${img.mimeType};base64,${img.data.toString('base64')}`);
}

export function formatFriendlyMcpError(
  err,
  loginCommand = 'npx mcp-gemini-app login',
  { surface = 'mcp', nativeToolTurn = false } = {},
) {
  const code = err?.code || '';
  if (code === 'MCP_AUTH_REQUIRED') {
    return `[${code}] ${err.message}`;
  }
  if (isUnsupportedNativeToolCode(code)) {
    return `[${code}] ${formatUnsupportedNativeToolGuidance(surface, {
      nativeToolTurn: nativeToolTurn || err?.nativeToolTurn === true,
    })}`;
  }
  if (err?.fromGateway === true) {
    const msg = err?.publicMessage || err?.message || 'Gateway request failed.';
    return code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
  }
  if (code === 'QUOTA_AUTH_REJECTED') {
    return `Google rejected the quota lookup (${code}). Google Workspace or managed accounts may not expose consumer quota windows, so chat may still work; if sign-in expired or chat also fails, run \`${loginCommand}\` to sign in again.`;
  }
  if (
    code === 'NATIVE_PERMISSION_OR_AUTH' ||
    code === 'NATIVE_AUTH_REJECTED' ||
    code === 'NATIVE_PERMISSION_REJECTED' ||
    code === 'OAUTH_REFRESH_FAILED'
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
