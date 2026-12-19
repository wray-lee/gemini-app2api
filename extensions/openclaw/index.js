import {
  PROVIDER_ID,
  OPENCLAW_MODELS,
  buildOpenClawProviderConfig,
  normalizeGeminiAppModelId,
  resolveDynamicGeminiAppModel,
} from './models.js';
import { createOpenClawAuthHandlers } from './auth.js';
import { createOpenClawUsageFetcher } from './usage.js';
import {
  createOpenClawStreamFnFactory,
  classifyOpenClawFailoverReason,
  matchesOpenClawContextOverflow,
  resolveOpenClawPrefixCache,
} from './stream.js';
import { formatQuotaDisplay } from '../pi/provider.js';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';

export const PLUGIN_ID = PROVIDER_ID;
export const PLUGIN_NAME = 'Gemini App';
export const PLUGIN_DESCRIPTION =
  'Zero-dependency native Gemini HTTP/2 provider for OpenClaw (Gemini Neon, Carbon, Helium, Flash Lite, Auto) using your Google Gemini subscription via OAuth.';

export const PLUGIN_CONFIG_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    prefixCache: Object.freeze({
      type: 'boolean',
      default: false,
      description:
        'Opt-in stateless prefix caching using ephemeral temporaryChat Robin continuation handles (saves prompt payload bytes on long multi-turn text/tool sessions; off by default).',
    }),
  }),
});

export const EMPTY_CONFIG_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({}),
});

export function buildGeminiAppOpenClawProvider(deps = {}) {
  const {
    runOpenClawOAuthLogin,
    refreshOpenClawOAuth,
    loginOpenClawOAuthCallbacks,
  } = createOpenClawAuthHandlers(deps);
  const fetchUsageSnapshot = createOpenClawUsageFetcher(deps);
  const createStreamFn = createOpenClawStreamFnFactory(deps);

  return {
    id: PROVIDER_ID,
    label: PLUGIN_NAME,
    aliases: ['gemini-app2api'],
    envVars: ['GEMINI_OAUTH_CLIENT_ID', 'GEMINI_OAUTH_CLIENT_SECRET', 'GEMINI_OPENCLAW_PREFIX_CACHE'],
    auth: [
      {
        id: 'oauth',
        label: 'Google Gemini account (OAuth)',
        hint: 'Use your Google Gemini Pro / Ultra / Free subscription directly over native HTTP/2',
        kind: 'oauth',
        starterModel: `${PROVIDER_ID}/gemini-neon`,
        run: runOpenClawOAuthLogin,
        wizard: {
          choiceId: 'gemini-app-oauth',
          choiceLabel: 'Gemini App (Google OAuth)',
          choiceHint: 'Sign in with your Google Gemini subscription (Neon 256k, Carbon 256k on Pro/Ultra, Helium 256k, Flash Lite, Auto)',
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
    isModernModelRef: ({ modelId }) => {
      const canonical = normalizeGeminiAppModelId(modelId);
      return canonical === 'gemini-neon' || canonical === 'gemini-carbon' || canonical === 'gemini-helium';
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
      api.registerProvider(buildGeminiAppOpenClawProvider({ ...deps, pluginConfig, prefixCache }));

      if (typeof api.registerCommand === 'function') {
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
                text: `Failed to fetch Gemini quota: ${err instanceof Error ? err.message : String(err)}`,
              };
            }
          },
        });
      }
    },
  };
}

export { OPENCLAW_MODELS, PROVIDER_ID };
export default createGeminiAppOpenClawPlugin();
