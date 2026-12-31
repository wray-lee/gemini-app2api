import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels } from './models.js';
import { createOpenCodeAuthHook, parseOpenCodeTimeoutMs } from './auth.js';
import { parseOpenCodeSsePrefixBufferBytes } from './fetch.js';
import { notifyUpdate } from '../../src/gateway/update-check.mjs';

export function createGeminiAppOpenCodePlugin(deps = {}) {
  return async function GeminiAppOpenCodePlugin(input = {}, options = {}) {
    const hostTimeoutMs = parseOpenCodeTimeoutMs(options?.timeoutMs);
    const hostSsePrefixBufferBytes = parseOpenCodeSsePrefixBufferBytes(options?.ssePrefixBufferBytes);
    const tui = (deps.client ?? input?.client)?.tui;
    if (typeof tui?.showToast === 'function') {
      notifyUpdate('opencode', message => tui.showToast({ body: { message, variant: 'info' } }), deps.env);
    }
    const { auth, resolveSubscriptionTier } = createOpenCodeAuthHook({
      client: input?.client,
      ...deps,
      ...(typeof options?.prefixCache === 'boolean' ? { prefixCache: options.prefixCache } : {}),
      ...(typeof options?.streamThoughts === 'boolean' ? { streamThoughts: options.streamThoughts } : {}),
      ...(options?.defaultReasoningEffort !== undefined ? { defaultReasoningEffort: options.defaultReasoningEffort } : {}),
      ...(options?.maxRecoveryRetries !== undefined ? { maxRecoveryRetries: options.maxRecoveryRetries } : {}),
      ...(hostSsePrefixBufferBytes !== undefined ? { ssePrefixBufferBytes: hostSsePrefixBufferBytes } : {}),
      ...(hostTimeoutMs !== undefined ? { timeoutMs: hostTimeoutMs } : {}),
    });

    return {
      async config(cfg) {
        mergeOpenCodeConfig(cfg, {
          env: deps.env,
          depsOptions: {
            outputLimit: deps.outputLimit,
            modelOutputLimits: deps.modelOutputLimits,
          },
          pluginOptions: {
            outputLimit: options?.outputLimit,
            modelOutputLimits: options?.modelOutputLimits,
          },
        });
      },
      auth,
      provider: {
        id: PROVIDER_ID,
        async models(provider, context) {
          const tier = await resolveSubscriptionTier(context);
          return filterOpenCodeModels(provider?.models, tier);
        },
      },
    };
  };
}
