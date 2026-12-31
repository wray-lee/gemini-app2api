import { fault } from "./state.mjs";

export const DEFAULT_QUEUE_MAX_PENDING = 16;
export const MAX_QUEUE_PENDING_LIMIT = 32;
export const MIN_QUEUE_WAIT_MS = 100;
export const MAX_QUEUE_WAIT_MS = 90000;
export const DEFAULT_MAX_QUEUED_RAW_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_SOCKETS = 96;

/**
 * Unified, model-aware pre-execution admission coordinator.
 *
 * When `queueWaitMs === 0` (default), behaves as a strict fail-fast pass-through.
 * When `queueWaitMs > 0`, coordinates global `maxConcurrent` and per-account
 * capacity in one bounded FIFO wait-set so excess burst traffic waits cleanly
 * without cross-model head-of-line blocking, double-queueing, or zombie waiters.
 */
export class AdmissionQueue {
  #waiters = new Set();
  #queuedBytes = 0;
  #closed = false;
  #totalQueued = 0;
  #totalTimedOut = 0;
  #totalRejectedFull = 0;
  #totalCancelledWhileQueued = 0;

  constructor({
    queueWaitMs = 0,
    maxPending = DEFAULT_QUEUE_MAX_PENDING,
    getQueueWaitMs = null,
    getMaxPending = null,
    maxQueuedBytes = DEFAULT_MAX_QUEUED_RAW_BYTES,
    maxTotalSockets = DEFAULT_MAX_TOTAL_SOCKETS,
    getActive,
    incActive,
    decActive,
    getMaxConcurrent,
    hasEligibleAccount,
    noEligibleFault = null,
    tryReserveAccount,
    now = Date.now,
  }) {
    if (!Number.isSafeInteger(queueWaitMs) || (queueWaitMs !== 0 && (queueWaitMs < MIN_QUEUE_WAIT_MS || queueWaitMs > MAX_QUEUE_WAIT_MS))) {
      throw fault("INVALID_QUEUE_WAIT_MS");
    }
    if (!Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > MAX_QUEUE_PENDING_LIMIT) {
      throw fault("INVALID_QUEUE_MAX_PENDING");
    }
    if (!Number.isSafeInteger(maxQueuedBytes) || maxQueuedBytes < 1) {
      throw new RangeError("maxQueuedBytes must be positive integer");
    }
    if (!Number.isSafeInteger(maxTotalSockets) || maxTotalSockets < 1) {
      throw new RangeError("maxTotalSockets must be positive integer");
    }
    this.#staticQueueWaitMs = queueWaitMs;
    this.#staticMaxPending = maxPending;
    this.getQueueWaitMs = typeof getQueueWaitMs === "function" ? getQueueWaitMs : () => this.#staticQueueWaitMs;
    this.getMaxPending = typeof getMaxPending === "function" ? getMaxPending : () => this.#staticMaxPending;
    this.maxQueuedBytes = maxQueuedBytes;
    this.maxTotalSockets = maxTotalSockets;
    this.getActive = getActive;
    this.incActive = incActive;
    this.decActive = decActive;
    this.getMaxConcurrent = getMaxConcurrent;
    this.hasEligibleAccount = hasEligibleAccount;
    this.noEligibleFault = typeof noEligibleFault === "function" ? noEligibleFault : null;
    this.tryReserveAccount = tryReserveAccount;
    this.now = now;
  }

  #staticQueueWaitMs = 0;
  #staticMaxPending = DEFAULT_QUEUE_MAX_PENDING;

  get queueWaitMs() {
    const v = this.getQueueWaitMs();
    return Number.isSafeInteger(v) && (v === 0 || (v >= MIN_QUEUE_WAIT_MS && v <= MAX_QUEUE_WAIT_MS)) ? v : 0;
  }

  get maxPending() {
    const v = this.getMaxPending();
    return Number.isSafeInteger(v) && v >= 1 && v <= MAX_QUEUE_PENDING_LIMIT ? v : DEFAULT_QUEUE_MAX_PENDING;
  }

  enabled() {
    return this.queueWaitMs > 0;
  }

  reconfigure() {
    if (this.#closed) return;
    if (!this.enabled()) {
      for (const waiter of [...this.#waiters]) {
        if (waiter.settled) continue;
        waiter.settleReject(fault("GATEWAY_BUSY", 429), false, false);
      }
      return;
    }
    this.pump();
  }

  get size() {
    return this.#waiters.size;
  }

  get queuedBytes() {
    return this.#queuedBytes;
  }

  snapshot() {
    return {
      queued: this.#waiters.size,
      queuedBytes: this.#queuedBytes,
      maxPending: this.maxPending,
      queueWaitMs: this.queueWaitMs,
      totalQueued: this.#totalQueued,
      totalTimedOut: this.#totalTimedOut,
      totalRejectedFull: this.#totalRejectedFull,
      totalCancelledWhileQueued: this.#totalCancelledWhileQueued,
    };
  }

  canAcceptMore(rawBytes = 0) {
    if (this.#closed || !this.enabled()) return false;
    const bytes = Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : 0;
    if (this.#waiters.size >= this.maxPending) return false;
    if (this.getActive() + this.#waiters.size >= this.maxTotalSockets) return false;
    if (this.#queuedBytes + bytes > this.maxQueuedBytes) return false;
    return true;
  }

  #createGrant(reservation, queueWaitMs) {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      reservation.release();
      this.decActive();
      this.pump();
    };
    return { reservation, queueWaitMs, release };
  }

  #tryDispatch(model, preferredAccountId, owner) {
    if (this.#closed) return null;
    if (this.getActive() >= this.getMaxConcurrent()) return null;
    const reservation = this.tryReserveAccount(model, preferredAccountId, owner);
    if (!reservation) return null;
    this.incActive();
    return reservation;
  }

  /**
   * Attempt immediate atomic dispatch or wait in the bounded FIFO queue.
   * Only called when queueing is enabled (`this.enabled() === true`).
   */
  acquire({
    owner = undefined,
    model,
    selectionHint = null,
    rawBytes = 0,
    req = null,
    res = null,
    signal = null,
    maxWaitMs = null,
    canAttachFollower = null,
  }) {
    if (this.#closed) {
      return Promise.reject(Object.assign(fault("SERVER_SHUTDOWN", 503), { retryAfterSeconds: 2 }));
    }
    if (req?.aborted || res?.destroyed || signal?.aborted) {
      return Promise.reject(fault("REQUEST_CANCELLED", 499));
    }
    if (canAttachFollower?.()) {
      return Promise.resolve({ attachedFollower: true, reservation: null, queueWaitMs: 0, release: () => {} });
    }
    if (!this.hasEligibleAccount(model, owner)) {
      return Promise.reject(this.noEligibleFault?.(model, owner) ?? fault("NO_AVAILABLE_ACCOUNTS", 503));
    }
    // Drain any already-dispatchable waiters first so newcomers cannot jump ahead
    // of an earlier waiter competing for the exact same freed slot.
    this.pump();
    const immediate = this.#tryDispatch(model, selectionHint, owner);
    if (immediate) {
      return Promise.resolve(this.#createGrant(immediate, 0));
    }
    const bytes = Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : 0;
    if (!this.canAcceptMore(bytes)) {
      this.#totalRejectedFull++;
      return Promise.reject(fault("GATEWAY_BUSY", 429));
    }
    const effectiveWaitMs = Number.isFinite(maxWaitMs) && maxWaitMs > 0
      ? Math.min(this.queueWaitMs, Math.floor(maxWaitMs))
      : this.queueWaitMs;
    if (effectiveWaitMs <= 0) {
      this.#totalTimedOut++;
      return Promise.reject(fault("GATEWAY_BUSY", 429));
    }

    const enqueuedAt = this.now();
    this.#totalQueued++;
    this.#queuedBytes += bytes;

    return new Promise((resolve, reject) => {
      const waiter = {
        owner,
        model,
        selectionHint,
        rawBytes: bytes,
        req,
        res,
        signal,
        canAttachFollower,
        enqueuedAt,
        settled: false,
        timer: null,
        cleanup: null,
        resolve,
        reject,
      };
      const detach = () => {
        if (waiter.timer !== null) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (req) req.off("aborted", onCancel);
        if (res) res.off("close", onCancel);
        if (signal) signal.removeEventListener("abort", onCancel);
        if (this.#waiters.delete(waiter)) {
          this.#queuedBytes = Math.max(0, this.#queuedBytes - waiter.rawBytes);
        }
      };
      const settleReject = (err, countCancel = false, countTimeout = false) => {
        if (waiter.settled) return;
        waiter.settled = true;
        detach();
        if (countCancel) this.#totalCancelledWhileQueued++;
        if (countTimeout) this.#totalTimedOut++;
        reject(err);
      };
      const onCancel = () => {
        if (res?.writableEnded) return;
        settleReject(fault("REQUEST_CANCELLED", 499), true, false);
      };
      waiter.cleanup = detach;
      waiter.settleReject = settleReject;
      waiter.timer = setTimeout(() => {
        settleReject(fault("GATEWAY_BUSY", 429), false, true);
      }, effectiveWaitMs);
      waiter.timer.unref?.();

      if (req) req.once("aborted", onCancel);
      if (res) res.once("close", onCancel);
      if (signal) signal.addEventListener("abort", onCancel, { once: true });
      this.#waiters.add(waiter);
    });
  }

  pump() {
    if (this.#closed || this.#waiters.size === 0) return;
    // First pass: release any waiter that can now attach as a RequestResumption
    // follower to an active leader (consumes zero global/account slots).
    for (const waiter of [...this.#waiters]) {
      if (this.#closed) break;
      if (waiter.settled) continue;
      if (waiter.req?.aborted || waiter.res?.destroyed || waiter.signal?.aborted) {
        waiter.settleReject(fault("REQUEST_CANCELLED", 499), true, false);
        continue;
      }
      if (waiter.canAttachFollower?.()) {
        waiter.settled = true;
        waiter.cleanup();
        const waitedMs = Math.max(0, this.now() - waiter.enqueuedAt);
        waiter.resolve({ attachedFollower: true, reservation: null, queueWaitMs: waitedMs, release: () => {} });
      }
    }
    // Second pass: dispatch oldest currently satisfiable waiters atomically.
    for (const waiter of [...this.#waiters]) {
      if (this.#closed) break;
      if (waiter.settled) continue;
      if (waiter.req?.aborted || waiter.res?.destroyed || waiter.signal?.aborted) {
        waiter.settleReject(fault("REQUEST_CANCELLED", 499), true, false);
        continue;
      }
      if (!this.hasEligibleAccount(waiter.model, waiter.owner)) {
        waiter.settleReject(this.noEligibleFault?.(waiter.model, waiter.owner) ?? fault("NO_AVAILABLE_ACCOUNTS", 503), false, false);
        continue;
      }
      if (this.getActive() >= this.getMaxConcurrent()) break;
      const reservation = this.#tryDispatch(waiter.model, waiter.selectionHint, waiter.owner);
      if (!reservation) {
        // Model-aware non-HoL scan: skip a waiter whose model's accounts are full/paced
        // so a later waiter targeting an idle model can still dispatch immediately.
        continue;
      }
      waiter.settled = true;
      waiter.cleanup();
      const waitedMs = Math.max(0, this.now() - waiter.enqueuedAt);
      waiter.resolve(this.#createGrant(reservation, waitedMs));
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of [...this.#waiters]) {
      if (waiter.settled) continue;
      waiter.settleReject(Object.assign(fault("SERVER_SHUTDOWN", 503), { retryAfterSeconds: 2 }), false, false);
    }
    this.#queuedBytes = 0;
  }
}
