import {
  ALLOWED_WORKER_DEFAULT_MODELS,
  CONNECTION_MODE_GATEWAY,
  DEFAULT_WORKER_MODEL_AUTO,
  FEATURE_DEFINITIONS,
  normalizeConnectionMode,
} from './settings.js';
import { formatFriendlyMcpError } from './tools-definitions.js';

export function createAccountUiActionHandler({
  authManager,
  settingsStore,
  serverInstanceId,
  loginCommand = 'npx mcp-gemini-app login',
  checkUpdates,
  enabledToolsSignature,
  emitToolsChanged,
  isGatewayModeActive,
  assertDirectAccountActionAllowed,
  probeActiveGateway,
  clearLastGatewayProbe,
  buildAccountStructuredState,
  fetchLiveQuotaSnapshot,
  runAccountLogin,
  handleGeminiAccount,
  historyStatusSnapshot,
  memoryStatusSnapshot,
  watermarkStatusSnapshot,
  handleHistoryCheck,
  handlePrivacyCheck,
  handleSetHistory,
  handleSetMemory,
  handleSetWatermark,
  conversationsStatusSnapshot,
  clearConversationsSnapshot,
  handleCountConversations,
  handleClearAllConversations,
  antigravityRoutingSnapshot,
  handleRefreshAntigravityRouting,
  handleEnableAntigravityRouting,
  handleDisableAntigravityRouting,
  conversationAutoCleanup,
  autoCleanupAccountId,
}) {
  function checkAntigravityModeSwitchLock(currentState) {
    const agy = antigravityRoutingSnapshot(currentState);
    if (agy?.supported === true && agy.modeSwitchLocked === true) {
      const msg = '[ANTIGRAVITY_ROUTING_ACTIVE] Antigravity Global Model Routing is currently active. Click Disable & Restore before switching connection mode.';
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: true,
      });
      structuredContent.antigravityRouting = agy;
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent,
      };
    }
    return null;
  }

  async function runAccountUiAction(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : '';
    if (![
      'poll',
      'refresh_quota',
      'login',
      'complete_callback',
      'cancel_login',
      'logout',
      'accept_terms',
      'set_feature',
      'set_default_model',
      'reset_features',
      'set_connection_mode',
      'save_gateway_config',
      'test_gateway_connection',
      'clear_gateway_config',
      'check_history',
      'check_privacy',
      'set_history',
      'set_memory',
      'set_watermark',
      'count_conversations',
      'clear_all_conversations',
      'enable_antigravity_routing',
      'disable_antigravity_routing',
      'refresh_antigravity_routing',
    ].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account_ui_action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }
    if (action === 'refresh_antigravity_routing') return await handleRefreshAntigravityRouting(args, { signal });
    if (action === 'enable_antigravity_routing') return await handleEnableAntigravityRouting(args, { signal });
    if (action === 'disable_antigravity_routing') return await handleDisableAntigravityRouting(args, { signal });
    if (action === 'check_history') return await handleHistoryCheck({ signal });
    if (action === 'check_privacy') return await handlePrivacyCheck({ signal });
    if (action === 'set_history') return await handleSetHistory(args, { signal });
    if (action === 'set_memory') return await handleSetMemory(args, { signal });
    if (action === 'set_watermark') return await handleSetWatermark(args, { signal });
    if (action === 'count_conversations') return await handleCountConversations({ signal });
    if (action === 'clear_all_conversations') return await handleClearAllConversations(args, { signal });
    if (action === 'set_connection_mode') {
      const currentState = settingsStore.readState();
      const rawMode = typeof args?.connection_mode === 'string' ? args.connection_mode.trim() : args?.connection_mode;
      const targetMode = normalizeConnectionMode(rawMode);
      if (targetMode !== currentState.connectionMode) {
        const locked = checkAntigravityModeSwitchLock(currentState);
        if (locked) return locked;
      }
      const beforeSig = enabledToolsSignature();
      const next = settingsStore.setConnectionMode(targetMode);
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      let gatewayProbe;
      let gatewayError = null;
      if (next.connectionMode === CONNECTION_MODE_GATEWAY && next.gateway?.url) {
        try {
          gatewayProbe = await probeActiveGateway({ signal, timeoutMs: 10_000 });
        } catch (err) {
          if (signal?.aborted) throw err;
          gatewayProbe = undefined;
          gatewayError = formatFriendlyMcpError(err, loginCommand);
        }
      }
      const modeLabel = next.connectionMode === CONNECTION_MODE_GATEWAY ? 'Gateway' : 'Direct OAuth';
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        notice: gatewayError ? null : `Switched connection mode to ${modeLabel}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `Connection mode set to ${modeLabel}.` }],
        structuredContent,
      };
    }
    if (action === 'save_gateway_config') {
      const currentState = settingsStore.readState();
      if (currentState.connectionMode !== CONNECTION_MODE_GATEWAY) {
        const locked = checkAntigravityModeSwitchLock(currentState);
        if (locked) return locked;
      }
      const beforeSig = enabledToolsSignature();
      const rawUrl = typeof args?.gateway_url === 'string' ? args.gateway_url : '';
      const rawKey = typeof args?.gateway_api_key === 'string' ? args.gateway_api_key : '';
      const clearKey = args?.clear_api_key === true;
      const saved = settingsStore.setGatewayConfig({
        url: rawUrl,
        apiKey: rawKey.trim() ? rawKey : undefined,
        clearApiKey: clearKey,
        mode: CONNECTION_MODE_GATEWAY,
      });
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      clearLastGatewayProbe();
      const shouldTest = args?.test_connection !== false;
      let gatewayProbe;
      let gatewayError = null;
      if (shouldTest) {
        try {
          gatewayProbe = await probeActiveGateway({ signal, timeoutMs: 10_000 });
        } catch (err) {
          if (signal?.aborted) throw err;
          gatewayProbe = undefined;
          gatewayError = formatFriendlyMcpError(err, loginCommand);
        }
      }
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        notice: gatewayError
          ? null
          : shouldTest
            ? `Connected to Gateway (${saved.gateway.url}) · ${gatewayProbe.models.length} model(s).`
            : `Gateway settings saved (${saved.gateway.url}).`,
        noticeKind: 'ok',
        ...(gatewayError ? { errorMessage: `Gateway settings saved, but connection check failed: ${gatewayError}` } : {}),
        includeLoginUrl: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: gatewayError
              ? `Gateway settings saved (${saved.gateway.url}), but connection test failed: ${gatewayError}`
              : `Connected to Gateway (${saved.gateway.url}).`,
          },
        ],
        structuredContent,
      };
    }
    if (action === 'test_gateway_connection') {
      let gatewayProbe;
      let gatewayError = null;
      try {
        gatewayProbe = await probeActiveGateway({ signal, timeoutMs: 10_000 });
      } catch (err) {
        if (signal?.aborted) throw err;
        gatewayProbe = undefined;
        gatewayError = formatFriendlyMcpError(err, loginCommand);
      }
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        notice: gatewayError
          ? null
          : `Gateway connected (${gatewayProbe.url}) · ${gatewayProbe.models.length} model(s).`,
        noticeKind: 'ok',
        ...(gatewayError ? { errorMessage: gatewayError } : {}),
        includeLoginUrl: true,
      });
      return {
        content: [
          {
            type: 'text',
            text: gatewayError || `Gateway connected (${gatewayProbe.url}).`,
          },
        ],
        structuredContent,
      };
    }
    if (action === 'clear_gateway_config') {
      const beforeSig = enabledToolsSignature();
      clearLastGatewayProbe();
      settingsStore.clearGatewayConfig({ resetModeToDirect: false });
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const structuredContent = buildAccountStructuredState({
        gatewayProbe: null,
        notice: 'Gateway configuration cleared.',
        noticeKind: 'info',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: 'Gateway configuration cleared.' }],
        structuredContent,
      };
    }
    if (action === 'set_default_model') {
      const modelId = typeof args?.model === 'string' ? args.model.trim() : '';
      if (!modelId) {
        throw Object.assign(
          new Error(`Invalid default model. Supported values: ${ALLOWED_WORKER_DEFAULT_MODELS.join(', ')}`),
          { code: 'INVALID_MODEL' },
        );
      }
      if (isGatewayModeActive()) {
        const next = settingsStore.setGatewayDefaultModel(modelId);
        const savedGwModel = next.gateway?.defaultModel || DEFAULT_WORKER_MODEL_AUTO;
        const label = savedGwModel === DEFAULT_WORKER_MODEL_AUTO ? 'Auto (Gateway default)' : savedGwModel;
        const structuredContent = buildAccountStructuredState({
          notice: `Gateway default model set to ${label}.`,
          noticeKind: 'ok',
          includeLoginUrl: true,
        });
        return {
          content: [{ type: 'text', text: `Gateway default model is now ${label}.` }],
          structuredContent,
        };
      }
      const next = settingsStore.setDefaultModel(modelId);
      const label = next.defaultModel === DEFAULT_WORKER_MODEL_AUTO ? 'Auto (by plan)' : next.defaultModel;
      const structuredContent = buildAccountStructuredState({
        notice: `Worker default model set to ${label}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `Worker default model is now ${label}.` }],
        structuredContent,
      };
    }
    if (action === 'accept_terms') {
      assertDirectAccountActionAllowed('accept_terms');
      if (args?.confirmed !== true) {
        throw Object.assign(new Error('Explicit user confirmation (`confirmed: true`) is required to accept Gemini Terms of Service.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      const expectedAccountEpoch = args?.expected_account_epoch;
      if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
        throw Object.assign(new Error('Expected account snapshot (`expected_account_epoch`) is required to confirm Terms of Service acceptance.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      if (
        args?.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      if (typeof authManager.acceptTermsNow !== 'function') {
        throw Object.assign(new Error('Gemini Terms of Service acceptance is unavailable.'), {
          code: 'TOS_COMPLETION_FAILED',
        });
      }
      let receipt;
      try {
        receipt = await authManager.acceptTermsNow({ signal, expectedAccountEpoch });
      } catch (err) {
        if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
          const msg = 'Active Google account changed before Terms acceptance completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${err.code}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: receipt.version
          ? `Gemini Terms of Service accepted (v${receipt.version}).`
          : 'Gemini Terms of Service accepted.',
        noticeKind: 'ok',
      });
      return {
        content: [{ type: 'text', text: structuredContent.notice }],
        structuredContent,
      };
    }
    if (action === 'set_feature') {
      const featureId = typeof args?.feature === 'string' ? args.feature.trim() : '';
      const enabled = args?.enabled;
      const beforeSig = enabledToolsSignature();
      const next = settingsStore.setFeature(featureId, enabled);
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const def = FEATURE_DEFINITIONS.find((f) => f.id === featureId);
      const label = def ? def.label : featureId;
      const structuredContent = buildAccountStructuredState({
        notice: `${label} ${next.features[featureId] ? 'enabled' : 'disabled'}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `${label} is now ${next.features[featureId] ? 'enabled' : 'disabled'}.` }],
        structuredContent,
      };
    }
    if (action === 'reset_features') {
      const beforeSig = enabledToolsSignature();
      settingsStore.resetFeatures();
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const structuredContent = buildAccountStructuredState({
        notice: 'Feature settings reset to defaults.',
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: 'Feature settings reset to defaults.' }],
        structuredContent,
      };
    }
    if (action === 'login') {
      return await runAccountLogin({ acceptTerms: args?.accept_terms === true });
    }
    if (action === 'cancel_login') {
      const directState = assertDirectAccountActionAllowed('cancel_login');
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      authManager.cancelLogin?.(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
        settingsState: directState,
      });
      return { content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }], structuredContent };
    }
    if (action === 'complete_callback') {
      assertDirectAccountActionAllowed('complete_callback');
      if (typeof authManager.completeLoginCallback !== 'function') {
        throw Object.assign(new Error('Interactive OAuth callback completion is unavailable.'), {
          code: 'OAUTH_LOGIN_FAILED',
        });
      }
      const callbackUrl = typeof args?.callback_url === 'string' ? args.callback_url.trim() : '';
      if (!callbackUrl) {
        throw Object.assign(new Error('Invalid localhost redirect URL.'), { code: 'INVALID_CALLBACK_URL' });
      }
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      const flow = await authManager.completeLoginCallback(flowId, callbackUrl);
      if (flow?.state === 'failed' || flow?.state === 'expired' || flow?.state === 'cancelled') {
        const structuredContent = buildAccountStructuredState({
          errorMessage: flow.errorMessage || 'Google OAuth sign-in did not complete.',
        });
        return {
          isError: true,
          content: [{ type: 'text', text: structuredContent.errorMessage }],
          structuredContent,
        };
      }
      let quota = null;
      let quotaError = null;
      try {
        quota = await fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 });
      } catch (err) {
        if (!signal?.aborted) quotaError = formatFriendlyMcpError(err, loginCommand);
      }
      const afterState = settingsStore.readState();
      if (afterState.corrupt || afterState.connectionMode === CONNECTION_MODE_GATEWAY) {
        const structuredContent = buildAccountStructuredState({
          notice: 'Google OAuth sign-in completed in the background.',
          noticeKind: 'ok',
          settingsState: afterState,
        });
        return {
          content: [{ type: 'text', text: 'Google OAuth sign-in completed.' }],
          structuredContent,
        };
      }
      const stAfterLogin = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : {};
      const signedInNotice = stAfterLogin.accountEmail
        ? `Signed in to Google Gemini as ${stAfterLogin.accountEmail}.`
        : 'Signed in to Google Gemini.';
      const structuredContent = buildAccountStructuredState({
        quota,
        quotaError,
        quotaErrorEpoch: stAfterLogin.accountEpoch,
        notice: signedInNotice,
        noticeKind: 'ok',
        settingsState: afterState,
      });
      return {
        content: [{ type: 'text', text: `${signedInNotice} (${structuredContent.tierLabel}).` }],
        structuredContent,
      };
    }
    if (action === 'logout') {
      assertDirectAccountActionAllowed('logout');
      if (
        args?.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm sign-out again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      const expectedAccountEpoch = args?.expected_account_epoch;
      if (
        expectedAccountEpoch !== undefined &&
        (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0)
      ) {
        throw Object.assign(new Error('Invalid expected account snapshot (`expected_account_epoch`) for sign-out.'), {
          code: 'INVALID_ACCOUNT_SNAPSHOT',
        });
      }
      const st = typeof authManager.status === 'function' ? authManager.status() : { signedIn: false };
      if (st.readOnlyExternal) {
        const msg = 'Cannot sign out of a read-only external auth file (GEMINI_MCP_AUTH_PATH).';
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      try {
        authManager.logout?.(
          expectedAccountEpoch !== undefined ? { expectedAccountEpoch } : undefined,
        );
      } catch (err) {
        if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
          const msg =
            err.code === 'OAUTH_LOGGED_OUT'
              ? 'Google Gemini session was already signed out.'
              : 'Active Google account changed before sign-out completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${err.code}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: 'Signed out of Google Gemini.',
        noticeKind: 'info',
      });
      clearConversationsSnapshot();
      conversationAutoCleanup.removeAccount(autoCleanupAccountId(st));
      return {
        content: [{ type: 'text', text: 'Signed out of Google Gemini.' }],
        structuredContent,
      };
    }
    if (action === 'refresh_quota') {
      return await handleGeminiAccount({ action: 'refresh_quota' }, { signal });
    }
    // action === 'poll'
    const structuredContent = buildAccountStructuredState({ includeLoginUrl: true });
    return {
      content: [
        {
          type: 'text',
          text: structuredContent.connectionMode === CONNECTION_MODE_GATEWAY
            ? (structuredContent.gateway?.connected ? 'Gateway connected.' : 'Gateway mode active.')
            : (structuredContent.signedIn ? 'Signed in.' : 'Not signed in.'),
        },
      ],
      structuredContent,
    };
  }

  // App-only boundary: every `gemini_account_ui_action` result carries the in-memory
  // Gemini History snapshot and Antigravity config.json routing state for the panel UI.
  // Ordinary model-callable tools (`gemini_account`, `gemini_quota`, generation tools) never include them.
  async function handleGeminiAccountUiAction(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' ? args.action.trim() : '';
    if (action === 'check_updates') {
      if (args.manual !== undefined && typeof args.manual !== 'boolean') {
        throw Object.assign(new Error('Invalid `manual` flag: expected a boolean.'), { code: 'INVALID_ARGUMENTS' });
      }
      const update = await checkUpdates({ manual: args.manual === true });
      return { content: [], structuredContent: { update } };
    }
    const result = await runAccountUiAction(args, { signal });
    if (
      result &&
      typeof result === 'object' &&
      result.structuredContent &&
      typeof result.structuredContent === 'object'
    ) {
      const next = { ...result.structuredContent };
      if (!Object.hasOwn(next, 'history')) next.history = historyStatusSnapshot();
      if (!Object.hasOwn(next, 'memory')) next.memory = memoryStatusSnapshot();
      if (!Object.hasOwn(next, 'watermark')) next.watermark = watermarkStatusSnapshot();
      if (!Object.hasOwn(next, 'conversations')) next.conversations = conversationsStatusSnapshot();
      if (!Object.hasOwn(next, 'antigravityRouting')) next.antigravityRouting = antigravityRoutingSnapshot();
      result.structuredContent = next;
    }
    return result;
  }

  return {
    checkAntigravityModeSwitchLock,
    runAccountUiAction,
    handleGeminiAccountUiAction,
  };
}
