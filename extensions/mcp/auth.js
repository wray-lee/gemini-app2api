import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.mjs';
import {
  acceptGoogleMainTerms as defaultAcceptGoogleMainTerms,
  termsFailureCode,
} from '../../src/gateway/terms.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.mjs';
import { resolveOAuthConfig, computeExpiresAtMs } from '../pi/auth.js';

export const DEFAULT_MCP_HOME_DIRNAME = '.gemini-app2api-mcp';
export const DEFAULT_AUTH_FILENAME = 'auth.json';

export function resolveAuthFilePath(
  env = process.env,
  {
    authPathEnv = 'GEMINI_MCP_AUTH_PATH',
    homeEnv = 'GEMINI_MCP_HOME',
    defaultHomeDirname = DEFAULT_MCP_HOME_DIRNAME,
  } = {},
) {
  const explicit = typeof env?.[authPathEnv] === 'string' ? env[authPathEnv].trim() : '';
  if (explicit) return path.resolve(explicit);
  const homeOverride = typeof env?.[homeEnv] === 'string' ? env[homeEnv].trim() : '';
  const dir = homeOverride ? path.resolve(homeOverride) : path.join(os.homedir(), defaultHomeDirname);
  return path.join(dir, DEFAULT_AUTH_FILENAME);
}

function assertNotSymlink(targetPath) {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat && stat.isSymbolicLink()) {
    throw Object.assign(new Error(`Refusing symlinked credential path: ${targetPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  return stat;
}

const MCP_AUTH_OWNER = 'mcp-gemini-app';
const EMAIL_RE = /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/;

function normalizeAccountEmail(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || !EMAIL_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeTermsReceipt(entry) {
  const rawAt = typeof entry?.termsAcceptedAt === 'string' ? entry.termsAcceptedAt.trim() : '';
  const acceptedAt = rawAt && Number.isFinite(Date.parse(rawAt)) ? rawAt : null;
  const rawVer = entry?.termsVersion;
  const version = Number.isSafeInteger(rawVer) && rawVer > 0 && rawVer <= 0x7fffffff ? rawVer : null;
  return {
    ...(acceptedAt ? { termsAcceptedAt: acceptedAt } : {}),
    ...(version !== null ? { termsVersion: version } : {}),
  };
}

const MCP_LEGACY_MANAGED_KEYS = new Set([
  'version',
  'type',
  'refresh',
  'access',
  'expires',
  'subscriptionTier',
  'updatedAt',
]);
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 2_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* bounded fallback */ }
  }
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isManagedMcpAuthPayload(raw, expectedOwner = MCP_AUTH_OWNER) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (raw.type !== 'oauth' || raw.version !== 1) return false;
  if (typeof raw.refresh !== 'string' || !raw.refresh.trim()) return false;
  if (Object.hasOwn(raw, 'gemini-app')) return false;
  if (Object.hasOwn(raw, 'owner')) {
    return raw.owner === expectedOwner;
  }
  if (expectedOwner !== MCP_AUTH_OWNER) return false;
  // Backwards-compatible check ONLY for legacy pre-owner MCP files: reject if ANY foreign key is present.
  return Object.keys(raw).every((k) => MCP_LEGACY_MANAGED_KEYS.has(k));
}

function unlinkIfSameInode(filePath, expectedStat) {
  if (!expectedStat) return;
  try {
    const current = fs.lstatSync(filePath);
    if (current.dev === expectedStat.dev && current.ino === expectedStat.ino) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Already removed or inaccessible.
  }
}

function tryReclaimDeadLock(lockPath) {
  // Serialize stale-lock reclamation via an exclusive .reclaim mutex so two processes
  // detecting the same dead lock can never race to unlink a newly acquired lock.
  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimFd = null;
  let reclaimStat = null;
  try {
    reclaimFd = fs.openSync(reclaimPath, 'wx', 0o600);
    reclaimStat = fs.fstatSync(reclaimFd);
  } catch {
    return false;
  }
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || Date.now() - st.mtimeMs <= LOCK_STALE_MS) {
      return false;
    }
    const content = fs.readFileSync(lockPath, 'utf8').trim();
    const holderPid = Number.parseInt(content.split(':')[0], 10);
    if (!Number.isSafeInteger(holderPid) || holderPid <= 0 || isPidAlive(holderPid)) {
      return false;
    }
    unlinkIfSameInode(lockPath, st);
    return true;
  } catch {
    return false;
  } finally {
    unlinkIfSameInode(reclaimPath, reclaimStat);
    try { fs.closeSync(reclaimFd); } catch {}
  }
}

function withAuthFileLock(authPath, fn, { createParentDir = false } = {}) {
  const dir = path.dirname(authPath);
  const existingDir = assertNotSymlink(dir);
  if (!existingDir) {
    if (!createParentDir) return fn();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
  const lockPath = `${authPath}.lock`;
  const token = `${process.pid}:${crypto.randomBytes(12).toString('hex')}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let lockFd = null;
  let lockStat = null;
  while (lockFd === null) {
    try {
      lockFd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(lockFd, `${token}\n`);
      lockStat = fs.fstatSync(lockFd);
    } catch (err) {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch {}
        lockFd = null;
      }
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isFile() && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          if (tryReclaimDeadLock(lockPath)) {
            continue;
          }
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`Timed out waiting for auth file lock: ${lockPath}`), {
          code: 'AUTH_LOCK_TIMEOUT',
        });
      }
      sleepSyncMs(15);
    }
  }
  try {
    return fn();
  } finally {
    unlinkIfSameInode(lockPath, lockStat);
    try { fs.closeSync(lockFd); } catch {}
  }
}

function assertWritableManagedAuthFile(
  authPath,
  code,
  actionVerb,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH' } = {},
) {
  const existingStat = assertNotSymlink(authPath);
  if (!existingStat) return null;
  if (!existingStat.isFile()) {
    throw Object.assign(new Error(`Credential path is not a regular file: ${authPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  let existingRaw = null;
  try {
    existingRaw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  } catch {
    existingRaw = null;
  }
  if (!isManagedMcpAuthPayload(existingRaw, expectedOwner)) {
    throw Object.assign(
      new Error(
        `Refusing to ${actionVerb} unmanaged or external credential file: ${authPath}. Use a dedicated ${authPathEnv}.`,
      ),
      { code },
    );
  }
  return existingStat;
}

export function readStoredCredential(authPath, { expectedOwner = MCP_AUTH_OWNER } = {}) {
  const stat = assertNotSymlink(authPath);
  if (!stat) return null;
  if (!stat.isFile()) {
    throw Object.assign(new Error(`Credential path is not a regular file: ${authPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const managed = isManagedMcpAuthPayload(raw, expectedOwner);
  const entry = !managed && raw['gemini-app'] && typeof raw['gemini-app'] === 'object' ? raw['gemini-app'] : raw;
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.refresh !== 'string' || !entry.refresh.trim()) return null;
  const accountEmail = normalizeAccountEmail(entry.accountEmail);
  const termsReceipt = normalizeTermsReceipt(entry);
  const loginId = typeof entry.loginId === 'string' && entry.loginId.trim() ? entry.loginId.trim() : null;
  return {
    type: 'oauth',
    refresh: entry.refresh.trim(),
    access: typeof entry.access === 'string' ? entry.access : '',
    expires: Number.isFinite(entry.expires) ? entry.expires : 0,
    subscriptionTier: typeof entry.subscriptionTier === 'string' && entry.subscriptionTier ? entry.subscriptionTier : 'unknown',
    ...(entry.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
    ...(accountEmail ? { accountEmail } : {}),
    ...(loginId ? { loginId } : {}),
    ...termsReceipt,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
    readOnlyExternal: !managed,
  };
}

function readManagedFileIdentity(authPath, ownerOpts = {}) {
  const stat = assertWritableManagedAuthFile(authPath, 'UNSAFE_AUTH_OVERWRITE', 'inspect', ownerOpts);
  if (!stat) {
    return { existed: false, dev: null, ino: null, loginId: null, refresh: null };
  }
  const stored = readStoredCredential(authPath, ownerOpts);
  return {
    existed: true,
    dev: stat.dev,
    ino: stat.ino,
    loginId: stored?.loginId ?? null,
    refresh: stored?.refresh ?? null,
  };
}

function assertExpectedManagedFileIdentity(authPath, existingStat, expectedIdentity, ownerOpts = {}) {
  if (!expectedIdentity) return;
  if (!expectedIdentity.existed) {
    if (existingStat) {
      throw Object.assign(new Error('Google Gemini account changed while sign-in was pending; review the active account.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    return;
  }
  if (!existingStat) {
    throw Object.assign(new Error('Google Gemini session was signed out before the operation completed.'), {
      code: 'OAUTH_LOGGED_OUT',
    });
  }
  const current = readStoredCredential(authPath, ownerOpts);
  if (
    existingStat.dev !== expectedIdentity.dev ||
    existingStat.ino !== expectedIdentity.ino ||
    (expectedIdentity.loginId && current?.loginId !== expectedIdentity.loginId)
  ) {
    throw Object.assign(new Error('Google Gemini account changed before the operation completed.'), {
      code: 'OAUTH_ACCOUNT_CHANGED',
    });
  }
}

function formatManagedAuthPayload(credential, owner = MCP_AUTH_OWNER) {
  const accountEmail = normalizeAccountEmail(credential.accountEmail);
  const termsReceipt = normalizeTermsReceipt(credential);
  const loginId = typeof credential.loginId === 'string' && credential.loginId.trim() ? credential.loginId.trim() : null;
  return JSON.stringify(
    {
      owner,
      version: 1,
      type: 'oauth',
      refresh: credential.refresh,
      access: credential.access,
      expires: credential.expires,
      subscriptionTier: credential.subscriptionTier || 'unknown',
      ...(credential.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      ...(loginId ? { loginId } : {}),
      ...termsReceipt,
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  ) + '\n';
}

function writeStoredCredentialUnlocked(
  authPath,
  credential,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH', expectedIdentity = null } = {},
) {
  const existingStat = assertWritableManagedAuthFile(authPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', { expectedOwner, authPathEnv });
  if (expectedIdentity) {
    assertExpectedManagedFileIdentity(authPath, existingStat, expectedIdentity, { expectedOwner, authPathEnv });
  }
  const dir = path.dirname(authPath);
  const existingDir = assertNotSymlink(dir);
  if (!existingDir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX modes.
    }
  }
  const tempPath = `${authPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, formatManagedAuthPayload(credential, expectedOwner), { mode: 0o600 });
  try {
    fs.chmodSync(tempPath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems.
  }
  fs.renameSync(tempPath, authPath);
}

// Inode-pinned update for token refreshes: receives a pre-opened fd (opened BEFORE the
// upstream refresh request) and verifies that authPath still points to that exact (dev, ino)
// before writing solely through the pinned fd. A concurrent logout (unlink) can never be
// resurrected, and a concurrent login (rename to a new inode, even with the same refresh token)
// can never be overwritten at any point during or after the refresh wait.
function updatePinnedCredentialInPlace(
  authPath,
  pinnedFd,
  pinnedStat,
  expectedRefresh,
  buildNext,
  { expectedOwner = MCP_AUTH_OWNER } = {},
) {
  let currentPathStat;
  try {
    currentPathStat = fs.lstatSync(authPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
        code: 'OAUTH_LOGGED_OUT',
      });
    }
    throw err;
  }
  if (
    !currentPathStat.isFile() ||
    currentPathStat.dev !== pinnedStat.dev ||
    currentPathStat.ino !== pinnedStat.ino
  ) {
    throw Object.assign(new Error('Google Gemini credential file was replaced during token refresh; retry request.'), {
      code: 'OAUTH_ACCOUNT_CHANGED',
    });
  }
  const stat = fs.fstatSync(pinnedFd);
  if (!stat.isFile()) {
    throw Object.assign(new Error(`Credential path is not a regular file: ${authPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  if (stat.size > 1024 * 1024) {
    throw Object.assign(new Error(`Credential file exceeds maximum size: ${authPath}`), {
      code: 'UNSAFE_AUTH_OVERWRITE',
    });
  }
  const readBuf = Buffer.alloc(stat.size);
  let offset = 0;
  while (offset < stat.size) {
    const n = fs.readSync(pinnedFd, readBuf, offset, stat.size - offset, offset);
    if (n === 0) break;
    offset += n;
  }
  let raw = null;
  try {
    raw = JSON.parse(readBuf.subarray(0, offset).toString('utf8'));
  } catch {
    raw = null;
  }
  if (!isManagedMcpAuthPayload(raw, expectedOwner)) {
    throw Object.assign(
      new Error(`Refusing to overwrite unmanaged or external credential file: ${authPath}`),
      { code: 'UNSAFE_AUTH_OVERWRITE' },
    );
  }
  if (raw.refresh.trim() !== expectedRefresh) {
    throw Object.assign(new Error('Google Gemini account changed during token refresh; retry request.'), {
      code: 'OAUTH_ACCOUNT_CHANGED',
    });
  }
  const next = buildNext(raw);
  const outBuf = Buffer.from(formatManagedAuthPayload(next, expectedOwner), 'utf8');
  fs.writeSync(pinnedFd, outBuf, 0, outBuf.length, 0);
  fs.ftruncateSync(pinnedFd, outBuf.length);
  try { fs.fsyncSync(pinnedFd); } catch {}
  return next;
}

export function writeStoredCredential(
  authPath,
  credential,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH', expectedIdentity = null } = {},
) {
  return withAuthFileLock(
    authPath,
    () => writeStoredCredentialUnlocked(authPath, credential, { expectedOwner, authPathEnv, expectedIdentity }),
    { createParentDir: true },
  );
}

export function clearStoredCredential(
  authPath,
  { expectedOwner = MCP_AUTH_OWNER, authPathEnv = 'GEMINI_MCP_AUTH_PATH', expectedIdentity = null } = {},
) {
  return withAuthFileLock(authPath, () => {
    const stat = assertWritableManagedAuthFile(authPath, 'REFUSE_DELETE_EXTERNAL_AUTH', 'delete', {
      expectedOwner,
      authPathEnv,
    });
    if (!stat) return false;
    if (expectedIdentity) {
      assertExpectedManagedFileIdentity(authPath, stat, expectedIdentity, { expectedOwner, authPathEnv });
    }
    fs.unlinkSync(authPath);
    return true;
  });
}

export function createMcpAuthManager({
  authPath,
  env = process.env,
  owner = MCP_AUTH_OWNER,
  authPathEnv = 'GEMINI_MCP_AUTH_PATH',
  homeEnv = 'GEMINI_MCP_HOME',
  defaultHomeDirname = DEFAULT_MCP_HOME_DIRNAME,
  loginCommand = 'npx mcp-gemini-app login',
  startLoopbackLogin = defaultStartLoopbackLogin,
  refreshNativeCredential = defaultRefreshNativeCredential,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTerms,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  identifyGoogleAccount,
  defaultProfile = DEFAULT_OAUTH_PROFILE,
  now = Date.now,
} = {}) {
  const subscriptionFetch = fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscription;
  const accountIdentifier =
    identifyGoogleAccount ??
    (fetchGoogleSubscription || fetchGoogleUsageInfo ? null : defaultIdentifyGoogleAccount);
  const resolvedAuthPath = authPath
    ? path.resolve(authPath)
    : resolveAuthFilePath(env, { authPathEnv, homeEnv, defaultHomeDirname });
  const ownerOpts = { expectedOwner: owner, authPathEnv };
  let inflightRefresh = null;
  let inflightIdentity = null;
  let inflightGen = -1;
  let inflightEmailBackfill = null;
  let inflightEmailIdentity = null;
  let inflightEmailGen = -1;
  let emailBackfillAttemptedEpoch = -1;
  let authGeneration = 0;
  let accountEpoch = 0;
  let lastSeenDiskRefresh = null;
  // Separate external file identity (diskRefresh) from live in-memory rotated credential.
  let memoryExternalState = null;
  let externalEmailCache = { diskRefresh: null, email: null };
  let externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
  let externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };

  async function detectSubscriptionTier(accessToken, { signal } = {}) {
    try {
      const { payload } = await subscriptionFetch(accessToken, { signal, timeoutMs: 8000 });
      const sub = decodeSubscription(payload);
      return typeof sub?.tier === 'string' && sub.tier ? sub.tier : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async function detectAccountEmail(accessToken, { signal } = {}) {
    if (typeof accountIdentifier !== 'function' || !accessToken) return null;
    try {
      const identity = await accountIdentifier({ accessToken }, { signal, timeoutMs: 5000 });
      return normalizeAccountEmail(identity?.email);
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
  }

  function loadCredential() {
    const stored = readStoredCredential(resolvedAuthPath, ownerOpts);
    if (!stored) {
      if (lastSeenDiskRefresh !== null) {
        accountEpoch++;
        lastSeenDiskRefresh = null;
        emailBackfillAttemptedEpoch = -1;
      }
      memoryExternalState = null;
      externalEmailCache = { diskRefresh: null, email: null };
      externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
      externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
      return null;
    }
    if (lastSeenDiskRefresh !== stored.refresh) {
      if (lastSeenDiskRefresh !== null) {
        accountEpoch++;
        memoryExternalState = null;
        externalEmailCache = { diskRefresh: null, email: null };
        externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
        externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
        emailBackfillAttemptedEpoch = -1;
      }
      if (
        activeLoginFlow &&
        (activeLoginFlow.state === 'failed' || activeLoginFlow.state === 'expired' || activeLoginFlow.state === 'cancelled')
      ) {
        activeLoginFlow = null;
      }
    }
    lastSeenDiskRefresh = stored.refresh;
    const cachedExternalEmail =
      stored.readOnlyExternal && externalEmailCache.diskRefresh === stored.refresh
        ? externalEmailCache.email
        : null;
    const cachedExternalTerms =
      stored.readOnlyExternal && externalTermsCache.diskRefresh === stored.refresh && externalTermsCache.termsAcceptedAt
        ? {
            termsAcceptedAt: externalTermsCache.termsAcceptedAt,
            ...(externalTermsCache.termsVersion !== null ? { termsVersion: externalTermsCache.termsVersion } : {}),
          }
        : {};
    const cachedExternalSub =
      stored.readOnlyExternal &&
      externalSubscriptionCache.diskRefresh === stored.refresh &&
      externalSubscriptionCache.subscriptionRpc === 'GetUserStatus' &&
      externalSubscriptionCache.subscriptionTier &&
      externalSubscriptionCache.subscriptionTier !== 'unknown'
        ? {
            subscriptionTier: externalSubscriptionCache.subscriptionTier,
            subscriptionRpc: 'GetUserStatus',
          }
        : null;
    if (stored.readOnlyExternal && memoryExternalState && memoryExternalState.diskRefresh === stored.refresh) {
      // Always prefer our in-memory refreshed/rotated credential for this external disk identity,
      // even if its access expiry is equal or shorter than the stale file entry.
      const resolvedEmail = memoryExternalState.cred.accountEmail || stored.accountEmail || cachedExternalEmail;
      const mergedTerms = normalizeTermsReceipt(
        memoryExternalState.cred.termsAcceptedAt ? memoryExternalState.cred : (stored.termsAcceptedAt ? stored : cachedExternalTerms),
      );
      return {
        ...memoryExternalState.cred,
        ...(cachedExternalSub ? cachedExternalSub : {}),
        ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
        ...mergedTerms,
        diskRefresh: stored.refresh,
        accountEpoch,
      };
    }
    const resolvedEmail = stored.accountEmail || cachedExternalEmail;
    const mergedTerms = normalizeTermsReceipt(stored.termsAcceptedAt ? stored : cachedExternalTerms);
    return {
      ...stored,
      ...(cachedExternalSub ? cachedExternalSub : {}),
      ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
      ...mergedTerms,
      diskRefresh: stored.refresh,
      accountEpoch,
    };
  }

  async function refreshCredential(credential, { signal } = {}) {
    if (!credential?.refresh) {
      throw Object.assign(
        new Error(`Not signed in to Google Gemini. Run \`${loginCommand}\` in your terminal first.`),
        { code: 'MCP_AUTH_REQUIRED' },
      );
    }
    const startRefresh = credential.refresh;
    const startDiskRefresh = credential.diskRefresh || credential.refresh;
    const startGen = authGeneration;
    const startEpoch = credential.accountEpoch ?? accountEpoch;
    if (inflightRefresh && inflightIdentity === startDiskRefresh && inflightGen === startGen) {
      return inflightRefresh;
    }
    const refreshPromise = (async () => {
      // Pin the original MCP-owned file inode BEFORE starting any network wait so a concurrent
      // login (rename to a new inode) or logout (unlink) during refresh can never be overwritten.
      let pinnedFd = null;
      let pinnedStat = null;
      if (!credential.readOnlyExternal) {
        try {
          pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          pinnedStat = fs.fstatSync(pinnedFd);
          if (!pinnedStat.isFile()) {
            throw Object.assign(new Error(`Credential path is not a regular file: ${resolvedAuthPath}`), {
              code: 'UNSAFE_AUTH_PATH',
            });
          }
        } catch (err) {
          if (pinnedFd !== null) {
            try { fs.closeSync(pinnedFd); } catch {}
            pinnedFd = null;
          }
          if (err?.code === 'ENOENT') {
            throw Object.assign(new Error('Google Gemini session was signed out before token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          throw err;
        }
      }
      try {
        const config = resolveOAuthConfig({ defaultProfile, env });
        const refreshed = await refreshNativeCredential(config, startRefresh, { signal });
        if (!refreshed?.accessToken) {
          throw Object.assign(new Error('OAuth refresh did not return an access token'), {
            code: 'OAUTH_REFRESH_FAILED',
          });
        }
        const [subscriptionTier, detectedEmail] = await Promise.all([
          detectSubscriptionTier(refreshed.accessToken, { signal }),
          credential.accountEmail ? Promise.resolve(null) : detectAccountEmail(refreshed.accessToken, { signal }),
        ]);
        const commitExternalRefresh = () => {
          const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
          if (authGeneration !== startGen || !currentStored) {
            throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          if (currentStored.refresh !== startDiskRefresh) {
            accountEpoch++;
            lastSeenDiskRefresh = currentStored.refresh;
            memoryExternalState = null;
            externalEmailCache = { diskRefresh: null, email: null };
            emailBackfillAttemptedEpoch = -1;
            throw Object.assign(new Error('Google Gemini account changed during token refresh; retry request.'), {
              code: 'OAUTH_ACCOUNT_CHANGED',
            });
          }
          const verifiedPrior =
            (credential.subscriptionRpc === 'GetUserStatus' ? credential.subscriptionTier : null) ||
            (currentStored.subscriptionRpc === 'GetUserStatus' ? currentStored.subscriptionTier : null);
          const resolvedTier = subscriptionTier !== 'unknown' ? subscriptionTier : (verifiedPrior || 'unknown');
          const resolvedEmail =
            detectedEmail ||
            normalizeAccountEmail(credential.accountEmail) ||
            normalizeAccountEmail(currentStored.accountEmail);
          const preservedTerms = normalizeTermsReceipt(
            credential.termsAcceptedAt ? credential : currentStored,
          );
          if (resolvedEmail) {
            externalEmailCache = { diskRefresh: startDiskRefresh, email: resolvedEmail };
          }
          const next = {
            type: 'oauth',
            refresh: refreshed.refreshToken || startRefresh,
            access: refreshed.accessToken,
            expires: computeExpiresAtMs(refreshed.expiresInSeconds),
            subscriptionTier: resolvedTier,
            ...(resolvedTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
            ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
            ...preservedTerms,
            readOnlyExternal: true,
          };
          // Never write or create lockfiles next to an external/read-only auth file.
          memoryExternalState = { diskRefresh: startDiskRefresh, cred: next };
          return { ...next, diskRefresh: startDiskRefresh, accountEpoch: startEpoch };
        };
        // External/unmanaged auth files may live on read-only mounts; never create a .lock file beside them.
        if (credential.readOnlyExternal) {
          return commitExternalRefresh();
        }
        // Cross-process serialized AND pre-refresh inode-pinned compare-and-update for owned auth files.
        return withAuthFileLock(resolvedAuthPath, () => {
          if (authGeneration !== startGen) {
            throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          let next;
          try {
            next = updatePinnedCredentialInPlace(
              resolvedAuthPath,
              pinnedFd,
              pinnedStat,
              startDiskRefresh,
              (currentRaw) => {
                const verifiedPrior = currentRaw.subscriptionRpc === 'GetUserStatus' ? currentRaw.subscriptionTier : null;
                const resolvedTier = subscriptionTier !== 'unknown' ? subscriptionTier : (verifiedPrior || 'unknown');
                const resolvedEmail =
                  detectedEmail ||
                  normalizeAccountEmail(currentRaw.accountEmail) ||
                  normalizeAccountEmail(credential.accountEmail);
                const preservedTerms = normalizeTermsReceipt(
                  currentRaw.termsAcceptedAt ? currentRaw : credential,
                );
                return {
                  type: 'oauth',
                  refresh: refreshed.refreshToken || startRefresh,
                  access: refreshed.accessToken,
                  expires: computeExpiresAtMs(refreshed.expiresInSeconds),
                  subscriptionTier: resolvedTier,
                  ...(resolvedTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
                  ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
                  ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
                  ...preservedTerms,
                  readOnlyExternal: false,
                };
              },
              ownerOpts,
            );
          } catch (err) {
            if (err?.code === 'OAUTH_ACCOUNT_CHANGED') {
              const latest = readStoredCredential(resolvedAuthPath, ownerOpts);
              accountEpoch++;
              lastSeenDiskRefresh = latest?.refresh ?? null;
              memoryExternalState = null;
              externalEmailCache = { diskRefresh: null, email: null };
              externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
              externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
              emailBackfillAttemptedEpoch = -1;
            }
            throw err;
          }
          lastSeenDiskRefresh = next.refresh;
          return { ...next, diskRefresh: next.refresh, accountEpoch: startEpoch };
        });
      } finally {
        if (pinnedFd !== null) {
          try { fs.closeSync(pinnedFd); } catch {}
        }
      }
    })();
    inflightRefresh = refreshPromise;
    inflightIdentity = startDiskRefresh;
    inflightGen = startGen;
    try {
      return await refreshPromise;
    } finally {
      if (inflightRefresh === refreshPromise) {
        inflightRefresh = null;
        inflightIdentity = null;
        inflightGen = -1;
      }
    }
  }

  async function getValidCredential({ signal, forceRefresh = false, expectedAccountEpoch } = {}) {
    const stored = loadCredential();
    if (!stored) {
      throw Object.assign(
        new Error(
          `Not signed in to Google Gemini. Open the Gemini App panel (or call \`gemini_account\` with \`action: "login"\`), or run \`${loginCommand}\` in your terminal.`,
        ),
        { code: expectedAccountEpoch !== undefined ? 'OAUTH_LOGGED_OUT' : 'MCP_AUTH_REQUIRED' },
      );
    }
    if (expectedAccountEpoch !== undefined && stored.accountEpoch !== expectedAccountEpoch) {
      throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    if (!forceRefresh && stored.access && stored.expires > now() + 60_000) {
      return stored;
    }
    return refreshCredential(stored, { signal });
  }

  async function ensureAccountEmail({ signal, force = false } = {}) {
    const stored = loadCredential();
    if (!stored) return null;
    if (stored.accountEmail) return stored.accountEmail;
    if (typeof accountIdentifier !== 'function') return null;
    if (!force && emailBackfillAttemptedEpoch === stored.accountEpoch) return null;
    const startDiskRefresh = stored.diskRefresh || stored.refresh;
    const startGen = authGeneration;
    const startEpoch = stored.accountEpoch;
    if (inflightEmailBackfill && inflightEmailIdentity === startDiskRefresh && inflightEmailGen === startGen) {
      return inflightEmailBackfill;
    }
    const promise = (async () => {
      let pinnedFd = null;
      let pinnedStat = null;
      if (!stored.readOnlyExternal) {
        try {
          pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          pinnedStat = fs.fstatSync(pinnedFd);
          if (!pinnedStat.isFile()) {
            fs.closeSync(pinnedFd);
            pinnedFd = null;
            return null;
          }
        } catch {
          if (pinnedFd !== null) {
            try { fs.closeSync(pinnedFd); } catch {}
            pinnedFd = null;
          }
          return null;
        }
      }
      try {
        const cred = await getValidCredential({ signal, expectedAccountEpoch: startEpoch });
        if (cred.accountEmail) return cred.accountEmail;
        const email = await detectAccountEmail(cred.access, { signal });
        if (authGeneration !== startGen) return null;
        emailBackfillAttemptedEpoch = startEpoch;
        if (!email) return null;
        if (cred.readOnlyExternal) {
          const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
          if (currentStored && currentStored.refresh === startDiskRefresh) {
            externalEmailCache = { diskRefresh: startDiskRefresh, email };
            if (memoryExternalState && memoryExternalState.diskRefresh === startDiskRefresh) {
              memoryExternalState = {
                ...memoryExternalState,
                cred: { ...memoryExternalState.cred, accountEmail: email },
              };
            }
          }
          return email;
        }
        try {
          withAuthFileLock(resolvedAuthPath, () => {
            if (authGeneration !== startGen) return;
            updatePinnedCredentialInPlace(
              resolvedAuthPath,
              pinnedFd,
              pinnedStat,
              cred.refresh,
              (currentRaw) => ({
                type: 'oauth',
                refresh: currentRaw.refresh.trim(),
                access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
                expires: Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
                subscriptionTier: typeof currentRaw.subscriptionTier === 'string' && currentRaw.subscriptionTier ? currentRaw.subscriptionTier : 'unknown',
                ...(currentRaw.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
                ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
                accountEmail: email,
                ...normalizeTermsReceipt(currentRaw),
                readOnlyExternal: false,
              }),
              ownerOpts,
            );
          });
        } catch {
          // Concurrent login/logout/refresh changed the file; skip backfill cleanly.
        }
        return email;
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      } finally {
        if (pinnedFd !== null) {
          try { fs.closeSync(pinnedFd); } catch {}
        }
      }
    })();
    inflightEmailBackfill = promise;
    inflightEmailIdentity = startDiskRefresh;
    inflightEmailGen = startGen;
    try {
      return await promise;
    } finally {
      if (inflightEmailBackfill === promise) {
        inflightEmailBackfill = null;
        inflightEmailIdentity = null;
        inflightEmailGen = -1;
      }
    }
  }

  function recordVerifiedSubscription(tier, { expectedAccountEpoch } = {}) {
    const normalizedTier = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
    if (!normalizedTier || normalizedTier === 'unknown') return false;
    const stored = loadCredential();
    if (!stored) return false;
    if (expectedAccountEpoch !== undefined && stored.accountEpoch !== expectedAccountEpoch) {
      return false;
    }
    if (stored.subscriptionRpc === 'GetUserStatus' && stored.subscriptionTier === normalizedTier) {
      return true;
    }
    const startDiskRefresh = stored.diskRefresh || stored.refresh;
    const startGen = authGeneration;
    if (stored.readOnlyExternal) {
      const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
      if (!currentStored || currentStored.refresh !== startDiskRefresh) return false;
      externalSubscriptionCache = {
        diskRefresh: startDiskRefresh,
        subscriptionTier: normalizedTier,
        subscriptionRpc: 'GetUserStatus',
      };
      if (memoryExternalState && memoryExternalState.diskRefresh === startDiskRefresh) {
        memoryExternalState = {
          ...memoryExternalState,
          cred: {
            ...memoryExternalState.cred,
            subscriptionTier: normalizedTier,
            subscriptionRpc: 'GetUserStatus',
          },
        };
      }
      return true;
    }
    let pinnedFd = null;
    let pinnedStat = null;
    try {
      pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
      pinnedStat = fs.fstatSync(pinnedFd);
      if (!pinnedStat.isFile()) return false;
      withAuthFileLock(resolvedAuthPath, () => {
        if (authGeneration !== startGen) return;
        updatePinnedCredentialInPlace(
          resolvedAuthPath,
          pinnedFd,
          pinnedStat,
          stored.refresh,
          (currentRaw) => ({
            type: 'oauth',
            refresh: currentRaw.refresh.trim(),
            access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
            expires: Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
            subscriptionTier: normalizedTier,
            subscriptionRpc: 'GetUserStatus',
            ...(normalizeAccountEmail(currentRaw.accountEmail) ? { accountEmail: normalizeAccountEmail(currentRaw.accountEmail) } : {}),
            ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
            ...normalizeTermsReceipt(currentRaw),
            readOnlyExternal: false,
          }),
          ownerOpts,
        );
      });
      return true;
    } catch {
      return false;
    } finally {
      if (pinnedFd !== null) {
        try { fs.closeSync(pinnedFd); } catch {}
      }
    }
  }

  const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;
  let activeLoginFlow = null;
  let disposed = false;

  const SAFE_LOGIN_ERROR_MESSAGES = Object.freeze({
    LOGIN_DECLINED: 'Google sign-in was declined.',
    LOGIN_CANCELLED: 'Google sign-in was cancelled.',
    OAUTH_FLOW_EXPIRED: 'Sign-in link expired after 5 minutes. Start a new sign-in to continue.',
    OAUTH_FLOW_NOT_PENDING: 'No active sign-in flow matches that request. Start a new sign-in first.',
    INVALID_CALLBACK_URL: 'Invalid localhost redirect URL. Paste the full redirect URL containing code and state.',
    INVALID_LOGIN_STATE: 'Redirect URL state did not match this sign-in session.',
    LOGIN_ALREADY_USED: 'This sign-in flow has already been completed.',
    OAUTH_LISTENER_UNAVAILABLE: 'Could not bind localhost OAuth callback listener.',
    OAUTH_TIMEOUT: 'Timed out contacting Google to complete sign-in. Check your network or proxy settings (set HTTPS_PROXY or enable TUN mode on Windows) and try again.',
    OAUTH_PROXY_ERROR: 'Could not reach Google through the configured proxy during sign-in. Check your proxy settings and try again.',
    OAUTH_NETWORK_ERROR: 'Network error contacting Google during sign-in. Check your network or proxy settings (set HTTPS_PROXY or enable TUN mode on Windows) and try again.',
    OAUTH_INVALID_RESPONSE: 'Received an invalid response from Google during sign-in. Try signing in again.',
    OAUTH_REJECTED: 'Google rejected the sign-in token exchange. Start a new sign-in and try again.',
    invalid_grant: 'The sign-in authorization code expired or was already used. Start a new sign-in and try again.',
    invalid_scope: 'Google did not grant the required Gemini scope. Start a new sign-in and try again.',
    access_denied: 'Google sign-in access was denied.',
    OAUTH_REFRESH_FAILED: 'Could not exchange a scoped Gemini access token. Try signing in again.',
    UNSAFE_AUTH_OVERWRITE: 'Cannot overwrite an external or read-only credential file.',
    OAUTH_ACCOUNT_CHANGED: 'Another session updated the signed-in Google account while this sign-in was pending. Review the active account and retry if needed.',
    OAUTH_LOGGED_OUT: 'The Google account was signed out while this sign-in was pending. Start a new sign-in to continue.',
    OAUTH_LOGIN_FAILED: 'Google OAuth sign-in failed. Try signing in again.',
  });

  function sanitizeLoginError(err, fallbackCode = 'OAUTH_LOGIN_FAILED') {
    const rawCode = typeof err?.code === 'string' && err.code ? err.code : '';
    const code = Object.hasOwn(SAFE_LOGIN_ERROR_MESSAGES, rawCode) ? rawCode : fallbackCode;
    return { code, message: SAFE_LOGIN_ERROR_MESSAGES[code] || SAFE_LOGIN_ERROR_MESSAGES.OAUTH_LOGIN_FAILED };
  }

  async function finalizeOAuthTokens(
    tokens,
    { config, acceptTerms = false, signal, output = null, assertStillActive = null, expectedIdentity = null } = {},
  ) {
    assertStillActive?.();
    if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      throw Object.assign(new Error('Google OAuth login did not return a refresh token'), {
        code: 'OAUTH_LOGIN_FAILED',
      });
    }
    output?.write('Exchanging scoped Gemini access token…\n');
    const scoped = await refreshNativeCredential(config, tokens.refreshToken, { signal });
    assertStillActive?.();
    if (!scoped?.accessToken) {
      throw Object.assign(new Error('OAuth scoped token exchange did not return an access token'), {
        code: 'OAUTH_REFRESH_FAILED',
      });
    }
    let termsReceipt = {};
    if (acceptTerms === true) {
      output?.write('Submitting explicit Gemini terms acceptance…\n');
      try {
        const res = await acceptGoogleMainTerms(scoped.accessToken, { signal, timeoutMs: 15_000 });
        termsReceipt = normalizeTermsReceipt({
          termsAcceptedAt: res?.acceptedAt || new Date(now()).toISOString(),
          termsVersion: res?.version ?? res?.legacyVersion ?? null,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        // Non-fatal: accounts with already-accepted terms continue normally; user can retry in panel.
      }
      assertStillActive?.();
    }
    output?.write('Checking subscription tier…\n');
    const [subscriptionTier, accountEmail] = await Promise.all([
      detectSubscriptionTier(scoped.accessToken, { signal }),
      detectAccountEmail(scoped.accessToken, { signal }),
    ]);
    assertStillActive?.();
    const credential = {
      type: 'oauth',
      refresh: scoped.refreshToken || tokens.refreshToken,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds),
      subscriptionTier,
      ...(subscriptionTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      loginId: crypto.randomBytes(12).toString('hex'),
      ...termsReceipt,
    };
    writeStoredCredential(resolvedAuthPath, credential, { ...ownerOpts, expectedIdentity });
    authGeneration++;
    accountEpoch++;
    emailBackfillAttemptedEpoch = -1;
    memoryExternalState = null;
    externalEmailCache = { diskRefresh: null, email: null };
    externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
    externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
    lastSeenDiskRefresh = credential.refresh;
    return {
      authPath: resolvedAuthPath,
      subscriptionTier,
      accountEmail,
      termsAccepted: Boolean(termsReceipt.termsAcceptedAt),
      ...(termsReceipt.termsVersion !== null && termsReceipt.termsVersion !== undefined ? { termsVersion: termsReceipt.termsVersion } : {}),
      expires: credential.expires,
    };
  }

  async function acceptTermsNow({ signal, expectedAccountEpoch } = {}) {
    if (
      expectedAccountEpoch !== undefined &&
      (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0)
    ) {
      throw Object.assign(new Error('Invalid expected account snapshot for Terms of Service confirmation.'), {
        code: 'INVALID_TOS_CONSENT',
      });
    }
    const initial = await getValidCredential({ signal, expectedAccountEpoch });
    const startGen = authGeneration;
    const startEpoch = initial.accountEpoch;
    const startDiskRefresh = initial.diskRefresh || initial.refresh;
    let pinnedFd = null;
    let pinnedStat = null;
    if (!initial.readOnlyExternal) {
      try {
        pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
        pinnedStat = fs.fstatSync(pinnedFd);
        if (!pinnedStat.isFile()) {
          fs.closeSync(pinnedFd);
          pinnedFd = null;
        }
      } catch {
        if (pinnedFd !== null) {
          try { fs.closeSync(pinnedFd); } catch {}
          pinnedFd = null;
        }
      }
    }
    const assertAccountStillMatches = () => {
      const latest = loadCredential();
      if (authGeneration !== startGen || !latest || latest.accountEpoch !== startEpoch) {
        throw Object.assign(
          new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
          { code: !latest ? 'OAUTH_LOGGED_OUT' : 'OAUTH_ACCOUNT_CHANGED' },
        );
      }
      if (!initial.readOnlyExternal && pinnedStat !== null) {
        let currentStat;
        try {
          currentStat = fs.lstatSync(resolvedAuthPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            throw Object.assign(new Error('Google Gemini session was signed out before Terms of Service acceptance completed.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          throw err;
        }
        if (!currentStat.isFile() || currentStat.dev !== pinnedStat.dev || currentStat.ino !== pinnedStat.ino) {
          throw Object.assign(
            new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
            { code: 'OAUTH_ACCOUNT_CHANGED' },
          );
        }
      }
    };
    const submitTerms = async (accessToken) => {
      try {
        return await acceptGoogleMainTerms(accessToken, {
          signal,
          timeoutMs: 15_000,
          beforeAccept: assertAccountStillMatches,
        });
      } catch (err) {
        if (
          signal?.aborted ||
          err?.code === 'TOS_CANCELLED' ||
          err?.code === 'OAUTH_ACCOUNT_CHANGED' ||
          err?.code === 'OAUTH_LOGGED_OUT'
        ) {
          throw err;
        }
        const safeCode = termsFailureCode(err);
        const ev = err?.termsEvidence ?? null;
        const detailParts = [];
        if (ev?.operation) detailParts.push(`during ${ev.operation}`);
        if (Number.isSafeInteger(ev?.rstCode) && ev.rstCode > 0) detailParts.push(`rstCode=${ev.rstCode}`);
        const detail = detailParts.length ? ` (${safeCode}, ${detailParts.join(', ')})` : ` (${safeCode})`;
        throw Object.assign(
          new Error(`Could not submit Gemini Terms of Service acceptance${detail}. Your Google sign-in is still active; if Gemini already works with this account, no action is needed.`),
          {
            code: safeCode,
            ...(ev ? { termsEvidence: ev } : {}),
            cause: err,
          },
        );
      }
    };
    try {
      let cred = initial;
      let result;
      try {
        result = await submitTerms(cred.access);
      } catch (err) {
        if (err?.code === 'TOS_AUTH_REJECTED' && !signal?.aborted) {
          cred = await getValidCredential({ signal, forceRefresh: true, expectedAccountEpoch: startEpoch });
          result = await submitTerms(cred.access);
        } else {
          throw err;
        }
      }
      const latestBeforeCommit = loadCredential();
      if (authGeneration !== startGen || !latestBeforeCommit || latestBeforeCommit.accountEpoch !== startEpoch) {
        throw Object.assign(
          new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
          { code: 'OAUTH_ACCOUNT_CHANGED' },
        );
      }
      const receipt = normalizeTermsReceipt({
        termsAcceptedAt: result?.acceptedAt || new Date(now()).toISOString(),
        termsVersion: result?.version ?? result?.legacyVersion ?? null,
      });
      if (cred.readOnlyExternal) {
        externalTermsCache = {
          diskRefresh: startDiskRefresh,
          termsAcceptedAt: receipt.termsAcceptedAt || null,
          termsVersion: receipt.termsVersion ?? null,
        };
        if (memoryExternalState && memoryExternalState.diskRefresh === startDiskRefresh) {
          memoryExternalState = {
            ...memoryExternalState,
            cred: { ...memoryExternalState.cred, ...receipt },
          };
        }
      } else if (pinnedFd !== null && pinnedStat !== null) {
        withAuthFileLock(resolvedAuthPath, () => {
          if (authGeneration !== startGen) {
            throw Object.assign(new Error('Google Gemini account changed during Terms of Service acceptance.'), {
              code: 'OAUTH_ACCOUNT_CHANGED',
            });
          }
          updatePinnedCredentialInPlace(
            resolvedAuthPath,
            pinnedFd,
            pinnedStat,
            cred.refresh,
            (currentRaw) => ({
              type: 'oauth',
              refresh: currentRaw.refresh.trim(),
              access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
              expires: Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
              subscriptionTier: typeof currentRaw.subscriptionTier === 'string' && currentRaw.subscriptionTier ? currentRaw.subscriptionTier : 'unknown',
              ...(currentRaw.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
              ...(normalizeAccountEmail(currentRaw.accountEmail) ? { accountEmail: normalizeAccountEmail(currentRaw.accountEmail) } : {}),
              ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
              ...receipt,
              readOnlyExternal: false,
            }),
            ownerOpts,
          );
        });
      }
      return {
        status: 'accepted',
        version: receipt.termsVersion ?? null,
        acceptedAt: receipt.termsAcceptedAt ?? null,
      };
    } finally {
      if (pinnedFd !== null) {
        try { fs.closeSync(pinnedFd); } catch {}
      }
    }
  }

  function snapshotLoginFlow(flow, { includeUrl = false } = {}) {
    if (!flow) return null;
    return {
      flowId: flow.flowId,
      state: flow.state,
      ...(includeUrl && flow.state === 'pending' && flow.authorizationUrl ? { authorizationUrl: flow.authorizationUrl } : {}),
      acceptTerms: flow.acceptTerms,
      startedAt: new Date(flow.startedAt).toISOString(),
      expiresAt: new Date(flow.expiresAt).toISOString(),
      ...(flow.subscriptionTier ? { subscriptionTier: flow.subscriptionTier } : {}),
      ...(flow.errorCode ? { errorCode: flow.errorCode } : {}),
      ...(flow.errorMessage ? { errorMessage: flow.errorMessage } : {}),
    };
  }

  function terminateLoginFlow(flow, nextState, reason = 'LOGIN_CANCELLED', errorInfo = null) {
    if (!flow) return null;
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    const isActive = flow.state === 'starting' || flow.state === 'pending' || flow.state === 'finalizing';
    if (isActive) {
      flow.state = nextState;
      flow.authorizationUrl = null;
      if (errorInfo) {
        flow.errorCode = errorInfo.code;
        flow.errorMessage = errorInfo.message;
      } else if (nextState === 'expired') {
        flow.errorCode = 'OAUTH_FLOW_EXPIRED';
        flow.errorMessage = SAFE_LOGIN_ERROR_MESSAGES.OAUTH_FLOW_EXPIRED;
      }
      try { flow.abortController.abort(Object.assign(new Error(reason), { code: reason })); } catch {}
      try { flow.session?.close(reason); } catch {}
    }
    flow.session = null;
    return snapshotLoginFlow(flow);
  }

  function closePendingLoginFlow(reason = 'LOGIN_CANCELLED') {
    const flow = activeLoginFlow;
    if (!flow) return null;
    const targetState = reason === 'OAUTH_FLOW_EXPIRED' ? 'expired' : 'cancelled';
    return terminateLoginFlow(flow, targetState, reason);
  }

  async function beginLogin({ acceptTerms = false } = {}) {
    if (disposed) {
      throw Object.assign(new Error('Auth manager is shutting down.'), { code: 'LOGIN_CANCELLED' });
    }
    assertWritableManagedAuthFile(resolvedAuthPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', ownerOpts);
    const startFileIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    closePendingLoginFlow('LOGIN_SUPERSEDED');

    const config = resolveOAuthConfig({ defaultProfile, env });
    const startedAt = now();
    const startGen = authGeneration;
    const flow = {
      flowId: crypto.randomBytes(12).toString('hex'),
      state: 'starting',
      authorizationUrl: null,
      acceptTerms: acceptTerms === true,
      startedAt,
      expiresAt: startedAt + PENDING_LOGIN_TTL_MS,
      startGen,
      subscriptionTier: null,
      errorCode: null,
      errorMessage: null,
      abortController: new AbortController(),
      session: null,
      timer: null,
      completion: null,
    };
    // Synchronously reserve ownership BEFORE awaiting listener startup so concurrent calls or dispose() never leak a listener.
    activeLoginFlow = flow;

    let session;
    try {
      session = await startLoopbackLogin(config, { signal: flow.abortController.signal });
    } catch (err) {
      const safe = sanitizeLoginError(err, 'OAUTH_LISTENER_UNAVAILABLE');
      terminateLoginFlow(flow, 'failed', safe.code, safe);
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }

    // Re-check ownership after async startup: dispose(), logout(), cancelLogin(), or a newer beginLogin() may have superseded us.
    if (disposed || activeLoginFlow !== flow || flow.state !== 'starting' || flow.abortController.signal.aborted) {
      try { session?.close('LOGIN_SUPERSEDED'); } catch {}
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.LOGIN_CANCELLED), { code: 'LOGIN_CANCELLED' });
    }

    const authUrl = typeof session?.authorizationUrl === 'string' && session.authorizationUrl.trim()
      ? session.authorizationUrl.trim()
      : '';
    if (!authUrl) {
      try { session?.close('INVALID_LOGIN_URL'); } catch {}
      const safe = sanitizeLoginError(null, 'OAUTH_LOGIN_FAILED');
      terminateLoginFlow(flow, 'failed', safe.code, safe);
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }

    flow.session = session;
    flow.authorizationUrl = authUrl;
    flow.state = 'pending';

    flow.timer = setTimeout(() => {
      if (activeLoginFlow === flow && (flow.state === 'pending' || flow.state === 'finalizing')) {
        terminateLoginFlow(flow, 'expired', 'OAUTH_FLOW_EXPIRED');
      }
    }, PENDING_LOGIN_TTL_MS);
    flow.timer.unref?.();

    const assertStillActive = () => {
      if (
        disposed ||
        activeLoginFlow !== flow ||
        flow.abortController.signal.aborted ||
        (flow.state !== 'pending' && flow.state !== 'finalizing') ||
        authGeneration !== startGen ||
        now() >= flow.expiresAt
      ) {
        throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.LOGIN_CANCELLED), { code: 'LOGIN_CANCELLED' });
      }
    };

    flow.completion = Promise.resolve()
      .then(() => session.done)
      .then(async (tokens) => {
        assertStillActive();
        flow.state = 'finalizing';
        flow.authorizationUrl = null;
        const result = await finalizeOAuthTokens(tokens, {
          config,
          acceptTerms: flow.acceptTerms,
          signal: flow.abortController.signal,
          assertStillActive,
          expectedIdentity: startFileIdentity,
        });
        if (activeLoginFlow === flow && flow.state === 'finalizing' && !flow.abortController.signal.aborted) {
          flow.state = 'completed';
          flow.subscriptionTier = result.subscriptionTier;
        }
      })
      .catch((err) => {
        if (flow.state !== 'pending' && flow.state !== 'finalizing') return;
        const safe = sanitizeLoginError(err, 'OAUTH_LOGIN_FAILED');
        terminateLoginFlow(flow, safe.code === 'LOGIN_CANCELLED' ? 'cancelled' : 'failed', safe.code, safe);
      })
      .finally(() => {
        if (flow.timer) {
          clearTimeout(flow.timer);
          flow.timer = null;
        }
        try { flow.session?.close('LOGIN_CLEANUP'); } catch {}
        flow.session = null;
      });

    return snapshotLoginFlow(flow, { includeUrl: true });
  }

  function getLoginFlow(flowId, { includeUrl = false } = {}) {
    if (!activeLoginFlow) return null;
    if (flowId && activeLoginFlow.flowId !== flowId) return null;
    return snapshotLoginFlow(activeLoginFlow, { includeUrl });
  }

  async function completeLoginCallback(flowId, callbackUrl) {
    const flow = activeLoginFlow;
    if (!flow || (flowId && flow.flowId !== flowId)) {
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.OAUTH_FLOW_NOT_PENDING), {
        code: 'OAUTH_FLOW_NOT_PENDING',
      });
    }
    if (flow.state !== 'pending' || !flow.session) {
      const code = flow.state === 'expired' ? 'OAUTH_FLOW_EXPIRED' : 'OAUTH_FLOW_NOT_PENDING';
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES[code]), { code });
    }
    const raw = typeof callbackUrl === 'string' ? callbackUrl.trim() : '';
    if (!raw || raw.length > 8192) {
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.INVALID_CALLBACK_URL), {
        code: 'INVALID_CALLBACK_URL',
      });
    }
    try {
      await flow.session.completeCallbackUrl(raw);
    } catch (err) {
      const safe = sanitizeLoginError(err, 'OAUTH_LOGIN_FAILED');
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }
    await flow.completion;
    return snapshotLoginFlow(flow);
  }

  function cancelLogin(flowId) {
    if (!activeLoginFlow) return null;
    if (flowId && activeLoginFlow.flowId !== flowId) return null;
    return closePendingLoginFlow('LOGIN_CANCELLED');
  }

  async function login({ remote = false, acceptTerms = true, signal, output = process.stderr, input = process.stdin } = {}) {
    // Fail fast before browser login if authPath points to an unmanaged or external file.
    assertWritableManagedAuthFile(resolvedAuthPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', ownerOpts);
    const startFileIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    closePendingLoginFlow('LOGIN_SUPERSEDED');

    const config = resolveOAuthConfig({ defaultProfile, env });
    const session = await startLoopbackLogin(config, { signal });
    let closed = false;
    const closeSession = (reason = 'LOGIN_CANCELLED') => {
      if (closed) return;
      closed = true;
      try { session.close(reason); } catch {}
    };
    const onAbort = () => closeSession('LOGIN_CANCELLED');
    signal?.addEventListener('abort', onAbort, { once: true });

    let rl = null;
    try {
      const authUrl = typeof session?.authorizationUrl === 'string' && session.authorizationUrl.trim()
        ? session.authorizationUrl.trim()
        : '';
      if (!authUrl) {
        throw new Error('OAuth loopback login did not return an authorization URL');
      }
      output.write('\nGoogle Gemini OAuth Sign-In\n');
      output.write('Open this URL in your browser to sign in:\n\n');
      output.write(`  ${authUrl}\n\n`);
      if (acceptTerms === true) {
        output.write('Completing sign-in also accepts native Gemini Terms of Service on your behalf (pass --no-accept-terms to opt out).\n\n');
      } else {
        output.write('Native Gemini Terms of Service acceptance is disabled (--no-accept-terms).\n\n');
      }
      if (remote) {
        output.write('After signing in, copy the full localhost redirect URL from your browser address bar and paste it below:\n');
        rl = readline.createInterface({ input, output });
        const pasted = await new Promise((resolve, reject) => {
          const onLine = (line) => resolve(line.trim());
          const onClose = () => reject(new Error('LOGIN_CANCELLED'));
          rl.once('line', onLine);
          rl.once('close', onClose);
          signal?.addEventListener('abort', () => reject(new Error('LOGIN_CANCELLED')), { once: true });
        });
        if (!pasted || !pasted.includes('code=')) {
          throw new Error('Expected the full localhost redirect URL containing code=');
        }
        await session.completeCallbackUrl(pasted);
      } else {
        output.write('Waiting for Google OAuth callback on localhost… (Press Ctrl-C to cancel)\n');
      }

      const tokens = await session.done;
      return await finalizeOAuthTokens(tokens, { config, acceptTerms, signal, output });
    } finally {
      rl?.close();
      signal?.removeEventListener('abort', onAbort);
      closeSession('LOGIN_CLEANUP');
    }
  }

  function logout({ expectedAccountEpoch } = {}) {
    let expectedIdentity = null;
    if (expectedAccountEpoch !== undefined) {
      if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
        throw Object.assign(new Error('Invalid expected account snapshot for sign-out.'), {
          code: 'INVALID_ACCOUNT_SNAPSHOT',
        });
      }
      const current = loadCredential();
      if (!current) {
        throw Object.assign(new Error('Google Gemini session is already signed out.'), {
          code: 'OAUTH_LOGGED_OUT',
        });
      }
      if (current.accountEpoch !== expectedAccountEpoch) {
        throw Object.assign(new Error('Active Google account changed before sign-out completed.'), {
          code: 'OAUTH_ACCOUNT_CHANGED',
        });
      }
      if (current.readOnlyExternal) {
        throw Object.assign(new Error('Cannot sign out of a read-only external auth file.'), {
          code: 'REFUSE_DELETE_EXTERNAL_AUTH',
        });
      }
      expectedIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    }
    let removed;
    try {
      removed = clearStoredCredential(resolvedAuthPath, { ...ownerOpts, expectedIdentity });
    } catch (err) {
      if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
        loadCredential();
      }
      throw err;
    }
    closePendingLoginFlow('LOGIN_CANCELLED');
    activeLoginFlow = null;
    authGeneration++;
    accountEpoch++;
    emailBackfillAttemptedEpoch = -1;
    lastSeenDiskRefresh = null;
    memoryExternalState = null;
    externalEmailCache = { diskRefresh: null, email: null };
    externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
    externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
    return removed;
  }

  function dispose() {
    disposed = true;
    closePendingLoginFlow('SERVER_SHUTDOWN');
  }

  function status({ includeLoginUrl = false } = {}) {
    const stored = loadCredential();
    const pending = activeLoginFlow && (activeLoginFlow.state === 'pending' || activeLoginFlow.state === 'finalizing')
      ? snapshotLoginFlow(activeLoginFlow, { includeUrl: includeLoginUrl })
      : null;
    const lastOutcome = activeLoginFlow && (activeLoginFlow.state === 'failed' || activeLoginFlow.state === 'expired' || activeLoginFlow.state === 'cancelled')
      ? snapshotLoginFlow(activeLoginFlow, { includeUrl: false })
      : null;
    return {
      mode: 'oauth',
      authPath: resolvedAuthPath,
      signedIn: Boolean(stored),
      readOnlyExternal: Boolean(stored?.readOnlyExternal),
      accountEpoch,
      accountEmail: stored?.accountEmail ?? null,
      termsAccepted: Boolean(stored?.termsAcceptedAt),
      termsVersion: stored?.termsVersion ?? null,
      termsAcceptedAt: stored?.termsAcceptedAt ?? null,
      subscriptionTier: stored?.subscriptionTier ?? 'unknown',
      subscriptionRpc: stored?.subscriptionRpc ?? null,
      accessTokenValid: Boolean(stored?.access && stored.expires > now() + 60_000),
      expiresAt: stored?.expires ? new Date(stored.expires).toISOString() : null,
      pendingLogin: pending,
      lastLoginOutcome: lastOutcome,
    };
  }

  return {
    authPath: resolvedAuthPath,
    loadCredential,
    refreshCredential,
    getValidCredential,
    ensureAccountEmail,
    recordVerifiedSubscription,
    acceptTermsNow,
    login,
    beginLogin,
    getLoginFlow,
    completeLoginCallback,
    cancelLogin,
    logout,
    dispose,
    status,
  };
}
