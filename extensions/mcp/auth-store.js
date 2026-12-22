import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_MCP_HOME_DIRNAME = '.gemini-app2api-mcp';
export const DEFAULT_AUTH_FILENAME = 'auth.json';
export const MCP_AUTH_OWNER = 'mcp-gemini-app';

const EMAIL_RE = /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/;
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

export function assertNotSymlink(targetPath) {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat && stat.isSymbolicLink()) {
    throw Object.assign(new Error(`Refusing symlinked credential path: ${targetPath}`), {
      code: 'UNSAFE_AUTH_PATH',
    });
  }
  return stat;
}

export function normalizeAccountEmail(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || !EMAIL_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeTermsReceipt(entry) {
  const rawAt = typeof entry?.termsAcceptedAt === 'string' ? entry.termsAcceptedAt.trim() : '';
  const acceptedAt = rawAt && Number.isFinite(Date.parse(rawAt)) ? rawAt : null;
  const rawVer = entry?.termsVersion;
  const version = Number.isSafeInteger(rawVer) && rawVer > 0 && rawVer <= 0x7fffffff ? rawVer : null;
  return {
    ...(acceptedAt ? { termsAcceptedAt: acceptedAt } : {}),
    ...(version !== null ? { termsVersion: version } : {}),
  };
}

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

export function withAuthFileLock(authPath, fn, { createParentDir = false } = {}) {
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

export function assertWritableManagedAuthFile(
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

export function readManagedFileIdentity(authPath, ownerOpts = {}) {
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

export function assertExpectedManagedFileIdentity(authPath, existingStat, expectedIdentity, ownerOpts = {}) {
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

export function formatManagedAuthPayload(credential, owner = MCP_AUTH_OWNER) {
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

export function writeStoredCredentialUnlocked(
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
export function updatePinnedCredentialInPlace(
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
