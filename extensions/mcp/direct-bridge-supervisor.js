import { createDirectOpenAiBridge } from './direct-bridge.js';
import {
  computeAuthStoreId,
  isDirectBridgeRoutingTarget,
  resolveDirectBridgeConfigPath,
  readDirectBridgeConfig,
  ensureDirectBridgeConfig,
  setDirectBridgeAutoStart,
  probeDirectBridge,
} from './direct-bridge-config.js';

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * In-process lifecycle supervisor for the MCP Direct OpenAI Bridge.
 * Manages serialized single-flight lifecycle transitions, credential-store binding,
 * leader/follower coordination and desired-state reconciliation across MCP instances,
 * seamless follower takeover on leader exit, and clean shutdown without child processes.
 */
export function createDirectBridgeSupervisor({
  authManager,
  routingManager,
  configPath,
  env = process.env,
  version,
  followerPollMs = 3000,
  isBusy,
  onTurnStart,
  onTurnEnd,
  createBridge = createDirectOpenAiBridge,
  probeBridge = probeDirectBridge,
  ensureConfig = ensureDirectBridgeConfig,
  readConfig = readDirectBridgeConfig,
  setAutoStart = setDirectBridgeAutoStart,
} = {}) {
  const resolvedConfigPath = configPath ?? resolveDirectBridgeConfigPath({ env });
  const getExpectedAuthStoreId = () => computeAuthStoreId(authManager?.authPath || null);

  let mode = 'stopped';
  let bridge = null;
  let activeConfig = null;
  let watcherTimer = null;
  let tickInFlight = false;
  let disposed = false;
  let disposePromise = null;

  let queue = Promise.resolve();
  const runExclusive = (fn) => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  function hasAuthStoreMismatch(cfg, expectedAuthStoreId = getExpectedAuthStoreId()) {
    return Boolean(cfg?.authStoreId && expectedAuthStoreId && cfg.authStoreId !== expectedAuthStoreId);
  }

  function assertAuthStoreMatch(cfg, expectedAuthStoreId = getExpectedAuthStoreId()) {
    if (hasAuthStoreMismatch(cfg, expectedAuthStoreId)) {
      throw codedError(
        'DIRECT_BRIDGE_CREDENTIAL_MISMATCH',
        'Local Direct Bridge belongs to a different OAuth credential file (GEMINI_MCP_AUTH_PATH).',
      );
    }
  }

  function isDesiredRunning(cfg) {
    if (!cfg || cfg.autoStartInMcp !== true) return false;
    if (hasAuthStoreMismatch(cfg)) return false;
    if (routingManager && !isDirectBridgeRoutingTarget(routingManager.getStatus(), cfg)) {
      return false;
    }
    return true;
  }

  function clearWatcher() {
    if (watcherTimer !== null) {
      clearInterval(watcherTimer);
      watcherTimer = null;
    }
  }

  async function stopActiveBridge() {
    if (!bridge) return;
    const oldBridge = bridge;
    bridge = null;
    await oldBridge.stop().catch(() => {});
  }

  function startWatcher() {
    clearWatcher();
    if (disposed || (mode !== 'leader' && mode !== 'follower')) return;
    watcherTimer = setInterval(() => {
      if (disposed || tickInFlight || (mode !== 'leader' && mode !== 'follower')) return;
      tickInFlight = true;
      reconcileDesiredState()
        .catch(() => {})
        .finally(() => {
          tickInFlight = false;
        });
    }, followerPollMs);
    watcherTimer.unref?.();
  }

  async function ensureStartedImpl({ persistAutoStart = false } = {}) {
    if (disposed) {
      throw codedError('DIRECT_BRIDGE_DISPOSED', 'Direct Bridge supervisor has been disposed.');
    }

    const expectedAuthStoreId = getExpectedAuthStoreId();
    const cfg = ensureConfig(resolvedConfigPath, { authStoreId: expectedAuthStoreId });
    if (disposed) {
      throw codedError('DIRECT_BRIDGE_DISPOSED', 'Direct Bridge supervisor has been disposed.');
    }
    assertAuthStoreMatch(cfg, expectedAuthStoreId);

    const probeAuthStoreId = expectedAuthStoreId || cfg.authStoreId || null;

    if (
      mode === 'leader' &&
      bridge &&
      activeConfig?.port === cfg.port &&
      activeConfig?.bridgeId === cfg.bridgeId
    ) {
      const probe = await probeBridge({
        port: cfg.port,
        apiKey: cfg.apiKey,
        bridgeId: cfg.bridgeId,
        authStoreId: probeAuthStoreId,
        timeoutMs: 1200,
      });
      if (disposed) {
        throw codedError('DIRECT_BRIDGE_DISPOSED', 'Direct Bridge supervisor has been disposed.');
      }
      if (probe.running) {
        if (persistAutoStart) {
          setAutoStart(resolvedConfigPath, true);
        }
        startWatcher();
        return {
          mode: 'leader',
          running: true,
          port: cfg.port,
          url: probe.url,
          signedIn: probe.signedIn,
          routableModels: probe.routableModels,
          portConflict: false,
        };
      }
    }

    if (bridge) {
      await stopActiveBridge();
      mode = 'stopped';
      activeConfig = null;
      clearWatcher();
      if (disposed) {
        throw codedError('DIRECT_BRIDGE_DISPOSED', 'Direct Bridge supervisor has been disposed.');
      }
    }

    const candidate = createBridge({
      authManager,
      config: cfg,
      env,
      version,
      ...(isBusy !== undefined ? { isBusy } : {}),
      ...(onTurnStart !== undefined ? { onTurnStart } : {}),
      ...(onTurnEnd !== undefined ? { onTurnEnd } : {}),
    });

    try {
      const info = await candidate.start();
      if (disposed) {
        await candidate.stop().catch(() => {});
        throw codedError('DIRECT_BRIDGE_DISPOSED', 'Direct Bridge supervisor has been disposed.');
      }

      const probe = await probeBridge({
        port: info.port,
        apiKey: cfg.apiKey,
        bridgeId: cfg.bridgeId,
        authStoreId: probeAuthStoreId,
        timeoutMs: 1200,
      });
      if (disposed) {
        await candidate.stop().catch(() => {});
        throw codedError('DIRECT_BRIDGE_DISPOSED', 'Direct Bridge supervisor has been disposed.');
      }
      if (!probe.running) {
        await candidate.stop().catch(() => {});
        if (probe.portConflict) {
          clearWatcher();
          activeConfig = null;
          mode = 'conflict';
          throw codedError(
            'DIRECT_BRIDGE_PORT_CONFLICT',
            `Direct Bridge port ${info.port} is occupied by another process.`,
          );
        }
        throw codedError(
          'DIRECT_BRIDGE_PROBE_FAILED',
          `Direct Bridge failed health verification on port ${info.port}.`,
        );
      }

      if (persistAutoStart) {
        try {
          setAutoStart(resolvedConfigPath, true);
        } catch (persistErr) {
          await candidate.stop().catch(() => {});
          throw persistErr;
        }
      }

      bridge = candidate;
      mode = 'leader';
      activeConfig = {
        port: info.port,
        url: info.url,
        bridgeId: cfg.bridgeId,
      };
      startWatcher();

      return {
        mode: 'leader',
        running: true,
        port: info.port,
        url: info.url,
        signedIn: probe.signedIn,
        routableModels: probe.routableModels,
        portConflict: false,
      };
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        const probe = await probeBridge({
          port: cfg.port,
          apiKey: cfg.apiKey,
          bridgeId: cfg.bridgeId,
          authStoreId: probeAuthStoreId,
          timeoutMs: 1200,
        });
        if (disposed) {
          throw codedError('DIRECT_BRIDGE_DISPOSED', 'Direct Bridge supervisor has been disposed.');
        }
        if (probe.running) {
          if (persistAutoStart) {
            setAutoStart(resolvedConfigPath, true);
          }
          mode = 'follower';
          activeConfig = {
            port: cfg.port,
            url: probe.url,
            bridgeId: cfg.bridgeId,
          };
          startWatcher();
          return {
            mode: 'follower',
            running: true,
            port: cfg.port,
            url: probe.url,
            signedIn: probe.signedIn,
            routableModels: probe.routableModels,
            portConflict: false,
          };
        }
        clearWatcher();
        activeConfig = null;
        mode = 'conflict';
        throw codedError(
          'DIRECT_BRIDGE_PORT_CONFLICT',
          `Direct Bridge port ${cfg.port} is occupied by another process.`,
        );
      }
      throw err;
    }
  }

  async function reconcileDesiredStateImpl() {
    if (disposed || (mode !== 'leader' && mode !== 'follower')) {
      clearWatcher();
      return getState();
    }

    let cfg = null;
    try {
      cfg = readConfig(resolvedConfigPath);
    } catch {
      cfg = null;
    }

    if (!isDesiredRunning(cfg)) {
      clearWatcher();
      await stopActiveBridge();
      mode = 'stopped';
      activeConfig = null;
      return getState();
    }

    if (mode === 'leader') {
      if (activeConfig?.port !== cfg.port || activeConfig?.bridgeId !== cfg.bridgeId) {
        await ensureStartedImpl({ persistAutoStart: false }).catch(() => {});
      }
      return getState();
    }

    const probe = await probeBridge({
      port: cfg.port,
      apiKey: cfg.apiKey,
      bridgeId: cfg.bridgeId,
      authStoreId: getExpectedAuthStoreId() || cfg.authStoreId || null,
      timeoutMs: 1200,
    });
    if (disposed) {
      clearWatcher();
      return getState();
    }
    if (mode !== 'follower') {
      return getState();
    }
    if (probe.portConflict === true) {
      clearWatcher();
      mode = 'conflict';
      activeConfig = null;
      return getState();
    }
    if (!probe.running) {
      await ensureStartedImpl({ persistAutoStart: false }).catch(() => {});
    }
    return getState();
  }

  async function autoStartIfEnabledImpl() {
    if (disposed) {
      return { started: false, reason: 'disposed' };
    }
    let cfg;
    try {
      cfg = readConfig(resolvedConfigPath);
    } catch {
      return { started: false, reason: 'config_error' };
    }
    if (!cfg || cfg.autoStartInMcp !== true) {
      return { started: false, reason: 'disabled' };
    }
    if (hasAuthStoreMismatch(cfg)) {
      return { started: false, reason: 'credential_mismatch' };
    }
    if (!isDesiredRunning(cfg)) {
      return { started: false, reason: 'routing_disabled' };
    }
    const res = await ensureStartedImpl({ persistAutoStart: false });
    return { started: true, ...res };
  }

  async function disableAndStopImpl() {
    clearWatcher();
    try {
      setAutoStart(resolvedConfigPath, false);
    } catch {
      // Never skip stopping the active HTTP listener on persistence error.
    } finally {
      await stopActiveBridge();
      mode = 'stopped';
      activeConfig = null;
    }
  }

  function ensureStarted(options) {
    return runExclusive(() => ensureStartedImpl(options));
  }

  function autoStartIfEnabled() {
    return runExclusive(() => autoStartIfEnabledImpl());
  }

  function disableAndStop() {
    return runExclusive(() => disableAndStopImpl());
  }

  function reconcileDesiredState() {
    return runExclusive(() => reconcileDesiredStateImpl());
  }

  function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    clearWatcher();
    disposePromise = runExclusive(async () => {
      clearWatcher();
      await stopActiveBridge();
      mode = 'stopped';
      activeConfig = null;
    });
    return disposePromise;
  }

  function getState() {
    return {
      mode,
      running: mode === 'leader' || mode === 'follower',
      portConflict: mode === 'conflict',
      port: activeConfig?.port ?? null,
      url: activeConfig?.url ?? null,
      inProcessSupported: true,
    };
  }

  return {
    ensureStarted,
    autoStartIfEnabled,
    disableAndStop,
    reconcileDesiredState,
    dispose,
    getState,
  };
}
