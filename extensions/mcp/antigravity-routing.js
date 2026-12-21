/** Official Antigravity user-level Gateway routing manager (~/.gemini/config/config.json).
 * Manages ONLY the `gateway` and `models` keys using field-level atomic transactions,
 * ownership/drift tracking, stricter Antigravity URL validation (HTTPS or loopback HTTP),
 * and higher-precedence MDM (`admin_settings.json`) / env (`AGY_LLM_GATEWAY_*`) detection.
 *
 * Security invariants:
 * - Zero `child_process` usage.
 * - Never exposes or logs `gateway.apiKey` in status outputs or error messages.
 * - Preserves all unrelated keys in `~/.gemini/config/config.json` (`plugins`, `sidecars`, etc.).
 */
import fs from 'node:fs';
import { normalizeGatewayApiKey } from './settings.js';
import {
  createRoutingError,
  MAX_CONFIG_BYTES,
  MAX_STATE_BYTES,
  LOCK_TIMEOUT_MS,
  assertSerializedByteLimit,
  fingerprintManagedFields,
  canonicalizePathForCompare,
  readJsonFileChecked,
  writeJsonAtomic,
  withFileLock,
} from './antigravity-routing-io.js';
import {
  ANTIGRAVITY_ROUTING_STATE_FILENAME,
  ANTIGRAVITY_MAX_CUSTOM_MODELS,
  validateAntigravityGatewayUrl,
  resolveAntigravityConfigPath,
  resolveAntigravityRoutingStatePath,
  resolveAdminSettingsPath,
  detectHigherPrecedenceOverrides,
  buildAntigravityModelsConfig,
  sanitizeGatewayUrlDisplay,
} from './antigravity-routing-models.js';

export {
  ANTIGRAVITY_ROUTING_STATE_FILENAME,
  ANTIGRAVITY_MAX_CUSTOM_MODELS,
  validateAntigravityGatewayUrl,
  resolveAntigravityConfigPath,
  resolveAntigravityRoutingStatePath,
  resolveAdminSettingsPath,
  detectHigherPrecedenceOverrides,
  buildAntigravityModelsConfig,
  canonicalizePathForCompare,
};

function readOwnershipState(statePath) {
  try {
    const res = readJsonFileChecked(statePath, {
      maxBytes: MAX_STATE_BYTES,
      corruptCode: 'ANTIGRAVITY_STATE_CORRUPT',
      tooLargeCode: 'ANTIGRAVITY_STATE_TOO_LARGE',
      allowMissing: true,
    });
    if (!res.exists) return { exists: false, corrupt: false, data: null };
    if (res.data?.version !== 1 || typeof res.data?.appliedFingerprint !== 'string' || (res.data?.configPath !== undefined && typeof res.data.configPath !== 'string')) {
      return { exists: true, corrupt: true, data: null };
    }
    return {
      exists: true,
      corrupt: false,
      data: { ...res.data, txState: res.data?.txState === 'pending' ? 'pending' : 'committed' },
    };
  } catch {
    return { exists: true, corrupt: true, data: null };
  }
}

function assertPreconditions(ownershipState, currentManagedFp, expectedOwnershipState, expectedManagedFingerprint) {
  if (
    (expectedOwnershipState !== undefined && expectedOwnershipState !== ownershipState) ||
    (expectedManagedFingerprint !== undefined && expectedManagedFingerprint !== currentManagedFp)
  ) {
    throw createRoutingError('Antigravity routing state changed since confirmation. Review current state and confirm again.', 'ANTIGRAVITY_STATE_CHANGED');
  }
  if (ownershipState === 'ownership_corrupt') {
    throw createRoutingError('Antigravity routing state file is corrupt. Manual intervention required.', 'ANTIGRAVITY_STATE_CORRUPT');
  }
  if (ownershipState === 'ownership_mismatch') {
    throw createRoutingError('Antigravity routing state file references a different config path.', 'ANTIGRAVITY_OWNERSHIP_PATH_MISMATCH');
  }
}

function assertConfigUnchanged(configPath, before, message) {
  const recheck = readJsonFileChecked(configPath, { maxBytes: MAX_CONFIG_BYTES, corruptCode: 'ANTIGRAVITY_CONFIG_CORRUPT', allowMissing: true });
  if (recheck.exists !== before.exists || recheck.fingerprint !== before.fingerprint) {
    throw createRoutingError(message || 'Antigravity config.json changed during update. Please retry.', 'ANTIGRAVITY_CONFIG_CONFLICT');
  }
}

function writeAndVerifyConfig(configPath, nextConfig, expectedFingerprint) {
  writeJsonAtomic(configPath, nextConfig, { mode: 0o600, maxBytes: MAX_CONFIG_BYTES, tooLargeCode: 'ANTIGRAVITY_CONFIG_TOO_LARGE', label: 'Antigravity config payload' });
  const verified = readJsonFileChecked(configPath, { maxBytes: MAX_CONFIG_BYTES, corruptCode: 'ANTIGRAVITY_CONFIG_CORRUPT', allowMissing: false });
  if (fingerprintManagedFields(verified.data) !== expectedFingerprint) {
    throw createRoutingError('Read-back verification of Antigravity config.json failed after write.', 'ANTIGRAVITY_CONFIG_VERIFY_FAILED');
  }
}

export function createAntigravityRoutingManager({
  configPath,
  statePath,
  adminSettingsPath,
  env = process.env,
  platform = process.platform,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
} = {}) {
  const resolvedConfigPath = resolveAntigravityConfigPath({ configPath, env });
  const resolvedStatePath = resolveAntigravityRoutingStatePath({ statePath, env });
  const lockPath = `${resolvedStatePath}.lock`;

  function inspectRoutingState() {
    const ownership = readOwnershipState(resolvedStatePath);
    let configSnapshot = null;
    let configError = null;
    try {
      configSnapshot = readJsonFileChecked(resolvedConfigPath, { maxBytes: MAX_CONFIG_BYTES, corruptCode: 'ANTIGRAVITY_CONFIG_CORRUPT', allowMissing: true });
    } catch (err) {
      configError = err;
    }

    const resolvedConfigCanonical = canonicalizePathForCompare(resolvedConfigPath);
    const targetOwnerPath = ownership.data?.configCanonicalPath
      || (ownership.data?.configPath ? canonicalizePathForCompare(ownership.data.configPath) : null);
    const ownershipPathMatches = (!ownership.exists || ownership.corrupt) ? false : Boolean(targetOwnerPath && resolvedConfigCanonical === targetOwnerPath);

    let ownershipState;
    let currentManagedFp = null;

    if (!ownership.exists) {
      ownershipState = 'unmanaged';
    } else if (ownership.corrupt) {
      ownershipState = 'ownership_corrupt';
    } else if (!ownershipPathMatches) {
      ownershipState = 'ownership_mismatch';
    } else if (configError) {
      ownershipState = 'managed_drifted';
    } else {
      currentManagedFp = fingerprintManagedFields(configSnapshot.data);
      const txState = ownership.data?.txState === 'pending' ? 'pending' : 'committed';
      const isClean = currentManagedFp === ownership.data.appliedFingerprint || (
        txState === 'pending' &&
        typeof ownership.data.previousManagedFingerprint === 'string' &&
        currentManagedFp === ownership.data.previousManagedFingerprint
      );
      ownershipState = isClean ? 'managed_clean' : 'managed_drifted';
    }

    if (!configError && configSnapshot?.data && currentManagedFp === null) {
      currentManagedFp = fingerprintManagedFields(configSnapshot.data);
    }

    const pendingTransaction = Boolean(ownership.exists && !ownership.corrupt && ownershipPathMatches && ownership.data?.txState === 'pending');

    return { configSnapshot, configError, ownership, ownershipState, currentManagedFp, resolvedConfigCanonical, pendingTransaction };
  }

  function getStatus() {
    const overrides = detectHigherPrecedenceOverrides({ env, platform, adminSettingsPath });
    const { configSnapshot, configError, ownership, ownershipState, currentManagedFp, pendingTransaction } = inspectRoutingState();

    const base = {
      configPath: resolvedConfigPath,
      configExists: Boolean(configSnapshot?.exists || configError),
      configCorrupt: Boolean(configError),
      configError: configError ? configError.message : null,
      managedByPlugin: ownershipState === 'managed_clean' || ownershipState === 'managed_drifted',
      externallyModified: ownershipState === 'managed_drifted',
      ownershipState,
      ownershipCorrupt: ownershipState === 'ownership_corrupt',
      ownershipMismatch: ownershipState === 'ownership_mismatch',
      pendingTransaction,
      appliedAt: ownership.data?.appliedAt || null,
      overrides,
    };

    if (configError) {
      return { ...base, enabled: false, unmanagedConflict: false, managedFingerprint: null, configuredUrl: null, wireProtocol: null, defaultModelId: null, modelIds: [] };
    }

    const cfg = configSnapshot.data;
    const gw = cfg.gateway && typeof cfg.gateway === 'object' && !Array.isArray(cfg.gateway) ? cfg.gateway : null;
    const models = cfg.models && typeof cfg.models === 'object' && !Array.isArray(cfg.models) ? cfg.models : null;
    const enabled = gw?.enabled === true;
    const modelIds = Array.isArray(models?.list)
      ? models.list.map((item) => (typeof item === 'string' ? item : typeof item?.modelId === 'string' ? item.modelId : '')).filter(Boolean)
      : [];

    return {
      ...base,
      enabled,
      unmanagedConflict: Boolean(enabled && ownershipState === 'unmanaged'),
      managedFingerprint: currentManagedFp,
      configuredUrl: sanitizeGatewayUrlDisplay(gw?.url),
      wireProtocol: typeof gw?.wireProtocol === 'string' ? gw.wireProtocol : null,
      defaultModelId: typeof models?.defaultModelId === 'string' ? models.defaultModelId : null,
      modelIds,
    };
  }

  function enable({
    url,
    apiKey,
    routableModels = null,
    discoveredModels = [],
    preferredDefaultModel = null,
    force = false,
    expectedManagedFingerprint,
    expectedOwnershipState,
  } = {}) {
    const validatedUrl = validateAntigravityGatewayUrl(url);
    const normalizedKey = normalizeGatewayApiKey(apiKey);
    if (!normalizedKey) {
      throw createRoutingError('A Gateway API key is required before enabling Antigravity routing.', 'ANTIGRAVITY_API_KEY_REQUIRED');
    }
    const modelsBlock = buildAntigravityModelsConfig({ routableModels, discoveredModels, preferredDefaultModel });

    return withFileLock(lockPath, () => {
      const {
        configSnapshot: before,
        configError,
        ownership,
        ownershipState,
        currentManagedFp,
        resolvedConfigCanonical,
      } = inspectRoutingState();
      if (configError) throw configError;

      assertPreconditions(ownershipState, currentManagedFp, expectedOwnershipState, expectedManagedFingerprint);
      if (ownershipState === 'managed_drifted' && !force) {
        throw createRoutingError(
          'Antigravity gateway/models settings in ~/.gemini/config/config.json were modified externally. Automatic update paused to avoid overwriting your edits; use force to overwrite.',
          'ANTIGRAVITY_CONFIG_DRIFT',
        );
      }
      const currentGw = before.data.gateway;
      if (ownershipState === 'unmanaged' && currentGw && typeof currentGw === 'object' && currentGw.enabled === true && !force) {
        throw createRoutingError(
          '~/.gemini/config/config.json already has an unmanaged gateway enabled. Refusing to overwrite it automatically.',
          'ANTIGRAVITY_GATEWAY_CONFLICT',
        );
      }

      const isManaged = ownershipState === 'managed_clean' || ownershipState === 'managed_drifted';
      const preservedOriginals = isManaged
        ? {
            hasOriginalGateway: Boolean(ownership.data.hasOriginalGateway),
            originalGateway: ownership.data.originalGateway ?? null,
            hasOriginalModels: Boolean(ownership.data.hasOriginalModels),
            originalModels: ownership.data.originalModels ?? null,
          }
        : {
            hasOriginalGateway: Object.prototype.hasOwnProperty.call(before.data, 'gateway'),
            originalGateway: Object.prototype.hasOwnProperty.call(before.data, 'gateway') ? before.data.gateway : null,
            hasOriginalModels: Object.prototype.hasOwnProperty.call(before.data, 'models'),
            originalModels: Object.prototype.hasOwnProperty.call(before.data, 'models') ? before.data.models : null,
          };

      const nextConfig = {
        ...before.data,
        gateway: { enabled: true, url: validatedUrl, apiKey: normalizedKey, wireProtocol: 'openai' },
        models: modelsBlock,
      };
      const appliedFingerprint = fingerprintManagedFields(nextConfig);

      const nextState = {
        version: 1,
        configPath: resolvedConfigPath,
        configCanonicalPath: resolvedConfigCanonical,
        txState: 'pending',
        previousManagedFingerprint: currentManagedFp,
        appliedAt: new Date().toISOString(),
        appliedUrl: validatedUrl,
        appliedDefaultModelId: modelsBlock.defaultModelId,
        appliedModelIds: modelsBlock.list.map((m) => m.modelId),
        appliedFingerprint,
        ...preservedOriginals,
      };

      assertSerializedByteLimit(`${JSON.stringify(nextConfig, null, 2)}\n`, MAX_CONFIG_BYTES, 'ANTIGRAVITY_CONFIG_TOO_LARGE', 'Antigravity config payload');
      assertSerializedByteLimit(`${JSON.stringify(nextState, null, 2)}\n`, MAX_STATE_BYTES, 'ANTIGRAVITY_STATE_TOO_LARGE', 'Antigravity routing state payload');

      assertConfigUnchanged(resolvedConfigPath, before, 'Antigravity config.json changed while preparing update. Please retry.');
      writeJsonAtomic(resolvedStatePath, nextState, { mode: 0o600, maxBytes: MAX_STATE_BYTES, tooLargeCode: 'ANTIGRAVITY_STATE_TOO_LARGE', label: 'Antigravity routing state payload' });
      assertConfigUnchanged(resolvedConfigPath, before, 'Antigravity config.json changed right before write. Please retry.');
      writeAndVerifyConfig(resolvedConfigPath, nextConfig, appliedFingerprint);

      try {
        writeJsonAtomic(resolvedStatePath, { ...nextState, txState: 'committed' }, { mode: 0o600, maxBytes: MAX_STATE_BYTES, tooLargeCode: 'ANTIGRAVITY_STATE_TOO_LARGE', label: 'Antigravity routing state payload' });
      } catch {}

      return { status: getStatus(), restartRequired: true };
    }, { timeoutMs: lockTimeoutMs });
  }

  function disable({ force = false, expectedManagedFingerprint, expectedOwnershipState } = {}) {
    return withFileLock(lockPath, () => {
      const {
        configSnapshot: before,
        configError,
        ownership,
        ownershipState,
        currentManagedFp,
      } = inspectRoutingState();
      if (configError) throw configError;

      assertPreconditions(ownershipState, currentManagedFp, expectedOwnershipState, expectedManagedFingerprint);

      if (ownershipState === 'unmanaged') {
        if (!force) {
          if (before.data.gateway?.enabled === true) {
            throw createRoutingError(
              'Gateway routing in ~/.gemini/config/config.json is not managed by Gemini App Bridge. Use force restore only if you want to remove gateway/models manually.',
              'ANTIGRAVITY_GATEWAY_UNMANAGED',
            );
          }
          return { restored: false, alreadyDisabled: true, status: getStatus(), restartRequired: false };
        }
        const nextConfig = { ...before.data };
        delete nextConfig.gateway;
        delete nextConfig.models;
        assertConfigUnchanged(resolvedConfigPath, before, 'Antigravity config.json changed during restore. Please retry.');
        if (before.exists) {
          writeAndVerifyConfig(resolvedConfigPath, nextConfig, fingerprintManagedFields(nextConfig));
        }
        return { restored: true, forced: true, status: getStatus(), restartRequired: true };
      }

      if (ownershipState === 'managed_drifted' && !force) {
        throw createRoutingError(
          'Antigravity gateway/models settings in ~/.gemini/config/config.json were modified externally. Automatic restore paused to avoid overwriting your edits; use Force Restore if you want to reset them.',
          'ANTIGRAVITY_CONFIG_DRIFT',
        );
      }

      const nextConfig = { ...before.data };
      if (ownership.data.hasOriginalGateway) nextConfig.gateway = ownership.data.originalGateway;
      else delete nextConfig.gateway;
      if (ownership.data.hasOriginalModels) nextConfig.models = ownership.data.originalModels;
      else delete nextConfig.models;

      if (before.exists || Boolean(ownership.data.hasOriginalGateway || ownership.data.hasOriginalModels)) {
        assertConfigUnchanged(resolvedConfigPath, before, 'Antigravity config.json changed during restore. Please retry.');
        writeAndVerifyConfig(resolvedConfigPath, nextConfig, fingerprintManagedFields(nextConfig));
      }

      try {
        fs.rmSync(resolvedStatePath, { force: true });
      } catch {
        throw createRoutingError('Config restored, but failed to clean up Antigravity routing state file.', 'ANTIGRAVITY_STATE_CLEANUP_FAILED');
      }

      return {
        restored: true,
        forced: Boolean(ownershipState === 'managed_drifted' && force),
        status: getStatus(),
        restartRequired: true,
      };
    }, { timeoutMs: lockTimeoutMs });
  }

  return {
    configPath: resolvedConfigPath,
    statePath: resolvedStatePath,
    getStatus,
    enable,
    disable,
    inspectRoutingState,
  };
}
