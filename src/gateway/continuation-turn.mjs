import { CANONICAL_BUILT } from "../openai-contract.mjs";
import { buildContinuationPlan, COMMIT_REJECTION_REASONS } from "./continuation-cache.mjs";

export const GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES = Object.freeze(new Set([
  "CONTINUATION_STALE_HANDLE",
  "NATIVE_TURN_FAILED",
  "NATIVE_PRECONDITION_REQUIRED",
  "NATIVE_HTTP_REJECTED",
  "NATIVE_INVALID_STATUS",
]));

// Standalone plugins preserve their deterministic 412 precondition contract
// (no silent retry on NATIVE_PRECONDITION_REQUIRED) while still falling back
// cleanly on stale or transiently rejected delta continuation handles before output.
export const PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES = Object.freeze(new Set([
  "CONTINUATION_STALE_HANDLE",
  "NATIVE_TURN_FAILED",
  "NATIVE_HTTP_REJECTED",
  "NATIVE_INVALID_STATUS",
]));

export function parseOptInBooleanEnv(value) {
  if (typeof value !== "string") return false;
  const raw = value.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function resolveOptInBoolean(explicitConfig, envValue) {
  if (typeof explicitConfig === "boolean") return explicitConfig;
  return parseOptInBooleanEnv(envValue);
}

export function parseOptOutBooleanEnv(value) {
  if (typeof value !== "string") return true;
  const raw = value.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

export function resolveOptOutBoolean(explicitConfig, envValue) {
  if (typeof explicitConfig === "boolean") return explicitConfig;
  return parseOptOutBooleanEnv(envValue);
}

/** Forward atomic continuation options to `NativeDirectProvider.runTurn()` with zero dispatcher drift. */
export function continuationProviderOptions(wireOptions = {}) {
  const opts = { captureContinuation: wireOptions.captureContinuation };
  if (wireOptions.continuation) opts.continuation = wireOptions.continuation;
  if (wireOptions.deltaWire) {
    opts.deltaWire = wireOptions.deltaWire;
    opts.wireMessages = wireOptions.deltaWire.messages;
  } else if (wireOptions.wireMessages) {
    opts.wireMessages = wireOptions.wireMessages;
  }
  return opts;
}

/**
 * Request-scoped coordinator around ContinuationCache shared by Gateway and
 * standalone plugins. Owns plan evaluation, lease acquisition/release,
 * single-use delta dispatch, pre-output stale-handle fallback, saved prompt
 * char accounting, post-delivery commit, and final lease disposal.
 */
export function createContinuationTurn({
  cache = null,
  enabled = false,
  isEnabled = () => Boolean(enabled),
  canonical = null,
  plan = null,
  owner = null,
  partition = "",
  availableAccountIds = null,
  signal = null,
  fallbackCodes = GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
  delivery = null,
} = {}) {
  const active = Boolean(enabled && cache && owner && canonical);
  const requestGuard = active ? cache.captureGuard(owner, null) : null;
  const continuationPlan = active ? (plan ?? buildContinuationPlan(canonical)) : null;

  let status = null;
  let lease = null;
  let leaseSettled = false;
  let deltaAttemptedOnLease = false;
  let winningUsedDelta = false;
  let winningSavedWireBytes = 0;
  let winningShouldSeed = false;
  let winningSeedGuard = null;
  let winningAccountId = null;
  let cachedPromptChars = 0;
  let cachedImageCount = 0;
  let lastCommitRejection = null;
  let commitSettled = false;

  if (active) {
    if (!continuationPlan?.eligible) {
      cache.recordBypass();
      status = "bypass";
    } else if (continuationPlan.canHit) {
      lease = cache.acquireLease({
        owner,
        partition,
        prefixHash: continuationPlan.prefixHash,
        availableAccountIds,
      });
      status = lease ? "hit" : "miss";
    } else {
      status = "seed";
    }
  }

  return {
    get active() {
      return active;
    },
    get plan() {
      return continuationPlan;
    },
    get status() {
      return status;
    },
    get bypassReason() {
      return status === "bypass" ? (continuationPlan?.bypassReason ?? null) : null;
    },
    get preferredAccountId() {
      return lease && !leaseSettled ? lease.accountId : null;
    },
    get cachedPromptChars() {
      return cachedPromptChars;
    },
    get cachedImageCount() {
      return cachedImageCount;
    },
    get usedDelta() {
      return winningUsedDelta;
    },

    // Fixed-string reason the post-delivery commit was refused (null when it committed
    // or when prefix caching never ran for this request). Never carries content.
    get commitRejection() {
      return lastCommitRejection;
    },

    async runAttempt({
      accountId,
      recoveryCode = null,
      recoveryReason = null,
      onBeforeDispatch = null,
      onFallback = null,
      dispatch,
    }) {
      const canUseDelta = Boolean(
        lease &&
        !leaseSettled &&
        !deltaAttemptedOnLease &&
        accountId === lease.accountId &&
        !recoveryCode &&
        !recoveryReason,
      );
      if (lease && !leaseSettled && !deltaAttemptedOnLease && accountId !== lease.accountId) {
        lease.releaseWithoutCommit();
        leaseSettled = true;
        lease = null;
        if (status === "hit") status = "miss";
      }
      if (!canUseDelta && status === "hit") {
        status = "miss";
      }

      onBeforeDispatch?.({
        status,
        bypassReason: status === "bypass" ? (continuationPlan?.bypassReason ?? null) : null,
        canUseDelta,
      });

      const attemptSeedGuard = active
        ? {
            ...requestGuard,
            accountEpoch: cache.captureGuard(owner, accountId).accountEpoch,
          }
        : null;
      const shouldCaptureSeed = Boolean(
        active &&
        continuationPlan?.canSeed &&
        !recoveryCode &&
        !recoveryReason,
      );

      if (canUseDelta) {
        deltaAttemptedOnLease = true;
        const fullWireStr = canonical[CANONICAL_BUILT]?.messages?.[0]?.content ?? "";
        const savedChars = Math.max(0, continuationPlan.fullPromptChars - continuationPlan.deltaPromptChars);
        const savedBytes = Math.max(
          0,
          Buffer.byteLength(fullWireStr, "utf8") - Buffer.byteLength(continuationPlan.deltaPrompt ?? "", "utf8"),
        );
        const fullImages = Array.isArray(canonical[CANONICAL_BUILT]?.images) ? canonical[CANONICAL_BUILT].images.length : 0;
        const deltaImages = Array.isArray(continuationPlan.deltaWire?.images)
          ? continuationPlan.deltaWire.images.length
          : (Array.isArray(continuationPlan.deltaImages) ? continuationPlan.deltaImages.length : 0);
        const savedImages = Math.max(0, fullImages - deltaImages);
        cachedPromptChars = savedChars;
        cachedImageCount = savedImages;
        delivery?.setCachedPromptChars?.(savedChars, savedImages);

        try {
          const deltaResult = await dispatch({
            deltaWire: continuationPlan.deltaWire,
            wireMessages: continuationPlan.deltaMessages,
            continuation: { bytes: lease.contBytes, expectedConvId: lease.convId },
            captureContinuation: true,
            isDelta: true,
            isFallback: false,
          });
          winningUsedDelta = true;
          winningSavedWireBytes = savedBytes;
          winningShouldSeed = false;
          winningSeedGuard = null;
          winningAccountId = accountId;
          return deltaResult;
        } catch (deltaErr) {
          const replayBlocked = Boolean(delivery?.isReplayBlocked?.(deltaErr));
          const canFallbackInPlace =
            !replayBlocked &&
            !signal?.aborted &&
            fallbackCodes.has(deltaErr?.code);
          lease.invalidate();
          leaseSettled = true;
          lease = null;
          if (!canFallbackInPlace) {
            // Preserve cachedPromptChars for this failed delta attempt in case the caller
            // salvages partial output; any subsequent retry attempt resets it to 0 on entry.
            throw deltaErr;
          }
          // Pre-output stale/rejected handle: evict without tainting account health
          // and immediately run Full Replay on the same account slot.
          cache.recordFallback();
          status = "fallback";
          cachedPromptChars = 0;
          cachedImageCount = 0;
          delivery?.setCachedPromptChars?.(0, 0);
          delivery?.discard?.();
          delivery?.onStatusChange?.("fallback");

          let fallbackAccountId = accountId;
          let fallbackShouldSeed = shouldCaptureSeed;
          let fallbackSeedGuard = attemptSeedGuard;
          let fallbackContext = null;
          if (typeof onFallback === "function") {
            fallbackContext = (await onFallback({ accountId, error: deltaErr })) ?? null;
            if (fallbackContext && typeof fallbackContext === "object") {
              if (typeof fallbackContext.accountId === "string" && fallbackContext.accountId) {
                fallbackAccountId = fallbackContext.accountId;
              }
              if (fallbackContext.canSeed === false) {
                fallbackShouldSeed = false;
              } else if (fallbackAccountId !== accountId) {
                // Account changed during fallback re-resolution; never seed under old owner/guard.
                fallbackShouldSeed = false;
              }
            }
          }

          const fallbackResult = await dispatch({
            captureContinuation: fallbackShouldSeed,
            isDelta: false,
            isFallback: true,
            fallbackContext,
          });
          winningUsedDelta = false;
          winningSavedWireBytes = 0;
          winningShouldSeed = fallbackShouldSeed;
          winningSeedGuard = fallbackShouldSeed ? fallbackSeedGuard : null;
          winningAccountId = fallbackAccountId;
          return fallbackResult;
        }
      }

      winningUsedDelta = false;
      winningSavedWireBytes = 0;
      winningShouldSeed = shouldCaptureSeed;
      winningSeedGuard = attemptSeedGuard;
      winningAccountId = accountId;
      cachedPromptChars = 0;
      cachedImageCount = 0;
      delivery?.setCachedPromptChars?.(0, 0);

      return await dispatch({
        captureContinuation: shouldCaptureSeed,
        isDelta: false,
        isFallback: false,
      });
    },

    commit(result, { incomplete = false } = {}) {
      const reject = (reason) => {
        lastCommitRejection = COMMIT_REJECTION_REASONS.has(reason) ? reason : "no_handle";
        cache?.recordCommitRejection?.(lastCommitRejection);
        return false;
      };
      const refuse = (reason) => {
        if (lease && !leaseSettled) {
          lease.invalidate();
          leaseSettled = true;
        }
        return reject(reason);
      };
      // `bypass` requests were never eligible, and `!active` covers a disabled cache and
      // non-public surfaces: neither is a commit refusal worth counting.
      if (!active || status === "bypass" || commitSettled) return false;
      commitSettled = true;
      if (signal?.aborted || incomplete || !result) return refuse(signal?.aborted ? "aborted" : "incomplete");
      const deltaArmed = Boolean(winningUsedDelta && lease && !leaseSettled);
      const seedArmed = Boolean(winningShouldSeed && winningSeedGuard && winningAccountId);
      // Check the armed state first: a recovery retry or account-switched fallback runs
      // with captureContinuation false, which used to be miscounted as "no_handle".
      if (!deltaArmed && !seedArmed) return refuse("seed_not_armed");
      if (!isEnabled()) return refuse("disabled");
      if (!result.continuationHandle) {
        return refuse(
          typeof result.continuationHandleRejection === "string" && result.continuationHandleRejection
            ? result.continuationHandleRejection
            : "no_handle",
        );
      }
      const nextPrefixHash = continuationPlan?.computeNextPrefixHash({
        role: "assistant",
        content: result.content ?? "",
        tool_calls: result.calls ?? [],
      });
      if (!nextPrefixHash) return refuse("no_next_hash");
      if (deltaArmed) {
        const ok = lease.commit({
          nextPrefixHash,
          nextContBytes: result.continuationHandle.bytes,
          nextConvId: result.continuationHandle.conversationId,
          savedWireBytes: winningSavedWireBytes,
          onReject: reject,
        });
        leaseSettled = true;
        return ok;
      }
      return cache.commitSeed({
        owner,
        partition,
        accountId: winningAccountId,
        nextPrefixHash,
        contBytes: result.continuationHandle.bytes,
        convId: result.continuationHandle.conversationId,
        guard: winningSeedGuard,
        onReject: reject,
      });
    },

    dispose() {
      if (lease && !leaseSettled) {
        if (deltaAttemptedOnLease) lease.invalidate();
        else lease.releaseWithoutCommit();
        leaseSettled = true;
      }
    },
  };
}
