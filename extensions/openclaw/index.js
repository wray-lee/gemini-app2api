import crypto from 'node:crypto';
import { MODEL_MODES, temporaryChatForMode } from '../../src/openai-contract.mjs';
import {
  PROVIDER_ID,
  OPENCLAW_MODELS,
  buildOpenClawProviderConfig,
  normalizeGeminiAppModelId,
  resolveDynamicGeminiAppModel,
  GEMINI_HISTORY_PRIVACY_URL,
  GEMINI_HISTORY_PRIVACY_NOTICE,
  GEMINI_HISTORY_PRIVACY_HINT,
} from './models.js';
import { createOpenClawAuthHandlers } from './auth.js';
import { notifyUpdate } from '../../src/gateway/update-check.mjs';
import { createOpenClawUsageFetcher } from './usage.js';
import {
  createOpenClawStreamFnFactory,
  classifyOpenClawFailoverReason,
  matchesOpenClawContextOverflow,
  resolveOpenClawPrefixCache,
} from './stream.js';
import { formatQuotaDisplay, formatQuotaLookupError } from '../pi/provider.js';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import {
  clearAllNativeConversations as defaultClearAllNativeConversations,
  listAllNativeConversations as defaultListAllNativeConversations,
} from '../../src/gateway/native-conversation-cleanup.mjs';

export const PLUGIN_ID = PROVIDER_ID;
export const PLUGIN_NAME = 'Gemini App';
export const PLUGIN_DESCRIPTION =
  'Zero-dependency native Gemini HTTP/2 provider for OpenClaw (Gemini Neon, Carbon, Helium, Auto) using your Google Gemini subscription via OAuth.';

export const PLUGIN_CONFIG_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    prefixCache: Object.freeze({
      type: 'boolean',
      default: true,
      description:
        'Stateless prefix caching using in-memory Robin continuation handles (on by default; set to false or GEMINI_OPENCLAW_PREFIX_CACHE=0 to opt out; saves prompt payload bytes and avoids creating a new Gemini history chat on every turn; explicit Neon/Carbon/Helium turns persist in Gemini history, only Auto/mode 6 stay temporaryChat).',
    }),
    maxRecoveryRetries: Object.freeze({
      type: 'integer',
      minimum: 0,
      maximum: 2,
      description:
        'Optional cap on bounded non-transport automatic-recovery retries (tool_protocol, structured_output, empty_response, provider_soft_error, incomplete_response): 0, 1, or 2 (or GEMINI_MAX_RECOVERY_RETRIES). Does not disable transport retries.',
    }),
  }),
});

export const EMPTY_CONFIG_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({}),
});

// The host may log asynchronously. A failed log must never break generation.
function privacyLogger(source) {
  if (typeof source === 'function') return source;
  if (typeof source?.warn === 'function') return source.warn.bind(source);
  if (typeof source?.info === 'function') return source.info.bind(source);
  return null;
}

export function buildGeminiAppOpenClawProvider(deps = {}) {
  const {
    runOpenClawOAuthLogin,
    refreshOpenClawOAuth,
    loginOpenClawOAuthCallbacks,
  } = createOpenClawAuthHandlers(deps);
  const fetchUsageSnapshot = createOpenClawUsageFetcher(deps);
  const log = privacyLogger(deps.privacyNoticeLog ?? deps.logger);
  let noticeShown = false;
  const baseCreateStreamFn = createOpenClawStreamFnFactory(deps);
  // First-use notice for already-signed-in users runs before stream setup and never alters
  // the returned stream function, model output, or protocol events.
  const createStreamFn = (ctx) => {
    if (!noticeShown && log) {
      noticeShown = true;
      try { Promise.resolve(log(GEMINI_HISTORY_PRIVACY_NOTICE)).catch(() => {}); } catch {}
    }
    return baseCreateStreamFn(ctx);
  };
  createStreamFn.clearPrefixCache = baseCreateStreamFn.clearPrefixCache;
  createStreamFn.clearOpenClawPrefixCache = baseCreateStreamFn.clearOpenClawPrefixCache;
  createStreamFn.getAutoCleanupSnapshot = baseCreateStreamFn.getAutoCleanupSnapshot;
  // Sign-in already printed the full notice in the login notes; do not repeat it on first use.
  const runOpenClawOAuthLoginWithNotice = async (ctx) => {
    const result = await runOpenClawOAuthLogin(ctx);
    noticeShown = true;
    return result;
  };

  return {
    id: PROVIDER_ID,
    label: PLUGIN_NAME,
    aliases: ['gemini-app2api'],
    envVars: ['GEMINI_OAUTH_CLIENT_ID', 'GEMINI_OAUTH_CLIENT_SECRET', 'GEMINI_OPENCLAW_PREFIX_CACHE', 'GEMINI_AUTO_DELETE_CONVERSATIONS', 'GEMINI_MAX_RECOVERY_RETRIES'],
    auth: [
      {
        id: 'oauth',
        label: 'Google Gemini account (OAuth)',
        hint: `Use your Google Gemini Pro / Ultra / Free subscription directly over native HTTP/2. ${GEMINI_HISTORY_PRIVACY_HINT}`,
        kind: 'oauth',
        starterModel: `${PROVIDER_ID}/gemini-neon`,
        run: runOpenClawOAuthLoginWithNotice,
        wizard: {
          choiceId: 'gemini-app-oauth',
          choiceLabel: 'Gemini App (Google OAuth)',
          choiceHint: 'Sign in with your Google Gemini subscription (Neon 256k, Carbon 256k on Pro/Ultra, Helium 256k, Auto)',
          groupId: 'google',
          groupLabel: 'Google',
          methodId: 'oauth',
        },
      },
    ],
    wizard: {
      setup: {
        choiceId: 'gemini-app-oauth',
        choiceLabel: 'Gemini App (Google OAuth)',
        choiceHint: 'Direct native HTTP/2 access via your Google Gemini subscription',
        methodId: 'oauth',
      },
    },
    catalog: {
      order: 'simple',
      run: async (ctx) => {
        const auth =
          typeof ctx?.resolveProviderApiKey === 'function'
            ? ctx.resolveProviderApiKey(PROVIDER_ID)
            : null;
        if (!auth?.apiKey) return null;
        return {
          provider: buildOpenClawProviderConfig(),
        };
      },
    },
    normalizeModelId: ({ modelId }) => normalizeGeminiAppModelId(modelId),
    resolveDynamicModel: ({ modelId, providerConfig }) =>
      resolveDynamicGeminiAppModel(modelId, { baseUrl: providerConfig?.baseUrl }),
    // "Modern" ref = an explicit persisted-mode model. Derived from the mode table so a newly
    // published explicit-mode ID (e.g. gemini-helium-low) can never be forgotten here.
    isModernModelRef: ({ modelId }) => {
      const canonical = normalizeGeminiAppModelId(modelId);
      return canonical !== null && !temporaryChatForMode(MODEL_MODES[canonical]);
    },
    formatApiKey: (cred) => {
      if (cred?.type === 'oauth' && typeof cred.access === 'string') return cred.access;
      if (cred?.type === 'token' && typeof cred.token === 'string') return cred.token;
      if (cred?.type === 'api_key' && typeof cred.key === 'string') return cred.key;
      return '';
    },
    loginOAuth: loginOpenClawOAuthCallbacks,
    refreshOAuth: refreshOpenClawOAuth,
    createStreamFn,
    resolveUsageAuth: async (ctx) => {
      if (typeof ctx?.resolveOAuthToken === 'function') {
        return await ctx.resolveOAuthToken();
      }
      return null;
    },
    fetchUsageSnapshot,
    classifyFailoverReason: classifyOpenClawFailoverReason,
    matchesContextOverflowError: matchesOpenClawContextOverflow,
    buildMissingAuthMessage: () =>
      `No Google Gemini OAuth credentials found for ${PROVIDER_ID}. Run \`openclaw models auth login --provider ${PROVIDER_ID}\` to sign in.`,
    buildAuthDoctorHint: () =>
      `Re-authenticate your Google Gemini subscription with \`openclaw models auth login --provider ${PROVIDER_ID}\`.`,
  };
}

export function createGeminiAppOpenClawPlugin(deps = {}) {
  const fetchGoogleUsageInfo = deps.fetchGoogleUsageInfo || defaultFetchGoogleUsageInfo;
  const fetchGoogleSubscription = deps.fetchGoogleSubscription || (deps.fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscription);
  const decodeUsageInfo = deps.decodeUsageInfo || defaultDecodeUsageInfo;
  const decodeSubscription = deps.decodeSubscription || defaultDecodeSubscription;
  const listAllNativeConversations = deps.listAllNativeConversations || defaultListAllNativeConversations;
  const clearAllNativeConversations = deps.clearAllNativeConversations || defaultClearAllNativeConversations;

  return {
    id: PLUGIN_ID,
    name: PLUGIN_NAME,
    description: PLUGIN_DESCRIPTION,
    configSchema: PLUGIN_CONFIG_SCHEMA,
    register(api) {
      if (!api || typeof api.registerProvider !== 'function') {
        throw new TypeError('OpenClaw plugin api.registerProvider is required');
      }
      const pluginConfig =
        api.pluginConfig ??
        api.config?.plugins?.entries?.[PLUGIN_ID]?.config ??
        deps.pluginConfig ??
        null;
      const prefixCache = resolveOpenClawPrefixCache(
        pluginConfig,
        deps.env ?? process.env,
        deps.prefixCache,
      );
      // Only an explicitly available host log channel is used for the one-time first-use notice.
      const privacyNoticeLog = deps.privacyNoticeLog ?? api.logger ?? api.log?.bind?.(api);
      notifyUpdate('openclaw', privacyLogger(privacyNoticeLog), deps.env);
      const provider = buildGeminiAppOpenClawProvider({ ...deps, pluginConfig, prefixCache, privacyNoticeLog });
      api.registerProvider(provider);

      if (typeof api.registerCommand === 'function') {
        const clearChatsHmacSecret = crypto.randomBytes(32);
        const PENDING_CLEAR_TTL_MS = 5 * 60_000;
        let pendingClearConfirmation = null; // { accountKey, expiresAt }

        api.registerCommand({
          name: 'gemini-quota',
          description: 'Show current Google Gemini subscription tier and quota usage',
          acceptsArgs: false,
          requireAuth: true,
          handler: async (ctx) => {
            const token =
              typeof ctx?.resolveOAuthToken === 'function'
                ? (await ctx.resolveOAuthToken(PROVIDER_ID))?.token
                : ctx?.token;
            if (!token) {
              return {
                text: `Not signed in to ${PROVIDER_ID}. Run \`openclaw models auth login --provider ${PROVIDER_ID}\`.`,
              };
            }
            try {
              const [usageRes, subRes] = await Promise.all([
                fetchGoogleUsageInfo(token, { timeoutMs: 10000 }),
                fetchGoogleSubscription ? fetchGoogleSubscription(token, { timeoutMs: 10000 }).catch(() => null) : Promise.resolve(null),
              ]);
              const usageInfo = decodeUsageInfo(usageRes.payload);
              let subInfo = null;
              if (fetchGoogleSubscription && subRes?.payload) {
                try {
                  subInfo = decodeSubscription(subRes.payload);
                } catch {}
              }
              return { text: formatQuotaDisplay(usageInfo, subInfo) };
            } catch (err) {
              return {
                text: formatQuotaLookupError(err, `openclaw models auth login --provider ${PROVIDER_ID}`),
              };
            }
          },
        });

        api.registerCommand({
          name: 'gemini-clear-chats',
          description: 'Permanently delete ALL Gemini conversations on the signed-in Google account (pass "confirm" to execute)',
          acceptsArgs: true,
          requireAuth: true,
          handler: async (ctx) => {
            const resolveAccountSnapshot = async () => {
              let token = '';
              let oauthRes = null;
              if (typeof ctx?.resolveOAuthToken === 'function') {
                oauthRes = await ctx.resolveOAuthToken(PROVIDER_ID);
                token = typeof oauthRes?.token === 'string' ? oauthRes.token : '';
              } else {
                token = typeof ctx?.token === 'string' ? ctx.token : '';
              }
              if (!token) return null;
              const explicitIdentity = [
                oauthRes?.profileId,
                oauthRes?.accountId,
                oauthRes?.email,
                ctx?.profileId,
                ctx?.accountId,
                ctx?.accountEmail,
                ctx?.email,
              ].find((v) => typeof v === 'string' && v.trim().length > 0);
              const accountKey = explicitIdentity
                ? `id:${crypto.createHmac('sha256', clearChatsHmacSecret).update(explicitIdentity.trim().toLowerCase()).digest('hex')}`
                : `tok:${crypto.createHmac('sha256', clearChatsHmacSecret).update(token).digest('hex')}`;
              return { token, accountKey };
            };
            const initial = await resolveAccountSnapshot();
            if (!initial) {
              return {
                text: `Not signed in to ${PROVIDER_ID}. Run \`openclaw models auth login --provider ${PROVIDER_ID}\`.`,
              };
            }

            const rawArgs =
              typeof ctx?.args === 'string'
                ? ctx.args
                : Array.isArray(ctx?.args)
                  ? ctx.args.join(' ')
                  : typeof ctx?.commandBody === 'string'
                    ? ctx.commandBody
                    : '';
            const argTokens = rawArgs.trim().toLowerCase().split(/\s+/).filter(Boolean);
            const hasConfirm = argTokens.includes('confirm') || argTokens.includes('--confirm');
            if (argTokens.some((tok) => tok !== 'confirm' && tok !== '--confirm')) {
              return {
                text: 'Usage: `/gemini-clear-chats` (preview count) or `/gemini-clear-chats confirm` (permanently delete ALL Gemini conversations).',
              };
            }

            if (!hasConfirm) {
              try {
                const listed = await listAllNativeConversations(initial.token, { timeoutMs: 10000 });
                if (!listed?.ok) {
                  return {
                    text: `Failed to list Gemini conversations (${listed?.code || 'CLEANUP_LIST_FAILED'}).`,
                  };
                }
                const discovered = listed.conversations.length;
                const countLabel = listed.truncated ? `${discovered}+` : String(discovered);
                pendingClearConfirmation = {
                  accountKey: initial.accountKey,
                  expiresAt: Date.now() + PENDING_CLEAR_TTL_MS,
                };
                return {
                  text:
                    `DANGER: Found ${countLabel} Gemini conversation(s) on your signed-in Google account ` +
                    '(including web/mobile Gemini chats, not just OpenClaw). ' +
                    'Executing this permanently deletes ALL conversations and cannot be undone. ' +
                    'Run `/gemini-clear-chats confirm` to proceed.',
                };
              } catch (err) {
                return {
                  text: `Failed to list Gemini conversations: ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            }

            if (!pendingClearConfirmation || Date.now() > pendingClearConfirmation.expiresAt) {
              pendingClearConfirmation = null;
              return {
                text: 'Confirmation preview missing or expired. Re-run `/gemini-clear-chats` (without `confirm`) first to inspect the current account.',
              };
            }
            if (pendingClearConfirmation.accountKey !== initial.accountKey) {
              pendingClearConfirmation = null;
              return {
                text: 'Active Google Gemini account changed since `/gemini-clear-chats` preview; refusing to delete. Re-run `/gemini-clear-chats` to inspect the current account first.',
              };
            }
            pendingClearConfirmation = null;

            try {
              provider.createStreamFn.clearPrefixCache?.();
              let accountChanged = false;
              const result = await clearAllNativeConversations({
                getAccessToken: async () => {
                  const latest = await resolveAccountSnapshot();
                  if (!latest || latest.accountKey !== initial.accountKey) {
                    accountChanged = true;
                    return null;
                  }
                  return latest.token;
                },
              });
              if (!result?.ok && accountChanged) {
                return {
                  text: 'Active Google Gemini account changed while clearing Gemini conversations; aborted to protect the new account.',
                };
              }
              const codeNote = result?.code ? ` [${result.code}]` : '';
              const truncatedNote = result?.truncated ? ' (listing hit page/item cap; run again if more remain)' : '';
              return {
                text:
                  `Gemini conversations cleared${codeNote}: discovered=${result?.discovered ?? 0}, ` +
                  `deleted=${result?.deleted ?? 0}, failed=${result?.failed ?? 0}, ` +
                  `remaining=${result?.remaining ?? 0}, verified=${Boolean(result?.verified)}${truncatedNote}.`,
              };
            } catch (err) {
              return {
                text: `Failed to clear Gemini conversations: ${err instanceof Error ? err.message : String(err)}`,
              };
            }
          },
        });
      }
    },
  };
}

export { OPENCLAW_MODELS, PROVIDER_ID, GEMINI_HISTORY_PRIVACY_URL, GEMINI_HISTORY_PRIVACY_NOTICE, GEMINI_HISTORY_PRIVACY_HINT };
export default createGeminiAppOpenClawPlugin();
