import {
  fetchGoogleHistory as defaultFetchGoogleHistory,
  updateGoogleHistory as defaultUpdateGoogleHistory,
  fetchGoogleMemory as defaultFetchGoogleMemory,
  updateGoogleMemory as defaultUpdateGoogleMemory,
  fetchGoogleWatermark as defaultFetchGoogleWatermark,
  updateGoogleWatermark as defaultUpdateGoogleWatermark,
} from '../../src/gateway/subscription-transport.mjs';
import { CONNECTION_MODE_GATEWAY } from './settings.js';

// Gemini History (field 5, explicit confirmed ON/OFF) & Memory (field 78, explicit confirmed OFF):
// Direct OAuth UI-only checks with 30s throttle, bounded deadlines, and memory-only snapshots.
export const HISTORY_RPC_TIMEOUT_MS = 15_000;
export const HISTORY_CHECK_THROTTLE_MS = 30_000;
export const HISTORY_CHECK_DEADLINE_MS = 15_000;
export const PREFERENCE_WRITE_DEADLINE_MS = 30_000;

export function readDirectAccountEpoch(authManager) {
  const st = typeof authManager?.status === 'function'
    ? authManager.status({ includeLoginUrl: false })
    : { signedIn: false };
  return {
    st,
    epochKnown: Number.isSafeInteger(st?.accountEpoch),
    epoch: Number.isSafeInteger(st?.accountEpoch) ? st.accountEpoch : 0,
  };
}

export function isDirectRouteActive(settingsStore) {
  const state = settingsStore.readState();
  return !state.corrupt && state.connectionMode !== CONNECTION_MODE_GATEWAY;
}

export function createPrivacyUiActions({
  authManager,
  settingsStore,
  serverInstanceId,
  assertDirectAccountActionAllowed,
  buildAccountStructuredState,
  fetchGoogleHistory,
  updateGoogleHistory,
  fetchGoogleMemory,
  updateGoogleMemory,
  fetchGoogleWatermark,
  updateGoogleWatermark,
  now = Date.now,
}) {
  const historyFetch = fetchGoogleHistory || defaultFetchGoogleHistory;
  const historyUpdate = updateGoogleHistory || defaultUpdateGoogleHistory;
  const memoryFetch = fetchGoogleMemory || defaultFetchGoogleMemory;
  const memoryUpdate = updateGoogleMemory || defaultUpdateGoogleMemory;
  const watermarkFetch = fetchGoogleWatermark || defaultFetchGoogleWatermark;
  const watermarkUpdate = updateGoogleWatermark || defaultUpdateGoogleWatermark;

  // Gemini History, Memory, and Media Watermark snapshots live in memory only, scoped to one Direct account epoch.
  let historySnapshot = null; // { accountEpoch, enabled: boolean|null, checkedAt: string }
  let historyBusy = false;
  let historyAttempt = null; // { accountEpoch, at } — throttles repeat Google reads
  let memorySnapshot = null; // { accountEpoch, enabled: boolean|null, checkedAt: string }
  let memoryBusy = false;
  let memoryAttempt = null; // { accountEpoch, at } — throttles repeat Google reads
  let watermarkSnapshot = null; // { accountEpoch, enabled: boolean|null, checkedAt: string }
  let watermarkBusy = false;
  let watermarkAttempt = null; // { accountEpoch, at } — throttles repeat Google reads

  // ---- Gemini chat history (Direct OAuth only, app-UI-only boundary) ----
  // The panel never reads or changes a Google account in Gateway mode, never queries
  // history on ordinary requests, and never stores the setting on disk.
  function historyStatusSnapshot() {
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt || settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    if (!st.signedIn) return { checked: false, enabled: null, checkedAt: null };
    const epoch = Number.isSafeInteger(st.accountEpoch) ? st.accountEpoch : 0;
    if (!historySnapshot || historySnapshot.accountEpoch !== epoch) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    return { checked: true, enabled: historySnapshot.enabled, checkedAt: historySnapshot.checkedAt };
  }

  function historyAccountEpoch() {
    return readDirectAccountEpoch(authManager);
  }

  function historyDirectRouteActive() {
    return isDirectRouteActive(settingsStore);
  }

  function historyStopSignal(signal) {
    const deadline = AbortSignal.timeout(HISTORY_CHECK_DEADLINE_MS);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  }

  function gatewayHistoryResult(settingsState = settingsStore.readState()) {
    const msg = `Gemini chat history for Gateway pool accounts is checked in the Gateway Admin Panel → Accounts. While Gateway connection mode is active this panel does not query any Google account.`;
    return {
      isError: true,
      content: [{ type: 'text', text: `[GATEWAY_MODE_ACTIVE] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function historyBusyResult(settingsState) {
    const msg = 'Another Gemini chat history check is still running. Wait for it to finish, then check again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[PREFERENCE_BUSY] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function historyAccountChangedResult(message, settingsState) {
    const msg = message || 'Active Google account or connection route changed. Review the signed-in account, then check the Gemini chat history setting again.';
    return {
      isError: true,
      content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
      structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
    };
  }

  function preferenceFailure(prefix, label, err, signal, stop, write = false) {
    if (err?.code === `${prefix}_UPDATE_UNCONFIRMED`) return err;
    const cancelled = signal?.aborted === true;
    const timedOut = !cancelled && stop?.aborted === true;
    if (cancelled) {
      return Object.assign(
        new Error(write ? `${label} update was cancelled.` : `${label} check was cancelled.`),
        { code: write ? `${prefix}_UPDATE_CANCELLED` : `${prefix}_CHECK_CANCELLED`, status: 499 },
      );
    }
    if (timedOut) {
      return Object.assign(
        new Error(
          write
            ? `Google did not confirm the ${label} change in time. Check again later.`
            : `Google did not answer the ${label} check in time. Check again later.`,
        ),
        { code: write ? `${prefix}_UPDATE_TIMEOUT` : `${prefix}_CHECK_TIMEOUT`, status: 504 },
      );
    }
    return Object.assign(
      new Error(
        write
          ? `Google did not confirm the ${label} change. Check again later.`
          : `Google did not return the ${label} setting. Check again later.`,
      ),
      { code: write ? `${prefix}_UPDATE_FAILED` : `${prefix}_CHECK_FAILED`, status: 502 },
    );
  }

  function historyFailure(err, signal, stop, write = false) {
    return preferenceFailure('HISTORY', 'Gemini chat history', err, signal, stop, write);
  }

  async function handleHistoryCheck({ signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayHistoryResult(settingsState);
    }
    assertDirectAccountActionAllowed('check_history');
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so the Gemini chat history setting cannot be checked.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (historyBusy) return historyBusyResult(settingsState);
    const nowMs = now();
    const withinThrottle = Boolean(
      historyAttempt && historyAttempt.accountEpoch === epoch && nowMs - historyAttempt.at < HISTORY_CHECK_THROTTLE_MS,
    );
    if (withinThrottle) {
      const cached = Boolean(historySnapshot && historySnapshot.accountEpoch === epoch);
      const notice = cached
        ? 'Showing the Gemini chat history status checked moments ago. Wait 30 seconds before querying Google again.'
        : 'A Gemini chat history check was attempted moments ago. Wait 30 seconds before querying Google again.';
      return {
        content: [{ type: 'text', text: notice }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, notice, noticeKind: 'info' }),
      };
    }
    historyBusy = true;
    historyAttempt = { accountEpoch: epoch, at: nowMs };
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini chat history check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || (epochKnown && (!before.epochKnown || before.epoch !== epoch))) {
        historySnapshot = null;
        return historyAccountChangedResult(null, settingsStore.readState());
      }
      const stop = historyStopSignal(signal);
      let enabled;
      try {
        enabled = await historyFetch(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS });
      } catch (err) {
        throw historyFailure(err, signal, stop);
      }
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini chat history check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !after.st.signedIn || (epochKnown && (!after.epochKnown || after.epoch !== epoch))) {
        historySnapshot = null;
        return historyAccountChangedResult(
          'Active Google account or connection route changed while checking the Gemini chat history setting. Check the current account again.',
          settingsStore.readState(),
        );
      }
      const normalized = typeof enabled === 'boolean' ? enabled : null;
      historySnapshot = { accountEpoch: epoch, enabled: normalized, checkedAt: new Date(now()).toISOString() };
      const text = normalized === true
        ? 'Gemini chat history is ON for the signed-in Google account (explicit models work normally).'
        : normalized === false
          ? 'Warning: Gemini chat history is OFF for the signed-in Google account. Google forces Auto model selection while History is off, so explicit models (Neon, Helium, Carbon) and YouTube summary will fail until turned on at Google Gemini Activity (gemini-auto, Search, Image, Music and Video still work).'
          : 'Gemini chat history setting is unknown: Google did not report a saved preference for this account.';
      return {
        content: [{ type: 'text', text }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          notice: text,
          noticeKind: normalized === true ? 'ok' : normalized === false ? 'err' : 'info',
        }),
      };
    } finally {
      historyBusy = false;
    }
  }

  function memoryStatusSnapshot() {
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt || settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    if (!st.signedIn) return { checked: false, enabled: null, checkedAt: null };
    const epoch = Number.isSafeInteger(st.accountEpoch) ? st.accountEpoch : 0;
    if (!memorySnapshot || memorySnapshot.accountEpoch !== epoch) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    return { checked: true, enabled: memorySnapshot.enabled, checkedAt: memorySnapshot.checkedAt };
  }

  function memoryStopSignal(signal, deadlineMs = HISTORY_CHECK_DEADLINE_MS) {
    const deadline = AbortSignal.timeout(deadlineMs);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  }

  function watermarkStatusSnapshot() {
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt || settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    if (!st.signedIn) return { checked: false, enabled: null, checkedAt: null };
    const epoch = Number.isSafeInteger(st.accountEpoch) ? st.accountEpoch : 0;
    if (!watermarkSnapshot || watermarkSnapshot.accountEpoch !== epoch) {
      return { checked: false, enabled: null, checkedAt: null };
    }
    return { checked: true, enabled: watermarkSnapshot.enabled, checkedAt: watermarkSnapshot.checkedAt };
  }

  function memoryFailure(err, signal, stop, write = false) {
    return preferenceFailure('MEMORY', 'Gemini Memory', err, signal, stop, write);
  }

  function watermarkFailure(err, signal, stop, write = false) {
    return preferenceFailure('WATERMARK', 'Media Watermark', err, signal, stop, write);
  }

  async function handlePrivacyCheck({ signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayHistoryResult(settingsState);
    }
    assertDirectAccountActionAllowed('check_privacy');
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = 'Not signed in to Google Gemini, so Gemini account settings cannot be checked.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    const nowMs = now();
    const canFetchHistory = !historyBusy && !(historyAttempt && historyAttempt.accountEpoch === epoch && nowMs - historyAttempt.at < HISTORY_CHECK_THROTTLE_MS);
    const canFetchMemory = !memoryBusy && !(memoryAttempt && memoryAttempt.accountEpoch === epoch && nowMs - memoryAttempt.at < HISTORY_CHECK_THROTTLE_MS);
    const canFetchWatermark = !watermarkBusy && !(watermarkAttempt && watermarkAttempt.accountEpoch === epoch && nowMs - watermarkAttempt.at < HISTORY_CHECK_THROTTLE_MS);
    if (!canFetchHistory && !canFetchMemory && !canFetchWatermark) {
      return {
        content: [{ type: 'text', text: 'Showing Gemini privacy settings checked moments ago.' }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false }),
      };
    }
    if (canFetchHistory) {
      historyBusy = true;
      historyAttempt = { accountEpoch: epoch, at: nowMs };
    }
    if (canFetchMemory) {
      memoryBusy = true;
      memoryAttempt = { accountEpoch: epoch, at: nowMs };
    }
    if (canFetchWatermark) {
      watermarkBusy = true;
      watermarkAttempt = { accountEpoch: epoch, at: nowMs };
    }
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini account settings check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || (epochKnown && (!before.epochKnown || before.epoch !== epoch))) {
        historySnapshot = null;
        memorySnapshot = null;
        watermarkSnapshot = null;
        return historyAccountChangedResult(null, settingsStore.readState());
      }
      const stop = memoryStopSignal(signal, HISTORY_CHECK_DEADLINE_MS);
      const [histOutcome, memOutcome, wmOutcome] = await Promise.allSettled([
        canFetchHistory ? historyFetch(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS }) : Promise.resolve(undefined),
        canFetchMemory ? memoryFetch(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS }) : Promise.resolve(undefined),
        canFetchWatermark ? watermarkFetch(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS }) : Promise.resolve(undefined),
      ]);
      if (signal?.aborted) {
        throw Object.assign(new Error('Gemini account settings check was cancelled.'), { code: 'HISTORY_CHECK_CANCELLED', status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !after.st.signedIn || (epochKnown && (!after.epochKnown || after.epoch !== epoch))) {
        historySnapshot = null;
        memorySnapshot = null;
        watermarkSnapshot = null;
        return historyAccountChangedResult(
          'Active Google account or connection route changed while checking Gemini settings. Check the current account again.',
          settingsStore.readState(),
        );
      }
      const checkedAt = new Date(now()).toISOString();
      if (canFetchHistory && histOutcome.status === 'fulfilled') {
        const normalized = typeof histOutcome.value === 'boolean' ? histOutcome.value : null;
        historySnapshot = { accountEpoch: epoch, enabled: normalized, checkedAt };
      }
      if (canFetchMemory && memOutcome.status === 'fulfilled') {
        const normalized = typeof memOutcome.value === 'boolean' ? memOutcome.value : null;
        memorySnapshot = { accountEpoch: epoch, enabled: normalized, checkedAt };
      }
      if (canFetchWatermark && wmOutcome.status === 'fulfilled') {
        const normalized = typeof wmOutcome.value === 'boolean' ? wmOutcome.value : null;
        watermarkSnapshot = { accountEpoch: epoch, enabled: normalized, checkedAt };
      }
      const attemptedFailed =
        (!canFetchHistory || histOutcome.status === 'rejected') &&
        (!canFetchMemory || memOutcome.status === 'rejected') &&
        (!canFetchWatermark || wmOutcome.status === 'rejected');
      if (attemptedFailed) {
        if (canFetchHistory && histOutcome.status === 'rejected') {
          throw historyFailure(histOutcome.reason, signal, stop);
        }
        if (canFetchMemory && memOutcome.status === 'rejected') {
          throw memoryFailure(memOutcome.reason, signal, stop, false);
        }
        throw watermarkFailure(wmOutcome.reason, signal, stop, false);
      }
      const h = historyStatusSnapshot();
      const m = memoryStatusSnapshot();
      const w = watermarkStatusSnapshot();
      const parts = [];
      if (h.checked) parts.push(`History: ${h.enabled === true ? 'ON' : h.enabled === false ? 'OFF' : 'unknown'}`);
      if (m.checked) parts.push(`Memory: ${m.enabled === true ? 'ON' : m.enabled === false ? 'OFF' : 'unknown'}`);
      if (w.checked) parts.push(`Media Watermark: ${w.enabled === true ? 'ON' : w.enabled === false ? 'OFF' : 'unset'}`);
      return {
        content: [{ type: 'text', text: parts.length ? `Gemini settings checked (${parts.join(', ')}).` : 'Gemini settings check completed.' }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
        }),
      };
    } finally {
      if (canFetchHistory) historyBusy = false;
      if (canFetchMemory) memoryBusy = false;
      if (canFetchWatermark) watermarkBusy = false;
    }
  }

  async function handleSetPreference(spec, args = {}, { signal } = {}) {
    const {
      actionName,
      codePrefix,
      label,
      allowEnable,
      updateFn,
      fetchFn,
      failureFn,
      isBusy,
      setBusy,
      setSnapshot,
      setAttempt,
      successText,
    } = spec;
    const settingsState = settingsStore.readState();
    if (!settingsState.corrupt && settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      return gatewayHistoryResult(settingsState);
    }
    assertDirectAccountActionAllowed(actionName);
    if (args?.confirmed !== true) {
      throw Object.assign(new Error(`Explicit user confirmation (\`confirmed: true\`) is required to change ${label}.`), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    const targetEnabled = args?.enabled;
    if (allowEnable ? typeof targetEnabled !== 'boolean' : targetEnabled !== false) {
      throw Object.assign(
        new Error(
          allowEnable
            ? `MCP \`${actionName}\` requires a boolean \`enabled\` value (\`true\` or \`false\`).`
            : `MCP \`${actionName}\` only supports turning ${label} OFF (\`enabled: false\`).`,
        ),
        { code: `INVALID_${codePrefix}_SETTING` },
      );
    }
    const expectedAccountEpoch = args?.expected_account_epoch;
    if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
      throw Object.assign(new Error(`Expected account snapshot (\`expected_account_epoch\`) is required to change ${label}.`), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    const expectedServerInstanceId = args?.expected_server_instance_id;
    if (typeof expectedServerInstanceId !== 'string' || !expectedServerInstanceId) {
      throw Object.assign(new Error(`Expected MCP server snapshot (\`expected_server_instance_id\`) is required to change ${label}.`), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    if (expectedServerInstanceId !== serverInstanceId) {
      const msg = 'MCP server reconnected since this panel loaded. Review the active account and try again.';
      return {
        isError: true,
        content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    const { st, epoch, epochKnown } = historyAccountEpoch();
    if (!st.signedIn) {
      const msg = `Not signed in to Google Gemini, so ${label} cannot be changed.`;
      return {
        isError: true,
        content: [{ type: 'text', text: `[MCP_AUTH_REQUIRED] ${msg}` }],
        structuredContent: buildAccountStructuredState({ settingsState, includeLoginUrl: false, errorMessage: msg }),
      };
    }
    if (!epochKnown) {
      throw Object.assign(new Error('Active Google account snapshot is unavailable; refresh the panel and try again.'), {
        code: `INVALID_${codePrefix}_CONFIRMATION`,
      });
    }
    if (epoch !== expectedAccountEpoch) {
      setSnapshot(null);
      return historyAccountChangedResult(`Active Google account changed before ${label} could be updated. Review the current account and try again.`, settingsState);
    }
    if (isBusy()) return historyBusyResult(settingsState);
    setBusy(true);
    try {
      const cred = await authManager.getValidCredential({ signal, ...(epochKnown ? { expectedAccountEpoch: epoch } : {}) });
      if (signal?.aborted) {
        throw Object.assign(new Error(`${label} update was cancelled.`), { code: `${codePrefix}_UPDATE_CANCELLED`, status: 499 });
      }
      const credEpochMismatch = Number.isSafeInteger(cred?.accountEpoch) && epochKnown && cred.accountEpoch !== epoch;
      const before = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !before.st.signedIn || !before.epochKnown || before.epoch !== epoch) {
        setSnapshot(null);
        return historyAccountChangedResult(`Active Google account changed before ${label} could be updated.`, settingsStore.readState());
      }
      const stop = memoryStopSignal(signal, PREFERENCE_WRITE_DEADLINE_MS);
      // Invalidate any cached snapshot as soon as we commit to dispatching the mutation
      // so an unconfirmed/timed-out write never leaves stale state behind.
      setSnapshot(null);
      let verified;
      try {
        await updateFn(cred.access, targetEnabled, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS });
      } catch (err) {
        throw failureFn(err, signal, stop, true);
      }
      if (signal?.aborted) {
        throw Object.assign(new Error(`${label} update was cancelled.`), { code: `${codePrefix}_UPDATE_CANCELLED`, status: 499 });
      }
      const mid = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !mid.st.signedIn || !mid.epochKnown || mid.epoch !== epoch) {
        setSnapshot(null);
        return historyAccountChangedResult(`Active Google account or connection route changed while updating ${label}. Verify the current account setting.`, settingsStore.readState());
      }
      try {
        verified = await fetchFn(cred.access, { signal: stop, timeoutMs: HISTORY_RPC_TIMEOUT_MS });
      } catch (err) {
        throw failureFn(err, signal, stop, true);
      }
      if (signal?.aborted) {
        throw Object.assign(new Error(`${label} update was cancelled.`), { code: `${codePrefix}_UPDATE_CANCELLED`, status: 499 });
      }
      const after = historyAccountEpoch();
      if (!historyDirectRouteActive() || credEpochMismatch || !after.st.signedIn || !after.epochKnown || after.epoch !== epoch) {
        setSnapshot(null);
        return historyAccountChangedResult(`Active Google account changed while updating ${label}.`, settingsStore.readState());
      }
      if (verified !== targetEnabled) {
        setSnapshot(
          typeof verified === 'boolean'
            ? { accountEpoch: epoch, enabled: verified, checkedAt: new Date(now()).toISOString() }
            : null,
        );
        throw Object.assign(new Error(`Google did not confirm the requested ${label} setting after read-back.`), {
          code: `${codePrefix}_UPDATE_UNCONFIRMED`,
          status: 502,
        });
      }
      const checkedAt = new Date(now()).toISOString();
      setSnapshot({ accountEpoch: epoch, enabled: verified, checkedAt });
      setAttempt({ accountEpoch: epoch, at: now() });
      const text = successText(verified);
      return {
        content: [{ type: 'text', text }],
        structuredContent: buildAccountStructuredState({
          settingsState: settingsStore.readState(),
          includeLoginUrl: false,
          notice: text,
          noticeKind: 'ok',
        }),
      };
    } finally {
      setBusy(false);
    }
  }

  async function handleSetHistory(args = {}, opts = {}) {
    return await handleSetPreference(
      {
        actionName: 'set_history',
        codePrefix: 'HISTORY',
        label: 'Gemini chat history',
        allowEnable: true,
        updateFn: historyUpdate,
        fetchFn: historyFetch,
        failureFn: historyFailure,
        isBusy: () => historyBusy,
        setBusy: (v) => { historyBusy = v; },
        setSnapshot: (v) => { historySnapshot = v; },
        setAttempt: (v) => { historyAttempt = v; },
        successText: (verified) =>
          verified === true
            ? 'Gemini chat history is now ON for the signed-in Google account.'
            : 'Gemini chat history is now OFF for the signed-in Google account. Google forces Auto model selection while History is off.',
      },
      args,
      opts,
    );
  }

  async function handleSetMemory(args = {}, opts = {}) {
    return await handleSetPreference(
      {
        actionName: 'set_memory',
        codePrefix: 'MEMORY',
        label: 'Gemini Memory',
        allowEnable: false,
        updateFn: memoryUpdate,
        fetchFn: memoryFetch,
        failureFn: memoryFailure,
        isBusy: () => memoryBusy,
        setBusy: (v) => { memoryBusy = v; },
        setSnapshot: (v) => { memorySnapshot = v; },
        setAttempt: (v) => { memoryAttempt = v; },
        successText: (verified) =>
          verified === false
            ? 'Gemini Memory (Personal Intelligence) is now OFF for the signed-in Google account.'
            : 'Gemini Memory (Personal Intelligence) is now ON for the signed-in Google account.',
      },
      args,
      opts,
    );
  }

  async function handleSetWatermark(args = {}, opts = {}) {
    return await handleSetPreference(
      {
        actionName: 'set_watermark',
        codePrefix: 'WATERMARK',
        label: 'Media Watermark',
        allowEnable: true,
        updateFn: watermarkUpdate,
        fetchFn: watermarkFetch,
        failureFn: watermarkFailure,
        isBusy: () => watermarkBusy,
        setBusy: (v) => { watermarkBusy = v; },
        setSnapshot: (v) => { watermarkSnapshot = v; },
        setAttempt: (v) => { watermarkAttempt = v; },
        successText: (verified) =>
          verified === false
            ? 'Media Watermark (visible corner logo) is now OFF for the signed-in Google account.'
            : 'Media Watermark (visible corner logo) is now ON for the signed-in Google account.',
      },
      args,
      opts,
    );
  }

  return {
    historyStatusSnapshot,
    memoryStatusSnapshot,
    watermarkStatusSnapshot,
    handleHistoryCheck,
    handlePrivacyCheck,
    handleSetPreference,
    handleSetHistory,
    handleSetMemory,
    handleSetWatermark,
  };
}
