import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_MCP_HOME_DIRNAME } from './auth.js';
import {
  withFileLock,
  readJsonFileChecked,
  writeJsonAtomic,
} from './antigravity-routing-io.js';

export const DEFAULT_DIRECT_BRIDGE_PORT = 49690;
export const DIRECT_BRIDGE_SERVICE_ID = 'mcp-gemini-app-direct-bridge';
export const DIRECT_BRIDGE_FILENAME = 'direct-bridge.json';
const MAX_DIRECT_BRIDGE_CONFIG_BYTES = 64 * 1024;
const MAX_PROBE_RESPONSE_BYTES = 64 * 1024;

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isValidPort(port) {
  return Number.isSafeInteger(port) && port >= 1024 && port <= 65535;
}

function normalizeAuthStoreId(authStoreId) {
  return typeof authStoreId === 'string' && authStoreId ? authStoreId : null;
}

function mapUnsafeIoError(err, targetPath) {
  if (err?.code === 'ANTIGRAVITY_CONFIG_UNSAFE_PATH' || err?.code === 'ANTIGRAVITY_LOCK_UNSAFE') {
    return codedError('DIRECT_BRIDGE_CONFIG_UNSAFE', `Refusing unsafe direct bridge config path: ${targetPath}`);
  }
  return err;
}

function assertSafeParentDir(configPath) {
  const dir = path.dirname(configPath);
  const existingStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw codedError('DIRECT_BRIDGE_CONFIG_UNSAFE', `Refusing unsafe direct bridge directory: ${dir}`);
    }
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const createdStat = fs.lstatSync(dir);
  if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
    throw codedError('DIRECT_BRIDGE_CONFIG_UNSAFE', `Refusing unsafe direct bridge directory: ${dir}`);
  }
}

export function resolveDirectBridgeConfigPath({ env = process.env, homeDir = os.homedir() } = {}) {
  const homeOverride = typeof env?.GEMINI_MCP_HOME === 'string' ? env.GEMINI_MCP_HOME.trim() : '';
  const mcpHome = homeOverride
    ? path.resolve(homeOverride)
    : path.join(homeDir || os.homedir(), DEFAULT_MCP_HOME_DIRNAME);
  return path.join(mcpHome, DIRECT_BRIDGE_FILENAME);
}

export function computeAuthStoreId(authPath) {
  return authPath
    ? crypto
        .createHash('sha256')
        .update('mcp-direct-auth-store:' + path.resolve(String(authPath)))
        .digest('hex')
        .slice(0, 24)
    : null;
}

export function computeDirectBridgeHealthProof({ apiKey, bridgeId, authStoreId = null, nonce }) {
  return crypto
    .createHmac('sha256', String(apiKey ?? ''))
    .update(`mcp-gemini-app-direct-bridge-health:${bridgeId}:${authStoreId || ''}:${nonce}`)
    .digest('hex');
}

export function isDirectBridgeRoutingTarget(routingStatus, bridgeConfig) {
  return Boolean(
    routingStatus &&
      routingStatus.enabled === true &&
      routingStatus.managedByPlugin === true &&
      !routingStatus.externallyModified &&
      bridgeConfig &&
      Number.isInteger(bridgeConfig.port) &&
      routingStatus.configuredUrl === `http://127.0.0.1:${bridgeConfig.port}`,
  );
}

export function readDirectBridgeConfig(configPath) {
  let result;
  try {
    result = readJsonFileChecked(configPath, {
      maxBytes: MAX_DIRECT_BRIDGE_CONFIG_BYTES,
      corruptCode: 'DIRECT_BRIDGE_CONFIG_CORRUPT',
      tooLargeCode: 'DIRECT_BRIDGE_CONFIG_CORRUPT',
      allowMissing: true,
    });
  } catch (err) {
    throw mapUnsafeIoError(err, configPath);
  }
  if (!result.exists) return null;
  const raw = result.data;
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    raw.version !== 1 ||
    typeof raw.bridgeId !== 'string' ||
    !raw.bridgeId.trim() ||
    typeof raw.apiKey !== 'string' ||
    !raw.apiKey.trim() ||
    !isValidPort(raw.port)
  ) {
    throw codedError('DIRECT_BRIDGE_CONFIG_CORRUPT', `Invalid direct bridge config schema: ${configPath}`);
  }
  return {
    ...raw,
    autoStartInMcp: raw.autoStartInMcp === true,
    authStoreId: normalizeAuthStoreId(raw.authStoreId),
  };
}

function writeDirectBridgeConfigAtomic(configPath, data) {
  assertSafeParentDir(configPath);
  try {
    writeJsonAtomic(configPath, data, {
      mode: 0o600,
      maxBytes: MAX_DIRECT_BRIDGE_CONFIG_BYTES,
      tooLargeCode: 'DIRECT_BRIDGE_CONFIG_CORRUPT',
      label: 'Direct bridge config',
    });
  } catch (err) {
    throw mapUnsafeIoError(err, configPath);
  }
}

function withDirectBridgeConfigLock(configPath, fn, lockTimeoutMs) {
  assertSafeParentDir(configPath);
  const lockOpts = Number.isFinite(lockTimeoutMs) && lockTimeoutMs > 0 ? { timeoutMs: lockTimeoutMs } : undefined;
  try {
    return withFileLock(`${configPath}.lock`, fn, lockOpts);
  } catch (err) {
    throw mapUnsafeIoError(err, configPath);
  }
}

export function ensureDirectBridgeConfig(configPath, { port, autoStartInMcp, authStoreId, lockTimeoutMs } = {}) {
  const validPort = isValidPort(port) ? port : null;
  const normalizedAuthStoreId = normalizeAuthStoreId(authStoreId);
  return withDirectBridgeConfigLock(
    configPath,
    () => {
      const existing = readDirectBridgeConfig(configPath);
      if (existing) {
        const nextPort = validPort !== null ? validPort : existing.port;
        const nextAutoStart = typeof autoStartInMcp === 'boolean' ? autoStartInMcp : existing.autoStartInMcp;
        // Preserve existing.authStoreId when already set so callers detect mismatches and fail closed.
        const nextAuthStoreId = existing.authStoreId !== null ? existing.authStoreId : normalizedAuthStoreId;
        if (
          nextPort !== existing.port ||
          nextAutoStart !== existing.autoStartInMcp ||
          nextAuthStoreId !== existing.authStoreId
        ) {
          const updated = {
            ...existing,
            port: nextPort,
            autoStartInMcp: nextAutoStart,
            authStoreId: nextAuthStoreId,
            updatedAt: new Date().toISOString(),
          };
          writeDirectBridgeConfigAtomic(configPath, updated);
          return updated;
        }
        return existing;
      }
      const nowIso = new Date().toISOString();
      const created = {
        version: 1,
        bridgeId: crypto.randomBytes(16).toString('hex'),
        port: validPort ?? DEFAULT_DIRECT_BRIDGE_PORT,
        apiKey: 'gab_' + crypto.randomBytes(24).toString('hex'),
        autoStartInMcp: autoStartInMcp === true,
        authStoreId: normalizedAuthStoreId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      writeDirectBridgeConfigAtomic(configPath, created);
      return created;
    },
    lockTimeoutMs,
  );
}

export function setDirectBridgeAutoStart(configPath, enabled, { lockTimeoutMs } = {}) {
  return withDirectBridgeConfigLock(
    configPath,
    () => {
      const existing = readDirectBridgeConfig(configPath);
      if (!existing) return null;
      const nextEnabled = Boolean(enabled);
      if (existing.autoStartInMcp === nextEnabled) return existing;
      const updated = {
        ...existing,
        autoStartInMcp: nextEnabled,
        updatedAt: new Date().toISOString(),
      };
      writeDirectBridgeConfigAtomic(configPath, updated);
      return updated;
    },
    lockTimeoutMs,
  );
}

function probeHttpGetJson({ port, reqPath, headers, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let req = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const failNetwork = (reason) => {
      try { req?.destroy(); } catch {}
      finish({ networkError: true, reason: reason || 'UNREACHABLE' });
    };

    const onAbort = () => failNetwork('ABORT_ERR');

    if (signal?.aborted) {
      finish({ networkError: true, reason: 'ABORT_ERR' });
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => failNetwork('ETIMEDOUT'), Math.max(1, timeoutMs));
    timer.unref?.();

    req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        agent: false,
        headers,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes <= MAX_PROBE_RESPONSE_BYTES) chunks.push(chunk);
        });
        res.on('end', () => {
          if (totalBytes > MAX_PROBE_RESPONSE_BYTES) {
            finish({ networkError: false, statusCode: res.statusCode, body: null, parseError: true });
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish({ networkError: false, statusCode: res.statusCode, body, parseError: false });
          } catch {
            finish({ networkError: false, statusCode: res.statusCode, body: null, parseError: true });
          }
        });
        res.on('error', (err) => failNetwork(err?.code));
      },
    );

    req.on('error', (err) => failNetwork(err?.code));
    req.end();
  });
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export async function probeDirectBridge({ port, apiKey, bridgeId, authStoreId = null, timeoutMs = 1500, signal } = {}) {
  const url = `http://127.0.0.1:${port}`;
  if (signal?.aborted) {
    return { running: false, portConflict: false, url, port, reason: 'ABORT_ERR' };
  }
  if (
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof apiKey !== 'string' ||
    !apiKey ||
    typeof bridgeId !== 'string' ||
    !bridgeId
  ) {
    return { running: false, portConflict: false, url, port, reason: 'INVALID_CONFIG' };
  }

  const deadline = Date.now() + Math.max(1, timeoutMs);
  const nonce = crypto.randomBytes(16).toString('hex');

  // Step 1: Unauthenticated HMAC challenge (never sends Authorization header).
  const challenge = await probeHttpGetJson({
    port,
    reqPath: `/health?nonce=${nonce}`,
    headers: { Host: `127.0.0.1:${port}` },
    timeoutMs: Math.max(1, deadline - Date.now()),
    signal,
  });
  if (challenge.networkError) {
    return { running: false, portConflict: false, url, port, reason: challenge.reason };
  }

  const challengeBody = challenge.body;
  const expectedProof = computeDirectBridgeHealthProof({
    apiKey,
    bridgeId,
    authStoreId: normalizeAuthStoreId(authStoreId),
    nonce,
  });
  if (
    challenge.statusCode !== 200 ||
    challenge.parseError ||
    !challengeBody ||
    typeof challengeBody !== 'object' ||
    challengeBody.ok !== true ||
    challengeBody.service !== DIRECT_BRIDGE_SERVICE_ID ||
    typeof challengeBody.proof !== 'string' ||
    !timingSafeStringEqual(challengeBody.proof, expectedProof)
  ) {
    return { running: false, portConflict: true, url, port, reason: 'PORT_OCCUPIED_BY_OTHER_SERVICE' };
  }

  if (signal?.aborted) {
    return { running: false, portConflict: false, url, port, reason: 'ABORT_ERR' };
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return { running: false, portConflict: false, url, port, reason: 'ETIMEDOUT' };
  }

  // Step 2: Authenticated status fetch only after HMAC proof succeeded.
  const statusRes = await probeHttpGetJson({
    port,
    reqPath: '/health',
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${apiKey}`,
    },
    timeoutMs: remainingMs,
    signal,
  });
  if (statusRes.networkError) {
    return { running: false, portConflict: false, url, port, reason: statusRes.reason };
  }

  const statusBody = statusRes.body;
  if (
    statusRes.statusCode !== 200 ||
    statusRes.parseError ||
    !statusBody ||
    typeof statusBody !== 'object' ||
    statusBody.ok !== true ||
    statusBody.service !== DIRECT_BRIDGE_SERVICE_ID
  ) {
    return { running: false, portConflict: true, url, port, reason: 'PORT_OCCUPIED_BY_OTHER_SERVICE' };
  }

  return {
    running: true,
    portConflict: false,
    url,
    port,
    signedIn: Boolean(statusBody.signedIn),
    subscriptionTier: statusBody.subscriptionTier || 'unknown',
    routableModels: Array.isArray(statusBody.routableModels) ? statusBody.routableModels : [],
    version: statusBody.version || null,
  };
}
