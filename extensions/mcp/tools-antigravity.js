import {
  CONNECTION_MODE_GATEWAY,
  DEFAULT_WORKER_MODEL_AUTO,
} from './settings.js';
import {
  validateAntigravityGatewayUrl as defaultValidateAntigravityGatewayUrl,
} from './antigravity-routing.js';
import {
  DEFAULT_DIRECT_BRIDGE_PORT,
  computeAuthStoreId,
  isDirectBridgeRoutingTarget,
  probeDirectBridge as defaultProbeDirectBridge,
  readDirectBridgeConfig as defaultReadDirectBridgeConfig,
  resolveDirectBridgeConfigPath,
  setDirectBridgeAutoStart,
} from './direct-bridge-config.js';

export function createAntigravityUiActions({
  routingManager,
  settingsStore,
  serverInstanceId,
  gatewayConfigFingerprint,
  resolveRequestRoute,
  probeActiveGateway,
  assertRouteUnchanged,
  buildAccountStructuredState,
  formatFriendlyMcpError,
  loginCommand = 'npx mcp-gemini-app login',
  validateAntigravityGatewayUrl = defaultValidateAntigravityGatewayUrl,
  authManager,
  env = process.env,
  directBridgeConfigPath = resolveDirectBridgeConfigPath({ env }),
  probeDirectBridge = defaultProbeDirectBridge,
  readDirectBridgeConfig = defaultReadDirectBridgeConfig,
  directBridgeSupervisor = null,
}) {
  let lastDirectBridgeProbe = null;
  let lastUiRestartKind = null;

  function captureRoutingBootSnapshot() {
    try {
      const st = routingManager.getStatus();
      return {
        configCorrupt: Boolean(st.configCorrupt),
        enabled: Boolean(st.enabled),
        managedFingerprint: st.managedFingerprint || null,
        configuredUrl: st.configuredUrl || null,
        defaultModelId: st.defaultModelId || null,
        modelIdsKey: Array.isArray(st.modelIds) ? st.modelIds.join('\n') : '',
      };
    } catch {
      return {
        configCorrupt: false,
        enabled: false,
        managedFingerprint: null,
        configuredUrl: null,
        defaultModelId: null,
        modelIdsKey: '',
      };
    }
  }

  // Captured once when this MCP server process boots (i.e. when Antigravity starts),
  // so the UI only asks the user to restart when config.json actually differs from boot.
  const bootRoutingStatus = captureRoutingBootSnapshot();

  function readBridgeCfgSafely() {
    try {
      return readDirectBridgeConfig(directBridgeConfigPath);
    } catch {
      return null;
    }
  }

  async function refreshDirectBridgeState({ signal } = {}) {
    let cfg = null;
    try {
      cfg = readDirectBridgeConfig(directBridgeConfigPath);
    } catch (err) {
      lastDirectBridgeProbe = {
        configured: false,
        running: false,
        portConflict: false,
        port: DEFAULT_DIRECT_BRIDGE_PORT,
        url: null,
        signedIn: false,
        routableModels: [],
        error: err?.message || 'Direct bridge config is unreadable.',
      };
      return { cfg: null, probe: lastDirectBridgeProbe };
    }
    if (!cfg) {
      lastDirectBridgeProbe = {
        configured: false,
        running: false,
        portConflict: false,
        port: DEFAULT_DIRECT_BRIDGE_PORT,
        url: null,
        signedIn: false,
        routableModels: [],
      };
      return { cfg: null, probe: lastDirectBridgeProbe };
    }
    const expectedAuthStoreId = computeAuthStoreId(authManager?.authPath || null);
    const res = await probeDirectBridge({
      ...cfg,
      authStoreId: expectedAuthStoreId,
      timeoutMs: 1200,
      signal,
    });
    lastDirectBridgeProbe = {
      configured: true,
      running: Boolean(res?.running),
      portConflict: Boolean(res?.portConflict),
      port: cfg.port,
      url: res?.url ?? `http://127.0.0.1:${cfg.port}`,
      signedIn: Boolean(res?.signedIn),
      routableModels: Array.isArray(res?.routableModels) ? [...res.routableModels] : [],
      error: null,
    };
    return { cfg, probe: lastDirectBridgeProbe };
  }

  function antigravityRoutingSnapshot(settingsState = settingsStore.readState()) {
    const status = routingManager.getStatus();
    const profileName = settingsState?.profile || settingsStore.profile || 'default';
    const supported = Boolean(profileName === 'antigravity' || status.ownershipState !== 'unmanaged');
    if (!supported) {
      return { supported: false };
    }
    const gatewayFingerprint = gatewayConfigFingerprint(settingsState?.gateway) || null;
    let urlEligible = false;
    let urlErrorCode = null;
    let urlErrorMessage = null;
    if (settingsState?.gateway?.url) {
      try {
        validateAntigravityGatewayUrl(settingsState.gateway.url);
        urlEligible = true;
      } catch (err) {
        urlEligible = false;
        urlErrorCode = err?.code || 'INVALID_GATEWAY_URL';
        urlErrorMessage = err?.message || 'Gateway URL is not eligible for Antigravity routing.';
      }
    }
    const hasGatewayApiKey = Boolean(settingsState?.gateway?.apiKey);
    const gatewayModeActive = Boolean(!settingsState?.corrupt && settingsState?.connectionMode === CONNECTION_MODE_GATEWAY);
    const directModeActive = Boolean(!settingsState?.corrupt && settingsState?.connectionMode !== CONNECTION_MODE_GATEWAY);
    const directSignedIn = Boolean(authManager?.status?.()?.signedIn);
    const supState = directBridgeSupervisor?.getState?.() || null;
    const inProcessSupported = Boolean(supState?.inProcessSupported);
    const baseBridge = lastDirectBridgeProbe
      ? {
          checked: true,
          configured: Boolean(lastDirectBridgeProbe.configured),
          running: Boolean(lastDirectBridgeProbe.running),
          portConflict: Boolean(lastDirectBridgeProbe.portConflict),
          port: lastDirectBridgeProbe.port ?? DEFAULT_DIRECT_BRIDGE_PORT,
          url: lastDirectBridgeProbe.url ?? null,
          signedIn: Boolean(lastDirectBridgeProbe.signedIn),
          routableModels: Array.isArray(lastDirectBridgeProbe.routableModels)
            ? [...lastDirectBridgeProbe.routableModels]
            : [],
          error: lastDirectBridgeProbe.error ?? null,
        }
      : {
          checked: false,
          configured: false,
          running: false,
          portConflict: false,
          port: DEFAULT_DIRECT_BRIDGE_PORT,
          url: null,
          signedIn: false,
          routableModels: [],
          error: null,
        };
    let directBridge;
    if (supState) {
      const mode = supState.mode;
      const portConflict = Boolean(mode === 'conflict' || (!supState.running && baseBridge.portConflict));
      const running = mode === 'conflict'
        ? false
        : Boolean(supState.running || (mode === 'stopped' && baseBridge.running && !baseBridge.portConflict));
      const port = supState.port || baseBridge.port;
      const url = supState.url || (running ? baseBridge.url : null);
      directBridge = {
        ...baseBridge,
        inProcessSupported,
        mode,
        portConflict,
        running,
        port,
        url,
      };
    } else {
      directBridge = {
        ...baseBridge,
        inProcessSupported,
        mode: baseBridge.running ? 'external' : 'stopped',
      };
    }
    const bridgeCfg = readBridgeCfgSafely() || (Number.isInteger(directBridge.port) ? { port: directBridge.port } : null);
    const directBridgeTargetActive = isDirectBridgeRoutingTarget(status, bridgeCfg);
    const routingConfigHealthy =
      !status.configCorrupt &&
      !status.unmanagedConflict &&
      !status.externallyModified &&
      !status.ownershipCorrupt &&
      !status.ownershipMismatch;
    const canEnableGateway = Boolean(
      gatewayModeActive &&
      settingsState?.gateway?.url &&
      urlEligible &&
      hasGatewayApiKey &&
      routingConfigHealthy,
    );
    const baseEligible = Boolean(
      directModeActive &&
      directSignedIn &&
      routingConfigHealthy,
    );
    const canEnableDirect = inProcessSupported
      ? baseEligible
      : Boolean(baseEligible && directBridge.running && directBridge.signedIn && directBridge.routableModels.length > 0);
    const canEnable = Boolean(canEnableGateway || canEnableDirect);
    const currentModelIdsKey = Array.isArray(status.modelIds) ? status.modelIds.join('\n') : '';
    const changedSinceBoot = Boolean(
      !status.configCorrupt && (
        bootRoutingStatus.configCorrupt ||
        Boolean(status.enabled) !== bootRoutingStatus.enabled ||
        (status.managedFingerprint || null) !== bootRoutingStatus.managedFingerprint ||
        (status.configuredUrl || null) !== bootRoutingStatus.configuredUrl ||
        (status.defaultModelId || null) !== bootRoutingStatus.defaultModelId ||
        currentModelIdsKey !== bootRoutingStatus.modelIdsKey
      ),
    );
    const restartRequired = changedSinceBoot;
    const restartKind = restartRequired
      ? (
          lastUiRestartKind && ((lastUiRestartKind === 'disabled') === !status.enabled)
            ? lastUiRestartKind
            : (status.enabled ? (bootRoutingStatus.enabled ? 'synced' : 'enabled') : 'disabled')
        )
      : null;
    if (!restartRequired) {
      lastUiRestartKind = null;
    }
    const modeSwitchLocked = Boolean(profileName === 'antigravity' && status.managedByPlugin);
    return {
      supported: true,
      ...status,
      gatewayFingerprint,
      canEnable,
      urlEligible,
      urlErrorCode,
      urlErrorMessage,
      hasGatewayApiKey,
      gatewayModeActive,
      directModeActive,
      directBridge,
      directBridgeTargetActive,
      modeSwitchLocked,
      restartRequired,
      restartKind,
    };
  }

  async function handleRefreshAntigravityRouting(args = {}, { signal } = {}) {
    const settingsState = settingsStore.readState();
    if (!settingsState?.corrupt && settingsState?.connectionMode !== CONNECTION_MODE_GATEWAY) {
      await refreshDirectBridgeState({ signal });
    }
    const structuredContent = buildAccountStructuredState({ includeLoginUrl: true });
    const agy = antigravityRoutingSnapshot(settingsState);
    structuredContent.antigravityRouting = agy;
    return {
      content: [
        {
          type: 'text',
          text: agy.enabled
            ? `Antigravity Gateway routing is configured (${agy.configuredUrl || 'unknown URL'}).`
            : 'Antigravity Gateway routing is disabled.',
        },
      ],
      structuredContent,
    };
  }

  async function handleEnableAntigravityRouting(args = {}, { signal } = {}) {
    if (args?.confirmed !== true) {
      throw Object.assign(
        new Error('Explicit user confirmation (`confirmed: true`) is required before writing ~/.gemini/config/config.json.'),
        { code: 'ANTIGRAVITY_CONFIRMATION_REQUIRED' },
      );
    }
    if (
      args?.expected_server_instance_id !== undefined &&
      args.expected_server_instance_id !== serverInstanceId
    ) {
      const msg = '[ANTIGRAVITY_STATE_CHANGED] MCP server reconnected since this panel loaded. Review Antigravity routing and try again.';
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent,
      };
    }
    const settingsState = settingsStore.readState();
    if (settingsState.corrupt) {
      const code = settingsState.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
      throw Object.assign(
        new Error(settingsState.errorMessage || 'Settings file is unreadable or corrupt; reset settings first.'),
        { code },
      );
    }
    if (
      args?.expected_connection_mode !== undefined &&
      args.expected_connection_mode !== settingsState.connectionMode
    ) {
      const msg = '[ANTIGRAVITY_STATE_CHANGED] Connection mode changed since confirmation. Review Antigravity routing and try again.';
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent,
      };
    }
    if (settingsState.connectionMode !== CONNECTION_MODE_GATEWAY) {
      const initialAuthStatus = authManager?.status?.() || null;
      if (
        typeof args?.expected_account_epoch === 'number' &&
        Number.isSafeInteger(initialAuthStatus?.accountEpoch) &&
        args.expected_account_epoch !== initialAuthStatus.accountEpoch
      ) {
        const msg = '[ANTIGRAVITY_STATE_CHANGED] Active Google account changed since confirmation. Review Antigravity routing and try again.';
        const structuredContent = buildAccountStructuredState({
          errorMessage: msg,
          includeLoginUrl: true,
        });
        structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent,
        };
      }
      if (!initialAuthStatus?.signedIn) {
        throw Object.assign(
          new Error(`Sign in to Google Gemini first (run \`${loginCommand}\` or sign in via the Gemini App panel) before enabling Antigravity routing.`),
          { code: 'MCP_AUTH_REQUIRED', status: 401 },
        );
      }
      const initialAccountEpoch = Number.isSafeInteger(initialAuthStatus?.accountEpoch)
        ? initialAuthStatus.accountEpoch
        : null;
      const wasDirectTargetBefore = isDirectBridgeRoutingTarget(
        routingManager.getStatus(),
        readBridgeCfgSafely(),
      );
      const rollbackDirectBridge = async () => {
        if (directBridgeSupervisor && !wasDirectTargetBefore) {
          await directBridgeSupervisor.disableAndStop().catch(() => {});
        }
      };
      if (directBridgeSupervisor) {
        try {
          await directBridgeSupervisor.ensureStarted({ persistAutoStart: true });
        } catch (err) {
          await rollbackDirectBridge();
          const msg = err?.code ? `[${err.code}] ${err.message}` : (err?.message || 'Failed to start Local Direct Bridge.');
          const structuredContent = buildAccountStructuredState({
            errorMessage: msg,
            includeLoginUrl: true,
          });
          structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
          return {
            isError: true,
            content: [{ type: 'text', text: msg }],
            structuredContent,
          };
        }
      }
      const { cfg } = await refreshDirectBridgeState({ signal });
      if (signal?.aborted) {
        await rollbackDirectBridge();
        throw Object.assign(new Error('Request aborted.'), { code: 'ABORT_ERR', name: 'AbortError' });
      }
      const latestSettings = settingsStore.readState();
      const latestAuthStatus = authManager?.status?.() || null;
      const latestAccountEpoch = Number.isSafeInteger(latestAuthStatus?.accountEpoch)
        ? latestAuthStatus.accountEpoch
        : null;
      const modeChanged =
        latestSettings.corrupt || latestSettings.connectionMode === CONNECTION_MODE_GATEWAY;
      const accountChanged =
        !latestAuthStatus?.signedIn ||
        (initialAccountEpoch !== null && latestAccountEpoch !== initialAccountEpoch);
      if (modeChanged || accountChanged) {
        await rollbackDirectBridge();
        const msg = modeChanged
          ? '[ANTIGRAVITY_STATE_CHANGED] Connection mode changed while preparing Local Direct Bridge. Review Antigravity routing and try again.'
          : '[ANTIGRAVITY_STATE_CHANGED] Active Google account changed while preparing Local Direct Bridge. Review Antigravity routing and try again.';
        const structuredContent = buildAccountStructuredState({
          errorMessage: msg,
          includeLoginUrl: true,
        });
        structuredContent.antigravityRouting = antigravityRoutingSnapshot(latestSettings);
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent,
        };
      }
      if (!cfg || !lastDirectBridgeProbe?.running) {
        await rollbackDirectBridge();
        if (lastDirectBridgeProbe?.portConflict) {
          const text = `[DIRECT_BRIDGE_PORT_CONFLICT] Port ${lastDirectBridgeProbe.port} is already in use by another process. Start the local bridge on another port with \`npx -y mcp-gemini-app proxy --port <n>\`.`;
          const structuredContent = buildAccountStructuredState({
            errorMessage: text,
            includeLoginUrl: true,
          });
          structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
          return {
            isError: true,
            content: [{ type: 'text', text }],
            structuredContent,
          };
        }
        const detail = lastDirectBridgeProbe?.error ? `${lastDirectBridgeProbe.error} ` : '';
        const text = `[DIRECT_BRIDGE_NOT_RUNNING] ${detail}Start the local bridge with \`npx -y mcp-gemini-app proxy\` first.`;
        const structuredContent = buildAccountStructuredState({
          errorMessage: text,
          includeLoginUrl: true,
        });
        structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
        return {
          isError: true,
          content: [{ type: 'text', text }],
          structuredContent,
        };
      }
      if (!lastDirectBridgeProbe.signedIn) {
        await rollbackDirectBridge();
        const text = `[MCP_AUTH_REQUIRED] Local Direct Bridge is not signed in. Sign in first with \`${loginCommand}\`.`;
        const structuredContent = buildAccountStructuredState({
          errorMessage: text,
          includeLoginUrl: true,
        });
        structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
        return {
          isError: true,
          content: [{ type: 'text', text }],
          structuredContent,
        };
      }
      if (!lastDirectBridgeProbe.routableModels.length) {
        await rollbackDirectBridge();
        const text = '[NO_ROUTABLE_GATEWAY_MODELS] Local Direct Bridge reports zero routable models available right now.';
        const structuredContent = buildAccountStructuredState({
          errorMessage: text,
          includeLoginUrl: true,
        });
        structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
        return {
          isError: true,
          content: [{ type: 'text', text }],
          structuredContent,
        };
      }
      const wasAlreadyEnabled = Boolean(routingManager.getStatus().enabled);
      let enabledRes;
      try {
        enabledRes = routingManager.enable({
          url: lastDirectBridgeProbe.url,
          apiKey: cfg.apiKey,
          routableModels: lastDirectBridgeProbe.routableModels,
          expectedManagedFingerprint:
            typeof args?.expected_managed_fingerprint === 'string' ? args.expected_managed_fingerprint : undefined,
          expectedOwnershipState:
            typeof args?.expected_ownership_state === 'string' ? args.expected_ownership_state : undefined,
        });
      } catch (err) {
        await rollbackDirectBridge();
        const msg = err?.code ? `[${err.code}] ${err.message}` : (err?.message || 'Failed to update Antigravity config.json.');
        const structuredContent = buildAccountStructuredState({
          errorMessage: msg,
          includeLoginUrl: true,
        });
        structuredContent.antigravityRouting = antigravityRoutingSnapshot(settingsState);
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent,
        };
      }
      lastUiRestartKind = wasAlreadyEnabled ? 'synced' : 'enabled';
      const agySnap = antigravityRoutingSnapshot(settingsState);
      const modelCount = enabledRes.status.modelIds.length;
      const defaultId = enabledRes.status.defaultModelId || 'auto';
      const notice = agySnap.restartRequired
        ? `Antigravity model routing configured for Local Direct Bridge (${modelCount} model(s), default: ${defaultId}). Restart Antigravity to apply.`
        : `Antigravity model routing is already up to date for Local Direct Bridge (${modelCount} model(s), default: ${defaultId}).`;
      const structuredContent = buildAccountStructuredState({
        notice,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = agySnap;
      return {
        content: [{ type: 'text', text: notice }],
        structuredContent,
      };
    }
    if (!settingsState.gateway?.url) {
      throw Object.assign(
        new Error('Configure and save your Gateway URL before enabling Antigravity model routing.'),
        { code: 'GATEWAY_NOT_CONFIGURED' },
      );
    }
    if (!settingsState.gateway?.apiKey) {
      throw Object.assign(
        new Error('Save a Gateway API key (a dedicated revocable key is recommended) before enabling Antigravity model routing.'),
        { code: 'ANTIGRAVITY_API_KEY_REQUIRED' },
      );
    }
    // Validate Antigravity's stricter URL policy (HTTPS or loopback HTTP) before probing.
    validateAntigravityGatewayUrl(settingsState.gateway.url);
    const route = resolveRequestRoute(settingsState);
    if (
      args?.expected_gateway_fingerprint !== undefined &&
      args.expected_gateway_fingerprint !== route.gateway.fingerprint
    ) {
      const msg = '[ANTIGRAVITY_STATE_CHANGED] Gateway configuration changed since confirmation. Review Antigravity routing and try again.';
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent,
      };
    }
    let probe;
    try {
      probe = await probeActiveGateway({ gw: route.gateway, signal, timeoutMs: 10_000 });
    } catch (err) {
      if (signal?.aborted) throw err;
      const friendly = formatFriendlyMcpError(err, loginCommand);
      const structuredContent = buildAccountStructuredState({
        gatewayError: friendly,
        errorMessage: `Cannot enable Antigravity routing because the Gateway check failed: ${friendly}`,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: structuredContent.errorMessage }],
        structuredContent,
      };
    }
    assertRouteUnchanged(route);
    if (probe.mcpQuotaStatus === 'unavailable') {
      const text = '[GATEWAY_ELIGIBILITY_UNAVAILABLE] Cannot verify live Gateway model eligibility because /mcp returned an error or timed out. Retry after the Gateway is healthy.';
      const structuredContent = buildAccountStructuredState({
        gatewayProbe: probe,
        errorMessage: text,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text }],
        structuredContent,
      };
    }
    if (probe.mcpQuotaStatus === 'legacy_ok' && (probe.quotaParsed?.ready === false || probe.quotaParsed?.eligibleAccounts === 0)) {
      const text = '[NO_ROUTABLE_GATEWAY_MODELS] The Gateway reports zero ready accounts right now. Sign in and verify at least one account on the Gateway before enabling Antigravity routing.';
      const structuredContent = buildAccountStructuredState({
        gatewayProbe: probe,
        errorMessage: text,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text }],
        structuredContent,
      };
    }
    const wasAlreadyEnabled = Boolean(routingManager.getStatus().enabled);
    let enabledRes;
    try {
      enabledRes = routingManager.enable({
        url: route.gateway.url,
        apiKey: route.gateway.apiKey,
        routableModels: Array.isArray(probe.routableModels) ? probe.routableModels : null,
        discoveredModels: Array.isArray(probe.models) ? probe.models : [],
        preferredDefaultModel:
          route.gateway.defaultModel && route.gateway.defaultModel !== DEFAULT_WORKER_MODEL_AUTO
            ? route.gateway.defaultModel
            : null,
        expectedManagedFingerprint: typeof args?.expected_managed_fingerprint === 'string' ? args.expected_managed_fingerprint : undefined,
        expectedOwnershipState: typeof args?.expected_ownership_state === 'string' ? args.expected_ownership_state : undefined,
      });
    } catch (err) {
      const msg = err?.code ? `[${err.code}] ${err.message}` : (err?.message || 'Failed to update Antigravity config.json.');
      const structuredContent = buildAccountStructuredState({
        gatewayProbe: probe,
        errorMessage: msg,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent,
      };
    }
    if (directBridgeSupervisor) {
      await directBridgeSupervisor.disableAndStop().catch(() => {});
    } else {
      try {
        setDirectBridgeAutoStart(directBridgeConfigPath, false);
      } catch {}
    }
    lastDirectBridgeProbe = null;
    lastUiRestartKind = wasAlreadyEnabled ? 'synced' : 'enabled';
    const agySnap = antigravityRoutingSnapshot();
    const modelCount = enabledRes.status.modelIds.length;
    const defaultId = enabledRes.status.defaultModelId || 'auto';
    const notice = agySnap.restartRequired
      ? `Antigravity model routing configured (${modelCount} model(s), default: ${defaultId}). Restart Antigravity to apply.`
      : `Antigravity model routing is already up to date (${modelCount} model(s), default: ${defaultId}).`;
    const structuredContent = buildAccountStructuredState({
      gatewayProbe: probe,
      notice,
      noticeKind: 'ok',
      includeLoginUrl: true,
    });
    structuredContent.antigravityRouting = agySnap;
    return {
      content: [{ type: 'text', text: notice }],
      structuredContent,
    };
  }

  async function handleDisableAntigravityRouting(args = {}, { signal } = {}) {
    const force = args?.force === true;
    if (force && args?.confirmed !== true) {
      throw Object.assign(
        new Error('Explicit user confirmation (`confirmed: true`) is required for Force Restore.'),
        { code: 'ANTIGRAVITY_CONFIRMATION_REQUIRED' },
      );
    }
    if (
      args?.expected_server_instance_id !== undefined &&
      args.expected_server_instance_id !== serverInstanceId
    ) {
      const msg = '[ANTIGRAVITY_STATE_CHANGED] MCP server reconnected since this panel loaded. Review Antigravity routing and try again.';
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent,
      };
    }
    const beforeStatus = routingManager.getStatus();
    const bridgeCfg = readBridgeCfgSafely();
    const wasDirectBridge = Boolean(bridgeCfg && beforeStatus.configuredUrl === `http://127.0.0.1:${bridgeCfg.port}`);
    let disabledRes;
    try {
      disabledRes = routingManager.disable({
        force,
        expectedManagedFingerprint: typeof args?.expected_managed_fingerprint === 'string' ? args.expected_managed_fingerprint : undefined,
        expectedOwnershipState: typeof args?.expected_ownership_state === 'string' ? args.expected_ownership_state : undefined,
      });
    } catch (err) {
      const msg = err?.code ? `[${err.code}] ${err.message}` : (err?.message || 'Failed to restore Antigravity config.json.');
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = antigravityRoutingSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent,
      };
    }
    const latestBridgeCfg = readBridgeCfgSafely();
    const isDirectContext = wasDirectBridge || settingsStore.readState().connectionMode !== CONNECTION_MODE_GATEWAY;
    const bridgeStillActiveOrAutoStart = Boolean(
      directBridgeSupervisor?.getState?.()?.running || latestBridgeCfg?.autoStartInMcp === true,
    );
    if (isDirectContext && (!disabledRes.alreadyDisabled || bridgeStillActiveOrAutoStart)) {
      if (directBridgeSupervisor) {
        await directBridgeSupervisor.disableAndStop().catch(() => {});
      } else {
        try {
          setDirectBridgeAutoStart(directBridgeConfigPath, false);
        } catch {}
      }
      lastDirectBridgeProbe = null;
    }
    if (!disabledRes.alreadyDisabled) {
      lastUiRestartKind = 'disabled';
    }
    const agySnap = antigravityRoutingSnapshot();
    const notice = disabledRes.alreadyDisabled
      ? 'Antigravity Gateway routing is already disabled.'
      : (agySnap.restartRequired
          ? 'Antigravity Gateway routing disabled and previous config restored. Restart Antigravity to apply.'
          : 'Antigravity Gateway routing disabled and previous config restored.');
    const structuredContent = buildAccountStructuredState({
      notice,
      noticeKind: disabledRes.alreadyDisabled ? 'info' : 'ok',
      includeLoginUrl: true,
    });
    structuredContent.antigravityRouting = agySnap;
    return {
      content: [{ type: 'text', text: notice }],
      structuredContent,
    };
  }

  return {
    antigravityRoutingSnapshot,
    handleRefreshAntigravityRouting,
    handleEnableAntigravityRouting,
    handleDisableAntigravityRouting,
  };
}
