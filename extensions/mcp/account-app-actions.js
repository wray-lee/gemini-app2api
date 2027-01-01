export const ACCOUNT_APP_ACTIONS_JS = `  async function openExternalUrl(url) {
    if (!isTrustedGoogleAuthUrl(url)) {
      state.banner = { kind: 'err', key: 'bannerUntrustedOpenUrl' };
      render();
      return;
    }
    try {
      const res = await sendRequest('ui/open-link', { url });
      if (res && res.isError) {
        state.banner = { kind: 'info', key: 'bannerBrowserDidNotOpen' };
        render();
      }
    } catch {
      state.banner = { kind: 'info', key: 'bannerBrowserDidNotOpen' };
      render();
    }
  }

  async function onSignIn() {
    const acceptTerms = state.acceptTerms === true;
    state.acceptTerms = false;
    clearManualCopyState();
    // Do not auto-launch the OS default browser; let the user choose
    // "Open Google Sign-In" or "Copy Link" on the pending sign-in card (#32).
    await callTool('gemini_account_ui_action', { action: 'login', accept_terms: acceptTerms });
  }

  function copyWithExecCommand(text) {
    if (typeof document.execCommand !== 'function' || !document.body) return false;
    const prevFocus = document.activeElement;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    let copied = false;
    try {
      area.focus();
      area.select();
      if (typeof area.setSelectionRange === 'function') {
        area.setSelectionRange(0, text.length);
      }
      copied = document.execCommand('copy') === true;
    } catch {
      copied = false;
    } finally {
      try { area.remove(); } catch {}
      try {
        if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
      } catch {}
    }
    return copied;
  }

  function createManualCopyBlock(safeAuthUrl) {
    const manualInput = el('input', {
      type: 'text',
      readonly: true,
      value: safeAuthUrl,
      'data-role': 'manual-copy-url',
      'aria-label': t('manualCopyAriaLabel'),
      onfocus: (e) => {
        try { e.target.select(); } catch {}
      },
      onclick: (e) => {
        try { e.target.select(); } catch {}
      },
    });
    return el('div', { class: 'input-row', 'data-role': 'manual-copy-wrap' }, manualInput);
  }

  async function onCopySignInUrl(safeAuthUrl, flowId) {
    if (!isTrustedGoogleAuthUrl(safeAuthUrl)) {
      state.banner = { kind: 'err', key: 'bannerUntrustedCopyUrl' };
      updateBannerOnly();
      return;
    }
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(safeAuthUrl);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      copied = copyWithExecCommand(safeAuthUrl);
    }
    if (disposed) return;
    const currentFlowId = state.pendingLogin && state.pendingLogin.flowId;
    if (!currentFlowId || currentFlowId !== flowId || state.pendingLogin.state === 'finalizing') return;

    const btn = root.querySelector('[data-role="copy-link-btn"]');
    if (copied) {
      state.manualCopyFlowId = null;
      const existingManual = root.querySelector('[data-role="manual-copy-wrap"]');
      if (existingManual) existingManual.remove();
      state.copiedFlowId = flowId;
      if (btn) btn.textContent = t('copied');
      clearCopiedResetTimer();
    if (agyCliCopiedTimer) {
      clearTimeout(agyCliCopiedTimer);
      agyCliCopiedTimer = null;
    }
    if (agyBridgeCopiedTimer) {
      clearTimeout(agyBridgeCopiedTimer);
      agyBridgeCopiedTimer = null;
    }
      copiedResetTimer = setTimeout(() => {
        copiedResetTimer = null;
        if (disposed) return;
        if (state.copiedFlowId === flowId) state.copiedFlowId = null;
        const activeBtn = root.querySelector('[data-role="copy-link-btn"]');
        if (activeBtn) activeBtn.textContent = t('copyLink');
      }, COPIED_LABEL_MS);
      state.banner = { kind: 'ok', key: 'bannerUrlCopied' };
      updateBannerOnly();
      return;
    }

    state.copiedFlowId = null;
    if (btn) btn.textContent = t('copyLink');
    state.manualCopyFlowId = flowId;
    state.banner = { kind: 'info', key: 'bannerClipboardBlocked' };
    const card = root.querySelector('[data-role="pending-login-card"]');
    if (card && !card.querySelector('[data-role="manual-copy-wrap"]')) {
      const manualBlock = createManualCopyBlock(safeAuthUrl);
      const detailsNode = card.querySelector('details');
      if (detailsNode) card.insertBefore(manualBlock, detailsNode);
      else card.appendChild(manualBlock);
      const inputEl = manualBlock.querySelector('[data-role="manual-copy-url"]');
      try {
        inputEl && inputEl.focus();
        inputEl && inputEl.select();
      } catch {}
    }
    updateBannerOnly();
  }

  async function onSubmitCallback() {
    if (state.busy) return;
    const val = (state.callbackInput || '').trim();
    if (!val) {
      state.banner = { kind: 'err', key: 'callbackUrlRequired' };
      render();
      return;
    }
    const flowId = state.pendingLogin && state.pendingLogin.flowId;
    const res = await callTool(
      'gemini_account_ui_action',
      {
        action: 'complete_callback',
        ...(flowId ? { flow_id: flowId } : {}),
        callback_url: val,
      },
      { timeoutMs: CALLBACK_RPC_TIMEOUT_MS },
    );
    if (res && res.structuredContent && res.structuredContent.signedIn) {
      state.callbackInput = '';
      render();
    }
  }

  async function onCancelLogin() {
    const flowId = state.pendingLogin && state.pendingLogin.flowId;
    state.acceptTerms = false;
    state.callbackInput = '';
    clearManualCopyState();
    await callTool('gemini_account_ui_action', { action: 'cancel_login', ...(flowId ? { flow_id: flowId } : {}) });
  }

  function snapshotMatchesCurrent(snap) {
    if (!snap || !state.signedIn) return false;
    if (snap.accountEpoch !== state.accountEpoch) return false;
    if (snap.serverInstanceId && state.serverInstanceId && snap.serverInstanceId !== state.serverInstanceId) return false;
    return true;
  }

  function clearPendingConfirmations() {
    state.confirmLogoutSnapshot = null;
    state.confirmTermsSnapshot = null;
    state.confirmHistorySnapshot = null;
    state.confirmWatermarkSnapshot = null;
    state.confirmClearConversationsSnapshot = null;
    state.confirmAntigravityAction = null;
    state.confirmClearGatewaySnapshot = null;
  }

  async function onLogout() {
    if (state.busy) return;
    if (!snapshotMatchesCurrent(state.confirmLogoutSnapshot)) {
      clearPendingConfirmations();
      state.confirmLogoutSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      render();
      return;
    }
    const snap = state.confirmLogoutSnapshot;
    state.confirmLogoutSnapshot = null;
    await callTool('gemini_account_ui_action', {
      action: 'logout',
      expected_account_epoch: snap.accountEpoch,
      ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
    });
  }

  async function onAcceptTerms() {
    if (state.busy) return;
    if (!snapshotMatchesCurrent(state.confirmTermsSnapshot)) {
      clearPendingConfirmations();
      state.confirmTermsSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      render();
      return;
    }
    const snap = state.confirmTermsSnapshot;
    state.confirmTermsSnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'accept_terms',
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: TERMS_RPC_TIMEOUT_MS },
      );
    } catch {
      // Re-sync account state so any receipt saved before a host RPC timeout is reflected cleanly.
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function onToggleFeature(featureId, nextEnabled) {
    if (state.busy) return;
    await callTool('gemini_account_ui_action', {
      action: 'set_feature',
      feature: featureId,
      enabled: Boolean(nextEnabled),
    });
  }

  async function onCheckPrivacy() {
    if (state.busy || !state.signedIn) return;
    try {
      const res = await callTool('gemini_account_ui_action', { action: 'check_privacy' }, { timeoutMs: TERMS_RPC_TIMEOUT_MS });
      if (!disposed && state.connectionMode === 'direct' && state.signedIn) {
        const incomplete = Boolean(res && res.isError) || !state.history.checked || !state.memory.checked;
        if (state.privacyCheckIncomplete !== incomplete) {
          state.privacyCheckIncomplete = incomplete;
          render();
        }
      }
    } catch {
      if (!disposed && state.connectionMode === 'direct' && state.signedIn) {
        state.privacyCheckIncomplete = !state.history.checked || !state.memory.checked;
        render();
      }
    }
  }

  async function onToggleHistory(nextEnabled, source = 'account') {
    if (state.busy || !state.signedIn || typeof nextEnabled !== 'boolean') return;
    const currentConfirm = state.confirmHistorySnapshot;
    const confirmedSame =
      snapshotMatchesCurrent(currentConfirm) &&
      currentConfirm.enabled === nextEnabled &&
      currentConfirm.source === source;
    if (!confirmedSame) {
      clearPendingConfirmations();
      state.confirmHistorySnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
        enabled: nextEnabled,
        source,
      };
      render();
      return;
    }
    const snap = state.confirmHistorySnapshot;
    state.confirmHistorySnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'set_history',
          enabled: snap.enabled,
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: TERMS_RPC_TIMEOUT_MS },
      );
    } catch {
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function onToggleWatermark(nextEnabled) {
    if (state.busy || !state.signedIn || typeof nextEnabled !== 'boolean') return;
    const currentConfirm = state.confirmWatermarkSnapshot;
    const confirmedSame =
      snapshotMatchesCurrent(currentConfirm) &&
      currentConfirm.enabled === nextEnabled;
    if (!confirmedSame) {
      clearPendingConfirmations();
      state.confirmWatermarkSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
        enabled: nextEnabled,
      };
      render();
      return;
    }
    const snap = state.confirmWatermarkSnapshot;
    state.confirmWatermarkSnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'set_watermark',
          enabled: snap.enabled,
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: TERMS_RPC_TIMEOUT_MS },
      );
    } catch {
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function onTurnOffMemory() {
    if (state.busy || !state.signedIn) return;
    await callTool(
      'gemini_account_ui_action',
      {
        action: 'set_memory',
        enabled: false,
        confirmed: true,
        expected_account_epoch: state.accountEpoch,
        ...(state.serverInstanceId ? { expected_server_instance_id: state.serverInstanceId } : {}),
      },
      { timeoutMs: TERMS_RPC_TIMEOUT_MS },
    );
  }

  async function onCountConversations() {
    if (state.busy || !state.signedIn) return;
    await callTool('gemini_account_ui_action', { action: 'count_conversations' }, { timeoutMs: TERMS_RPC_TIMEOUT_MS });
  }

  async function onClearAllConversations() {
    if (state.busy || !state.signedIn) return;
    if (!snapshotMatchesCurrent(state.confirmClearConversationsSnapshot)) {
      clearPendingConfirmations();
      state.confirmClearConversationsSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      state.openDetails.clearConversations = true;
      render();
      return;
    }
    const snap = state.confirmClearConversationsSnapshot;
    state.confirmClearConversationsSnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'clear_all_conversations',
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: CONVERSATIONS_RPC_TIMEOUT_MS },
      );
    } catch {
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function openHistoryActivityLink() {
    if (!isTrustedHistoryActivityUrl(GOOGLE_HISTORY_ACTIVITY_URL)) {
      state.banner = { kind: 'err', key: 'bannerUntrustedOpenUrl' };
      render();
      return;
    }
    try {
      const res = await sendRequest('ui/open-link', { url: GOOGLE_HISTORY_ACTIVITY_URL });
      if (res && res.isError) {
        state.banner = { kind: 'info', key: 'historyOpenActivityFailed' };
        render();
      }
    } catch {
      state.banner = { kind: 'info', key: 'historyOpenActivityFailed' };
      render();
    }
  }

  async function onSetDefaultModel(modelId) {
    if (state.busy || !modelId) return;
    await callTool('gemini_account_ui_action', {
      action: 'set_default_model',
      model: String(modelId),
    });
  }

  async function onResetFeatures() {
    if (state.busy) return;
    await callTool('gemini_account_ui_action', { action: 'reset_features' });
  }

  function isModeSwitchLockedByRouting() {
    const agy = state.antigravityRouting;
    return Boolean(
      agy && agy.supported && (
        typeof agy.modeSwitchLocked === 'boolean'
          ? agy.modeSwitchLocked
          : (agy.managedByPlugin && state.features?.profile === 'antigravity')
      ),
    );
  }

  async function onSetConnectionMode(mode) {
    if (state.busy || (mode !== 'direct' && mode !== 'gateway') || state.connectionMode === mode) return;
    if (isModeSwitchLockedByRouting()) return;
    clearPendingConfirmations();
    await callTool('gemini_account_ui_action', {
      action: 'set_connection_mode',
      connection_mode: mode,
    });
  }

  async function onSaveGatewayConfig() {
    if (state.busy) return;
    state.confirmClearGatewaySnapshot = null;
    const urlVal = (state.gatewayUrlInput || '').trim();
    if (!urlVal) {
      state.banner = { kind: 'err', key: 'gatewayUrlRequired' };
      render();
      return;
    }
    const keyVal = (state.gatewayApiKeyInput || '').trim();
    const clearKey = Boolean(state.gatewayClearApiKey && !keyVal);
    const res = await callTool('gemini_account_ui_action', {
      action: 'save_gateway_config',
      gateway_url: urlVal,
      ...(keyVal ? { gateway_api_key: keyVal } : {}),
      ...(clearKey ? { clear_api_key: true } : {}),
      test_connection: true,
    });
    if (res && res.structuredContent && res.structuredContent.gateway && res.structuredContent.gateway.configured) {
      state.gatewayUrlInput = res.structuredContent.gateway.url || '';
      state.gatewayApiKeyInput = '';
      state.gatewayClearApiKey = false;
      state.gatewayDirty = false;
      render();
    }
  }

  async function onTestGatewayConnection() {
    if (state.busy) return;
    state.confirmClearGatewaySnapshot = null;
    await callTool('gemini_account_ui_action', { action: 'test_gateway_connection' });
  }

  async function onClearGatewayConfig() {
    if (state.busy) return;
    if (!clearGatewaySnapshotMatchesCurrent(state.confirmClearGatewaySnapshot)) {
      state.confirmClearGatewaySnapshot = {
        serverInstanceId: state.serverInstanceId || null,
        gatewayUrl: (state.gateway && state.gateway.url) || '',
      };
      state.confirmAntigravityAction = null;
      render();
      return;
    }
    state.confirmClearGatewaySnapshot = null;
    state.confirmAntigravityAction = null;
    const res = await callTool('gemini_account_ui_action', { action: 'clear_gateway_config' });
    if (res && !res.isError) {
      state.gatewayUrlInput = '';
      state.gatewayApiKeyInput = '';
      state.gatewayClearApiKey = false;
      state.showGatewayApiKey = false;
      state.gatewayDirty = false;
      render();
    }
  }

  function antigravitySnapshotMatchesCurrent(snap) {
    return Boolean(
      snap &&
      state.antigravityRouting &&
      snap.connectionMode === state.connectionMode &&
      (state.connectionMode === 'gateway' || snap.accountEpoch === state.accountEpoch) &&
      snap.serverInstanceId === state.serverInstanceId &&
      snap.gatewayFingerprint === (state.antigravityRouting.gatewayFingerprint || null) &&
      snap.managedFingerprint === (state.antigravityRouting.managedFingerprint || null) &&
      snap.ownershipState === (state.antigravityRouting.ownershipState || null)
    );
  }

  async function onRefreshAntigravityRouting() {
    if (state.busy) return;
    state.confirmAntigravityAction = null;
    await callTool('gemini_account_ui_action', { action: 'refresh_antigravity_routing' });
  }

  function createAgyManualCopyInput(cmd, role) {
    return el('input', {
      type: 'text',
      readonly: true,
      value: cmd,
      'data-role': role,
      'aria-label': t('agyRoutingManualCopyAria'),
      onfocus: (e) => { try { e.target.select(); } catch {} },
      onclick: (e) => { try { e.target.select(); } catch {} },
    });
  }

  async function copyAgyCommand(cmd, { btnRole, stateKey, failedKey, manualRole, getTimer, setTimer }) {
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(cmd);
        copied = true;
      }
    } catch {}
    if (!copied) copied = copyWithExecCommand(cmd);
    if (disposed) return;
    const btn = typeof root.querySelector === 'function' ? root.querySelector('[data-role="' + btnRole + '"]') : null;
    if (!copied) {
      state[stateKey] = false;
      state[failedKey] = true;
      if (btn) btn.textContent = t('agyRoutingCopyCmd');
      state.banner = { kind: 'info', key: 'agyRoutingCopyCmdBlocked' };
      const row = btn && btn.parentNode;
      const box = row && row.parentNode;
      if (box && typeof box.querySelector === 'function' && !box.querySelector('[data-role="' + manualRole + '"]')) {
        const manualEl = createAgyManualCopyInput(cmd, manualRole);
        box.appendChild(manualEl);
        try { manualEl.focus(); manualEl.select(); } catch {}
      }
      updateBannerOnly();
      return;
    }
    state[failedKey] = false;
    const existingManual = typeof root.querySelector === 'function' ? root.querySelector('[data-role="' + manualRole + '"]') : null;
    if (existingManual) existingManual.remove();
    state[stateKey] = true;
    if (btn) btn.textContent = t('agyRoutingCopiedCmd');
    const prevTimer = getTimer();
    if (prevTimer) clearTimeout(prevTimer);
    setTimer(setTimeout(() => {
      setTimer(null);
      if (disposed) return;
      state[stateKey] = false;
      const activeBtn = typeof root.querySelector === 'function' ? root.querySelector('[data-role="' + btnRole + '"]') : null;
      if (activeBtn) activeBtn.textContent = t('agyRoutingCopyCmd');
    }, COPIED_LABEL_MS));
  }

  async function onCopyAgyCliCommand() {
    return copyAgyCommand('npx -y mcp-gemini-app antigravity-routing disable', {
      btnRole: 'agy-cli-copy-btn',
      stateKey: 'agyCliCopied',
      failedKey: 'agyCliCopyFailed',
      manualRole: 'agy-cli-manual-copy',
      getTimer: () => agyCliCopiedTimer,
      setTimer: (v) => { agyCliCopiedTimer = v; },
    });
  }

  async function onCopyAgyBridgeCommand() {
    return copyAgyCommand('npx -y mcp-gemini-app proxy', {
      btnRole: 'agy-bridge-copy-btn',
      stateKey: 'agyBridgeCopied',
      failedKey: 'agyBridgeCopyFailed',
      manualRole: 'agy-bridge-manual-copy',
      getTimer: () => agyBridgeCopiedTimer,
      setTimer: (v) => { agyBridgeCopiedTimer = v; },
    });
  }

  async function onEnableAntigravityRouting() {
    if (state.busy) return;
    const agy = state.antigravityRouting;
    const snap = state.confirmAntigravityAction;
    if (!antigravitySnapshotMatchesCurrent(snap) || snap.kind !== 'enable') {
      clearPendingConfirmations();
      state.confirmAntigravityAction = {
        kind: 'enable',
        connectionMode: state.connectionMode,
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
        gatewayFingerprint: agy?.gatewayFingerprint || null,
        managedFingerprint: agy?.managedFingerprint || null,
        ownershipState: agy?.ownershipState || null,
      };
      render();
      return;
    }
    const wasAlreadyEnabled = Boolean(agy && agy.enabled);
    state.confirmAntigravityAction = null;
    try {
      const res = await callTool(
        'gemini_account_ui_action',
        {
          action: 'enable_antigravity_routing',
          confirmed: true,
          expected_connection_mode: snap.connectionMode,
          ...(snap.connectionMode !== 'gateway' && typeof snap.accountEpoch === 'number'
            ? { expected_account_epoch: snap.accountEpoch }
            : {}),
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
          ...(snap.gatewayFingerprint ? { expected_gateway_fingerprint: snap.gatewayFingerprint } : {}),
          ...(snap.managedFingerprint ? { expected_managed_fingerprint: snap.managedFingerprint } : {}),
          ...(snap.ownershipState ? { expected_ownership_state: snap.ownershipState } : {}),
        },
        { timeoutMs: ANTIGRAVITY_RPC_TIMEOUT_MS },
      );
      const afterAgy = res?.structuredContent?.antigravityRouting;
      if (!disposed && res && !res.isError && afterAgy?.enabled) {
        if (afterAgy.restartRequired !== false) {
          state.antigravityPendingRestart = afterAgy.restartKind || (wasAlreadyEnabled ? 'synced' : 'enabled');
          state.antigravityRestartDismissed = false;
          state.banner = null;
          render();
          if (typeof window.scrollTo === 'function') {
            try { window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' }); } catch {}
          }
        }
      }
    } catch {
      callTool('gemini_account_ui_action', { action: 'refresh_antigravity_routing' }, { silent: true }).catch(() => {});
    }
  }

  async function onDisableAntigravityRouting(force = false) {
    if (state.busy) return;
    const agy = state.antigravityRouting;
    const wasActive = Boolean(agy && (agy.enabled || agy.managedByPlugin));
    const applyDisableRestartState = (res) => {
      const afterAgy = res && res.structuredContent && res.structuredContent.antigravityRouting;
      const didRestore = Boolean(
        !disposed &&
        res &&
        !res.isError &&
        wasActive &&
        res.structuredContent?.noticeKind !== 'info' &&
        afterAgy &&
        !afterAgy.enabled &&
        !afterAgy.managedByPlugin
      );
      if (didRestore && afterAgy.restartRequired !== false) {
        state.antigravityPendingRestart = afterAgy.restartKind || 'disabled';
        state.antigravityRestartDismissed = false;
        state.banner = null;
        render();
        if (typeof window.scrollTo === 'function') {
          try { window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' }); } catch {}
        }
      }
    };
    if (force) {
      const snap = state.confirmAntigravityAction;
      if (!antigravitySnapshotMatchesCurrent(snap) || snap.kind !== 'force_disable') {
        clearPendingConfirmations();
        state.confirmAntigravityAction = {
          kind: 'force_disable',
          connectionMode: state.connectionMode,
          accountEpoch: state.accountEpoch,
          serverInstanceId: state.serverInstanceId,
          gatewayFingerprint: agy?.gatewayFingerprint || null,
          managedFingerprint: agy?.managedFingerprint || null,
          ownershipState: agy?.ownershipState || null,
        };
        render();
        return;
      }
      state.confirmAntigravityAction = null;
      const res = await callTool('gemini_account_ui_action', {
        action: 'disable_antigravity_routing',
        force: true,
        confirmed: true,
        ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        ...(snap.managedFingerprint ? { expected_managed_fingerprint: snap.managedFingerprint } : {}),
        ...(snap.ownershipState ? { expected_ownership_state: snap.ownershipState } : {}),
      });
      applyDisableRestartState(res);
      return;
    }
    state.confirmAntigravityAction = null;
    const res = await callTool('gemini_account_ui_action', {
      action: 'disable_antigravity_routing',
      force: false,
      ...(state.serverInstanceId ? { expected_server_instance_id: state.serverInstanceId } : {}),
      ...(agy?.managedFingerprint ? { expected_managed_fingerprint: agy.managedFingerprint } : {}),
      ...(agy?.ownershipState ? { expected_ownership_state: agy.ownershipState } : {}),
    });
    applyDisableRestartState(res);
  }`;
