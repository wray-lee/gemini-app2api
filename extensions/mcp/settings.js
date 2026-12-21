/** Profile-scoped feature toggle & Worker default model settings for mcp-gemini-app & Antigravity plugin.
 * Single source of truth for feature metadata, defaults, cross-process locked
 * read-modify-write transactions, atomic 0600 persistence, explicit-override
 * storage, and fail-closed corrupt/unsupported-version handling.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { MODEL_SPECS, canonicalModel } from '../../src/openai-contract.mjs';
import { DEFAULT_MCP_HOME_DIRNAME } from './auth.js';

export const DEFAULT_SETTINGS_FILENAME = 'settings.json';
export const DEFAULT_SETTINGS_PROFILE = 'default';
export const DEFAULT_WORKER_MODEL_AUTO = 'auto';
export const CONNECTION_MODE_DIRECT = 'direct';
export const CONNECTION_MODE_GATEWAY = 'gateway';
export const ALLOWED_CONNECTION_MODES = Object.freeze([
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
]);
const ALLOWED_CONNECTION_MODE_SET = new Set(ALLOWED_CONNECTION_MODES);
export const ALLOWED_WORKER_DEFAULT_MODELS = Object.freeze([
  DEFAULT_WORKER_MODEL_AUTO,
  ...Object.keys(MODEL_SPECS),
]);
const ALLOWED_WORKER_DEFAULT_MODEL_SET = new Set(ALLOWED_WORKER_DEFAULT_MODELS);
const MAX_SETTINGS_BYTES = 64 * 1024;
const MAX_GATEWAY_URL_LENGTH = 2048;
const MAX_GATEWAY_API_KEY_LENGTH = 4096;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PRINTABLE_ASCII_TOKEN_RE = /^[\x21-\x7e]+$/;
export const SAFE_GATEWAY_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const GATEWAY_ENDPOINT_SUFFIX_RE = /\/(?:v1\/(?:chat\/completions|responses|models|images\/generations|music\/generations|videos\/generations)|v1beta|v1|mcp)$/i;
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const LOCK_TIMEOUT_MS = 3_000;
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 35;
const LOCK_STALE_MS = 15_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export const FEATURE_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: 'image',
    toolName: 'gemini_generate_image',
    label: 'Image Generation (Nano Banana)',
    description: 'Use Gemini App instead of built-in image-generator for creating and editing images.',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'music',
    toolName: 'gemini_generate_music',
    label: 'Music Generation (Lyria)',
    description: 'Use Gemini App native Lyria 3.5 to generate full MP3/MP4 music tracks with album cover art.',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'video',
    toolName: 'gemini_generate_video',
    label: 'Video Generation (Veo)',
    description: 'Use Gemini App native Veo to generate 16:9 / 9:16 MP4 videos or GIFs with audio (non-temporary chat with best-effort cleanup).',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'search',
    toolName: 'gemini_search',
    label: 'Google Search',
    description: 'Use Gemini App instead of built-in web search for live search queries with citations.',
    defaultEnabled: true,
  }),
  Object.freeze({
    id: 'youtube',
    toolName: 'gemini_youtube',
    label: 'YouTube Summary',
    description: 'Opt-in: summarize public YouTube videos via Gemini App (non-temporary chat with best-effort cleanup; untrusted video content can carry prompt-injection risks when Workspace extensions are connected).',
    defaultEnabled: false,
  }),
  Object.freeze({
    id: 'worker',
    toolName: 'ask_gemini',
    label: 'Worker Subagent (ask_gemini)',
    description: 'Allow gemini-app-worker and ask_gemini offloading on Gemini App quota. Turn OFF to disable completely.',
    defaultEnabled: true,
  }),
]);

export const FEATURE_BY_ID = Object.freeze(
  Object.fromEntries(FEATURE_DEFINITIONS.map((f) => [f.id, f])),
);
export const FEATURE_BY_TOOL = Object.freeze(
  Object.fromEntries(FEATURE_DEFINITIONS.map((f) => [f.toolName, f])),
);

export function normalizeSettingsProfile(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SETTINGS_PROFILE;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('Invalid settings profile name.'), { code: 'INVALID_SETTINGS_PROFILE' });
  }
  const trimmed = raw.trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(trimmed)) {
    throw Object.assign(
      new Error('Invalid settings profile name; expected 1-32 alphanumeric, hyphen, or underscore characters.'),
      { code: 'INVALID_SETTINGS_PROFILE' },
    );
  }
  return trimmed;
}

export function normalizeWorkerDefaultModel(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WORKER_MODEL_AUTO;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('`model` must be a string.'), { code: 'INVALID_MODEL' });
  }
  const trimmed = canonicalModel(raw.trim());
  if (!ALLOWED_WORKER_DEFAULT_MODEL_SET.has(trimmed)) {
    throw Object.assign(
      new Error(`Unsupported default model "${trimmed}". Allowed: ${ALLOWED_WORKER_DEFAULT_MODELS.join(', ')}`),
      { code: 'INVALID_MODEL' },
    );
  }
  return trimmed;
}

export function normalizeGatewayDefaultModel(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WORKER_MODEL_AUTO;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('`model` must be a string.'), { code: 'INVALID_MODEL' });
  }
  const trimmed = raw.trim();
  if (trimmed === 'gemini-hydrogen') return canonicalModel(trimmed);
  if (!trimmed || trimmed === DEFAULT_WORKER_MODEL_AUTO) return DEFAULT_WORKER_MODEL_AUTO;
  if (!SAFE_GATEWAY_MODEL_RE.test(trimmed)) {
    throw Object.assign(
      new Error(`Invalid gateway default model "${trimmed}". Expected 1-128 alphanumeric, dot, dash, underscore, colon, or slash characters.`),
      { code: 'INVALID_MODEL' },
    );
  }
  return trimmed;
}

export function normalizeConnectionMode(raw) {
  if (raw === undefined || raw === null || raw === '') return CONNECTION_MODE_DIRECT;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('`mode` must be "direct" or "gateway".'), { code: 'INVALID_CONNECTION_MODE' });
  }
  const trimmed = raw.trim().toLowerCase();
  if (!ALLOWED_CONNECTION_MODE_SET.has(trimmed)) {
    throw Object.assign(
      new Error(`Unsupported connection mode "${raw}". Expected "direct" or "gateway".`),
      { code: 'INVALID_CONNECTION_MODE' },
    );
  }
  return trimmed;
}

function isPrivateOrLoopbackIpv4(octets) {
  if (!Array.isArray(octets) || octets.length !== 4) return false;
  const [a, b] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale / CGNAT
  return false;
}

const BLOCKED_CLEARTEXT_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

function isAllowedCleartextHttpHost(rawHostname) {
  const host = String(rawHostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_CLEARTEXT_HOSTS.has(host)) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  if (net.isIPv4(host)) {
    const octets = host.split('.').map((n) => Number.parseInt(n, 10));
    return isPrivateOrLoopbackIpv4(octets);
  }
  if (net.isIPv6(host)) {
    const v4MappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4MappedHex) {
      const hi = Number.parseInt(v4MappedHex[1], 16);
      const lo = Number.parseInt(v4MappedHex[2], 16);
      return isPrivateOrLoopbackIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    const v4MappedDotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4MappedDotted && net.isIPv4(v4MappedDotted[1])) {
      return isPrivateOrLoopbackIpv4(v4MappedDotted[1].split('.').map((n) => Number.parseInt(n, 10)));
    }
    // RFC4193 IPv6 Unique Local Address (fc00::/7)
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
    return false;
  }
  if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return true;
  }
  // Single-label private/Docker hostname (e.g. "gateway", "gemini-app2api")
  if (!host.includes('.') && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) {
    return true;
  }
  return false;
}

function sameGatewayOrigin(urlA, urlB) {
  if (!urlA || !urlB) return false;
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

export function normalizeGatewayUrl(raw, { stripEndpointSuffix = true } = {}) {
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('Gateway URL must be a non-empty http(s) URL.'), { code: 'INVALID_GATEWAY_URL' });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_GATEWAY_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw Object.assign(new Error('Gateway URL must be a valid http(s) URL.'), { code: 'INVALID_GATEWAY_URL' });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('Gateway URL is not a valid URL (e.g. http://127.0.0.1:18989 or https://gateway.example.com).'), {
      code: 'INVALID_GATEWAY_URL',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Gateway URL must use http:// or https://.'), { code: 'INVALID_GATEWAY_URL' });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('Gateway URL must not contain embedded credentials.'), { code: 'INVALID_GATEWAY_URL' });
  }
  if (parsed.search || parsed.hash) {
    throw Object.assign(new Error('Gateway URL must not contain query parameters or fragments.'), { code: 'INVALID_GATEWAY_URL' });
  }
  if (parsed.protocol === 'http:' && !isAllowedCleartextHttpHost(parsed.hostname)) {
    throw Object.assign(
      new Error('Remote public gateways must use https:// (http:// is allowed only for localhost and private LAN/Tailscale hosts).'),
      { code: 'INVALID_GATEWAY_URL' },
    );
  }
  let basePath = parsed.pathname.replace(/\/+$/, '');
  if (stripEndpointSuffix) {
    basePath = basePath.replace(GATEWAY_ENDPOINT_SUFFIX_RE, '').replace(/\/+$/, '');
  }
  return `${parsed.origin}${basePath}`;
}

export function canonicalizeGatewayBaseUrl(raw) {
  return normalizeGatewayUrl(raw, { stripEndpointSuffix: false });
}

export function normalizeGatewayApiKey(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('Gateway API key must be a string.'), { code: 'INVALID_GATEWAY_API_KEY' });
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_GATEWAY_API_KEY_LENGTH || !PRINTABLE_ASCII_TOKEN_RE.test(trimmed)) {
    throw Object.assign(new Error('Gateway API key must contain only printable ASCII characters without spaces and be at most 4096 characters.'), {
      code: 'INVALID_GATEWAY_API_KEY',
    });
  }
  return trimmed;
}

export function maskGatewayApiKey(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const key = raw.trim();
  if (key.length < 8) return '••••';
  return `••••${key.slice(-4)}`;
}

export function resolveSettingsFilePath({
  env = process.env,
  homedir = os.homedir,
  explicitPath,
} = {}) {
  const raw = explicitPath ?? env?.GEMINI_MCP_SETTINGS_PATH;
  if (typeof raw === 'string' && raw.trim()) {
    return path.resolve(raw.trim());
  }
  return path.join(homedir(), DEFAULT_MCP_HOME_DIRNAME, DEFAULT_SETTINGS_FILENAME);
}

export function defaultFeatures({ youtubeDefault = false } = {}) {
  const out = {};
  for (const def of FEATURE_DEFINITIONS) {
    out[def.id] = def.id === 'youtube' ? Boolean(youtubeDefault) : def.defaultEnabled;
  }
  return out;
}

function allFeaturesOff() {
  const out = {};
  for (const def of FEATURE_DEFINITIONS) out[def.id] = false;
  return out;
}

function isPlainObject(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  );
}

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryClearStaleLock(lockPath) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs >= LOCK_STALE_MS) {
    try { fs.unlinkSync(lockPath); return true; } catch { return false; }
  }
  if (ageMs >= 2_000) {
    try {
      const content = fs.readFileSync(lockPath, 'utf8').trim();
      const pid = Number.parseInt(content.split(':')[0], 10);
      if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) {
        fs.unlinkSync(lockPath);
        return true;
      }
    } catch {}
  }
  return false;
}

function withSettingsLock(filePath, fn) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, flags, 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw Object.assign(new Error(`Failed to acquire settings lock: ${err?.message || err}`), {
          code: 'SETTINGS_WRITE_FAILED',
          cause: err,
        });
      }
      if (tryClearStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Timed out waiting for settings file lock.'), {
          code: 'SETTINGS_LOCK_TIMEOUT',
        });
      }
      const delay = Math.min(LOCK_RETRY_MAX_MS, LOCK_RETRY_MIN_MS + attempt * 3);
      attempt += 1;
      sleepSync(delay);
    }
  }

  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function readSettingsFileBounded(filePath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { kind: 'missing', exists: false, data: null, corrupt: false, rawText: null };
    }
    if (err?.code === 'ELOOP') {
      return {
        kind: 'non_regular',
        exists: true,
        data: null,
        corrupt: true,
        rawText: null,
        error: 'Settings path is a symlink',
      };
    }
    return {
      kind: 'io_error',
      exists: true,
      data: null,
      corrupt: true,
      rawText: null,
      error: err?.message || 'Unable to open settings file',
    };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return {
        kind: 'non_regular',
        exists: true,
        data: null,
        corrupt: true,
        rawText: null,
        error: 'Settings path is not a regular file',
      };
    }
    if (stat.size > MAX_SETTINGS_BYTES) {
      return {
        kind: 'too_large',
        exists: true,
        data: null,
        corrupt: true,
        rawText: null,
        error: 'Settings file exceeds size limit',
      };
    }
    const raw = fs.readFileSync(fd, 'utf8');
    if (!raw.trim()) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: 'Settings file is empty',
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: err?.message || 'Corrupt settings JSON',
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: 'Invalid settings file format',
      };
    }
    if (typeof parsed.version === 'number' && parsed.version !== 1) {
      return {
        kind: 'unsupported_version',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        version: parsed.version,
        error: `Unsupported settings version (${parsed.version})`,
      };
    }
    if (parsed.version !== 1 || !isPlainObject(parsed.profiles)) {
      return {
        kind: 'corrupt_json',
        exists: true,
        data: null,
        corrupt: true,
        rawText: raw,
        error: 'Invalid settings file format',
      };
    }
    return { kind: 'ok', exists: true, data: parsed, corrupt: false, rawText: raw };
  } catch (err) {
    return {
      kind: 'io_error',
      exists: true,
      data: null,
      corrupt: true,
      rawText: null,
      error: err?.message || 'Unable to read settings file',
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existingStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existingStat && existingStat.isSymbolicLink()) {
    throw Object.assign(new Error('Refusing to overwrite symlinked settings file.'), {
      code: 'SETTINGS_WRITE_FAILED',
    });
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {}
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw Object.assign(new Error(`Failed to save settings: ${err?.message || err}`), {
      code: 'SETTINGS_WRITE_FAILED',
      cause: err,
    });
  }
}

function writeSettingsFileAtomic(filePath, payload) {
  writeFileAtomic(filePath, JSON.stringify(payload, null, 2) + '\n');
}

function backupCorruptSettingsFile(filePath, rawText) {
  const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const backupPath = `${filePath}.corrupt.${stamp}.bak`;
  writeFileAtomic(backupPath, typeof rawText === 'string' ? rawText : '');
  return backupPath;
}

function deriveStateFromFileResult(res, normalizedProfile, youtubeDefault) {
  const defaults = defaultFeatures({ youtubeDefault });
  const baseDefault = {
    profile: normalizedProfile,
    features: defaults,
    overrides: {},
    defaultModel: DEFAULT_WORKER_MODEL_AUTO,
    connectionMode: CONNECTION_MODE_DIRECT,
    gateway: null,
    corrupt: false,
    corruptKind: null,
    errorMessage: null,
  };
  const corruptState = (corruptKind, errorMessage) => ({
    profile: normalizedProfile,
    features: allFeaturesOff(),
    overrides: {},
    defaultModel: DEFAULT_WORKER_MODEL_AUTO,
    connectionMode: CONNECTION_MODE_DIRECT,
    gateway: null,
    corrupt: true,
    corruptKind,
    errorMessage,
  });
  if (res.kind === 'missing') {
    return baseDefault;
  }
  if (res.kind !== 'ok') {
    const errorMessage = res.kind === 'unsupported_version'
      ? `Settings file uses unsupported version (${res.version}); optional features are paused. Upgrade mcp-gemini-app or inspect settings.json.`
      : res.kind === 'corrupt_json'
        ? 'Settings file is unreadable or corrupt; optional features are paused until you reset settings.'
        : `Settings file could not be read (${res.error || res.kind}); optional features are paused.`;
    return corruptState(res.kind, errorMessage);
  }
  const profileEntry = res.data.profiles[normalizedProfile];
  if (profileEntry === undefined) {
    return baseDefault;
  }
  if (!isPlainObject(profileEntry) || !isPlainObject(profileEntry.features)) {
    return corruptState('corrupt_profile', 'Settings profile entry is invalid; optional features are paused until you reset settings.');
  }
  let defaultModel = DEFAULT_WORKER_MODEL_AUTO;
  if (Object.hasOwn(profileEntry, 'defaultModel') && profileEntry.defaultModel !== undefined) {
    if (typeof profileEntry.defaultModel !== 'string' || !ALLOWED_WORKER_DEFAULT_MODEL_SET.has(canonicalModel(profileEntry.defaultModel))) {
      return corruptState('corrupt_profile', 'Invalid defaultModel in settings; optional features are paused until you reset settings.');
    }
    defaultModel = canonicalModel(profileEntry.defaultModel);
  }
  let connectionMode = CONNECTION_MODE_DIRECT;
  if (Object.hasOwn(profileEntry, 'connectionMode') && profileEntry.connectionMode !== undefined) {
    if (typeof profileEntry.connectionMode !== 'string' || !ALLOWED_CONNECTION_MODE_SET.has(profileEntry.connectionMode)) {
      return corruptState('corrupt_profile', 'Invalid connectionMode in settings; optional features are paused until you reset settings.');
    }
    connectionMode = profileEntry.connectionMode;
  }
  let gateway = null;
  if (Object.hasOwn(profileEntry, 'gateway') && profileEntry.gateway !== undefined && profileEntry.gateway !== null) {
    if (!isPlainObject(profileEntry.gateway)) {
      return corruptState('corrupt_profile', 'Invalid gateway configuration in settings; optional features are paused until you reset settings.');
    }
    let normalizedUrl;
    let normalizedApiKey = null;
    let normalizedGatewayModel = DEFAULT_WORKER_MODEL_AUTO;
    try {
      normalizedUrl = canonicalizeGatewayBaseUrl(profileEntry.gateway.url);
      if (Object.hasOwn(profileEntry.gateway, 'apiKey') && profileEntry.gateway.apiKey !== undefined && profileEntry.gateway.apiKey !== null) {
        normalizedApiKey = normalizeGatewayApiKey(profileEntry.gateway.apiKey);
      }
      if (Object.hasOwn(profileEntry.gateway, 'defaultModel') && profileEntry.gateway.defaultModel !== undefined && profileEntry.gateway.defaultModel !== null) {
        normalizedGatewayModel = normalizeGatewayDefaultModel(profileEntry.gateway.defaultModel);
      }
    } catch {
      return corruptState('corrupt_profile', 'Invalid gateway URL, API key, or defaultModel in settings; optional features are paused until you reset settings.');
    }
    gateway = { url: normalizedUrl, apiKey: normalizedApiKey, defaultModel: normalizedGatewayModel };
  }
  const merged = { ...defaults };
  const overrides = {};
  for (const def of FEATURE_DEFINITIONS) {
    if (Object.hasOwn(profileEntry.features, def.id)) {
      if (typeof profileEntry.features[def.id] !== 'boolean') {
        return corruptState(
          'corrupt_profile',
          `Invalid feature flag "${def.id}" in settings; optional features are paused until you reset settings.`,
        );
      }
      overrides[def.id] = profileEntry.features[def.id];
      merged[def.id] = profileEntry.features[def.id];
    }
  }
  return {
    profile: normalizedProfile,
    features: merged,
    overrides,
    defaultModel,
    connectionMode,
    gateway,
    corrupt: false,
    corruptKind: null,
    errorMessage: null,
  };
}

function buildProfileRecord(overrides, defaultModel, connectionMode = CONNECTION_MODE_DIRECT, gateway = null) {
  return {
    features: { ...overrides },
    ...(defaultModel && defaultModel !== DEFAULT_WORKER_MODEL_AUTO ? { defaultModel } : {}),
    ...(connectionMode && connectionMode !== CONNECTION_MODE_DIRECT ? { connectionMode } : {}),
    ...(gateway && gateway.url
      ? {
          gateway: {
            url: gateway.url,
            ...(gateway.apiKey ? { apiKey: gateway.apiKey } : {}),
            ...(gateway.defaultModel && gateway.defaultModel !== DEFAULT_WORKER_MODEL_AUTO
              ? { defaultModel: gateway.defaultModel }
              : {}),
          },
        }
      : {}),
  };
}

function deriveNextGatewayConfig(prevGateway, { normalizedUrl, explicitApiKey }) {
  // Only carry forward an existing API key when staying on the exact same origin
  // (scheme + hostname + port) so switching local ports or downgrading https->http never leaks credentials.
  // Reset gateway defaultModel whenever the canonical base URL changes.
  const keepPrevOrigin = sameGatewayOrigin(prevGateway?.url, normalizedUrl);
  const nextApiKey = explicitApiKey !== undefined ? explicitApiKey : (keepPrevOrigin ? (prevGateway?.apiKey || null) : null);
  const keepPrevModel = keepPrevOrigin && prevGateway?.url === normalizedUrl;
  const nextGwModel = keepPrevModel ? (prevGateway?.defaultModel || DEFAULT_WORKER_MODEL_AUTO) : DEFAULT_WORKER_MODEL_AUTO;
  return { url: normalizedUrl, apiKey: nextApiKey, defaultModel: nextGwModel };
}

function gatewayEqual(a, b) {
  return (
    (a?.url || null) === (b?.url || null) &&
    (a?.apiKey || null) === (b?.apiKey || null) &&
    (a?.defaultModel || DEFAULT_WORKER_MODEL_AUTO) === (b?.defaultModel || DEFAULT_WORKER_MODEL_AUTO)
  );
}

function featuresEqual(a, b) {
  for (const def of FEATURE_DEFINITIONS) {
    if (Boolean(a?.[def.id]) !== Boolean(b?.[def.id])) return false;
  }
  return true;
}

export function createMcpFeatureSettingsStore({
  settingsPath,
  profile = DEFAULT_SETTINGS_PROFILE,
  youtubeDefault = false,
  env = process.env,
  homedir = os.homedir,
  persist = true,
  onChange,
} = {}) {
  const normalizedProfile = normalizeSettingsProfile(profile);
  const filePath = persist ? resolveSettingsFilePath({ env, homedir, explicitPath: settingsPath }) : null;
  let memoryOverrides = {};
  let memoryDefaultModel = DEFAULT_WORKER_MODEL_AUTO;
  let memoryConnectionMode = CONNECTION_MODE_DIRECT;
  let memoryGateway = null;

  function readMemoryState() {
    const defaults = defaultFeatures({ youtubeDefault });
    return {
      profile: normalizedProfile,
      features: { ...defaults, ...memoryOverrides },
      overrides: { ...memoryOverrides },
      defaultModel: memoryDefaultModel,
      connectionMode: memoryConnectionMode,
      gateway: memoryGateway ? { ...memoryGateway } : null,
      corrupt: false,
      corruptKind: null,
      errorMessage: null,
    };
  }

  function readState() {
    if (!persist) return readMemoryState();
    const res = readSettingsFileBounded(filePath);
    return deriveStateFromFileResult(res, normalizedProfile, youtubeDefault);
  }

  function isToolEnabled(toolName, stateSnapshot) {
    const def = FEATURE_BY_TOOL[toolName];
    if (!def) return true;
    const state = stateSnapshot ?? readState();
    return Boolean(state.features[def.id]);
  }

  function assertWritableState(prev) {
    if (!prev.corrupt) return;
    const code = prev.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
    throw Object.assign(
      new Error(
        prev.corruptKind === 'unsupported_version'
          ? 'Settings file uses an unsupported version; refusing to overwrite.'
          : 'Settings file is corrupt; reset settings before changing individual toggles.',
      ),
      { code },
    );
  }

  function setFeature(featureId, enabled) {
    if (typeof featureId !== 'string' || !Object.hasOwn(FEATURE_BY_ID, featureId)) {
      throw Object.assign(new Error(`Unknown feature: ${featureId}`), { code: 'INVALID_FEATURE' });
    }
    if (typeof enabled !== 'boolean') {
      throw Object.assign(new Error('`enabled` must be a boolean.'), { code: 'INVALID_ARGUMENTS' });
    }
    if (!persist) {
      const prev = readMemoryState();
      memoryOverrides = { ...memoryOverrides, [featureId]: enabled };
      const next = readMemoryState();
      if (!featuresEqual(prev.features, next.features)) onChange?.(next);
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath, () => {
      const currentFile = readSettingsFileBounded(filePath);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data?.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      // Persist only explicit overrides so transient CLI/env defaults (e.g. --enable-youtube)
      // are never accidentally crystallized into settings.json when toggling another switch.
      const nextOverrides = { ...prev.overrides, [featureId]: enabled };
      existingProfiles[normalizedProfile] = buildProfileRecord(nextOverrides, prev.defaultModel, prev.connectionMode, prev.gateway);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (!featuresEqual(prevState.features, nextState.features)) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function setDefaultModel(modelId) {
    const normalizedModel = normalizeWorkerDefaultModel(modelId);
    if (!persist) {
      const prev = readMemoryState();
      memoryDefaultModel = normalizedModel;
      const next = readMemoryState();
      if (prev.defaultModel !== next.defaultModel) onChange?.(next);
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath, () => {
      const currentFile = readSettingsFileBounded(filePath);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data?.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      existingProfiles[normalizedProfile] = buildProfileRecord(prev.overrides, normalizedModel, prev.connectionMode, prev.gateway);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (prevState.defaultModel !== nextState.defaultModel) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function setConnectionMode(mode) {
    const normalizedMode = normalizeConnectionMode(mode);
    if (!persist) {
      const prev = readMemoryState();
      memoryConnectionMode = normalizedMode;
      const next = readMemoryState();
      if (prev.connectionMode !== next.connectionMode) onChange?.(next);
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath, () => {
      const currentFile = readSettingsFileBounded(filePath);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data?.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      existingProfiles[normalizedProfile] = buildProfileRecord(prev.overrides, prev.defaultModel, normalizedMode, prev.gateway);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (prevState.connectionMode !== nextState.connectionMode) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function setGatewayConfig({ url, apiKey, clearApiKey = false, mode } = {}) {
    // Validate syntax and cleartext rules upfront before acquiring locks.
    const canonicalUrl = canonicalizeGatewayBaseUrl(url);
    const strippedUrl = normalizeGatewayUrl(url);
    const resolveTargetUrl = (prevGateway) => (
      prevGateway?.url && canonicalUrl === prevGateway.url ? canonicalUrl : strippedUrl
    );
    const explicitApiKey = clearApiKey
      ? null
      : apiKey !== undefined
        ? normalizeGatewayApiKey(apiKey)
        : undefined;
    const normalizedMode = mode !== undefined ? normalizeConnectionMode(mode) : undefined;
    if (!persist) {
      const prev = readMemoryState();
      const normalizedUrl = resolveTargetUrl(prev.gateway);
      memoryGateway = deriveNextGatewayConfig(prev.gateway, { normalizedUrl, explicitApiKey });
      if (normalizedMode !== undefined) memoryConnectionMode = normalizedMode;
      const next = readMemoryState();
      if (prev.connectionMode !== next.connectionMode || !gatewayEqual(prev.gateway, next.gateway)) {
        onChange?.(next);
      }
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath, () => {
      const currentFile = readSettingsFileBounded(filePath);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data?.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      const normalizedUrl = resolveTargetUrl(prev.gateway);
      const nextGateway = deriveNextGatewayConfig(prev.gateway, { normalizedUrl, explicitApiKey });
      const nextMode = normalizedMode !== undefined ? normalizedMode : prev.connectionMode;
      existingProfiles[normalizedProfile] = buildProfileRecord(prev.overrides, prev.defaultModel, nextMode, nextGateway);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (prevState.connectionMode !== nextState.connectionMode || !gatewayEqual(prevState.gateway, nextState.gateway)) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function setGatewayDefaultModel(modelId) {
    const normalizedModel = normalizeGatewayDefaultModel(modelId);
    if (!persist) {
      const prev = readMemoryState();
      if (!prev.gateway?.url) {
        throw Object.assign(new Error('Configure a Gateway URL before setting a Gateway default model.'), {
          code: 'GATEWAY_NOT_CONFIGURED',
          fromGateway: true,
        });
      }
      memoryGateway = { ...prev.gateway, defaultModel: normalizedModel };
      const next = readMemoryState();
      if (!gatewayEqual(prev.gateway, next.gateway)) onChange?.(next);
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath, () => {
      const currentFile = readSettingsFileBounded(filePath);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      if (!prev.gateway?.url) {
        throw Object.assign(new Error('Configure a Gateway URL before setting a Gateway default model.'), {
          code: 'GATEWAY_NOT_CONFIGURED',
          fromGateway: true,
        });
      }
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data?.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      const nextGateway = { ...prev.gateway, defaultModel: normalizedModel };
      existingProfiles[normalizedProfile] = buildProfileRecord(prev.overrides, prev.defaultModel, prev.connectionMode, nextGateway);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (!gatewayEqual(prevState.gateway, nextState.gateway)) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function clearGatewayConfig({ resetModeToDirect = false } = {}) {
    if (!persist) {
      const prev = readMemoryState();
      memoryGateway = null;
      if (resetModeToDirect) memoryConnectionMode = CONNECTION_MODE_DIRECT;
      const next = readMemoryState();
      if (prev.connectionMode !== next.connectionMode || !gatewayEqual(prev.gateway, next.gateway)) {
        onChange?.(next);
      }
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath, () => {
      const currentFile = readSettingsFileBounded(filePath);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);
      assertWritableState(prev);
      const existingProfiles = currentFile.kind === 'ok' && isPlainObject(currentFile.data?.profiles)
        ? { ...currentFile.data.profiles }
        : {};
      const nextMode = resetModeToDirect ? CONNECTION_MODE_DIRECT : prev.connectionMode;
      existingProfiles[normalizedProfile] = buildProfileRecord(prev.overrides, prev.defaultModel, nextMode, null);
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      return { prevState: prev, nextState: next };
    });
    if (prevState.connectionMode !== nextState.connectionMode || !gatewayEqual(prevState.gateway, nextState.gateway)) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function resetFeatures() {
    if (!persist) {
      const prev = readMemoryState();
      memoryOverrides = {};
      memoryDefaultModel = DEFAULT_WORKER_MODEL_AUTO;
      const next = readMemoryState();
      if (!featuresEqual(prev.features, next.features) || prev.defaultModel !== next.defaultModel) {
        onChange?.(next);
      }
      return next;
    }
    const { prevState, nextState } = withSettingsLock(filePath, () => {
      const currentFile = readSettingsFileBounded(filePath);
      const prev = deriveStateFromFileResult(currentFile, normalizedProfile, youtubeDefault);

      // Fail closed on unsupported versions, non-regular files (symlinks/FIFOs), oversized files, or I/O errors.
      if (currentFile.kind === 'unsupported_version') {
        throw Object.assign(
          new Error(`Refusing to reset settings file with unsupported version (${currentFile.version}).`),
          { code: 'SETTINGS_UNSUPPORTED_VERSION' },
        );
      }
      if (currentFile.kind === 'non_regular' || currentFile.kind === 'too_large' || currentFile.kind === 'io_error') {
        throw Object.assign(
          new Error(`Refusing to overwrite settings file (${currentFile.error || currentFile.kind}).`),
          { code: 'SETTINGS_WRITE_FAILED' },
        );
      }

      let backupPath = null;
      let existingProfiles = {};
      if (currentFile.kind === 'ok' && isPlainObject(currentFile.data?.profiles)) {
        existingProfiles = { ...currentFile.data.profiles };
      } else if (currentFile.kind === 'corrupt_json') {
        // Preserve a 0600 backup before replacing an unreadable global settings file.
        backupPath = backupCorruptSettingsFile(filePath, currentFile.rawText);
      }

      // Clearing this profile's explicit overrides restores built-in/CLI defaults while preserving all sibling profiles.
      existingProfiles[normalizedProfile] = buildProfileRecord(
        {},
        DEFAULT_WORKER_MODEL_AUTO,
        prev.corrupt ? CONNECTION_MODE_DIRECT : prev.connectionMode,
        prev.corrupt ? null : prev.gateway,
      );
      const payload = { version: 1, profiles: existingProfiles };
      writeSettingsFileAtomic(filePath, payload);
      const next = deriveStateFromFileResult(
        { kind: 'ok', exists: true, data: payload, corrupt: false, rawText: null },
        normalizedProfile,
        youtubeDefault,
      );
      if (backupPath) next.backupPath = backupPath;
      return { prevState: prev, nextState: next };
    });
    if (!featuresEqual(prevState.features, nextState.features) || prevState.defaultModel !== nextState.defaultModel || prevState.corrupt) {
      onChange?.(nextState);
    }
    return nextState;
  }

  function snapshotForUi() {
    const state = readState();
    return {
      profile: state.profile,
      corrupt: state.corrupt,
      errorMessage: state.errorMessage,
      defaultModel: state.defaultModel,
      connectionMode: state.connectionMode,
      gateway: {
        configured: Boolean(state.gateway?.url),
        url: state.gateway?.url || null,
        hasApiKey: Boolean(state.gateway?.apiKey),
        apiKeyMask: maskGatewayApiKey(state.gateway?.apiKey),
        defaultModel: state.gateway?.defaultModel || DEFAULT_WORKER_MODEL_AUTO,
      },
      items: FEATURE_DEFINITIONS.map((def) => ({
        id: def.id,
        toolName: def.toolName,
        label: def.label,
        description: def.description,
        enabled: Boolean(state.features[def.id]),
      })),
    };
  }

  return {
    profile: normalizedProfile,
    filePath,
    readState,
    isToolEnabled,
    setFeature,
    setDefaultModel,
    setConnectionMode,
    setGatewayConfig,
    setGatewayDefaultModel,
    clearGatewayConfig,
    resetFeatures,
    snapshotForUi,
  };
}
