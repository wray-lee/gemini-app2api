import { FREE_TIER_MODELS, MODEL_SPECS, REASONING_EFFORT_LEVELS, canonicalModel } from '../../src/openai-contract.mjs';
import { isCarbonExcludedTier, isNeonExcludedTier, isModelExcludedForTier } from '../../src/gateway/subscription.mjs';
export { isCarbonExcludedTier, isNeonExcludedTier, isModelExcludedForTier };

export const PROVIDER_ID = 'gemini-app';
export const PROVIDER_NAME = 'Gemini App (Direct HTTP/2)';
export const VIRTUAL_BASE_URL = 'https://gemini-app.local/v1';
export const INPUT_MODALITIES = Object.freeze(['text', 'image', 'audio', 'video', 'pdf']);
export const MIN_OPENCODE_OUTPUT_LIMIT = 1;
export const MAX_OPENCODE_OUTPUT_LIMIT = 131_072;
export const OPENCODE_OUTPUT_LIMIT_ENV = 'GEMINI_OPENCODE_OUTPUT_LIMIT';
export const OPENCODE_MODEL_OUTPUT_LIMITS_ENV = 'GEMINI_OPENCODE_MODEL_OUTPUT_LIMITS';

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseOpenCodeOutputLimit(raw) {
  let value;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return undefined;
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,6}$/.test(trimmed)) return undefined;
    value = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < MIN_OPENCODE_OUTPUT_LIMIT || value > MAX_OPENCODE_OUTPUT_LIMIT) {
    return undefined;
  }
  return value;
}

function resolveKnownOverrideModelId(rawKey) {
  if (typeof rawKey !== 'string') return null;
  let trimmed = rawKey.trim();
  if (!trimmed || trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype') return null;
  if (trimmed.startsWith(`${PROVIDER_ID}/`)) trimmed = trimmed.slice(PROVIDER_ID.length + 1);
  const resolved = canonicalModel(trimmed);
  return typeof resolved === 'string' && Object.hasOwn(MODEL_SPECS, resolved) ? resolved : null;
}

export function parseOpenCodeModelOutputLimits(raw) {
  const out = {};
  if (isPlainRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      const id = resolveKnownOverrideModelId(key);
      const parsed = parseOpenCodeOutputLimit(val);
      if (id && parsed !== undefined) out[id] = parsed;
    }
    return out;
  }
  if (typeof raw !== 'string') return out;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return out;
  if (trimmed.startsWith('{')) {
    try {
      const parsedJson = JSON.parse(trimmed);
      if (isPlainRecord(parsedJson)) return parseOpenCodeModelOutputLimits(parsedJson);
    } catch {
      return out;
    }
    return out;
  }
  for (const entry of trimmed.split(',')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const id = resolveKnownOverrideModelId(entry.slice(0, eq));
    const parsed = parseOpenCodeOutputLimit(entry.slice(eq + 1));
    if (id && parsed !== undefined) out[id] = parsed;
  }
  return out;
}

export function resolveOpenCodeModelOutputLimits({
  env = process.env,
  depsOptions = null,
  pluginOptions = null,
  providerOptions = null,
} = {}) {
  const resolved = Object.fromEntries(
    Object.entries(MODEL_SPECS).map(([id, spec]) => [id, spec.maxTokens]),
  );
  const applyLayer = (globalRaw, perModelRaw) => {
    const globalLimit = parseOpenCodeOutputLimit(globalRaw);
    if (globalLimit !== undefined) {
      for (const id of Object.keys(resolved)) resolved[id] = globalLimit;
    }
    const perModel = parseOpenCodeModelOutputLimits(perModelRaw);
    for (const [id, limit] of Object.entries(perModel)) {
      resolved[id] = limit;
    }
  };
  applyLayer(env?.[OPENCODE_OUTPUT_LIMIT_ENV], env?.[OPENCODE_MODEL_OUTPUT_LIMITS_ENV]);
  if (isPlainRecord(depsOptions)) applyLayer(depsOptions.outputLimit, depsOptions.modelOutputLimits);
  if (isPlainRecord(pluginOptions)) applyLayer(pluginOptions.outputLimit, pluginOptions.modelOutputLimits);
  if (isPlainRecord(providerOptions)) applyLayer(providerOptions.outputLimit, providerOptions.modelOutputLimits);
  return resolved;
}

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

export function buildOpenCodeProviderConfig(limitOptions = {}) {
  const outputLimits = resolveOpenCodeModelOutputLimits(limitOptions);
  const models = JSON.parse(JSON.stringify(OPENCODE_MODELS));
  for (const [id, output] of Object.entries(outputLimits)) {
    if (models[id]?.limit) models[id].limit.output = output;
  }
  return {
    npm: '@ai-sdk/openai-compatible',
    name: PROVIDER_NAME,
    // Magpie's plugin host resolves provider.api and each model's url from this
    // declaration; options.baseURL alone is ignored by Magpie (empty url -> 502).
    api: VIRTUAL_BASE_URL,
    options: {
      baseURL: VIRTUAL_BASE_URL,
    },
    models,
  };
}

export function mergeOpenCodeConfig(cfg, limitOptions = {}) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  cfg.provider = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {};
  const existing = cfg.provider[PROVIDER_ID] && typeof cfg.provider[PROVIDER_ID] === 'object'
    ? cfg.provider[PROVIDER_ID]
    : {};
  const existingOptions = isPlainRecord(existing.options) ? existing.options : {};
  const defaults = buildOpenCodeProviderConfig({
    ...limitOptions,
    providerOptions: existingOptions,
  });
  const mergedModels = { ...defaults.models };
  if (isPlainRecord(existing.models)) {
    for (const [id, userModel] of Object.entries(existing.models)) {
      if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
      const baseModel = Object.hasOwn(mergedModels, id) ? mergedModels[id] : null;
      if (baseModel && isPlainRecord(userModel)) {
        const userLimit = isPlainRecord(userModel.limit) ? userModel.limit : null;
        mergedModels[id] = {
          ...baseModel,
          ...userModel,
          ...(baseModel.limit || userLimit
            ? {
                limit: {
                  ...baseModel.limit,
                  ...(userLimit || {}),
                  ...(userLimit && Object.hasOwn(userLimit, 'output')
                    ? { output: parseOpenCodeOutputLimit(userLimit.output) ?? baseModel.limit.output }
                    : {}),
                },
              }
            : {}),
        };
      } else {
        mergedModels[id] = userModel;
      }
    }
  }
  cfg.provider[PROVIDER_ID] = {
    ...defaults,
    ...existing,
    options: {
      ...defaults.options,
      ...existingOptions,
    },
    models: mergedModels,
  };
  return cfg;
}

export function normalizeOpenCodeModelId(raw) {
  if (typeof raw !== 'string') return 'gemini-neon';
  let trimmed = raw.trim();
  if (trimmed.startsWith(`${PROVIDER_ID}/`)) trimmed = trimmed.slice(PROVIDER_ID.length + 1);
  return canonicalModel(trimmed);
}

export function buildOpenCodeV2Models({
  providerID = PROVIDER_ID,
  env = process.env,
  outputLimit = undefined,
  modelOutputLimits = undefined,
} = {}) {
  const outputLimits = resolveOpenCodeModelOutputLimits({
    env,
    pluginOptions: { outputLimit, modelOutputLimits },
  });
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
      output: outputLimits[id] ?? spec.maxTokens,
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
