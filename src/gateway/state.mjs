import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

// Default desktop OAuth 2.0 loopback client configuration for out-of-the-box sign-in.
// Fill in clientId, clientSecret, and scopes below before publishing.
import { DEFAULT_OAUTH_PROFILE, fault } from './oauth-client-defaults.mjs';
import { normalizeAccountPriority, normalizeRoutingAccountIds } from './routing-policy.mjs';
export { DEFAULT_OAUTH_PROFILE, fault };
function normalizeOAuthProfile(input) {
  const p = (Array.isArray(input) ? input : [input]).find(
    (v) => v?.context === 2 && v.enableFst === true,
  );
  if (
    !p ||
    typeof p.clientId !== "string" ||
    !/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(p.clientId) ||
    typeof p.clientSecret !== "string" ||
    !p.clientSecret ||
    !Array.isArray(p.scopes) ||
    !p.scopes.length ||
    p.scopes.some(
      (v) =>
        typeof v !== "string" ||
        !/^(https:\/\/www\.googleapis\.com\/auth\/\S+|openid|email|profile)$/.test(
          v,
        ),
    )
  )
    throw fault("INVALID_OAUTH_PROFILE");
  return {
    context: 2,
    enableFst: true,
    clientId: p.clientId,
    clientSecret: p.clientSecret,
    scopes: [...p.scopes],
  };
}
function resolveDefaultOAuthProfile(candidate = DEFAULT_OAUTH_PROFILE) {
  if (candidate === null || candidate === undefined) return null;
  if (
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    candidate.context === 2 &&
    candidate.enableFst === true &&
    candidate.clientId === "" &&
    candidate.clientSecret === "" &&
    Array.isArray(candidate.scopes) &&
    candidate.scopes.length === 0
  )
    return null;
  return normalizeOAuthProfile(candidate);
}
// Retired compaction fields may remain in an existing state file, but are never
// exposed or applied. Do not rewrite operator state merely to upgrade runtime.
import {
  defaults,
  RUNTIME_SETTING_DEFAULTS,
  currentStoredSettings,
  parseNativeYoutubeEnv,
  parsePrefixCacheEnv,
  parseAutoDeleteConversationsEnv,
  parseQuotaFailoverEnv,
  parseEmptyResponseFailoverEnv,
  parseAutomaticRecoveryEnv,
  parseQueueWaitMsEnv,
  parseQueueMaxPendingEnv,
  parseDowngradeBackoffRetriesEnv,
  validateSettings,
} from "./settings-schema.mjs";
export {
  defaults,
  parseNativeYoutubeEnv,
  parsePrefixCacheEnv,
  parseAutoDeleteConversationsEnv,
  parseQuotaFailoverEnv,
  parseEmptyResponseFailoverEnv,
  parseAutomaticRecoveryEnv,
  parseQueueWaitMsEnv,
  parseQueueMaxPendingEnv,
  parseDowngradeBackoffRetriesEnv,
  validateSettings,
};
function passwordRecord(password) {
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 256
  )
    throw fault("ADMIN_PASSWORD_MIN_12_CHARS");
  const salt = crypto.randomBytes(24).toString("hex");
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString("hex") };
}
const digest = (s) => crypto.createHash("sha256").update(s).digest("hex");
const SCOPED_KEY_HASH_PREFIX = "scoped:";
const stripScopedKeyHash = (h) =>
  typeof h === "string" && h.startsWith(SCOPED_KEY_HASH_PREFIX)
    ? h.slice(SCOPED_KEY_HASH_PREFIX.length)
    : h;
const storedKeyHash = (rawHash, allowedAccountIds) => {
  const base = stripScopedKeyHash(rawHash);
  return allowedAccountIds !== null ? SCOPED_KEY_HASH_PREFIX + base : base;
};
const normalizeKeyLabel = (label) => {
  if (typeof label !== "string" || !label.trim() || label.length > 80)
    throw fault("INVALID_KEY_LABEL");
  return label.trim();
};
const canonicalAccountIds = (ids) => (ids === null ? null : [...ids].sort());
const equal = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.length === b.length &&
  crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const IS_WIN32 = process.platform === "win32";
export const UV_FS_O_EXLOCK = fs.constants.UV_FS_O_EXLOCK ?? 0x10000000;
const WIN32_PAUSE_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function pauseSync(ms) {
  if (WIN32_PAUSE_BUF && ms > 0) Atomics.wait(WIN32_PAUSE_BUF, 0, 0, ms);
}
export function restrictWin32DirectoryAcl(directory, { spawn = spawnSync, env = process.env } = {}) {
  try {
    const sysRoot = env?.SystemRoot || env?.WINDIR || "C:\\Windows";
    const whoamiExe = path.win32.join(sysRoot, "System32", "whoami.exe");
    const icaclsExe = path.win32.join(sysRoot, "System32", "icacls.exe");
    const whoami = spawn(whoamiExe, ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (whoami.error || whoami.status !== 0) return { applied: false };
    const line = (whoami.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
    const match = line.match(/,(?:"?)(S-1-[0-9]+(?:-[0-9]+)+)(?:"?)\s*$/);
    if (!match) return { applied: false };
    const sid = match[1];
    const icacls = spawn(
      icaclsExe,
      [
        directory,
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F",
        "*S-1-5-32-544:(OI)(CI)F",
        `*${sid}:(OI)(CI)F`,
      ],
      { encoding: "utf8", timeout: 5000, windowsHide: true },
    );
    return { applied: !icacls.error && icacls.status === 0, sid };
  } catch {
    return { applied: false };
  }
}
export function tryAcquireWin32KernelLock(directory, { fsImpl = fs } = {}) {
  const lockFile = path.join(directory, ".state.lock");
  try {
    const existing = fsImpl.lstatSync(lockFile);
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
      throw fault("UNSAFE_STATE_PERMISSIONS", 503);
    }
  } catch (error) {
    if (error?.code === "UNSAFE_STATE_PERMISSIONS") throw error;
    if (error?.code !== "ENOENT") {
      if (error?.code === "EBUSY") return { status: "contended" };
      if (error?.code === "EACCES" || error?.code === "EPERM") return { status: "denied" };
      return { status: "failed" };
    }
  }
  const exlockFlag = fsImpl.constants?.UV_FS_O_EXLOCK ?? UV_FS_O_EXLOCK;
  const openFlags =
    (fsImpl.constants?.O_RDWR ?? fs.constants.O_RDWR) |
    (fsImpl.constants?.O_CREAT ?? fs.constants.O_CREAT) |
    exlockFlag;
  let fd;
  try {
    fd = fsImpl.openSync(lockFile, openFlags, 0o600);
  } catch (error) {
    if (error?.code === "EBUSY") return { status: "contended" };
    if (error?.code === "EACCES" || error?.code === "EPERM") return { status: "denied" };
    return { status: "failed" };
  }
  try {
    const st = fsImpl.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      throw fault("UNSAFE_STATE_PERMISSIONS", 503);
    }
    // Fail-closed self-probe: verify OS kernel exclusivity (CreateFileW dwShareMode = 0)
    // is genuinely enforced by confirming a second open fails specifically with EBUSY
    // (ERROR_SHARING_VIOLATION). Never certify on EACCES/EPERM/EAGAIN.
    let probeFd;
    let probeBlocked = false;
    try {
      probeFd = fsImpl.openSync(lockFile, fsImpl.constants?.O_RDONLY ?? fs.constants.O_RDONLY);
    } catch (error) {
      if (error?.code === "EBUSY") {
        probeBlocked = true;
      }
    } finally {
      if (probeFd !== undefined) {
        try { fsImpl.closeSync(probeFd); } catch {}
      }
    }
    if (!probeBlocked) {
      try { fsImpl.closeSync(fd); } catch {}
      return { status: "unsupported" };
    }
    return { status: "acquired", fd };
  } catch (error) {
    try { fsImpl.closeSync(fd); } catch {}
    throw error;
  }
}
export function renameWithWin32Retry(temp, target, { fsImpl = fs, sleep = pauseSync, attempts = 4, delayMs = 15 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      fsImpl.renameSync(temp, target);
      return;
    } catch (error) {
      const transient = ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
      if (!transient || i + 1 >= attempts) throw error;
      sleep(delayMs);
    }
  }
}
function checkFile(file, directory = false) {
  const st = fs.lstatSync(file);
  if (
    st.isSymbolicLink() ||
    (directory ? !st.isDirectory() : !st.isFile()) ||
    (!directory && st.nlink !== 1) ||
    (typeof process.getuid === "function" && st.uid !== process.getuid()) ||
    (!IS_WIN32 && (st.mode & 0o077))
  )
    throw fault("UNSAFE_STATE_PERMISSIONS", 503);
}
function maskKey(secret) {
  if (typeof secret !== "string" || !secret) return null;
  return secret.length >= 12
    ? `${secret.slice(0, 6)}••••••${secret.slice(-4)}`
    : "••••••••";
}
function tryAcquireDirFlock(dirFd, customHelper = null) {
  let result;
  if (customHelper !== null) {
    if (!customHelper || typeof customHelper.command !== "string") {
      return "unsupported";
    }
    result = spawnSync(customHelper.command, customHelper.args ?? [], {
      stdio: ["ignore", "ignore", "ignore", dirFd],
      timeout: 5000,
    });
  } else if (process.platform === "linux") {
    result = spawnSync("/usr/bin/flock", ["-n", "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", dirFd],
      timeout: 5000,
    });
    if (result.error?.code === "ENOENT") {
      result = spawnSync("/bin/flock", ["-n", "-E", "75", "3"], {
        stdio: ["ignore", "ignore", "ignore", dirFd],
        timeout: 5000,
      });
    }
  } else if (process.platform === "darwin") {
    result = spawnSync(
      "/usr/bin/perl",
      [
        "-e",
        "use Fcntl qw(:flock); use Errno qw(EWOULDBLOCK EAGAIN); open my $fh, q(<&=), 3 or exit 2; flock($fh, LOCK_EX | LOCK_NB) and exit 0; exit(($! == EWOULDBLOCK || $! == EAGAIN) ? 75 : 3);",
      ],
      { stdio: ["ignore", "ignore", "ignore", dirFd], timeout: 5000 },
    );
  } else {
    return "unsupported";
  }
  if (result.error?.code === "ENOENT") return "unsupported";
  if (!result.error && !result.signal && result.status === 0) return "acquired";
  if (!result.error && !result.signal && result.status === 75) return "contended";
  return "failed";
}
function isLiveLegacyPidOwner(pid, stat, file) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH" || error?.code === "EPERM") return false;
    return true;
  }
  if (process.platform === "linux") {
    try {
      const pstat = fs.statSync(`/proc/${pid}`);
      if (
        typeof process.getuid === "function" &&
        pstat.uid !== process.getuid()
      ) {
        return false;
      }
      const statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = statText.lastIndexOf(")");
      const stateChar =
        rparen >= 0 ? statText.slice(rparen + 2, rparen + 3) : "";
      if (stateChar === "Z" || stateChar === "X") return false;
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return false;
      return true;
    }
    try {
      const fds = fs.readdirSync(`/proc/${pid}/fd`);
      for (const entry of fds) {
        try {
          const fdStat = fs.statSync(`/proc/${pid}/fd/${entry}`);
          if (fdStat.dev === stat.dev && fdStat.ino === stat.ino) return true;
        } catch {}
      }
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return false;
      return true;
    }
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!cmdline) return false;
      return cmdline
        .split("\0")
        .filter(Boolean)
        .some((arg) => /(?:^|\/)(?:gemini-gateway|gemini-app2api)$|gateway-server\.mjs/.test(arg));
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return false;
      return true;
    }
  }
  if (process.platform === "darwin") {
    const lsof = spawnSync(
      "/usr/sbin/lsof",
      ["-n", "-P", "-w", "-a", "-p", String(pid), "--", file],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
    );
    if (!lsof.error && lsof.status === 0 && lsof.stdout.trim().length > 0) {
      return true;
    }
    const ps = spawnSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "uid=,stat=,command="],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
    );
    if (ps.error || ps.signal) return true;
    const trimmed = (ps.stdout ?? "").trim();
    if (!trimmed) return false;
    const match = trimmed.match(/^(\d+)\s+(\S+)\s*(.*)$/);
    if (!match) return true;
    const [, uidStr, stateStr, command] = match;
    if (
      typeof process.getuid === "function" &&
      Number(uidStr) !== process.getuid()
    ) {
      return false;
    }
    if (
      /[ZX]/.test(stateStr) ||
      !command ||
      /^(?:\([^)]+\)|<defunct>|<exiting>)$/.test(command.trim())
    ) {
      return false;
    }
    return /(?:^|[\s/])(?:gemini-gateway|gemini-app2api)(?:\s|$)|gateway-server\.mjs/.test(command);
  }
  return true;
}
function verifyAndClearStalePidFile(file) {
  const readFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let staleFd;
  try {
    staleFd = fs.openSync(file, readFlags);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw fault("STATE_IN_USE", 503);
  }
  try {
    const stat = fs.fstatSync(staleFd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
      (stat.mode & 0o077) ||
      stat.size === 0 ||
      stat.size > 64
    ) {
      throw fault("STATE_IN_USE", 503);
    }
    const raw = fs.readFileSync(staleFd, "utf8").trim();
    if (!/^[1-9][0-9]{0,9}$/.test(raw)) {
      throw fault("STATE_IN_USE", 503);
    }
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid)) {
      throw fault("STATE_IN_USE", 503);
    }
    if (pid !== process.pid && isLiveLegacyPidOwner(pid, stat, file)) {
      throw fault("STATE_IN_USE", 503);
    }
  } finally {
    fs.closeSync(staleFd);
  }
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw fault("STATE_IN_USE", 503);
  }
}
export class StateStore {
  constructor({
    directory = process.env.GATEWAY_DATA_DIR ||
      path.join(os.homedir(), ".gemini-app2api"),
    adminPassword = process.env.GATEWAY_ADMIN_PASSWORD,
    defaultProfile = DEFAULT_OAUTH_PROFILE,
    nativeYoutubeDefault = undefined,
    prefixCacheDefault = undefined,
    autoDeleteConversationsDefault = undefined,
    queueWaitMsDefault = undefined,
    queueMaxPendingDefault = undefined,
    downgradeBackoffRetriesDefault = undefined,
    chatStreamThoughtsDefault = undefined,
    streamToolCallsDefault = undefined,
    quotaFailoverDefault = undefined,
    emptyResponseFailoverDefault = undefined,
    automaticRecoveryDefault = undefined,
    createIfMissing = true,
    flockHelper = null,
  } = {}) {
    if (nativeYoutubeDefault !== undefined && typeof nativeYoutubeDefault !== "boolean") {
      throw fault("INVALID_NATIVE_YOUTUBE");
    }
    if (prefixCacheDefault !== undefined && typeof prefixCacheDefault !== "boolean") {
      throw fault("INVALID_PREFIX_CACHE");
    }
    if (autoDeleteConversationsDefault !== undefined && typeof autoDeleteConversationsDefault !== "boolean") {
      throw fault("INVALID_AUTO_DELETE_CONVERSATIONS");
    }
    if (queueWaitMsDefault !== undefined && (!Number.isSafeInteger(queueWaitMsDefault) || (queueWaitMsDefault !== 0 && (queueWaitMsDefault < 100 || queueWaitMsDefault > 90000)))) {
      throw fault("INVALID_QUEUE_WAIT_MS");
    }
    if (queueMaxPendingDefault !== undefined && (!Number.isSafeInteger(queueMaxPendingDefault) || queueMaxPendingDefault < 1 || queueMaxPendingDefault > 32)) {
      throw fault("INVALID_QUEUE_MAX_PENDING");
    }
    if (downgradeBackoffRetriesDefault !== undefined && (!Number.isSafeInteger(downgradeBackoffRetriesDefault) || downgradeBackoffRetriesDefault < 0 || downgradeBackoffRetriesDefault > 2)) {
      throw fault("INVALID_DOWNGRADE_BACKOFF_RETRIES");
    }
    if (chatStreamThoughtsDefault !== undefined && typeof chatStreamThoughtsDefault !== "boolean") {
      throw fault("INVALID_CHAT_STREAM_THOUGHTS");
    }
    if (streamToolCallsDefault !== undefined && typeof streamToolCallsDefault !== "boolean") {
      throw fault("INVALID_STREAM_TOOL_CALLS");
    }
    if (quotaFailoverDefault !== undefined && typeof quotaFailoverDefault !== "boolean") {
      throw fault("INVALID_QUOTA_FAILOVER");
    }
    if (emptyResponseFailoverDefault !== undefined && typeof emptyResponseFailoverDefault !== "boolean") {
      throw fault("INVALID_EMPTY_RESPONSE_FAILOVER");
    }
    if (automaticRecoveryDefault !== undefined && typeof automaticRecoveryDefault !== "boolean") {
      throw fault("INVALID_AUTOMATIC_RECOVERY");
    }
    this.nativeYoutubeDefault = nativeYoutubeDefault;
    this.prefixCacheDefault = prefixCacheDefault;
    this.autoDeleteConversationsDefault = autoDeleteConversationsDefault;
    this.queueWaitMsDefault = queueWaitMsDefault;
    this.queueMaxPendingDefault = queueMaxPendingDefault;
    this.downgradeBackoffRetriesDefault = downgradeBackoffRetriesDefault;
    this.chatStreamThoughtsDefault = chatStreamThoughtsDefault;
    this.streamToolCallsDefault = streamToolCallsDefault;
    this.quotaFailoverDefault = quotaFailoverDefault;
    this.emptyResponseFailoverDefault = emptyResponseFailoverDefault;
    this.automaticRecoveryDefault = automaticRecoveryDefault;
    const fallbackProfile = resolveDefaultOAuthProfile(defaultProfile);
    this._fallbackProfile = fallbackProfile;
    this.directory = path.resolve(directory);
    const configuredPassword = adminPassword === "" ? undefined : adminPassword;
    if (typeof configuredPassword === "string" && !configuredPassword.trim()) throw fault("ADMIN_PASSWORD_MIN_12_CHARS");
    this.runtimeAdmin = configuredPassword === undefined
      ? null
      : passwordRecord(configuredPassword);
    this.runtimeAdminRequired = !!this.runtimeAdmin;
    this.file = path.join(this.directory, "state.json");
    this._checkAncestors();
    if (createIfMissing) {
      this._ensureDirectory();
    } else if (fs.existsSync(this.directory)) {
      checkFile(this.directory, true);
    }
    this.flockHelper = flockHelper;
    this.lockFd = undefined;
    this.pidLockIdentity = null;
    this.locked = false;
    this.closed = false;
    if (fs.existsSync(this.file)) {
      this._loadFromDisk();
    } else {
      this.data = this._initialData();
      if (createIfMissing) this.save();
    }
  }
  _checkAncestors() {
    // Reject symlink ancestors rather than following an untrusted state path.
    let ancestor = this.directory;
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (fs.existsSync(ancestor)) {
      for (let p = ancestor; ; p = path.dirname(p)) {
        if (fs.lstatSync(p).isSymbolicLink())
          throw fault("UNSAFE_STATE_PATH", 503);
        if (path.dirname(p) === p) break;
      }
    }
  }
  _ensureDirectory() {
    this._checkAncestors();
    const existedBefore = fs.existsSync(this.directory);
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!existedBefore && IS_WIN32) restrictWin32DirectoryAcl(this.directory);
    checkFile(this.directory, true);
  }
  _initialData() {
    // Leave env-defaulted settings unset in fresh state so startup env vars
    // act as live defaults until explicitly saved via Admin UI or CLI.
    const {
      nativeYoutubeEnabled: _defaultNativeYoutube,
      prefixCacheEnabled: _defaultPrefixCache,
      autoDeleteConversations: _defaultAutoDeleteConversations,
      queueWaitMs: _defaultQueueWaitMs,
      queueMaxPending: _defaultQueueMaxPending,
      downgradeBackoffRetries: _defaultDowngradeBackoffRetries,
      ...initialSettings
    } = defaults;
    return {
      version: 1,
      admin: this.runtimeAdmin,
      settings: initialSettings,
      accounts: [],
      keys: [],
      profile: this._fallbackProfile ? structuredClone(this._fallbackProfile) : null,
    };
  }
  _loadFromDisk() {
    checkFile(this.file);
    const size = fs.statSync(this.file).size;
    if (size > 4 * 1024 * 1024) throw fault("INVALID_STATE", 503);
    let loaded;
    try {
      loaded = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      throw fault("INVALID_STATE", 503);
    }
    if (
      loaded.version !== 1 ||
      !Array.isArray(loaded.accounts) ||
      !Array.isArray(loaded.keys) ||
      (loaded.admin !== null && (!loaded.admin?.hash || !loaded.admin?.salt))
    )
      throw fault("INVALID_STATE", 503);
    try {
      for (const a of loaded.accounts) {
        const p = normalizeAccountPriority(a?.priority);
        if (p !== 0) a.priority = p; else if (a && Object.hasOwn(a, "priority")) delete a.priority;
      }
      for (const k of loaded.keys) {
        const ids = normalizeRoutingAccountIds(k?.allowedAccountIds);
        if (ids !== null) k.allowedAccountIds = canonicalAccountIds(ids);
        if (typeof k?.hash === "string") k.hash = storedKeyHash(k.hash, ids);
      }
    } catch {
      throw fault("INVALID_STATE", 503);
    }
    validateSettings(currentStoredSettings(loaded.settings));
    if (
      (loaded.profile === null || loaded.profile === undefined) &&
      loaded.accounts.length === 0 &&
      this._fallbackProfile
    ) {
      loaded.profile = structuredClone(this._fallbackProfile);
    }
    this.data = loaded;
  }
  reload() {
    if (fs.existsSync(this.file)) {
      this._loadFromDisk();
    } else {
      this.data = this._initialData();
    }
    return this.data;
  }
  ensureInitialized() {
    if (!fs.existsSync(this.file)) {
      this.save();
    }
  }
  lock() {
    if (this.locked) throw fault("STATE_IN_USE", 503);
    if (!fs.existsSync(this.directory)) this._ensureDirectory();
    if (IS_WIN32) {
      checkFile(this.directory, true);
      const acquired = tryAcquireWin32KernelLock(this.directory);
      if (acquired.status === "contended") throw fault("STATE_IN_USE", 503);
      if (acquired.status === "denied") throw fault("UNSAFE_STATE_PERMISSIONS", 503);
      if (acquired.status !== "acquired") throw fault("STATE_LOCK_UNAVAILABLE", 503);
      let lockFd = acquired.fd;
      try {
        const pidFile = path.join(this.directory, "runtime.lock");
        // Validate any stale diagnostic PID marker under the held kernel lock before
        // reclaiming it; never O_TRUNC an unknown, malformed, symlinked, or hardlinked file.
        try {
          const existingPid = fs.lstatSync(pidFile);
          if (
            existingPid.isSymbolicLink() ||
            !existingPid.isFile() ||
            existingPid.nlink !== 1 ||
            existingPid.size === 0 ||
            existingPid.size > 64
          ) {
            throw fault("STATE_IN_USE", 503);
          }
          const raw = fs.readFileSync(pidFile, "utf8").trim();
          if (!/^[1-9][0-9]{0,9}$/.test(raw)) throw fault("STATE_IN_USE", 503);
          fs.unlinkSync(pidFile);
        } catch (error) {
          if (error?.code === "STATE_IN_USE") throw error;
          if (error?.code !== "ENOENT") throw fault("STATE_IN_USE", 503);
        }
        let pidFd;
        let identity;
        let createdPidFile = false;
        try {
          pidFd = fs.openSync(
            pidFile,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600,
          );
          createdPidFile = true;
          fs.writeFileSync(pidFd, String(process.pid));
          fs.fsyncSync(pidFd);
          const pidStat = fs.fstatSync(pidFd);
          identity = { dev: pidStat.dev, ino: pidStat.ino };
        } catch {
          if (createdPidFile) {
            try { fs.unlinkSync(pidFile); } catch {}
          }
          throw fault("STATE_IN_USE", 503);
        } finally {
          if (pidFd !== undefined) {
            try { fs.closeSync(pidFd); } catch {}
          }
        }
        this.lockFd = lockFd;
        lockFd = undefined;
        this.pidLockIdentity = identity;
        this.locked = true;
        this.closed = false;
      } finally {
        if (lockFd !== undefined) {
          try { fs.closeSync(lockFd); } catch {}
        }
      }
      return;
    }
    let dirFd;
    try {
      dirFd = fs.openSync(
        this.directory,
        fs.constants.O_RDONLY |
          (fs.constants.O_DIRECTORY ?? 0) |
          (fs.constants.O_NOFOLLOW ?? 0),
      );
    } catch (error) {
      if (
        error?.code === "ELOOP" ||
        error?.code === "ENOTDIR" ||
        error?.code === "EFTYPE"
      ) {
        throw fault("UNSAFE_STATE_PERMISSIONS", 503);
      }
      throw fault("STATE_IN_USE", 503);
    }
    try {
      const dirStat = fs.fstatSync(dirFd);
      if (
        !dirStat.isDirectory() ||
        (typeof process.getuid === "function" &&
          dirStat.uid !== process.getuid()) ||
        (dirStat.mode & 0o077)
      ) {
        throw fault("UNSAFE_STATE_PERMISSIONS", 503);
      }
      const flockStatus = tryAcquireDirFlock(dirFd, this.flockHelper);
      if (flockStatus === "contended") {
        throw fault("STATE_IN_USE", 503);
      }
      if (flockStatus !== "acquired") {
        throw fault("STATE_LOCK_UNAVAILABLE", 503);
      }
      const file = path.join(this.directory, "runtime.lock");
      verifyAndClearStalePidFile(file);
      const createFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0);
      let pidFd;
      let identity;
      let createdPidFile = false;
      try {
        pidFd = fs.openSync(file, createFlags, 0o600);
        createdPidFile = true;
        fs.fchmodSync(pidFd, 0o600);
        fs.writeFileSync(pidFd, String(process.pid));
        fs.fsyncSync(pidFd);
        const pidStat = fs.fstatSync(pidFd);
        identity = { dev: pidStat.dev, ino: pidStat.ino };
      } catch {
        if (createdPidFile) {
          try { fs.unlinkSync(file); } catch {}
        }
        throw fault("STATE_IN_USE", 503);
      } finally {
        if (pidFd !== undefined) {
          try { fs.closeSync(pidFd); } catch {}
        }
      }
      try {
        fs.fsyncSync(dirFd);
      } catch {}
      this.lockFd = dirFd;
      dirFd = undefined;
      this.pidLockIdentity = identity;
      this.locked = true;
      this.closed = false;
    } finally {
      if (dirFd !== undefined) {
        try { fs.closeSync(dirFd); } catch {}
      }
    }
  }
  unlock() {
    this.closed = true;
    if (!this.locked) return;
    const dirFd = this.lockFd;
    const expected = this.pidLockIdentity;
    const file = path.join(this.directory, "runtime.lock");
    this.lockFd = undefined;
    this.pidLockIdentity = null;
    this.locked = false;
    try {
      let cur;
      try {
        cur = fs.lstatSync(file);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (
        cur &&
        !cur.isSymbolicLink() &&
        cur.isFile() &&
        expected &&
        (cur.dev === expected.dev || (IS_WIN32 && (cur.dev === 0 || expected.dev === 0))) &&
        cur.ino === expected.ino
      ) {
        try {
          fs.unlinkSync(file);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
    } finally {
      if (dirFd !== undefined) {
        fs.closeSync(dirFd);
      }
    }
  }
  save() {
    if (this.closed) throw fault("STATE_CLOSED", 503);
    checkFile(this.directory, true);
    if (fs.existsSync(this.file)) checkFile(this.file);
    const temp = path.join(
      this.directory,
      `.state-${crypto.randomBytes(12).toString("hex")}.tmp`,
    );
    let fd;
    let committed = false;
    try {
      fd = fs.openSync(temp, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify(this.data));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      if (IS_WIN32) {
        renameWithWin32Retry(temp, this.file);
        committed = true;
      } else {
        fs.renameSync(temp, this.file);
        committed = true;
        const dir = fs.openSync(this.directory, "r");
        try {
          fs.fsyncSync(dir);
        } finally {
          fs.closeSync(dir);
        }
      }
    } catch (err) {
      if (committed && err && typeof err === "object") {
        err.stateCommitted = true;
      }
      throw err;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
      try {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
      } catch {}
    }
  }
  verifyRuntimePassword(value) {
    if (!this.runtimeAdmin) return Promise.resolve(false);
    return this.verifyPasswordRecord(this.runtimeAdmin, value);
  }
  verifyPassword(value) {
    return this.verifyPasswordRecord(this.data.admin, value);
  }
  /**
   * Password checks run on the libuv pool via `crypto.scrypt`: a synchronous
   * derivation would stall the whole event loop (every streaming response) for
   * the length of one hash on each unauthenticated admin login attempt.
   */
  async verifyPasswordRecord(record, value) {
    if (!record || typeof value !== "string" || value.length > 256) return false;
    const derived = await new Promise((resolve, reject) => {
      crypto.scrypt(value, record.salt, 64, (error, key) =>
        error ? reject(error) : resolve(key),
      );
    });
    return equal(derived.toString("hex"), record.hash);
  }
  setPassword(value) {
    this.data.admin = passwordRecord(value);
    this.save();
  }
  settings() {
    const mergedDefaults = {
      ...defaults,
      ...RUNTIME_SETTING_DEFAULTS,
      ...(this.nativeYoutubeDefault !== undefined ? { nativeYoutubeEnabled: this.nativeYoutubeDefault } : {}),
      ...(this.prefixCacheDefault !== undefined ? { prefixCacheEnabled: this.prefixCacheDefault } : {}),
      ...(this.autoDeleteConversationsDefault !== undefined ? { autoDeleteConversations: this.autoDeleteConversationsDefault } : {}),
      ...(this.queueWaitMsDefault !== undefined ? { queueWaitMs: this.queueWaitMsDefault } : {}),
      ...(this.queueMaxPendingDefault !== undefined ? { queueMaxPending: this.queueMaxPendingDefault } : {}),
      ...(this.downgradeBackoffRetriesDefault !== undefined ? { downgradeBackoffRetries: this.downgradeBackoffRetriesDefault } : {}),
      ...(this.chatStreamThoughtsDefault !== undefined ? { chatStreamThoughts: this.chatStreamThoughtsDefault } : {}),
      ...(this.streamToolCallsDefault !== undefined ? { streamToolCalls: this.streamToolCallsDefault } : {}),
      ...(this.quotaFailoverDefault !== undefined ? { quotaFailoverEnabled: this.quotaFailoverDefault } : {}),
      ...(this.emptyResponseFailoverDefault !== undefined ? { emptyResponseFailoverEnabled: this.emptyResponseFailoverDefault } : {}),
      ...(this.automaticRecoveryDefault !== undefined ? { automaticRecoveryEnabled: this.automaticRecoveryDefault } : {}),
    };
    return { ...mergedDefaults, ...currentStoredSettings(this.data.settings) };
  }
  nativeYoutubeSource() {
    if (Object.hasOwn(this.data.settings || {}, "nativeYoutubeEnabled")) return "state";
    if (this.nativeYoutubeDefault !== undefined) return "env";
    return "default";
  }
  clearNativeYoutubeOverride() {
    if (this.data.settings && Object.hasOwn(this.data.settings, "nativeYoutubeEnabled")) {
      const prev = { ...this.data.settings };
      delete this.data.settings.nativeYoutubeEnabled;
      try {
        this.save();
      } catch (err) {
        if (!err?.stateCommitted) this.data.settings = prev;
        throw err;
      }
    }
    return this.settings();
  }
  updateSettings(value) {
    validateSettings(value, { partial: true });
    const normalized = { ...value };
    if (Object.hasOwn(normalized, "outboundUserAgent")) {
      normalized.outboundUserAgent = normalized.outboundUserAgent.trim();
    }
    if (Object.hasOwn(normalized, "defaultReasoningEffort")) {
      normalized.defaultReasoningEffort = normalized.defaultReasoningEffort.trim().toLowerCase();
    }
    const prev = { ...this.data.settings };
    this.data.settings = { ...this.data.settings, ...normalized };
    try {
      this.save();
    } catch (err) {
      if (!err?.stateCommitted) this.data.settings = prev;
      throw err;
    }
    return this.settings();
  }
  _storedAccountIds(value) {
    const ids = normalizeRoutingAccountIds(value);
    if (ids?.some((id) => !this.data.accounts.some((a) => a.id === id)))
      throw fault("UNKNOWN_ACCOUNT_IDS");
    return canonicalAccountIds(ids);
  }
  createKey(label, { allowedAccountIds = null } = {}) {
    const cleanLabel = normalizeKeyLabel(label);
    const accountIds = this._storedAccountIds(allowedAccountIds);
    if (this.data.keys.length >= 256) throw fault("KEY_LIMIT", 409);
    const key = "gsk_" + crypto.randomBytes(32).toString("base64url");
    const record = {
      id: "key_" + crypto.randomBytes(10).toString("hex"),
      label: cleanLabel,
      allowedAccountIds: accountIds,
      key,
      hash: storedKeyHash(digest(key), accountIds),
      createdAt: Date.now(),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.data.keys.push(record);
    this.save();
    return {
      id: record.id,
      label: record.label,
      key,
      preview: maskKey(key),
      copyable: true,
      allowedAccountIds: accountIds,
    };
  }
  updateKey(id, { label, allowedAccountIds } = {}) {
    if (label === undefined && allowedAccountIds === undefined)
      throw fault("INVALID_KEY_UPDATE");
    const index = this.data.keys.findIndex((k) => k.id === id && !k.revokedAt);
    if (index < 0) throw fault("KEY_NOT_FOUND", 404);
    const prev = this.data.keys[index];
    const nextIds = allowedAccountIds !== undefined
      ? this._storedAccountIds(allowedAccountIds)
      : (prev.allowedAccountIds ?? null);
    this.data.keys[index] = {
      ...prev,
      ...(label !== undefined ? { label: normalizeKeyLabel(label) } : {}),
      allowedAccountIds: nextIds,
      hash: storedKeyHash(prev.hash, nextIds),
    };
    try {
      this.save();
    } catch (err) {
      if (!err?.stateCommitted) this.data.keys[index] = prev;
      throw err;
    }
    return this.listKeys().find((k) => k.id === id);
  }
  // null = every account; [] = none. Revoked or unknown key_* owners fail closed.
  allowedAccountIdsForOwner(owner) {
    const record = this.data.keys.find((k) => k.id === owner);
    if (record) return record.revokedAt ? [] : (record.allowedAccountIds ?? null);
    return typeof owner === "string" && owner.startsWith("key_") ? [] : null;
  }
  listKeys() {
    return this.data.keys
      .filter((entry) => !entry.revokedAt)
      .map(({ hash: _hash, key: secret, ...rest }) => ({
        ...rest,
        allowedAccountIds: rest.allowedAccountIds ?? null,
        copyable: typeof secret === "string" && secret.length > 0,
        preview: maskKey(secret),
      }));
  }
  revealKey(id) {
    const r = this.data.keys.find((k) => k.id === id && !k.revokedAt);
    if (!r) throw fault("KEY_NOT_FOUND", 404);
    if (typeof r.key !== "string" || !r.key)
      throw fault("KEY_SECRET_UNAVAILABLE", 409);
    return { id: r.id, label: r.label, key: r.key };
  }
  authenticate(key) {
    if (typeof key !== "string" || key.length > 256) return null;
    const hash = digest(key),
      record = this.data.keys.find((v) => !v.revokedAt && equal(hash, stripScopedKeyHash(v.hash)));
    if (!record) return null;
    record.lastUsedAt = Date.now();
    return { id: record.id };
  }
  revokeKey(id) {
    const r = this.data.keys.find((k) => k.id === id);
    if (!r) throw fault("KEY_NOT_FOUND", 404);
    r.revokedAt ??= Date.now();
    delete r.key;
    this.save();
  }
  importProfile(input) {
    const next = normalizeOAuthProfile(input);
    if (this.data.accounts.length)
      throw fault("PROFILE_CHANGE_REQUIRES_EMPTY_ACCOUNTS", 409);
    this.data.profile = next;
    this.save();
  }
}
