/** Durable ledger of non-temporary Robin conversations created by persistent-chat turns.
 * Observed IDs remain queued through turn failure, abort and failover. A background sweeper
 * deletes entries once idle past retention; startup-loaded entries are eligible
 * immediately because RAM continuation cursors did not survive the restart.
 * Only ids recorded here are ever deleted. No ids or tokens are exposed in snapshots.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fault } from "./oauth-client-defaults.mjs";
import { deleteNativeConversation, isValidConversationId } from "./native-conversation-cleanup.mjs";

export const PERSISTENT_LEDGER_FILE = "persistent-conversations.json";
export const PERSISTENT_LEDGER_MAX_ENTRIES = 4096;
export const PERSISTENT_LEDGER_SWEEP_INTERVAL_MS = 60_000;
export const PERSISTENT_LEDGER_DELETE_TIMEOUT_MS = 5000;
export const PERSISTENT_LEDGER_RETENTION_MARGIN_MS = 5 * 60 * 1000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;
const FLUSH_TIMEOUT_MS = 5000;

function validAccountId(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(value);
}

export class PersistentConversationLedger {
  #file;
  #entries = new Map();
  #inFlight = new Map();
  #deleting = new Set();
  #pending = new Set();
  #startupEligible = new Set();
  #timer = null;
  #sweeping = false;
  #sweepTask = null;
  #stopDeadline = Infinity;
  #flushExpired = false;
  #stopped = false;
  #deleted = 0;
  #failed = 0;
  #dropped = 0;
  #storageFailed = false;
  #reservations = 0;

  constructor({
    directory,
    retentionTtlMs,
    now = Date.now,
    getAccessToken,
    accountExists,
    isLiveConversation = () => false,
    evictConversation = () => {},
    deleteConversation = deleteNativeConversation,
    sweepIntervalMs = PERSISTENT_LEDGER_SWEEP_INTERVAL_MS,
    maxEntries = PERSISTENT_LEDGER_MAX_ENTRIES,
    deleteTimeoutMs = PERSISTENT_LEDGER_DELETE_TIMEOUT_MS,
  } = {}) {
    if (typeof directory !== "string" || !directory) throw fault("INVALID_PERSISTENT_CHAT_LEDGER");
    if (!Number.isSafeInteger(retentionTtlMs) || retentionTtlMs < 1) throw fault("INVALID_PERSISTENT_CHAT_RETENTION");
    if (typeof getAccessToken !== "function" || typeof accountExists !== "function") throw fault("INVALID_PERSISTENT_CHAT_LEDGER");
    if (typeof deleteConversation !== "function") throw fault("INVALID_PERSISTENT_CHAT_LEDGER");
    this.directory = directory;
    this.retentionTtlMs = retentionTtlMs;
    this.now = now;
    this.getAccessToken = getAccessToken;
    this.accountExists = accountExists;
    this.isLiveConversation = isLiveConversation;
    this.evictConversation = evictConversation;
    this.deleteConversation = deleteConversation;
    this.sweepIntervalMs = sweepIntervalMs;
    this.maxEntries = maxEntries;
    this.deleteTimeoutMs = deleteTimeoutMs;
    this.#file = path.join(directory, PERSISTENT_LEDGER_FILE);
  }

  #load() {
    let raw;
    try {
      raw = fs.readFileSync(this.#file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw fault("PERSISTENT_LEDGER_READ_FAILED", 503);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : null;
    if (!list) throw fault("PERSISTENT_LEDGER_CORRUPT", 503);
    const now = this.now();
    for (const item of list) {
      if (!item || !isValidConversationId(item.conversationId) || !validAccountId(item.accountId)) continue;
      if (this.#entries.has(item.conversationId)) continue;
      this.#entries.set(item.conversationId, {
        conversationId: item.conversationId,
        accountId: item.accountId,
        lastUsedAt: Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : now,
        attempts: Number.isSafeInteger(item.attempts) && item.attempts > 0 ? item.attempts : 0,
        nextAttemptAt: 0,
      });
      this.#startupEligible.add(item.conversationId);
    }
    // Loaded cleanup IDs remain recoverable even if the configured capacity shrinks.
  }

  #save() {
    const temp = path.join(this.directory, '.persistent-conversations-' + crypto.randomBytes(12).toString('hex') + '.tmp');
    try {
      const payload = JSON.stringify({
        version: 1,
        entries: [...this.#entries.values()].map((e) => ({
          conversationId: e.conversationId,
          accountId: e.accountId,
          lastUsedAt: e.lastUsedAt,
          attempts: e.attempts,
        })),
      });
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeFileSync(fd, payload);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, this.#file);
      if (process.platform !== "win32") {
        const dirFd = fs.openSync(this.directory, "r");
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      }
    } catch {
      this.#storageFailed = true;
      throw fault("PERSISTENT_LEDGER_WRITE_FAILED", 503);
    } finally {
      try { fs.unlinkSync(temp); } catch {}
    }
  }

  beginTurn(conversationId = null) {
    if (this.#stopped || this.#storageFailed) throw fault("PERSISTENT_LEDGER_UNAVAILABLE", 503);
    if (conversationId && this.#deleting.has(conversationId)) throw fault("CONTINUATION_STALE_HANDLE", 502);
    const reserve = !conversationId || !this.#entries.has(conversationId);
    if (reserve && this.#entries.size + this.#reservations >= this.maxEntries) throw fault("PERSISTENT_LEDGER_FULL", 503);
    this.#save();
    if (reserve) this.#reservations++;
    let released = false;
    return () => {
      if (!released && reserve) this.#reservations--;
      released = true;
    };
  }

  record(accountId, conversationId) {
    if (!validAccountId(accountId) || !isValidConversationId(conversationId)) return false;
    const now = this.now();
    const existing = this.#entries.get(conversationId);
    if (existing) {
      if (existing.accountId !== accountId) throw fault("PERSISTENT_LEDGER_ACCOUNT_MISMATCH", 503);
      existing.lastUsedAt = now;
      this.#startupEligible.delete(conversationId);
    } else {
      this.#entries.set(conversationId, { conversationId, accountId, lastUsedAt: now, attempts: 0, nextAttemptAt: 0 });
    }
    this.#inFlight.set(conversationId, (this.#inFlight.get(conversationId) ?? 0) + 1);
    this.#save();
    return true;
  }

  hasActiveConversation(accountId, conversationId) {
    return this.#entries.get(conversationId)?.accountId === accountId && this.#inFlight.has(conversationId);
  }

  touch(accountId, conversationId) {
    if (!validAccountId(accountId) || !isValidConversationId(conversationId)) return false;
    const existing = this.#entries.get(conversationId);
    if (!existing) return false;
    existing.lastUsedAt = this.now();
    this.#startupEligible.delete(conversationId);
    this.#save();
    return true;
  }

  settleTurn(conversationIds) {
    if (!Array.isArray(conversationIds)) return;
    for (const conversationId of conversationIds) {
      const count = this.#inFlight.get(conversationId) ?? 0;
      if (count <= 1) this.#inFlight.delete(conversationId);
      else this.#inFlight.set(conversationId, count - 1);
    }
    for (const conversationId of conversationIds) {
      const entry = this.#entries.get(conversationId);
      if (!entry || this.#inFlight.has(conversationId)) continue;
      if (this.isLiveConversation(conversationId)) continue;
      this.#track(this.#attemptDelete(entry));
    }
  }

  #track(promise) {
    const tracked = Promise.resolve(promise).catch(() => {});
    this.#pending.add(tracked);
    tracked.finally(() => this.#pending.delete(tracked));
    return tracked;
  }

  #fail(entry) {
    entry.attempts++;
    this.#failed++;
    const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(10, entry.attempts - 1));
    entry.nextAttemptAt = this.now() + backoff;
    this.#save();
    return "failed";
  }

  async #attemptDelete(entry) {
    const conversationId = entry.conversationId;
    if (this.#deleting.has(conversationId) || !this.#entries.has(conversationId)) return "skipped";
    this.#deleting.add(conversationId);
    try {
      if (!this.accountExists(entry.accountId)) {
        return this.#fail(entry);
      }
      let token;
      try {
        token = await this.getAccessToken(entry.accountId);
      } catch {
        return this.#fail(entry);
      }
      if (this.#flushExpired || this.now() >= this.#stopDeadline || this.#inFlight.has(conversationId) || (!this.#stopped && this.isLiveConversation(conversationId))) return "skipped";
      let result;
      try {
        result = await this.deleteConversation(token, conversationId, { timeoutMs: this.deleteTimeoutMs });
      } catch {
        result = { ok: false };
      }
      // Only confirmed deletion and NOT_FOUND (already gone) drop the entry;
      // any other rejection (perm/auth, transient) keeps backoff/retry.
      if (result?.ok === true || result?.code === "CLEANUP_NOT_FOUND") {
        this.#entries.delete(conversationId);
        this.#startupEligible.delete(conversationId);
        this.#deleted++;
        this.#save();
        return "deleted";
      }
      return this.#fail(entry);
    } finally {
      this.#deleting.delete(conversationId);
    }
  }

  sweep() {
    if (this.#sweeping || this.#stopped) return this.#sweepTask ?? Promise.resolve(0);
    this.#sweepTask = this.#runSweep();
    return this.#sweepTask;
  }

  async #runSweep() {
    this.#sweeping = true;
    let attempted = 0;
    try {
      const now = this.now();
      for (const entry of [...this.#entries.values()]) {
        if (this.#stopped) break;
        if (this.#inFlight.has(entry.conversationId) || this.#deleting.has(entry.conversationId)) continue;
        if (now < entry.nextAttemptAt) continue;
        const eligible = this.#startupEligible.has(entry.conversationId) || now - entry.lastUsedAt >= this.retentionTtlMs;
        if (!eligible) continue;
        try {
          this.evictConversation(entry.conversationId);
        } catch {}
        attempted++;
        await this.#attemptDelete(entry);
      }
      return attempted;
    } finally {
      this.#sweeping = false;
    }
  }

  start() {
    if (this.#timer) return;
    this.#load();
    this.#timer = setInterval(() => {
      void this.sweep().catch(() => { this.#failed++; });
    }, this.sweepIntervalMs);
    this.#timer.unref?.();
    void this.sweep().catch(() => { this.#failed++; });
  }

  async stop({ flushTimeoutMs = FLUSH_TIMEOUT_MS } = {}) {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const deadline = this.now() + flushTimeoutMs;
    this.#stopDeadline = deadline;
    const flush = (async () => {
      await Promise.allSettled([this.#sweepTask, ...this.#pending]);
      const now = this.now();
      for (const entry of [...this.#entries.values()]) {
        if (this.#flushExpired || this.now() >= deadline) break;
        if (this.#inFlight.has(entry.conversationId)) continue;
        if (now < entry.nextAttemptAt) continue;
        await this.#attemptDelete(entry);
      }
      await Promise.allSettled([...this.#pending]);
    })();
    let timer;
    try {
      await Promise.race([
        flush.catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(() => { this.#flushExpired = true; resolve(); }, flushTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    this.#save();
  }

  snapshot() {
    return {
      enabled: true,
      size: this.#entries.size,
      deleted: this.#deleted,
      failed: this.#failed,
      dropped: this.#dropped,
      inFlight: this.#inFlight.size,
      storageFailed: this.#storageFailed,
    };
  }
}
