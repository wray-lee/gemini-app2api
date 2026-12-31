import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.mjs';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.mjs';
import { FREE_TIER_MODELS } from '../../src/openai-contract.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.mjs';
import { resolveOAuthConfig } from '../pi/auth.js';
import { PROVIDER_ID, PROVIDER_NAME, buildOpenCodeV2Models, isModelExcludedForTier } from './models.js';
import { createOpenCodeAutoCleanup, createOpenCodeFetch } from './fetch.js';
import {
  parseOpenCodeTimeoutMs,
  resolveOpenCodeAcceptTerms,
  resolveOpenCodePrefixCache,
  resolveOpenCodeStreamThoughts,
  resolveOpenCodeTimeoutMs,
  GEMINI_HISTORY_PRIVACY_NOTICE,
} from './auth.js';
import {
  BRIDGE_TOKEN_HEADER,
  MAX_BRIDGE_BODY_BYTES,
  MAX_BRIDGE_TOTAL_BODY_BYTES,
  startOpenCodeV2Bridge,
} from './v2-bridge.js';
import { createOpenCodeV2CredentialManager } from './v2-oauth.js';

export const OPENCODE_V2_PLUGIN_ID = 'opencode-gemini-app';
export const OPENCODE_V2_OAUTH_METHOD_ID = 'google-gemini-oauth';
export { BRIDGE_TOKEN_HEADER, startOpenCodeV2Bridge };

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createGeminiAppOpenCodeV2Plugin(deps = {}) {
  const {
    env = process.env,
    acceptTerms = resolveOpenCodeAcceptTerms(env),
    streamThoughts = resolveOpenCodeStreamThoughts(env),
    prefixCache = resolveOpenCodePrefixCache(env),
    defaultReasoningEffort = undefined,
    maxRecoveryRetries = undefined,
    ssePrefixBufferBytes = undefined,
    startLoopbackLogin = defaultStartLoopbackLogin,
    refreshNativeCredential = defaultRefreshNativeCredential,
    acceptGoogleMainTerms = defaultAcceptGoogleMainTerms,
    fetchGoogleSubscription,
    fetchGoogleUsageInfo,
    decodeSubscription = defaultDecodeSubscription,
    identifyGoogleAccount = defaultIdentifyGoogleAccount,
    defaultProfile = DEFAULT_OAUTH_PROFILE,
    openTurn,
    uploadImages,
    autoDeleteConversations,
    deleteConversation,
    now = Date.now,
    timeoutMs = undefined,
    outputLimit = undefined,
    modelOutputLimits = undefined,
    maxBodyBytes = MAX_BRIDGE_BODY_BYTES,
    maxTotalBodyBytes = Math.max(maxBodyBytes, MAX_BRIDGE_TOTAL_BODY_BYTES),
  } = deps;
  const effectiveTimeoutMs = parseOpenCodeTimeoutMs(timeoutMs) ?? resolveOpenCodeTimeoutMs(env);
  const subscriptionFetch = fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscription;

  return {
    id: OPENCODE_V2_PLUGIN_ID,
    async setup(ctx) {
      const prefixCacheEnabled = Boolean(prefixCache);
      const { autoCleanup, createContinuationCache, clearPrefixCache } = createOpenCodeAutoCleanup({
        env,
        ...(autoDeleteConversations !== undefined ? { autoDeleteConversations } : {}),
        ...(openTurn ? { openTurn } : {}),
        ...(deleteConversation !== undefined ? { deleteConversation } : {}),
      });
      const continuationCache = prefixCacheEnabled ? createContinuationCache() : null;

      const eventAbort = new AbortController();
      const activeLoginSessions = new Set();
      const registrations = [];

      const credentialManager = createOpenCodeV2CredentialManager({
        ctx,
        eventSignal: eventAbort.signal,
        continuationCache,
        env,
        acceptTerms,
        oauthMethodId: OPENCODE_V2_OAUTH_METHOD_ID,
        defaultProfile,
        refreshNativeCredential,
        acceptGoogleMainTerms,
        subscriptionFetch,
        decodeSubscription,
        identifyGoogleAccount,
        now,
      });

      const openCodeFetch = createOpenCodeFetch({
        resolveAccessToken: credentialManager.resolveAccessToken,
        getSubscriptionTier: credentialManager.getActiveTier,
        getAccountEpoch: credentialManager.getAccountEpoch,
        getClientInstanceId: credentialManager.getClientInstanceId,
        ...(openTurn ? { openTurn } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        streamThoughts: Boolean(streamThoughts),
        prefixCache: prefixCacheEnabled,
        ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
        ...(maxRecoveryRetries !== undefined ? { maxRecoveryRetries } : {}),
        ...(ssePrefixBufferBytes !== undefined ? { ssePrefixBufferBytes } : {}),
        ...(continuationCache ? { continuationCache } : {}),
        autoCleanup,
        ...(autoDeleteConversations !== undefined ? { autoDeleteConversations } : {}),
        ...(deleteConversation !== undefined ? { deleteConversation } : {}),
        env,
        now,
        timeoutMs: effectiveTimeoutMs,
      });

      const bridge = await startOpenCodeV2Bridge({ openCodeFetch, maxBodyBytes, maxTotalBodyBytes });

      let disposed = false;
      const disposeAll = async () => {
        if (disposed) return;
        disposed = true;
        clearPrefixCache();
        eventAbort.abort(new Error('OpenCode V2 plugin unloaded'));
        for (const session of [...activeLoginSessions]) {
          try { session.close('PLUGIN_UNLOADED'); } catch {}
        }
        activeLoginSessions.clear();
        while (registrations.length > 0) {
          const reg = registrations.pop();
          try {
            await reg?.dispose?.();
          } catch {}
        }
        await bridge.close();
      };

      try {
        const integrationReg = await ctx.integration.transform((editor) => {
          editor.update(PROVIDER_ID, (integration) => {
            integration.name = PROVIDER_NAME;
          });
          editor.method.update({
            integrationID: PROVIDER_ID,
            method: {
              id: OPENCODE_V2_OAUTH_METHOD_ID,
              type: 'oauth',
              label: acceptTerms
                ? 'Google Gemini OAuth (Browser or Paste Redirect URL — accepts native Gemini Terms)'
                : 'Google Gemini OAuth (Browser or Paste Redirect URL)',
            },
            authorize: async (input) => {
              const config = resolveOAuthConfig({ defaultProfile, env });
              const loginSignal = input?.signal
                ? AbortSignal.any([eventAbort.signal, input.signal])
                : eventAbort.signal;
              const session = await startLoopbackLogin(config, { signal: loginSignal });
              activeLoginSessions.add(session);
              const authUrl = typeof session?.authorizationUrl === 'string' && session.authorizationUrl.trim()
                ? session.authorizationUrl.trim()
                : '';
              if (!authUrl) {
                activeLoginSessions.delete(session);
                try { session?.close?.('NO_AUTH_URL'); } catch {}
                throw new Error('OAuth loopback login did not return an authorization URL');
              }
              const callback = (async () => {
                try {
                  const tokens = await session.done;
                  return await credentialManager.finalizeOAuthCredential(config, tokens, {}, { signal: loginSignal });
                } finally {
                  activeLoginSessions.delete(session);
                  try { session.close('LOGIN_CLEANUP'); } catch {}
                }
              })();
              // Prevent UnhandledPromiseRejection if OpenCode cancels/abandons an attempt without awaiting callback.
              callback.catch(() => {});
              return {
                url: authUrl,
                instructions: acceptTerms
                  ? `Complete Google sign-in in your browser, or paste the full localhost redirect URL (containing code=...) if running remotely. Completing sign-in also accepts native Gemini Terms of Service on your behalf (set GEMINI_OPENCODE_ACCEPT_TERMS=0 to opt out).\n\n${GEMINI_HISTORY_PRIVACY_NOTICE}`
                  : `Complete Google sign-in in your browser, or paste the full localhost redirect URL (containing code=...) if running remotely. Native Gemini Terms of Service acceptance is disabled (GEMINI_OPENCODE_ACCEPT_TERMS=0).\n\n${GEMINI_HISTORY_PRIVACY_NOTICE}`,
                mode: 'auto',
                callback,
                async submit(redirect) {
                  if (typeof redirect !== 'string' || (!redirect.includes('code=') && !redirect.includes('error='))) {
                    throw new Error('Expected full localhost redirect URL containing code=... or error=...');
                  }
                  await session.completeCallbackUrl(redirect.trim());
                },
              };
            },
            refresh: credentialManager.refreshOAuthCredential,
            label: (credential) => {
              const email = credential?.metadata?.email;
              return typeof email === 'string' && email.trim() ? email.trim() : undefined;
            },
          });
        });
        if (integrationReg) registrations.push(integrationReg);

        // Subscribe to credential/integration events BEFORE taking the initial snapshot so switches
        // occurring during startup are never lost; reconnect with bounded backoff on unexpected stream errors.
        if (typeof ctx?.event?.subscribe === 'function') {
          void (async () => {
            let backoffMs = 500;
            while (!eventAbort.signal.aborted) {
              try {
                const stream = ctx.event.subscribe({ signal: eventAbort.signal });
                if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return;
                backoffMs = 500;
                for await (const event of stream) {
                  if (eventAbort.signal.aborted) return;
                  const type = event?.type;
                  const integrationID =
                    event?.data?.integrationID ?? event?.properties?.integrationID ?? event?.integrationID;
                  const isRelevantType =
                    typeof type === 'string' &&
                    (type.startsWith('credential.') || type === 'integration.updated');
                  if (isRelevantType && (!integrationID || integrationID === PROVIDER_ID)) {
                    credentialManager.bumpSwitchGeneration();
                    await credentialManager.updateTierFromActiveConnection({ reloadModels: true });
                  }
                }
                if (eventAbort.signal.aborted) return;
                // Clean EOF on a finite test/mock stream: do not spin forever.
                return;
              } catch {
                if (eventAbort.signal.aborted) return;
                await sleepWithSignal(backoffMs, eventAbort.signal);
                backoffMs = Math.min(5000, backoffMs * 2);
              }
            }
          })();
        }

        await credentialManager.updateTierFromActiveConnection({ reloadModels: false });

        const providerReg = await ctx.provider.transform((editor) => {
          editor.add({
            info: {
              id: PROVIDER_ID,
              integrationID: PROVIDER_ID,
              name: PROVIDER_NAME,
              activation: 'auto',
              package: '@opencode/ai/providers/openai-compatible',
              headers: {
                [BRIDGE_TOKEN_HEADER]: bridge.token,
              },
              settings: {
                baseURL: bridge.baseUrl,
                timeout: effectiveTimeoutMs,
                headerTimeout: false,
                chunkTimeout: false,
              },
            },
            models: buildOpenCodeV2Models({
              providerID: PROVIDER_ID,
              env,
              outputLimit,
              modelOutputLimits,
            }),
          });
        });
        if (providerReg) registrations.push(providerReg);

        if (typeof ctx?.model?.transform === 'function') {
          const modelReg = await ctx.model.transform((editor) => {
            const currentTier = credentialManager.markModelTierApplied();
            const freeTier = currentTier === 'free';
            // Neon and Carbon are excluded on Free and Plus plans; Pro and Ultra keep them alongside their other models.
            if (!freeTier && !isModelExcludedForTier('gemini-neon', currentTier) && !isModelExcludedForTier('gemini-carbon', currentTier)) return;
            for (const model of editor.list(PROVIDER_ID)) {
              if (freeTier ? !FREE_TIER_MODELS.includes(model.id) : isModelExcludedForTier(model.id, currentTier)) {
                editor.update(model.providerID, model.id, (draft) => {
                  draft.enabled = false;
                });
              }
            }
          });
          if (modelReg) registrations.push(modelReg);
        }

        await credentialManager.markSetupReady();

        return disposeAll;
      } catch (err) {
        await disposeAll();
        throw err;
      }
    },
  };
}

export const GeminiAppOpenCodeV2Plugin = createGeminiAppOpenCodeV2Plugin();
export default GeminiAppOpenCodeV2Plugin;
