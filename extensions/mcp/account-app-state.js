export const ACCOUNT_APP_STATE_JS = `  function applyStructured(data, seq) {
    if (disposed || !data || typeof data !== 'object') return false;
    const incomingServerId = typeof data.serverInstanceId === 'string' && data.serverInstanceId ? data.serverInstanceId : null;
    if (typeof data.stateSeq === 'number') {
      if (incomingServerId && state.serverInstanceId && incomingServerId !== state.serverInstanceId) {
        lastServerSeq = 0;
      }
      if (data.stateSeq < lastServerSeq) return false;
      lastServerSeq = data.stateSeq;
    } else {
      if (seq !== undefined && seq < snapshotSeq) return false;
      if (seq !== undefined) snapshotSeq = seq;
    }

    const prevFlowId = state.pendingLogin && state.pendingLogin.flowId;
    const prevFlowState = state.pendingLogin && state.pendingLogin.state;
    const prevEpoch = state.accountEpoch;
    const prevServerId = state.serverInstanceId;
    const prevMode = state.connectionMode;
    const prevGwUrl = state.gateway && state.gateway.url;
    const wasPending = prevFlowState === 'pending' || prevFlowState === 'finalizing';
    const wasSignedIn = state.signedIn;

    state.loading = false;
    if (data.connectionMode === 'direct' || data.connectionMode === 'gateway') {
      state.connectionMode = data.connectionMode;
    }
    if (data.gateway && typeof data.gateway === 'object') {
      state.gateway = {
        configured: Boolean(data.gateway.configured),
        url: typeof data.gateway.url === 'string' && data.gateway.url ? data.gateway.url : null,
        hasApiKey: Boolean(data.gateway.hasApiKey),
        apiKeyMask: typeof data.gateway.apiKeyMask === 'string' && data.gateway.apiKeyMask ? data.gateway.apiKeyMask : null,
        defaultModel: typeof data.gateway.defaultModel === 'string' && data.gateway.defaultModel ? data.gateway.defaultModel : 'auto',
        autoResolvedModel: typeof data.gateway.autoResolvedModel === 'string' && data.gateway.autoResolvedModel ? data.gateway.autoResolvedModel : null,
        connected: Boolean(data.gateway.connected),
        models: Array.isArray(data.gateway.models) ? data.gateway.models : [],
        mcpAvailable: typeof data.gateway.mcpAvailable === 'boolean' ? data.gateway.mcpAvailable : null,
        mcpNote: typeof data.gateway.mcpNote === 'string' && data.gateway.mcpNote ? data.gateway.mcpNote : null,
        quotaParsed: data.gateway.quotaParsed && typeof data.gateway.quotaParsed === 'object' ? data.gateway.quotaParsed : null,
        quotaUpdatedAt: typeof data.gateway.quotaUpdatedAt === 'string' && data.gateway.quotaUpdatedAt ? data.gateway.quotaUpdatedAt : null,
        error: typeof data.gateway.error === 'string' && data.gateway.error ? data.gateway.error : null,
      };
      if (!state.gatewayDirty || state.gateway.url !== prevGwUrl) {
        state.gatewayUrlInput = state.gateway.url || '';
        if (state.gateway.url !== prevGwUrl) {
          state.gatewayApiKeyInput = '';
          state.gatewayClearApiKey = false;
          state.showGatewayApiKey = false;
        }
        state.gatewayDirty = false;
      }
      if (state.confirmClearGatewaySnapshot && !clearGatewaySnapshotMatchesCurrent(state.confirmClearGatewaySnapshot)) {
        state.confirmClearGatewaySnapshot = null;
      }
      if (state.gateway.connected && state.gateway.quotaUpdatedAt) {
        const syncedMs = Date.parse(state.gateway.quotaUpdatedAt);
        if (Number.isFinite(syncedMs)) lastGatewayQuotaSyncedAt = syncedMs;
      } else if (!state.gateway.configured || !state.gateway.connected) {
        lastGatewayQuotaSyncedAt = 0;
      }
    }
    if (typeof data.directAccountPreserved === 'boolean') {
      state.directAccountPreserved = data.directAccountPreserved;
    } else if (typeof data.signedIn === 'boolean') {
      state.directAccountPreserved = data.signedIn;
    }
    if (typeof data.signedIn === 'boolean') state.signedIn = data.signedIn;
    if (typeof data.readOnlyExternal === 'boolean') state.readOnlyExternal = data.readOnlyExternal;
    if (incomingServerId) state.serverInstanceId = incomingServerId;
    if (typeof data.accountEpoch === 'number') state.accountEpoch = data.accountEpoch;
    if ('accountEmail' in data) state.accountEmail = typeof data.accountEmail === 'string' && data.accountEmail ? data.accountEmail : null;
    if (typeof data.termsAccepted === 'boolean') state.termsAccepted = data.termsAccepted;
    if ('termsVersion' in data) state.termsVersion = typeof data.termsVersion === 'number' ? data.termsVersion : null;
    if (typeof data.subscriptionTier === 'string') state.subscriptionTier = data.subscriptionTier;
    if (typeof data.tierLabel === 'string') state.tierLabel = data.tierLabel;
    if (typeof data.tierConfirmed === 'boolean') state.tierConfirmed = data.tierConfirmed;
    if (Array.isArray(data.availableModels)) state.availableModels = data.availableModels;
    if (Array.isArray(data.eligibleModels)) state.eligibleModels = data.eligibleModels;
    if ('autoResolvedModel' in data) state.autoResolvedModel = typeof data.autoResolvedModel === 'string' && data.autoResolvedModel ? data.autoResolvedModel : null;

    const serverSwitched = Boolean(state.serverInstanceId && prevServerId && state.serverInstanceId !== prevServerId);
    const epochChanged = state.accountEpoch !== prevEpoch || serverSwitched;
    if (!state.signedIn || epochChanged) {
      state.quotaRows = [];
      state.quotaError = null;
      lastDirectQuotaSyncedAt = 0;
      state.confirmTermsSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.confirmWatermarkSnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      state.confirmLogoutSnapshot = null;
    }
    if (data.history && typeof data.history === 'object') {
      state.history = {
        checked: data.history.checked === true,
        enabled: typeof data.history.enabled === 'boolean' ? data.history.enabled : null,
        checkedAt: typeof data.history.checkedAt === 'string' && data.history.checkedAt ? data.history.checkedAt : null,
      };
    } else if (data.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      state.history = { checked: false, enabled: null, checkedAt: null };
    }
    if (data.memory && typeof data.memory === 'object') {
      state.memory = {
        checked: data.memory.checked === true,
        enabled: typeof data.memory.enabled === 'boolean' ? data.memory.enabled : null,
        checkedAt: typeof data.memory.checkedAt === 'string' && data.memory.checkedAt ? data.memory.checkedAt : null,
      };
    } else if (data.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      state.memory = { checked: false, enabled: null, checkedAt: null };
    }
    if (data.watermark && typeof data.watermark === 'object') {
      state.watermark = {
        checked: data.watermark.checked === true,
        enabled: typeof data.watermark.enabled === 'boolean' ? data.watermark.enabled : null,
        checkedAt: typeof data.watermark.checkedAt === 'string' && data.watermark.checkedAt ? data.watermark.checkedAt : null,
      };
    } else if (data.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      state.watermark = { checked: false, enabled: null, checkedAt: null };
    }
    if (data.conversations && typeof data.conversations === 'object') {
      state.conversations = {
        checked: data.conversations.checked === true,
        count: typeof data.conversations.count === 'number' ? data.conversations.count : null,
        truncated: Boolean(data.conversations.truncated),
        checkedAt: typeof data.conversations.checkedAt === 'string' && data.conversations.checkedAt ? data.conversations.checkedAt : null,
        lastClear: data.conversations.lastClear && typeof data.conversations.lastClear === 'object' ? data.conversations.lastClear : null,
      };
    } else if (data.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      state.conversations = { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    }
    if (state.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      autoPrivacyCheckedKey = null;
      state.confirmHistorySnapshot = null;
      state.confirmWatermarkSnapshot = null;
      state.confirmClearConversationsSnapshot = null;
    }
    if (
      state.confirmHistorySnapshot &&
      state.history.checked &&
      state.history.enabled === state.confirmHistorySnapshot.enabled
    ) {
      state.confirmHistorySnapshot = null;
    }
    if (
      state.confirmWatermarkSnapshot &&
      state.watermark.checked &&
      state.watermark.enabled === state.confirmWatermarkSnapshot.enabled
    ) {
      state.confirmWatermarkSnapshot = null;
    }
    if (data.quotaIncluded === true) {
      state.quotaRows = Array.isArray(data.quotaRows) ? sortQuotaRows(data.quotaRows) : [];
      state.quotaError = data.quotaError || null;
      lastDirectQuotaSyncedAt = Date.now();
    } else if (data.quotaIncluded === undefined) {
      if (Array.isArray(data.quotaRows) && data.quotaRows.length > 0) {
        state.quotaRows = sortQuotaRows(data.quotaRows);
        lastDirectQuotaSyncedAt = Date.now();
      }
      if ('quotaError' in data && data.quotaError) state.quotaError = data.quotaError;
    }
    if ('pendingLogin' in data) state.pendingLogin = data.pendingLogin || null;
    if (data.features && typeof data.features === 'object') state.features = data.features;
    if (serverSwitched) {
      state.antigravityRouting = null;
      state.confirmAntigravityAction = null;
      state.antigravityPendingRestart = null;
      state.antigravityRestartDismissed = false;
      state.agyCliCopied = false;
      state.agyCliCopyFailed = false;
      if (agyCliCopiedTimer) {
        clearTimeout(agyCliCopiedTimer);
        agyCliCopiedTimer = null;
      }
      state.agyBridgeCopied = false;
      state.agyBridgeCopyFailed = false;
      if (agyBridgeCopiedTimer) {
        clearTimeout(agyBridgeCopiedTimer);
        agyBridgeCopiedTimer = null;
      }
      state.showGatewayApiKey = false;
      state.confirmClearGatewaySnapshot = null;
      autoAntigravityCheckedKey = null;
    }
    if (data.antigravityRouting && typeof data.antigravityRouting === 'object') {
      state.antigravityRouting = data.antigravityRouting;
      if (data.antigravityRouting.restartRequired === false) {
        state.antigravityPendingRestart = null;
        state.antigravityRestartDismissed = false;
      } else if (data.antigravityRouting.restartRequired === true) {
        const nextKind = data.antigravityRouting.restartKind || (data.antigravityRouting.enabled ? 'enabled' : 'disabled');
        if (state.antigravityPendingRestart !== nextKind) {
          state.antigravityPendingRestart = nextKind;
          state.antigravityRestartDismissed = false;
        }
      }
    }
    if (state.confirmAntigravityAction && !antigravitySnapshotMatchesCurrent(state.confirmAntigravityAction)) {
      state.confirmAntigravityAction = null;
    }

    const nextFlowId = state.pendingLogin && state.pendingLogin.flowId;
    const nextPending = Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    const nextFlowHasUrl = Boolean(nextPending && isTrustedGoogleAuthUrl(state.pendingLogin.authorizationUrl || ''));

    const nextFlowState = state.pendingLogin && state.pendingLogin.state;
    if (!nextPending || nextFlowId !== prevFlowId) {
      state.callbackInput = '';
      state.acceptTerms = false;
      state.openDetails.pendingCallback = false;
      state.openDetails.pendingCallbackFlowId = null;
      clearManualCopyState();
    } else if (nextFlowState === 'finalizing') {
      clearManualCopyState();
    }
    if (!state.signedIn) {
      state.accountEmail = null;
      state.termsAccepted = false;
      state.termsVersion = null;
      state.confirmTermsSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.confirmWatermarkSnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      state.confirmLogoutSnapshot = null;
      if (state.connectionMode !== 'gateway') {
        state.openDetails.models = false;
      }
      state.openDetails.terms = false;
      state.openDetails.clearConversations = false;
    }
    if (state.termsAccepted) {
      state.confirmTermsSnapshot = null;
      state.openDetails.terms = false;
    }

    if (!state.signedIn || state.connectionMode === 'gateway' || epochChanged || (state.history.checked && state.memory.checked)) {
      state.privacyCheckIncomplete = false;
    }

    if (data.errorMessage) {
      state.banner = { kind: 'err', text: String(data.errorMessage) };
    } else if (data.notice) {
      state.banner = { kind: data.noticeKind || 'info', text: String(data.notice) };
    } else if (wasPending && !nextPending && state.signedIn) {
      state.banner = state.accountEmail
        ? { kind: 'ok', key: 'bannerSignedInAs', params: { email: state.accountEmail } }
        : { kind: 'ok', key: 'bannerSignedIn' };
    }

    const samePendingFlow =
      nextPending &&
      activePendingFlowDomId !== null &&
      activePendingFlowDomId === nextFlowId &&
      prevFlowState === (state.pendingLogin && state.pendingLogin.state) &&
      activePendingFlowHasUrl === nextFlowHasUrl;

    let didFullRender = false;
    if (!samePendingFlow) {
      render();
      didFullRender = true;
    } else {
      updateBannerOnly();
    }

    scheduleNextPoll();
    scheduleAutoRefresh();

    const accountChanged = state.signedIn && (!wasSignedIn || epochChanged);
    if (wasPending && accountChanged && !state.quotaRows.length) {
      callTool('gemini_account_ui_action', { action: 'refresh_quota' }, { silent: true }).catch(() => {});
    }
    if (state.antigravityRouting === null) {
      const agyKey = state.serverInstanceId || 'default';
      if (autoAntigravityCheckedKey !== agyKey) {
        autoAntigravityCheckedKey = agyKey;
        callTool('gemini_account_ui_action', { action: 'refresh_antigravity_routing' }, { silent: true }).catch(() => {});
      }
    }
    if (
      state.connectionMode === 'direct' &&
      state.signedIn &&
      !nextPending &&
      (!state.history.checked || !state.memory.checked)
    ) {
      const checkKey = (state.serverInstanceId || '') + ':' + String(state.accountEpoch);
      if (autoPrivacyCheckedKey !== checkKey) {
        autoPrivacyCheckedKey = checkKey;
        callTool('gemini_account_ui_action', { action: 'check_privacy' }, { silent: true, timeoutMs: TERMS_RPC_TIMEOUT_MS })
          .then((res) => {
            if (disposed || state.connectionMode !== 'direct' || !state.signedIn) return;
            const incomplete = Boolean(res && res.isError) || !state.history.checked || !state.memory.checked;
            if (incomplete && !state.privacyCheckIncomplete) {
              state.privacyCheckIncomplete = true;
              render();
            }
          })
          .catch(() => {
            if (disposed || state.connectionMode !== 'direct' || !state.signedIn) return;
            if (!state.history.checked || !state.memory.checked) {
              state.privacyCheckIncomplete = true;
              render();
            }
          });
      }
    }
    return didFullRender;
  }

  async function callTool(name, args, { silent = false, timeoutMs = RPC_TIMEOUT_MS } = {}) {
    const reqSeq = ++snapshotSeq;
    const actionName = args && typeof args.action === 'string' ? args.action : null;
    if (!silent) {
      const captured = captureFocusDescriptor();
      if (captured) pendingAsyncFocusDesc = captured;
      state.busy = true;
      state.busyAction = actionName;
      state.banner = null;
      render();
    }
    try {
      const res = await sendRequest('tools/call', { name, arguments: args || {} }, timeoutMs);
      if (disposed) return res;
      if (!silent) {
        state.busy = false;
        state.busyAction = null;
      }
      if (res && res.structuredContent) {
        const didRender = applyStructured(res.structuredContent, reqSeq);
        if (!silent && !didRender) render();
      } else if (res && res.isError) {
        state.loading = false;
        const rawText = res.content && res.content[0] && res.content[0].text;
        state.banner = rawText ? { kind: 'err', text: String(rawText) } : { kind: 'err', key: 'bannerOperationFailed' };
        render();
      } else if (state.loading || !silent) {
        state.loading = false;
        render();
      }
      return res;
    } catch (err) {
      if (!disposed) {
        state.loading = false;
        if (!silent) {
          state.busy = false;
          state.busyAction = null;
          state.banner = err && err.message ? { kind: 'err', text: String(err.message) } : { kind: 'err', key: 'bannerRequestFailed' };
          render();
        }
      }
      throw err;
    } finally {
      if (!silent && !disposed && (state.busy || state.busyAction !== null)) {
        state.busy = false;
        state.busyAction = null;
        render();
      }
    }
  }`;
