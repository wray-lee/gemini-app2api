import {
  deleteNativeConversation,
  isValidConversationId,
  TRANSIENT_CLEANUP_FAILURE_CODES,
} from "./native-conversation-cleanup.mjs";

function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function makeQueueKey(accountId, conversationId) {
  return `${accountId}\0${conversationId}`;
}

export function createConversationAutoCleanup({
  enabled = true,
  isEnabled,
  maxQueueSize = 512,
  maxPerTrigger = 2,
  delayMs = 250,
  deleteConversation = deleteNativeConversation,
  isActiveConvId = () => false,
  onMetric = null,
} = {}) {
  const safeMaxQueue = Number.isFinite(maxQueueSize) && maxQueueSize >= 1 ? Math.trunc(maxQueueSize) : 512;
  const safeMaxPerTrigger = Number.isFinite(maxPerTrigger) && maxPerTrigger >= 1 ? Math.trunc(maxPerTrigger) : 2;
  const safeDelayMs = Number.isFinite(delayMs) && delayMs >= 0 ? Math.min(10000, Math.trunc(delayMs)) : 250;

  const queue = new Map();
  let sweeping = false;
  let activeSweep = null;
  let deleted = 0;
  let failed = 0;
  let skippedActive = 0;
  let dropped = 0;

  const checkEnabled = () => Boolean(enabled) && isEnabled?.() !== false;
  const emitMetric = (event, detail) => {
    if (typeof onMetric !== "function") return;
    try { onMetric(event, detail); } catch {}
  };
  const checkActive = (accountId, conversationId) => {
    try { return Boolean(isActiveConvId(accountId, conversationId)); } catch { return false; }
  };

  async function deleteOneWithRetry(item, getAccessToken, { retryDelayMs = 0, deadlineAt = null } = {}) {
    const fetchToken = async () => {
      if (typeof getAccessToken !== "function") return null;
      try {
        const token = await getAccessToken(item.accountId);
        return typeof token === "string" && token.length > 0 ? token : null;
      } catch {
        return null;
      }
    };
    const computeRemainingMs = () => (deadlineAt === null ? Infinity : deadlineAt - Date.now());
    const boundTimeoutMs = (remainingMs) => (deadlineAt === null ? 5000 : Math.min(5000, Math.max(1, remainingMs)));

    if (!checkEnabled()) return { ok: false, stopLoop: true, unattempted: true };
    if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
    let remainingMs = computeRemainingMs();
    if (deadlineAt !== null && remainingMs < 100) return { ok: false, stopLoop: true, unattempted: true };

    const token = await fetchToken();
    if (!checkEnabled()) return { ok: false, stopLoop: true, unattempted: true };
    if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
    remainingMs = computeRemainingMs();
    if (deadlineAt !== null && remainingMs < 100) return { ok: false, stopLoop: true, unattempted: true };
    if (!token) return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };

    let res;
    try {
      res = await deleteConversation(token, item.conversationId, { timeoutMs: boundTimeoutMs(remainingMs) });
    } catch {
      res = { ok: false, code: "CLEANUP_STREAM_FAILED" };
    }

    if (!res?.ok && TRANSIENT_CLEANUP_FAILURE_CODES.has(res?.code) && item.attempts < 1) {
      const failResult = res ?? { ok: false, code: "CLEANUP_FAILED" };
      if (!checkEnabled()) return { ...failResult, stopLoop: true };
      if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
      const minNeededForRetry = (retryDelayMs > 0 ? retryDelayMs : 0) + 100;
      if (deadlineAt !== null && computeRemainingMs() < minNeededForRetry) {
        return { ...failResult, stopLoop: true };
      }

      item.attempts += 1;
      if (retryDelayMs > 0) await sleep(retryDelayMs);

      if (!checkEnabled()) return { ...failResult, stopLoop: true };
      if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
      remainingMs = computeRemainingMs();
      if (deadlineAt !== null && remainingMs < 100) return { ...failResult, stopLoop: true };

      const retryToken = await fetchToken();
      if (!checkEnabled()) return { ...failResult, stopLoop: true };
      if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
      remainingMs = computeRemainingMs();
      if (deadlineAt !== null && remainingMs < 100) return { ...failResult, stopLoop: true };
      if (!retryToken) return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };

      try {
        res = await deleteConversation(retryToken, item.conversationId, { timeoutMs: boundTimeoutMs(remainingMs) });
      } catch {
        res = { ok: false, code: "CLEANUP_STREAM_FAILED" };
      }
    }
    return res ?? { ok: false, code: "CLEANUP_FAILED" };
  }

  function enqueue(accountId, conversationId) {
    if (!checkEnabled()) return false;
    if (typeof accountId !== "string" || !accountId) return false;
    if (!isValidConversationId(conversationId)) return false;
    const key = makeQueueKey(accountId, conversationId);
    if (queue.has(key)) return false;
    if (queue.size >= safeMaxQueue) {
      const oldestKey = queue.keys().next().value;
      if (oldestKey !== undefined) {
        queue.delete(oldestKey);
        dropped += 1;
        emitMetric("dropped", { accountId });
      }
    }
    queue.set(key, { accountId, conversationId, attempts: 0 });
    return true;
  }

  function remove(accountId, conversationId) {
    if (typeof accountId !== "string" || !accountId || typeof conversationId !== "string") return false;
    return queue.delete(makeQueueKey(accountId, conversationId));
  }

  function removeAccount(accountId) {
    if (typeof accountId !== "string" || !accountId) return 0;
    let removed = 0;
    for (const [key, item] of queue) {
      if (item.accountId === accountId) {
        queue.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async function dispatchQueue({
    getAccessToken,
    maxItems = Infinity,
    pacingDelayMs = 0,
    retryDelayMs = 0,
    deadlineAt = null,
  } = {}) {
    let processedInBatch = 0;
    let attemptedInBatch = 0;
    while (processedInBatch < maxItems && queue.size > 0) {
      if (!checkEnabled()) break;
      if (deadlineAt !== null && deadlineAt - Date.now() < 100) break;

      const first = queue.entries().next();
      if (first.done) break;
      const [key, item] = first.value;

      if (checkActive(item.accountId, item.conversationId)) {
        queue.delete(key);
        processedInBatch += 1;
        skippedActive += 1;
        emitMetric("skippedActive", { accountId: item.accountId });
        continue;
      }

      if (attemptedInBatch > 0 && pacingDelayMs > 0) {
        if (deadlineAt !== null) {
          const maxSleep = deadlineAt - Date.now() - 100;
          if (maxSleep > 0) await sleep(Math.min(pacingDelayMs, maxSleep));
        } else {
          await sleep(pacingDelayMs);
        }
        if (!checkEnabled()) break;
        if (deadlineAt !== null && deadlineAt - Date.now() < 100) break;
        if (checkActive(item.accountId, item.conversationId)) {
          queue.delete(key);
          processedInBatch += 1;
          skippedActive += 1;
          emitMetric("skippedActive", { accountId: item.accountId });
          continue;
        }
      }

      queue.delete(key);
      processedInBatch += 1;
      attemptedInBatch += 1;
      const res = await deleteOneWithRetry(item, getAccessToken, { retryDelayMs, deadlineAt });
      if (res?.unattempted) {
        if (!queue.has(key)) queue.set(key, item);
        break;
      }
      if (res?.skippedActive) {
        skippedActive += 1;
        emitMetric("skippedActive", { accountId: item.accountId });
      } else if (res?.ok) {
        deleted += 1;
        emitMetric("deleted", { accountId: item.accountId });
      } else {
        failed += 1;
        emitMetric("failed", { accountId: item.accountId, code: res?.code ?? "CLEANUP_FAILED" });
      }
      if (res?.stopLoop) break;
    }
  }

  function triggerSweep({ getAccessToken } = {}) {
    if (sweeping || queue.size === 0 || !checkEnabled()) return Promise.resolve();
    sweeping = true;

    const run = (async () => {
      try {
        await dispatchQueue({
          getAccessToken,
          maxItems: safeMaxPerTrigger,
          pacingDelayMs: safeDelayMs,
          retryDelayMs: safeDelayMs,
          deadlineAt: null,
        });
      } catch {
        // Never allow uncaught rejections from background sweep.
      } finally {
        sweeping = false;
        activeSweep = null;
      }
    })();

    activeSweep = run;
    return run;
  }

  async function flush({ getAccessToken, timeoutMs = 3000 } = {}) {
    const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 1 ? Math.trunc(timeoutMs) : 3000;
    const deadlineAt = Date.now() + safeTimeoutMs;
    if (activeSweep) {
      const remaining = deadlineAt - Date.now();
      if (remaining > 0) {
        let raceTimer;
        await Promise.race([
          activeSweep,
          new Promise((resolve) => {
            raceTimer = setTimeout(resolve, remaining);
          }),
        ]).finally(() => clearTimeout(raceTimer));
      }
    }
    if (sweeping || queue.size === 0 || !checkEnabled()) return snapshot();

    sweeping = true;
    try {
      const flushDelayMs = Math.min(safeDelayMs, 50);
      await dispatchQueue({
        getAccessToken,
        maxItems: Infinity,
        pacingDelayMs: flushDelayMs,
        retryDelayMs: flushDelayMs,
        deadlineAt,
      });
    } catch {
      // Never throw on graceful shutdown drain.
    } finally {
      sweeping = false;
    }
    return snapshot();
  }

  function snapshot() {
    return { pending: queue.size, deleted, failed, skippedActive, dropped, sweeping };
  }

  return {
    enqueue,
    remove,
    removeAccount,
    triggerSweep,
    flush,
    snapshot,
  };
}
