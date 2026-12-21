/** Low-level atomic file IO, locking, and cryptographic hashing primitives
 * for Antigravity Gateway routing configuration (~/.gemini/config/config.json).
 *
 * Security invariants:
 * - Zero `child_process` usage.
 * - Symlink and directory traversal guards (O_NOFOLLOW, strict lstat).
 * - Atomic write via temporary file + atomic rename.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
export const MAX_STATE_BYTES = MAX_CONFIG_BYTES + 128 * 1024;
export const LOCK_TIMEOUT_MS = 3_000;
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 35;
const LOCK_STALE_MS = 15_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export function createRoutingError(message, code) {
  return Object.assign(new Error(message), { code });
}

export function assertSerializedByteLimit(serialized, maxBytes, code, label) {
  if (typeof maxBytes === 'number' && maxBytes > 0) {
    const bytes = Buffer.byteLength(String(serialized ?? ''), 'utf8');
    if (bytes > maxBytes) {
      throw createRoutingError(
        `${label || 'Serialized payload'} exceeds maximum allowed size (${maxBytes} bytes).`,
        code,
      );
    }
  }
}

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function fingerprintManagedFields(configObj) {
  const managed = {
    hasGateway: Object.prototype.hasOwnProperty.call(configObj, 'gateway'),
    gateway: Object.prototype.hasOwnProperty.call(configObj, 'gateway') ? configObj.gateway : undefined,
    hasModels: Object.prototype.hasOwnProperty.call(configObj, 'models'),
    models: Object.prototype.hasOwnProperty.call(configObj, 'models') ? configObj.models : undefined,
  };
  return sha256Hex(stableStringify(managed));
}

export function canonicalizePathForCompare(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const resolved = path.resolve(filePath.trim());
  try {
    return fs.realpathSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      try {
        return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
      } catch {}
    }
    return resolved;
  }
}

export function assertNotSymlinkPath(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw createRoutingError(
        `Refusing to read or modify non-regular file or symlink at ${filePath}.`,
        'ANTIGRAVITY_CONFIG_UNSAFE_PATH',
      );
    }
    return st;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'ANTIGRAVITY_CONFIG_UNSAFE_PATH') throw err;
    throw err;
  }
}

export function readJsonFileChecked(filePath, { maxBytes, corruptCode, tooLargeCode, allowMissing = true } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (!allowMissing) {
        throw createRoutingError(`File not found: ${filePath}`, corruptCode || 'ANTIGRAVITY_CONFIG_MISSING');
      }
      return { exists: false, data: {}, fingerprint: null, size: 0, mtimeMs: 0 };
    }
    if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
      throw createRoutingError(
        `Refusing to read non-regular file or symlink at ${filePath}.`,
        'ANTIGRAVITY_CONFIG_UNSAFE_PATH',
      );
    }
    throw err;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw createRoutingError(
        `Refusing to read non-regular file or symlink at ${filePath}.`,
        'ANTIGRAVITY_CONFIG_UNSAFE_PATH',
      );
    }
    if (typeof maxBytes === 'number' && maxBytes > 0 && st.size > maxBytes) {
      throw createRoutingError(
        `Configuration file ${filePath} exceeds maximum allowed size (${maxBytes} bytes).`,
        tooLargeCode || 'ANTIGRAVITY_CONFIG_TOO_LARGE',
      );
    }

    const chunks = [];
    let totalBytes = 0;
    const chunkSize = 64 * 1024;
    while (true) {
      const buf = Buffer.alloc(chunkSize);
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (typeof maxBytes === 'number' && maxBytes > 0 && totalBytes > maxBytes) {
        throw createRoutingError(
          `Configuration file ${filePath} exceeds maximum allowed size (${maxBytes} bytes).`,
          tooLargeCode || 'ANTIGRAVITY_CONFIG_TOO_LARGE',
        );
      }
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    const raw = Buffer.concat(chunks, totalBytes).toString('utf8');

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw createRoutingError(
        `Configuration file ${filePath} contains invalid JSON; refusing to overwrite.`,
        corruptCode || 'ANTIGRAVITY_CONFIG_CORRUPT',
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw createRoutingError(
        `Configuration file ${filePath} must be a JSON object; refusing to overwrite.`,
        corruptCode || 'ANTIGRAVITY_CONFIG_CORRUPT',
      );
    }
    return {
      exists: true,
      data: parsed,
      fingerprint: sha256Hex(raw),
      size: totalBytes,
      mtimeMs: st.mtimeMs,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

export function writeJsonAtomic(filePath, payload, { mode = 0o600, maxBytes, tooLargeCode, label } = {}) {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (typeof maxBytes === 'number' && maxBytes > 0) {
    assertSerializedByteLimit(serialized, maxBytes, tooLargeCode || 'ANTIGRAVITY_CONFIG_TOO_LARGE', label);
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw createRoutingError(`Refusing to write inside symlink or non-directory ${dir}.`, 'ANTIGRAVITY_CONFIG_UNSAFE_PATH');
  }
  assertNotSymlinkPath(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(tmpPath, openFlags, mode);
    try {
      try { fs.fchmodSync(fd, mode); } catch {}
      fs.writeFileSync(fd, serialized, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
  return serialized;
}

export function withFileLock(lockPath, fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const lockToken = crypto.randomBytes(12).toString('hex');
  let acquired = false;
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, openFlags, 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token: lockToken }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw createRoutingError(
            `Lock path ${lockPath} is a symlink or non-regular file.`,
            'ANTIGRAVITY_LOCK_UNSAFE',
          );
        }
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {}
        }
      } catch (stErr) {
        if (stErr?.code === 'ANTIGRAVITY_LOCK_UNSAFE') {
          throw stErr;
        }
      }
      if (Date.now() >= deadline) {
        throw createRoutingError('Timed out acquiring Antigravity routing config lock.', 'ANTIGRAVITY_LOCK_TIMEOUT');
      }
      sleepSync(LOCK_RETRY_MIN_MS + Math.floor(Math.random() * (LOCK_RETRY_MAX_MS - LOCK_RETRY_MIN_MS + 1)));
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
        const fd = fs.openSync(lockPath, readFlags);
        let parsed = null;
        try {
          const content = fs.readFileSync(fd, 'utf8');
          parsed = JSON.parse(content);
        } finally {
          fs.closeSync(fd);
        }
        if (parsed?.token === lockToken) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {}
    }
  }
}
