/** Antigravity Gateway routing model profiles, URL validation, path resolution,
 * and higher-precedence MDM/environment override detection.
 *
 * Security invariants:
 * - Zero `child_process` usage.
 * - Stricter Antigravity URL validation: HTTPS or loopback HTTP only.
 * - Bounded custom models list (max 32).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { MODEL_ALIASES, MODEL_SPECS, NATIVE_MODELS } from '../../src/openai-contract.mjs';
import { DEFAULT_MCP_HOME_DIRNAME } from './auth.js';
import {
  SAFE_GATEWAY_MODEL_RE,
  canonicalizeGatewayBaseUrl,
} from './settings.js';
import {
  createRoutingError,
  MAX_CONFIG_BYTES,
} from './antigravity-routing-io.js';

export const ANTIGRAVITY_ROUTING_STATE_FILENAME = 'antigravity-routing-state.json';
export const ANTIGRAVITY_MAX_CUSTOM_MODELS = 32;

const AGY_ENV_KEYS = Object.freeze([
  'AGY_LLM_GATEWAY_URL',
  'AGY_LLM_GATEWAY_API_KEY',
  'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
  'AGY_LLM_GATEWAY_MODELS',
  'AGY_LLM_GATEWAY_HEADERS',
  'AGY_LLM_GATEWAY_PROXY_URL',
  'AGY_LLM_GATEWAY_CA_CERT',
  'AGY_LLM_GATEWAY_CLIENT_CERT',
  'AGY_LLM_GATEWAY_CLIENT_KEY',
]);

const NATIVE_MODEL_PROFILES = Object.freeze({
  'gemini-neon': Object.freeze({
    displayName: 'Gemini 4 Neon (App2API)',
    description: 'Gemini App PRO mode via gemini-app2api Gateway',
    provider: 'google',
    maxTokens: MODEL_SPECS['gemini-neon']?.contextWindow || 256_000,
    maxOutputTokens: MODEL_SPECS['gemini-neon']?.maxTokens || 32_768,
    supportsThinking: true,
    thinkingBudget: 16_384,
    supportsImages: true,
    supportsPdf: true,
    supportsVideo: true,
  }),
  'gemini-carbon': Object.freeze({
    displayName: 'Gemini 4 Carbon (App2API)',
    description: 'Gemini App ULTRA mode via gemini-app2api Gateway',
    provider: 'google',
    maxTokens: MODEL_SPECS['gemini-carbon']?.contextWindow || 256_000,
    maxOutputTokens: MODEL_SPECS['gemini-carbon']?.maxTokens || 32_768,
    supportsThinking: true,
    thinkingBudget: 16_384,
    supportsImages: true,
    supportsPdf: true,
    supportsVideo: true,
  }),
  'gemini-helium': Object.freeze({
    displayName: 'Gemini Helium (App2API)',
    description: 'Gemini App FAST mode via gemini-app2api Gateway',
    provider: 'google',
    maxTokens: MODEL_SPECS['gemini-helium']?.contextWindow || 256_000,
    maxOutputTokens: MODEL_SPECS['gemini-helium']?.maxTokens || 32_768,
    supportsThinking: true,
    thinkingBudget: 8_192,
    supportsImages: true,
    supportsPdf: true,
    supportsVideo: true,
  }),
  'gemini-auto': Object.freeze({
    displayName: 'Gemini Auto (App2API)',
    description: 'Gemini App temporary-chat Auto route (zero saved history, Free-tier safe)',
    provider: 'google',
    maxTokens: 128_000,
    maxOutputTokens: MODEL_SPECS['gemini-auto']?.maxTokens || 8_192,
    supportsThinking: false,
    supportsImages: true,
    supportsPdf: true,
    supportsVideo: true,
  }),
});

function isLoopbackHost(hostname) {
  const raw = String(hostname || '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (!raw) return false;
  if (raw === 'localhost' || raw === '::1' || raw === '0:0:0:0:0:0:0:1') return true;
  if (net.isIP(raw) === 4) {
    return raw.startsWith('127.');
  }
  return false;
}

/** Strict Antigravity Gateway URL validation:
 * - HTTPS allowed for any valid host.
 * - Plain HTTP allowed ONLY for loopback (localhost, 127.0.0.0/8, ::1).
 * - Strips trailing /v1beta, /v1, /v1/models, /v1/chat/completions, /v1/responses suffixes (idempotent for saved base URLs).
 */
export function validateAntigravityGatewayUrl(rawUrl) {
  const base = canonicalizeGatewayBaseUrl(rawUrl);
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw createRoutingError('Invalid Gateway URL for Antigravity.', 'INVALID_ANTIGRAVITY_GATEWAY_URL');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw createRoutingError(
      'Antigravity rejects plain http:// Gateway URLs unless the host is loopback (localhost, 127.0.0.0/8, or ::1). Use https:// for remote or LAN gateways.',
      'ANTIGRAVITY_HTTPS_REQUIRED',
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw createRoutingError('Gateway URL must use https:// or loopback http://.', 'INVALID_ANTIGRAVITY_GATEWAY_URL');
  }
  return base;
}

export function resolveAntigravityConfigPath({ configPath, env = process.env } = {}) {
  if (typeof configPath === 'string' && configPath.trim()) {
    return path.resolve(configPath.trim());
  }
  const geminiHome = typeof env?.GEMINI_HOME === 'string' && env.GEMINI_HOME.trim()
    ? path.resolve(env.GEMINI_HOME.trim())
    : path.join(os.homedir(), '.gemini');
  return path.join(geminiHome, 'config', 'config.json');
}

export function resolveAntigravityRoutingStatePath({ statePath, env = process.env } = {}) {
  if (typeof statePath === 'string' && statePath.trim()) {
    return path.resolve(statePath.trim());
  }
  const mcpHome = typeof env?.GEMINI_MCP_HOME === 'string' && env.GEMINI_MCP_HOME.trim()
    ? path.resolve(env.GEMINI_MCP_HOME.trim())
    : path.join(os.homedir(), DEFAULT_MCP_HOME_DIRNAME);
  return path.join(mcpHome, ANTIGRAVITY_ROUTING_STATE_FILENAME);
}

export function resolveAdminSettingsPath({ adminSettingsPath, platform = process.platform, env = process.env } = {}) {
  if (typeof adminSettingsPath === 'string' && adminSettingsPath.trim()) {
    return path.resolve(adminSettingsPath.trim());
  }
  if (platform === 'darwin') {
    return '/Library/Application Support/Antigravity/admin_settings.json';
  }
  if (platform === 'win32') {
    const programData = typeof env?.ProgramData === 'string' && env.ProgramData.trim()
      ? env.ProgramData.trim()
      : 'C:\\ProgramData';
    return path.join(programData, 'Antigravity', 'admin_settings.json');
  }
  return '/etc/antigravity/admin_settings.json';
}

export function detectHigherPrecedenceOverrides({ env = process.env, platform = process.platform, adminSettingsPath } = {}) {
  const envOverrides = [];
  for (const key of AGY_ENV_KEYS) {
    if (typeof env?.[key] === 'string' && env[key].trim()) {
      envOverrides.push(key);
    }
  }
  const adminPath = resolveAdminSettingsPath({ adminSettingsPath, platform, env });
  let adminOverride = null;
  let adminSettingsState = 'absent';
  try {
    const stat = fs.lstatSync(adminPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
      adminSettingsState = 'unreadable';
    } else {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(adminPath, 'utf8'));
      } catch {
        adminSettingsState = 'unreadable';
      }
      if (adminSettingsState !== 'unreadable') {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const hasGateway = Boolean(parsed.gateway && typeof parsed.gateway === 'object');
          const hasModels = Boolean(parsed.models && typeof parsed.models === 'object');
          if (hasGateway || hasModels) {
            adminSettingsState = 'detected';
            adminOverride = {
              active: true,
              path: adminPath,
              hasGateway,
              hasModels,
              gatewayEnabled: parsed.gateway?.enabled === true,
            };
          } else {
            adminSettingsState = 'absent';
          }
        } else {
          adminSettingsState = 'unreadable';
        }
      }
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      adminSettingsState = 'absent';
    } else {
      adminSettingsState = 'unreadable';
    }
  }
  return {
    adminSettingsState,
    hasAdminSettings: adminSettingsState === 'detected',
    adminOverride,
    envVars: envOverrides,
    hasHigherPrecedenceOverride: Boolean(adminSettingsState === 'detected' || envOverrides.length > 0),
  };
}

function inferThirdPartyProvider(modelId) {
  const lower = String(modelId || '').toLowerCase();
  if (lower.startsWith('google/') || lower.startsWith('gemini')) return 'google';
  if (lower.startsWith('anthropic/') || lower.startsWith('claude')) return 'anthropic';
  if (lower.startsWith('openai/') || lower.startsWith('gpt') || /^o[134](?:$|[-._])/.test(lower)) return 'openai';
  return null;
}

function buildModelEntry(modelId) {
  const native = NATIVE_MODEL_PROFILES[modelId];
  if (native) {
    return {
      modelId,
      ...native,
    };
  }
  const provider = inferThirdPartyProvider(modelId);
  return {
    modelId,
    displayName: modelId,
    ...(provider ? { provider } : {}),
    maxTokens: 128_000,
    maxOutputTokens: 16_384,
    supportsThinking: false,
  };
}

/** Build Antigravity `models` config block from live Gateway eligibility (`routableModels`)
 * or `/v1/models` fallback (`discoveredModels`).
 */
export function buildAntigravityModelsConfig({
  routableModels = null,
  discoveredModels = [],
  preferredDefaultModel = null,
} = {}) {
  const usingRoutableProjection = Array.isArray(routableModels);
  const rawSource = usingRoutableProjection ? routableModels : discoveredModels;
  if (usingRoutableProjection && rawSource.length === 0) {
    throw createRoutingError(
      'The Gateway reports zero routable accounts/models right now. Sign in and verify at least one ready account on the Gateway before enabling Antigravity routing.',
      'NO_ROUTABLE_GATEWAY_MODELS',
    );
  }
  const canonicalizeLegacyAlias = (modelId) => (
    Object.hasOwn(MODEL_ALIASES, modelId) ? MODEL_ALIASES[modelId] : modelId
  );

  const seen = new Set();
  const candidateIds = [];
  for (const item of Array.isArray(rawSource) ? rawSource : []) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    const id = trimmed ? canonicalizeLegacyAlias(trimmed) : '';
    if (!id || !SAFE_GATEWAY_MODEL_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    candidateIds.push(id);
  }
  if (!candidateIds.length) {
    throw createRoutingError(
      'No compatible models were discovered from the Gateway. Test the Gateway connection first.',
      'NO_ROUTABLE_GATEWAY_MODELS',
    );
  }

  // Keep well-ordered native models first, then any additional gateway models, capped at 32.
  const ordered = [
    ...NATIVE_MODELS.filter((id) => candidateIds.includes(id)),
    ...candidateIds.filter((id) => !NATIVE_MODELS.includes(id)),
  ].slice(0, ANTIGRAVITY_MAX_CUSTOM_MODELS);

  const list = ordered.map((id) => buildModelEntry(id));
  const idSet = new Set(ordered);
  const pickFirst = (prefs) => prefs.find((id) => id && idSet.has(id)) || ordered[0];

  const rawPreferred = typeof preferredDefaultModel === 'string' ? preferredDefaultModel.trim() : '';
  const canonicalPreferred = rawPreferred && rawPreferred !== 'auto'
    ? canonicalizeLegacyAlias(rawPreferred)
    : null;
  const defaultModelId = pickFirst([
    canonicalPreferred,
    'gemini-neon',
    'gemini-helium',
    'gemini-carbon',
    'gemini-auto',
    ordered[0],
  ]);

  const tiers = {
    pro: [pickFirst(['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto', defaultModelId])],
    flash: [pickFirst(['gemini-helium', 'gemini-auto', defaultModelId])],
    flashLite: [pickFirst(['gemini-auto', 'gemini-helium', defaultModelId])],
  };

  return {
    defaultModelId,
    tiers,
    list,
  };
}

export function sanitizeGatewayUrlDisplay(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}
