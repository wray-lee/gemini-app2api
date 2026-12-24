import { MODEL_MODES } from '../../src/openai-contract.mjs';
import {
  decodeUsageInfo as defaultDecodeUsageInfo,
  extractEarliestQuotaReset,
  formatQuotaResetDisplay,
} from '../../src/gateway/quota.mjs';
import { fault } from '../../src/gateway/oauth-client-defaults.mjs';

const DEFAULT_AUTH_REJECTED_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const MAX_COOLDOWN_ENTRIES = 16;
const MAX_PROBE_ENTRIES = 8;

export function formatDirectBridgeQuotaMessage(code, { model, resetAtIso, nowMs = Date.now() } = {}) {
  const modelText = typeof model === 'string' && model ? ` for ${model}` : '';
  if (code === 'NATIVE_QUOTA_EXHAUSTED') {
    const resetText = resetAtIso ? formatQuotaResetDisplay(resetAtIso, nowMs) : '';
    const switchHint =
      model === 'gemini-neon' || model === 'gemini-carbon'
        ? 'Try switching to `gemini-helium` or `gemini-auto`, or wait for the next usage refresh.'
        : model === 'gemini-helium'
          ? 'Try switching to `gemini-auto`, or wait for the next usage refresh.'
          : 'Please wait for the next usage refresh before retrying.';
    return `Google Gemini usage limit reached${modelText}${resetText}. ${switchHint}`;
  }
  const switchHint =
    model && model !== 'gemini-auto'
      ? 'Please retry shortly or switch to `gemini-helium` / `gemini-auto`.'
      : 'Please retry shortly.';
  return `Google Gemini temporarily rate-limited${model ? ` ${model}` : ''} (NATIVE_QUOTA_INSUFFICIENT). ${switchHint}`;
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      },
    );
  });
}

/**
 * RAM-only per-(accountId, modeCategory) quota cooldown and decoupled single-flight
 * GetUsageInfo reset-time controller for Direct Bridge.
 */
export function createDirectBridgeQuotaController({
  fetchGoogleUsageInfo = null,
  decodeUsageInfo = defaultDecodeUsageInfo,
  now = Date.now,
  defaultQuotaCooldownMs = 60_000,
  maxQuotaCooldownMs = 15 * 60_000,
  quotaUsageProbeIntervalMs = 60_000,
  authRejectedCooldownMs = DEFAULT_AUTH_REJECTED_COOLDOWN_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const cooldowns = new Map(); // `${accountId}:${modeKey}` -> { cooldownUntilMs, resetAtIso, verifiedReset, seq }
  const probes = new Map(); // accountId -> { generation, lastProbedAtMs, authRejectedUntilMs, resetAtMs, resetAtIso, inFlight, controller }
  const accountGenerations = new Map(); // accountId -> int
  let closing = false;
  let seqCounter = 0;

  const modeKeyFor = (model) => String(MODEL_MODES[model] ?? model ?? 'unknown');
  const currentGen = (accountId) => accountGenerations.get(accountId) ?? 0;

  function computeCooldownMs(resetInfo, currentNow) {
    if (resetInfo && resetInfo.resetAtMs > currentNow) {
      return Math.max(1_000, Math.min(resetInfo.resetAtMs - currentNow, maxQuotaCooldownMs));
    }
    return Math.max(1_000, defaultQuotaCooldownMs);
  }

  function writeCooldown(cooldownKey, { cooldownUntilMs, resetAtIso, verifiedReset }) {
    const existing = cooldowns.get(cooldownKey);
    // Never let an unverified fallback overwrite a still-active verified reset cooldown.
    if (existing && existing.verifiedReset && !verifiedReset && existing.cooldownUntilMs > now()) {
      return existing;
    }
    const next = {
      cooldownUntilMs,
      resetAtIso: resetAtIso ?? null,
      verifiedReset: Boolean(verifiedReset),
      seq: ++seqCounter,
    };
    cooldowns.set(cooldownKey, next);
    if (cooldowns.size > MAX_COOLDOWN_ENTRIES) {
      const oldestKey = cooldowns.keys().next().value;
      if (oldestKey !== cooldownKey) cooldowns.delete(oldestKey);
    }
    return next;
  }

  function assertAvailable(accountId, model) {
    if (!accountId || !model) return;
    const cooldownKey = `${accountId}:${modeKeyFor(model)}`;
    const active = cooldowns.get(cooldownKey);
    if (!active) return;
    const remainingMs = active.cooldownUntilMs - now();
    if (remainingMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
      throw Object.assign(fault('NATIVE_QUOTA_EXHAUSTED', 429), {
        quotaModel: model,
        quotaResetAt: active.resetAtIso,
        retryAfterSeconds,
        fromLocalCooldown: true,
        publicMessage: formatDirectBridgeQuotaMessage('NATIVE_QUOTA_EXHAUSTED', {
          model,
          resetAtIso: active.resetAtIso,
          nowMs: now(),
        }),
      });
    }
    cooldowns.delete(cooldownKey);
  }

  async function probeResetTime(accountId, accessToken, callerSignal) {
    if (!fetchGoogleUsageInfo || !accessToken || closing || callerSignal?.aborted) return null;
    const gen = currentGen(accountId);
    const currentNow = now();
    const prev = probes.get(accountId);
    if (prev && prev.generation === gen) {
      if (prev.inFlight) {
        return await raceWithSignal(prev.inFlight, callerSignal);
      }
      if (prev.authRejectedUntilMs > currentNow) return null;
      if (currentNow - prev.lastProbedAtMs < quotaUsageProbeIntervalMs) {
        if (prev.resetAtMs && prev.resetAtMs > currentNow) {
          return { resetAtMs: prev.resetAtMs, resetAtIso: prev.resetAtIso };
        }
        return null;
      }
    }

    const probeController = new AbortController();
    const entry = {
      generation: gen,
      lastProbedAtMs: currentNow,
      authRejectedUntilMs: 0,
      resetAtMs: null,
      resetAtIso: null,
      inFlight: null,
      controller: probeController,
    };
    const promise = (async () => {
      try {
        const res = await fetchGoogleUsageInfo(accessToken, {
          signal: probeController.signal,
          timeoutMs: probeTimeoutMs,
        });
        if (closing || currentGen(accountId) !== gen || !res?.payload) return null;
        const decoded = decodeUsageInfo(res.payload);
        const earliest = extractEarliestQuotaReset(decoded, now());
        entry.lastProbedAtMs = now();
        entry.resetAtMs = earliest?.resetAtMs ?? null;
        entry.resetAtIso = earliest?.resetAtIso ?? null;
        return earliest;
      } catch (probeErr) {
        if (closing || currentGen(accountId) !== gen || probeController.signal.aborted) return null;
        const errNow = now();
        entry.lastProbedAtMs = errNow;
        if (probeErr?.code === 'QUOTA_AUTH_REJECTED') {
          entry.authRejectedUntilMs = errNow + Math.max(1_000, authRejectedCooldownMs);
        }
        return null;
      } finally {
        entry.inFlight = null;
        entry.controller = null;
      }
    })();
    entry.inFlight = promise;
    probes.set(accountId, entry);
    if (probes.size > MAX_PROBE_ENTRIES) {
      const oldestKey = probes.keys().next().value;
      if (oldestKey !== accountId) {
        try { probes.get(oldestKey)?.controller?.abort(); } catch {}
        probes.delete(oldestKey);
      }
    }
    return await raceWithSignal(promise, callerSignal);
  }

  async function observeExhaustion({ accountId, accessToken, model, quotaObservation = null, signal = null } = {}) {
    if (!accountId || !model || closing) {
      return { retryAfterSeconds: Math.max(1, Math.ceil(defaultQuotaCooldownMs / 1000)), resetAtIso: null };
    }
    const gen = currentGen(accountId);
    const cooldownKey = `${accountId}:${modeKeyFor(model)}`;
    const passiveReset = extractEarliestQuotaReset(quotaObservation, now());

    // Phase 1 (synchronous): install cooldown immediately before any async probe so
    // concurrent same-mode requests arriving while GetUsageInfo is pending are blocked.
    const startNow = now();
    const initialMs = computeCooldownMs(passiveReset, startNow);
    const installed = writeCooldown(cooldownKey, {
      cooldownUntilMs: startNow + initialMs,
      resetAtIso: passiveReset?.resetAtIso ?? null,
      verifiedReset: Boolean(passiveReset),
    });

    if (passiveReset) {
      return {
        retryAfterSeconds: Math.max(1, Math.ceil((installed.cooldownUntilMs - startNow) / 1000)),
        resetAtIso: installed.resetAtIso,
      };
    }

    // Phase 2 (best-effort single-flight): refine provisional cooldown with verified reset time.
    const probedReset = await probeResetTime(accountId, accessToken, signal);
    const afterNow = now();
    if (!closing && currentGen(accountId) === gen && probedReset && probedReset.resetAtMs > afterNow) {
      const refinedMs = computeCooldownMs(probedReset, afterNow);
      const refined = writeCooldown(cooldownKey, {
        cooldownUntilMs: afterNow + refinedMs,
        resetAtIso: probedReset.resetAtIso,
        verifiedReset: true,
      });
      return {
        retryAfterSeconds: Math.max(1, Math.ceil((refined.cooldownUntilMs - afterNow) / 1000)),
        resetAtIso: refined.resetAtIso,
      };
    }

    const active = cooldowns.get(cooldownKey);
    const remainingMs = active ? Math.max(1_000, active.cooldownUntilMs - afterNow) : initialMs;
    return {
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      resetAtIso: active?.resetAtIso ?? null,
    };
  }

  function evictAccount(accountId) {
    if (!accountId) return;
    accountGenerations.set(accountId, currentGen(accountId) + 1);
    const prefix = `${accountId}:`;
    for (const key of cooldowns.keys()) {
      if (key.startsWith(prefix)) cooldowns.delete(key);
    }
    const probe = probes.get(accountId);
    if (probe) {
      try { probe.controller?.abort(); } catch {}
      probes.delete(accountId);
    }
  }

  function close() {
    closing = true;
    for (const probe of probes.values()) {
      try { probe.controller?.abort(); } catch {}
    }
    cooldowns.clear();
    probes.clear();
    accountGenerations.clear();
  }

  return { assertAvailable, observeExhaustion, evictAccount, close };
}
