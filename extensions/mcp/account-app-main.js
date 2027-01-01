export const ACCOUNT_APP_MAIN_JS = `  function render() {
    const focusDesc = captureFocusDescriptor();
    syncDocumentLang();
    root.textContent = '';
    const isGatewayMode = state.connectionMode === 'gateway';
    const isPending = !isGatewayMode && Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    activePendingFlowDomId = isPending ? (state.pendingLogin.flowId || null) : null;
    activePendingFlowHasUrl = Boolean(isPending && isTrustedGoogleAuthUrl(state.pendingLogin.authorizationUrl || ''));

    const hasKnownTier = Boolean(state.tierConfirmed && state.subscriptionTier && state.subscriptionTier !== 'unknown' && state.tierLabel);
    let pillClass;
    let pillText;
    if (isGatewayMode) {
      const gw = state.gateway || {};
      if (!gw.configured) {
        pillClass = 'muted';
        pillText = t('pillGatewayNotConfigured');
      } else if (gw.connected) {
        if (gw.quotaParsed && gw.quotaParsed.ready === false) {
          pillClass = 'warn';
          pillText = t('pillGatewayPoolNotReady');
        } else {
          pillClass = 'ok';
          pillText = t('pillGatewayConnected');
        }
      } else if (gw.error) {
        pillClass = 'warn';
        pillText = t('pillGatewayError');
      } else {
        pillClass = 'info';
        pillText = t('pillGatewayConfigured');
      }
    } else {
      pillClass = isPending ? 'info' : state.signedIn ? 'ok' : 'muted';
      pillText = isPending
        ? (state.pendingLogin.state === 'finalizing' ? t('pillFinishingSignIn') : t('pillSigningIn'))
        : state.signedIn
          ? (hasKnownTier ? state.tierLabel : t('pillSignedIn'))
          : t('pillNotSignedIn');
    }

    root.appendChild(
      el('header', { class: 'header' },
        el('div', { class: 'brand' },
          el('img', { class: 'logo', src: AVATAR_DATA_URI, alt: 'Gemini App' }),
          el('div', null,
            el('h1', { class: 'title' }, 'Gemini App'),
            el('div', { class: 'subtitle' }, isGatewayMode ? t('headerSubtitleGateway') : t('headerSubtitle')),
          ),
        ),
        el('div', { class: 'header-right' },
          renderLangSwitch(),
          el('span', { class: 'pill ' + pillClass }, el('span', { class: 'dot', 'aria-hidden': 'true' }), pillText),
        ),
      ),
    );

    const mainEl = el('main', { class: 'main' });
    root.appendChild(mainEl);

    if (state.banner) {
      mainEl.appendChild(
        el('div', {
          class: 'banner ' + state.banner.kind,
          role: state.banner.kind === 'err' ? 'alert' : 'status',
          'data-role': 'banner',
        }, resolveBannerText(state.banner)),
      );
    }

    const restartCallout = renderAntigravityRestartCallout();
    if (restartCallout) mainEl.appendChild(restartCallout);

    if (state.loading) {
      mainEl.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'btn-row' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', null, t('checkingAccountStatus'))),
        ),
      );
      root.appendChild(
        el('footer', { class: 'foot' }, isGatewayMode ? t('footerNoteGateway') : t('footerNote')),
      );
      restoreFocusDescriptor(focusDesc);
      reportSize();
      return;
    }

    mainEl.appendChild(renderConnectionModeBar(state.busy || isPending || Boolean(state.features && state.features.corrupt)));
    if (!isGatewayMode && !isPending && state.signedIn) {
      for (const alertCard of renderDirectPrivacyAlerts()) {
        mainEl.appendChild(alertCard);
      }
    }

    if (isGatewayMode) {
      const poolCard = renderGatewayPoolCard();
      const gwConnected = Boolean(state.gateway && state.gateway.configured && state.gateway.connected);
      if (gwConnected && poolCard) mainEl.appendChild(poolCard);
      mainEl.appendChild(renderGatewayConfigCard());
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) mainEl.appendChild(agyCard);
      if (!gwConnected && poolCard) mainEl.appendChild(poolCard);
      const featuresCard = renderFeaturesCard();
      if (featuresCard) mainEl.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) mainEl.appendChild(workerCard);
    } else if (isPending) {
      const flowId = state.pendingLogin.flowId || '';
      const rawUrl = state.pendingLogin.authorizationUrl || '';
      const safeAuthUrl = isTrustedGoogleAuthUrl(rawUrl) ? rawUrl : '';
      const isFinalizing = state.pendingLogin.state === 'finalizing';
      const showCopiedLabel = !isFinalizing && Boolean(flowId) && state.copiedFlowId === flowId;
      const showManualCopy = !isFinalizing && Boolean(safeAuthUrl) && Boolean(flowId) && state.manualCopyFlowId === flowId;
      const copyBtn = el('button', {
        type: 'button',
        'data-role': 'copy-link-btn',
        disabled: !safeAuthUrl || isFinalizing,
        onclick: () => onCopySignInUrl(safeAuthUrl, flowId),
      }, showCopiedLabel ? t('copied') : t('copyLink'));

      const callbackInput = el('input', {
        id: 'oauth-callback-input',
        type: 'text',
        'aria-label': t('callbackUrlAriaLabel'),
        autocomplete: 'off',
        autocorrect: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
        placeholder: 'http://localhost:.../?state=...&code=...',
        value: state.callbackInput,
        oninput: (e) => { state.callbackInput = e.target.value; },
        onkeydown: (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            onSubmitCallback();
          }
        },
      });
      const pendingDetailsOpen = Boolean(state.openDetails.pendingCallback && state.openDetails.pendingCallbackFlowId === flowId);

      mainEl.appendChild(
        el('div', { class: 'card', 'data-role': 'pending-login-card' },
          el('div', { class: 'btn-row' },
            el('span', { class: 'spinner', 'aria-hidden': 'true' }),
            el('strong', null, isFinalizing ? t('exchangingToken') : t('chooseOpenSignIn')),
          ),
          el('div', { class: 'subtitle' }, isFinalizing ? t('finalizingDesc') : t('pendingDesc')),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'primary', disabled: state.busy || !safeAuthUrl || isFinalizing, onclick: () => openExternalUrl(safeAuthUrl) }, t('openGoogleSignIn')),
            copyBtn,
            el('button', { type: 'button', disabled: state.busy, onclick: onCancelLogin }, t('cancel')),
          ),
          showManualCopy ? createManualCopyBlock(safeAuthUrl) : null,
          !isFinalizing
            ? el('details', {
                'data-role': 'pending-callback-details',
                ...(pendingDetailsOpen ? { open: true } : {}),
                ontoggle: (e) => {
                  state.openDetails.pendingCallback = Boolean(e.target && e.target.open);
                  state.openDetails.pendingCallbackFlowId = state.openDetails.pendingCallback ? flowId : null;
                  reportSize();
                },
              },
                el('summary', null, t('headlessCallbackSummary')),
                el('div', { class: 'input-row' },
                  callbackInput,
                  el('button', { type: 'button', class: 'primary sm', disabled: state.busy, onclick: onSubmitCallback }, t('submit')),
                ),
              )
            : null,
        ),
      );
    } else if (Boolean(state.features && state.features.corrupt)) {
      const featuresCard = renderFeaturesCard();
      if (featuresCard) mainEl.appendChild(featuresCard);
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) mainEl.appendChild(agyCard);
    } else if (!state.signedIn) {
      mainEl.appendChild(
        el('div', { class: 'card' },
          el('div', null, t('signedOutIntro')),
          el('label', { class: 'check-row' },
            el('input', {
              type: 'checkbox',
              checked: state.acceptTerms,
              onchange: (e) => { state.acceptTerms = Boolean(e.target.checked); },
            }),
            el('span', null, t('acceptTermsCheckbox')),
          ),
          el('div', { class: 'btn-row' },
            el('button', {
              type: 'button',
              class: 'primary',
              disabled: state.busy,
              onclick: onSignIn,
            }, state.busy && state.busyAction === 'login' ? t('startingSignIn') : t('signInWithGoogle')),
          ),
        ),
      );
      const featuresCard = renderFeaturesCard();
      if (featuresCard) mainEl.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) mainEl.appendChild(workerCard);
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) mainEl.appendChild(agyCard);
    } else {
      const modelsSection = state.eligibleModels.length
        ? el('details', {
            class: 'models-details',
            'data-role': 'models-details',
            ...(state.openDetails.models ? { open: true } : {}),
            ontoggle: (e) => {
              state.openDetails.models = Boolean(e.target && e.target.open);
              reportSize();
            },
          },
            el('summary', null, t('availableModelsSummary', { count: state.eligibleModels.length })),
            el('div', { class: 'chips' }, ...state.eligibleModels.map((m) => el('span', { class: 'chip' }, String(m)))),
          )
        : el('div', { class: 'subtitle' }, t('tierNotConfirmedDesc'));

      const quotaContent = state.quotaRows.length
        ? el('div', { class: 'quota-list' }, ...state.quotaRows.map(renderQuotaRow))
        : el('div', { class: 'subtitle' }, state.quotaError || t('clickRefreshQuota'));

      const confirmingLogout = snapshotMatchesCurrent(state.confirmLogoutSnapshot);
      const confirmingTerms = snapshotMatchesCurrent(state.confirmTermsSnapshot);
      const confirmingClearAll = snapshotMatchesCurrent(state.confirmClearConversationsSnapshot);

      const accountActions = state.readOnlyExternal
        ? el('div', { class: 'banner info' }, t('externalAuthBanner'))
        : el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'danger sm', disabled: state.busy, onclick: onLogout }, confirmingLogout ? t('confirmSignOut') : t('signOut')),
            confirmingLogout
              ? el('button', { type: 'button', class: 'sm', onclick: () => { state.confirmLogoutSnapshot = null; render(); } }, t('keepSignedIn'))
              : null,
          );

      const termsRow = state.termsAccepted
        ? el('div', { class: 'terms-row', 'data-role': 'terms-status' },
            el('span', { class: 'terms-meta' },
              el('span', null, t('geminiTermsLabel')),
              el(
                'span',
                { class: 'pill ok' },
                state.termsVersion ? t('termsAcceptedVersion', { version: state.termsVersion }) : t('termsAcceptedPlain'),
              ),
            ),
          )
        : el('details', {
            class: 'terms-details',
            'data-role': 'terms-status',
            ...((confirmingTerms || state.openDetails.terms) ? { open: true } : {}),
            ontoggle: (e) => {
              state.openDetails.terms = Boolean(e.target && e.target.open);
              reportSize();
            },
          },
            el('summary', null, t('termsSummaryOptional')),
            el('div', { class: 'subtitle', style: 'margin-top:6px' }, t('termsNotConfirmedDesc')),
            el('div', { class: 'btn-row', style: 'margin-top:8px' },
              el('button', {
                type: 'button',
                class: confirmingTerms ? 'primary sm' : 'sm',
                disabled: state.busy,
                onclick: onAcceptTerms,
              }, confirmingTerms ? t('confirmAcceptTerms') : t('acceptTermsBtn')),
              confirmingTerms
                ? el('button', {
                    type: 'button',
                    class: 'sm',
                    disabled: state.busy,
                    onclick: () => { state.confirmTermsSnapshot = null; render(); },
                  }, t('cancel'))
                : null,
            ),
          );

      const identityRow = el('div', { class: 'account-identity' },
        el(
          'span',
          {
            class: state.accountEmail ? 'account-email' : 'account-email muted',
            'data-role': 'account-email',
          },
          state.accountEmail || t('signedInEmailUnavailable'),
        ),
        el('span', { class: 'subtitle' }, hasKnownTier ? state.tierLabel : t('unconfirmedTier')),
      );

      const hState = state.history || { checked: false, enabled: null, checkedAt: null };
      const historyPillClass = !hState.checked
        ? 'muted'
        : hState.enabled === true
          ? 'ok'
          : 'warn';
      const historyPillLabel = !hState.checked
        ? t('historyLabelNotChecked')
        : hState.enabled === true
          ? t('historyLabelOn')
          : hState.enabled === false
            ? t('historyLabelOff')
            : t('historyLabelUnknown');
      const historyDataState = !hState.checked
        ? 'unchecked'
        : hState.enabled === true
          ? 'on'
          : hState.enabled === false
            ? 'off'
            : 'unknown';
      const historyTargetEnabled = hState.checked && typeof hState.enabled === 'boolean' ? !hState.enabled : null;
      const confirmingAccountHistory =
        snapshotMatchesCurrent(state.confirmHistorySnapshot) &&
        state.confirmHistorySnapshot.source === 'account' &&
        historyTargetEnabled !== null &&
        state.confirmHistorySnapshot.enabled === historyTargetEnabled;
      const historyActionBtn = historyTargetEnabled === null
        ? el('button', {
            type: 'button',
            class: 'sm',
            'data-role': 'account-history-check-btn',
            disabled: state.busy,
            onclick: onCheckPrivacy,
          }, t('privacyRecheckBtn'))
        : el('button', {
            type: 'button',
            class: confirmingAccountHistory
              ? (historyTargetEnabled ? 'primary sm' : 'danger sm')
              : 'sm',
            'data-role': 'account-history-toggle-btn',
            disabled: state.busy,
            onclick: () => onToggleHistory(historyTargetEnabled, 'account'),
          }, confirmingAccountHistory
            ? (historyTargetEnabled ? t('historyConfirmTurnOn') : t('historyConfirmTurnOff'))
            : (historyTargetEnabled ? t('historyTurnOnBtn') : t('historyTurnOffBtn')));

      const historyRow = el('div', { 'data-role': 'account-history-block', style: 'display:flex;flex-direction:column;gap:6px' },
        el('div', { class: 'terms-row', 'data-role': 'account-history-row' },
          el('span', { class: 'terms-meta' },
            el('span', null, t('historyRowLabel')),
            el('span', { class: 'pill ' + historyPillClass, 'data-role': 'account-history-status', 'data-history-state': historyDataState }, historyPillLabel),
          ),
          el('div', { class: 'btn-row' },
            historyActionBtn,
            confirmingAccountHistory
              ? el('button', {
                  type: 'button',
                  class: 'sm',
                  'data-role': 'account-history-cancel-btn',
                  disabled: state.busy,
                  onclick: () => { state.confirmHistorySnapshot = null; render(); },
                }, t('cancel'))
              : null,
          ),
        ),
        confirmingAccountHistory
          ? el('div', { class: 'history-notice', 'data-role': 'account-history-confirm-note' },
              state.confirmHistorySnapshot.enabled ? t('historyConfirmOnDesc') : t('historyConfirmOffDesc'),
            )
          : null,
      );

      const wState = state.watermark || { checked: false, enabled: null, checkedAt: null };
      const watermarkPillClass = !wState.checked
        ? 'muted'
        : wState.enabled === false
          ? 'ok'
          : wState.enabled === true
            ? 'warn'
            : 'muted';
      const watermarkPillLabel = !wState.checked
        ? t('historyLabelNotChecked')
        : wState.enabled === true
          ? t('watermarkLabelOn')
          : wState.enabled === false
            ? t('watermarkLabelOff')
            : t('watermarkLabelUnset');
      const watermarkDataState = !wState.checked
        ? 'unchecked'
        : wState.enabled === true
          ? 'on'
          : wState.enabled === false
            ? 'off'
            : 'unset';
      const watermarkTargetEnabled = !wState.checked ? null : wState.enabled === false;
      const confirmingWatermark =
        snapshotMatchesCurrent(state.confirmWatermarkSnapshot) &&
        watermarkTargetEnabled !== null &&
        state.confirmWatermarkSnapshot.enabled === watermarkTargetEnabled;
      const watermarkActionBtn = watermarkTargetEnabled === null
        ? el('button', {
            type: 'button',
            class: 'sm',
            'data-role': 'account-watermark-check-btn',
            disabled: state.busy,
            onclick: onCheckPrivacy,
          }, t('privacyRecheckBtn'))
        : el('button', {
            type: 'button',
            class: confirmingWatermark
              ? (watermarkTargetEnabled ? 'sm' : 'primary sm')
              : 'sm',
            'data-role': 'account-watermark-toggle-btn',
            disabled: state.busy,
            onclick: () => onToggleWatermark(watermarkTargetEnabled),
          }, confirmingWatermark
            ? (watermarkTargetEnabled ? t('historyConfirmTurnOn') : (wState.enabled === null ? t('watermarkConfirmLockOff') : t('historyConfirmTurnOff')))
            : (watermarkTargetEnabled ? t('watermarkTurnOnBtn') : (wState.enabled === null ? t('watermarkLockOffBtn') : t('watermarkTurnOffBtn'))));

      const watermarkRow = el('div', { 'data-role': 'account-watermark-block', style: 'display:flex;flex-direction:column;gap:6px' },
        el('div', { class: 'terms-row', 'data-role': 'account-watermark-row' },
          el('span', { class: 'terms-meta' },
            el('span', null, t('watermarkRowLabel')),
            el('span', { class: 'pill ' + watermarkPillClass, 'data-role': 'account-watermark-status', 'data-watermark-state': watermarkDataState }, watermarkPillLabel),
          ),
          el('div', { class: 'btn-row' },
            watermarkActionBtn,
            confirmingWatermark
              ? el('button', {
                  type: 'button',
                  class: 'sm',
                  'data-role': 'account-watermark-cancel-btn',
                  disabled: state.busy,
                  onclick: () => { state.confirmWatermarkSnapshot = null; render(); },
                }, t('cancel'))
              : null,
          ),
        ),
        confirmingWatermark
          ? el('div', { class: 'history-notice', 'data-role': 'account-watermark-confirm-note' },
              state.confirmWatermarkSnapshot.enabled ? t('watermarkConfirmOnDesc') : t('watermarkConfirmOffDesc'),
            )
          : null,
      );

      const cState = state.conversations || { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
      const conversationsDangerSection = el('details', {
        class: 'terms-details',
        'data-role': 'conversations-danger-details',
        ...((confirmingClearAll || state.openDetails.clearConversations) ? { open: true } : {}),
        ontoggle: (e) => {
          state.openDetails.clearConversations = Boolean(e.target && e.target.open);
          reportSize();
        },
      },
        el('summary', null, t('clearConversationsSummary')),
        confirmingClearAll
          ? el('div', { class: 'history-confirm', 'data-role': 'clear-conversations-warning', style: 'margin-top:8px' },
              (cState.checked && typeof cState.count === 'number')
                ? t(cState.truncated ? 'clearConversationsConfirmWarningCountTruncated' : 'clearConversationsConfirmWarningCount', { count: cState.count })
                : t('clearConversationsConfirmWarning'))
          : el('div', { class: 'subtitle', style: 'margin-top:6px' }, t('clearConversationsDesc')),
        (cState.checked && typeof cState.count === 'number')
          ? el('div', { class: 'subtitle', 'data-role': 'conversations-count-status', style: 'margin-top:4px' },
              t(cState.truncated ? 'conversationsCountTruncated' : 'conversationsCountText', { count: cState.count }))
          : null,
        (cState.lastClear && typeof cState.lastClear === 'object')
          ? el('div', { class: 'subtitle', 'data-role': 'conversations-last-clear', style: 'margin-top:4px' },
              t('conversationsLastClearText', {
                deleted: cState.lastClear.deleted ?? 0,
                failed: cState.lastClear.failed ?? 0,
                remaining: cState.lastClear.remaining ?? 0,
              }))
          : null,
        el('div', { class: 'btn-row', style: 'margin-top:8px' },
          el('button', {
            type: 'button',
            class: 'sm',
            'data-role': 'count-conversations-btn',
            disabled: state.busy,
            onclick: onCountConversations,
          }, t('checkConversationsCountBtn')),
          el('button', {
            type: 'button',
            class: 'danger sm',
            'data-role': 'clear-conversations-btn',
            disabled: state.busy,
            onclick: onClearAllConversations,
          }, state.busy && state.busyAction === 'clear_all_conversations'
            ? t('clearingConversations')
            : (confirmingClearAll ? t('clearConversationsConfirmBtn') : t('clearConversationsBtn'))),
          confirmingClearAll
            ? el('button', {
                type: 'button',
                class: 'sm',
                'data-role': 'clear-conversations-cancel-btn',
                disabled: state.busy,
                onclick: () => { state.confirmClearConversationsSnapshot = null; render(); },
              }, t('cancel'))
            : null,
        ),
      );

      mainEl.appendChild(
        el('div', { class: 'card', 'data-role': 'usage-models-card' },
          el('div', { class: 'section-head' },
            el('h2', { class: 'section-title' }, t('usageAndModelsSection')),
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'quota-refresh-btn',
              disabled: state.busy,
              onclick: () => callTool('gemini_account_ui_action', { action: 'refresh_quota' }),
            }, state.busy && state.busyAction === 'refresh_quota' ? t('refreshing') : t('refresh')),
          ),
          quotaContent,
          modelsSection,
        ),
      );

      mainEl.appendChild(
        el('div', { class: 'card', 'data-role': 'account-card' },
          el('div', { class: 'section-head' },
            el('h2', { class: 'section-title' }, t('accountSection')),
            state.readOnlyExternal ? el('span', { class: 'subtitle' }, t('externalAuthBadge')) : null,
          ),
          identityRow,
          termsRow,
          historyRow,
          watermarkRow,
          conversationsDangerSection,
          accountActions,
        ),
      );

      const featuresCard = renderFeaturesCard();
      if (featuresCard) mainEl.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) mainEl.appendChild(workerCard);
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) mainEl.appendChild(agyCard);
    }

    mainEl.appendChild(runtimeUpdates());
    root.appendChild(
      el('footer', { class: 'foot' }, isGatewayMode ? t('footerNoteGateway') : t('footerNote')),
    );
    if (focusDesc) {
      restoreFocusDescriptor(focusDesc);
      if (!state.busy) pendingAsyncFocusDesc = null;
    } else if (!state.busy && pendingAsyncFocusDesc) {
      const pendingDesc = pendingAsyncFocusDesc;
      pendingAsyncFocusDesc = null;
      restoreFocusDescriptor(pendingDesc);
    }
    reportSize();
    scheduleCountdownTick();
  }

  // Register host message listener BEFORE sending ui/initialize so no notification is missed.
  window.addEventListener('message', (event) => {
    if (disposed) return;
    if (event.source !== window.parent) return;
    if (trustedHostOrigin && event.origin && event.origin !== trustedHostOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (!trustedHostOrigin && event.origin && event.origin !== 'null') {
      trustedHostOrigin = event.origin;
    }

    if (Object.prototype.hasOwnProperty.call(msg, 'id') && !msg.method) {
      const waiter = pendingRpc.get(msg.id);
      if (!waiter) return;
      pendingRpc.delete(msg.id);
      if (msg.error) waiter.reject(new Error((msg.error && msg.error.message) || 'Host RPC error'));
      else waiter.resolve(msg.result);
      return;
    }
    if (msg.method === 'ping' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      postRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'ui/resource-teardown' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      postRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
      teardown();
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params);
      return;
    }
    if (msg.method === 'ui/notifications/tool-input') {
      state.loading = true;
      render();
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      receivedInitialResult = true;
      const params = msg.params;
      if (params && params.structuredContent && typeof params.structuredContent === 'object') {
        applyStructured(params.structuredContent, ++snapshotSeq);
      } else if (params && params.isError) {
        state.loading = false;
        const rawText = params.content && params.content[0] && params.content[0].text;
        state.banner = rawText ? { kind: 'err', text: String(rawText) } : { kind: 'err', key: 'bannerOperationFailed' };
        render();
      } else {
        state.loading = false;
        render();
      }
      return;
    }
    if (msg.method === 'ui/notifications/tool-cancelled') {
      state.loading = false;
      state.busy = false;
      state.busyAction = null;
      state.banner = { kind: 'info', key: 'bannerOperationCancelled' };
      render();
    }
  });

  window.addEventListener('pagehide', teardown);
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onViewResume);
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onViewResume);
  }

  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => reportSize());
    resizeObserver.observe(document.documentElement);
  }

  render();

  sendRequest('ui/initialize', {
    appInfo: { name: 'gemini-app-account', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: PROTOCOL_VERSION,
  })
    .then((res) => {
      if (disposed) return;
      initialized = true;
      if (res && res.hostContext) applyHostContext(res.hostContext);
      sendNotification('ui/notifications/initialized', {});
      if (/*AUTO_VERSION*/false) {
        void checkRuntime(false);
        versionTimer = setInterval(() => { if (!document.hidden) void checkRuntime(false); }, 86400000);
      }
      reportSize();
      scheduleAutoRefresh();
      bootstrapTimer = setTimeout(() => {
        bootstrapTimer = null;
        if (!disposed && !receivedInitialResult) {
          callTool('gemini_account', { action: 'status', refresh_quota: true }, { silent: true }).catch((err) => {
            if (disposed) return;
            state.loading = false;
            state.banner = err && err.message ? { kind: 'err', text: String(err.message) } : { kind: 'err', key: 'bannerLoadStatusFailed' };
            render();
          });
        }
      }, 150);
    })
    .catch((err) => {
      if (disposed) return;
      state.loading = false;
      state.banner = {
        kind: 'err',
        key: 'bannerHostConnectFailed',
        params: { detail: (err && err.message) ? String(err.message) : '' },
        detailFallbackKey: 'unknownError',
      };
      render();
    });`;
