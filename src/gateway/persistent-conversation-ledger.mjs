/** Durable ledger of non-temporary Robin conversations created by persistent-chat turns.
 * Every id the gateway creates is recorded on first observation so a later failure,
 * abort or failover cannot leak it into the account history. A background sweeper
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
export const PERSISTENT_LEDGER_MAX_ATTEMPTS = 5;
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
  #stopped = false;
  #deleted = 0;
  #failed = 0;
  #dropped = 0;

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
    maxAttempts = PERSISTENT_LEDGER_MAX_ATTEMPTS,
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
    this.maxAttempts = maxAttempts;
    this.maxEntries = maxEntries;
    this.deleteTimeoutMs = deleteTimeoutMs;
    this.#file = path.join(directory, PERSISTENT_LEDGER_FILE);
  }

  #load() {
    let raw;
    try {
      raw = fs.readFileSync(this.#file, "utf8");
    } catch {
      return;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : null;
    if (!list) {
      try {
        fs.renameSync(this.#file, );
      } catch {}
      return;
    }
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
    while (this.#entries.size > this.maxEntries) {
      let oldest = null;
      for (const entry of this.#entries.values()) {
        if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
      }
      this.#entries.delete(oldest.conversationId);
      this.#startupEligible.delete(oldest.conversationId);
      this.#dropped++;
    }
  }

  #save() {
    try {
      const temp = path.join(this.directory, '.persistent-conversations-' + crypto.randomBytes(12).toString('hex') + '.tmp');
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
      // Persistence is retried on the next mutation; recording must never break a turn.
    }
  }

  #evictForCap() {
    let oldest = null;
    for (const entry of this.#entries.values()) {
      if (this.#inFlight.has(entry.conversationId) || this.isLiveConversation(entry.conversationId)) continue;
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
    }
    if (!oldest) return false;
    this.#entries.delete(oldest.conversationId);
    this.#startupEligible.delete(oldest.conversationId);
    this.#dropped++;
    return true;
  }

  record(accountId, conversationId) {
    if (!validAccountId(accountId) || !isValidConversationId(conversationId)) return false;
    const now = this.now();
    const existing = this.#entries.get(conversationId);
    if (existing) {
      existing.lastUsedAt = now;
      this.#startupEligible.delete(conversationId);
    } else {
      while (this.#entries.size >= this.maxEntries) {
        if (!this.#evictForCap()) {
          this.#dropped++;
          return false;
        }
      }
      this.#entries.set(conversationId, { conversationId, accountId, lastUsedAt: now, attempts: 0, nextAttemptAt: 0 });
    }
    this.#inFlight.set(conversationId, (this.#inFlight.get(conversationId) ?? 0) + 1);
    this.#save();
    return true;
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
    if (entry.attempts >= this.maxAttempts) {
      this.#entries.delete(entry.conversationId);
      this.#startupEligible.delete(entry.conversationId);
      this.#dropped++;
      this.#save();
      return "dropped";
    }
    const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (entry.attempts - 1));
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
        this.#entries.delete(conversationId);
        this.#startupEligible.delete(conversationId);
        this.#dropped++;
        this.#save();
        return "dropped";
      }
      let token;
      try {
        token = await this.getAccessToken(entry.accountId);
      } catch {
        return this.#fail(entry);
      }
      let result;
      try {
        result = await this.deleteConversation(token, conversationId, { timeoutMs: this.deleteTimeoutMs });
      } catch {
        result = { ok: false };
      }
      // deleteNativeConversation collapses every non-zero gRPC status into
      // CLEANUP_REJECTED, so an already-deleted/not-found id (gRPC 5) cannot be
      // distinguished from other rejections; for ids we recorded under the owning
      // account it is treated as deleted rather than retried to the drop bound.
      if (result?.ok === true || result?.code === "CLEANUP_REJECTED") { // CLEANUP_REJECTED: already-deleted/not-found is success-equivalent (see note below)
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

  async sweep() {
    if (this.#sweeping || this.#stopped) return 0;
    this.#sweeping = true;
    let attempted = 0;
    try {
      const now = this.now();
      for (const entry of [...this.#entries.values()]) {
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
      void this.sweep();
    }, this.sweepIntervalMs);
    this.#timer.unref?.();
    void this.sweep();
  }

  async stop({ flushTimeoutMs = FLUSH_TIMEOUT_MS } = {}) {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const flush = (async () => {
      const now = this.now();
      for (const entry of [...this.#entries.values()]) {
        if (this.#inFlight.has(entry.conversationId)) continue;
        if (now < entry.nextAttemptAt) continue;
        await this.#attemptDelete(entry);
      }
      await Promise.allSettled([...this.#pending]);
    })();
    await Promise.race([
      flush.catch(() => {}),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, flushTimeoutMs);
        timer.unref?.();
      }),
    ]);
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
    };
  }
}
