import { FREE_TIER_MODELS, MODEL_SPECS, REASONING_EFFORT_LEVELS, canonicalModel } from '../../src/openai-contract.mjs';
import { isCarbonExcludedTier, isNeonExcludedTier, isModelExcludedForTier } from '../../src/gateway/subscription.mjs';
export { isCarbonExcludedTier, isNeonExcludedTier, isModelExcludedForTier };

export const PROVIDER_ID = 'gemini-app';
export const PROVIDER_NAME = 'Gemini App (Direct HTTP/2)';
export const VIRTUAL_BASE_URL = 'https://gemini-app.local/v1';
export const INPUT_MODALITIES = Object.freeze(['text', 'image', 'audio', 'video', 'pdf']);

// Magpie/OpenCode reasoning levels use the effort names this plugin accepts via
// reasoning_effort/reasoning.effort or Magpie's x-magpie-effort header.
export const OPENCODE_REASONING_VARIANTS = Object.freeze(
  Object.fromEntries(
    Object.keys(REASONING_EFFORT_LEVELS).map((effort) => [effort, Object.freeze({ reasoningEffort: effort })]),
  ),
);

export const OPENCODE_MODELS = Object.freeze(
  Object.fromEntries(
    Object.entries(MODEL_SPECS).map(([id, spec]) => [
      id,
      Object.freeze({
        id,
        name: spec.name,
        attachment: true,
        reasoning: spec.reasoning,
        tool_call: true,
        temperature: false,
        modalities: Object.freeze({
          input: INPUT_MODALITIES,
          output: Object.freeze(['text']),
        }),
        cost: Object.freeze({
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
        }),
        limit: Object.freeze({
          context: spec.contextWindow,
          output: spec.maxTokens,
        }),
        ...(spec.reasoning ? { variants: OPENCODE_REASONING_VARIANTS } : {}),
      }),
    ]),
  ),
);

export function buildOpenCodeProviderConfig() {
  return {
    npm: '@ai-sdk/openai-compatible',
    name: PROVIDER_NAME,
    // Magpie's plugin host resolves provider.api and each model's url from this
    // declaration; options.baseURL alone is ignored by Magpie (empty url -> 502).
    api: VIRTUAL_BASE_URL,
    options: {
      baseURL: VIRTUAL_BASE_URL,
    },
    models: JSON.parse(JSON.stringify(OPENCODE_MODELS)),
  };
}

export function mergeOpenCodeConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  cfg.provider = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {};
  const existing = cfg.provider[PROVIDER_ID] && typeof cfg.provider[PROVIDER_ID] === 'object'
    ? cfg.provider[PROVIDER_ID]
    : {};
  const defaults = buildOpenCodeProviderConfig();
  cfg.provider[PROVIDER_ID] = {
    ...defaults,
    ...existing,
    options: {
      ...defaults.options,
      ...(existing.options && typeof existing.options === 'object' ? existing.options : {}),
    },
    models: {
      ...defaults.models,
      ...(existing.models && typeof existing.models === 'object' ? existing.models : {}),
    },
  };
  return cfg;
}

export function normalizeOpenCodeModelId(raw) {
  if (typeof raw !== 'string') return 'gemini-neon';
  let trimmed = raw.trim();
  if (trimmed.startsWith(`${PROVIDER_ID}/`)) trimmed = trimmed.slice(PROVIDER_ID.length + 1);
  return canonicalModel(trimmed);
}

export function buildOpenCodeV2Models({ providerID = PROVIDER_ID } = {}) {
  return Object.entries(MODEL_SPECS).map(([id, spec]) => ({
    id,
    modelID: id,
    providerID,
    name: spec.name,
    capabilities: {
      tools: true,
      input: [...INPUT_MODALITIES],
      output: ['text'],
      temperature: false,
    },
    variants: spec.reasoning
      ? Object.entries(OPENCODE_REASONING_VARIANTS).map(([id, settings]) => ({ id, settings: { ...settings } }))
      : [],
    time: { released: 0 },
    cost: [
      {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
    ],
    status: 'active',
    enabled: true,
    limit: {
      context: spec.contextWindow,
      output: spec.maxTokens,
    },
  }));
}

export function filterOpenCodeModels(models, subscriptionTier) {
  if (!models || typeof models !== 'object') return {};
  if (subscriptionTier === 'free') {
    // Free accounts see only the free-tier IDs, in catalog order (same order rule as other tiers).
    return Object.fromEntries(
      Object.entries(models).filter(([id]) => FREE_TIER_MODELS.includes(id)),
    );
  }
  const all = { ...models };
  for (const id of Object.keys(all)) {
    if (isModelExcludedForTier(id, subscriptionTier)) delete all[id];
  }
  return all;
}
