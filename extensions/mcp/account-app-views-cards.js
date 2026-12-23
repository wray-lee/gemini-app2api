export const ACCOUNT_APP_VIEWS_CARDS_JS = `  function renderConnectionModeBar(disabled) {
    const isGateway = state.connectionMode === 'gateway';
    const targetMode = isGateway ? 'direct' : 'gateway';
    const lockedByRouting = isModeSwitchLockedByRouting();
    const btnDisabled = Boolean(disabled || lockedByRouting);
    return el('div', { class: 'mode-bar' + (lockedByRouting ? ' locked' : ''), 'data-role': 'connection-mode-bar' },
      el('div', { class: 'mode-bar-row' },
        el('div', { class: 'mode-current' },
          el('h2', { class: 'section-title' }, t('connectionModeLabel')),
          el('span', { class: 'pill info mode-active-pill', 'data-role': 'active-connection-mode' },
            el('span', { class: 'dot', 'aria-hidden': 'true' }),
            isGateway ? t('modeGateway') : t('modeDirectOAuth'),
          ),
        ),
        el('button', {
          type: 'button',
          class: 'sm mode-switch-action',
          'data-role': 'mode-btn',
          'data-mode': targetMode,
          disabled: btnDisabled,
          onclick: () => onSetConnectionMode(targetMode),
        }, isGateway ? t('modeSwitchToDirect') : t('modeSwitchToGateway')),
      ),
      lockedByRouting
        ? el('div', { class: 'mode-lock-note', 'data-role': 'connection-mode-locked-note' }, t('modeSwitchLockedByRouting'))
        : null,
    );
  }

  // Direct OAuth mode only: silently checks History + Memory and only renders
  // actionable warning cards when History is OFF or Memory is ON.
  // Gateway mode renders no warning cards here at all.
  function renderDirectPrivacyAlerts() {
    if (state.connectionMode === 'gateway' || !state.signedIn) return [];
    const cards = [];
    const h = state.history || { checked: false, enabled: null, checkedAt: null };
    const m = state.memory || { checked: false, enabled: null, checkedAt: null };
    if (h.checked && h.enabled === false) {
      const confirmingAlertOn =
        snapshotMatchesCurrent(state.confirmHistorySnapshot) &&
        state.confirmHistorySnapshot.enabled === true &&
        state.confirmHistorySnapshot.source === 'alert';
      cards.push(
        el('div', { class: 'card', 'data-role': 'history-off-card' },
          el('div', { class: 'section-head' },
            el('h2', { class: 'section-title' }, t('historyOffTitle')),
            el('span', { class: 'pill warn', 'data-role': 'history-status', 'data-history-state': 'off' }, t('historyLabelOff')),
          ),
          el('div', { class: 'history-confirm', 'data-role': 'history-off-warning' }, t('historyOffWarning')),
          confirmingAlertOn
            ? el('div', { class: 'history-notice', 'data-role': 'history-off-confirm-note' }, t('historyConfirmOnDesc'))
            : null,
          el('div', { class: 'btn-row' },
            el('button', {
              type: 'button',
              class: 'primary sm',
              'data-role': 'history-turn-on-btn',
              disabled: state.busy,
              onclick: () => onToggleHistory(true, 'alert'),
            }, confirmingAlertOn ? t('historyConfirmTurnOn') : t('historyTurnOnBtn')),
            confirmingAlertOn
              ? el('button', {
                  type: 'button',
                  class: 'sm',
                  'data-role': 'history-off-cancel-btn',
                  disabled: state.busy,
                  onclick: () => { state.confirmHistorySnapshot = null; render(); },
                }, t('cancel'))
              : null,
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'history-activity-btn',
              onclick: openHistoryActivityLink,
            }, t('historyOpenActivityBtn')),
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'privacy-recheck-btn',
              disabled: state.busy,
              onclick: onCheckPrivacy,
            }, t('privacyRecheckBtn')),
          ),
        ),
      );
    }
    if (m.checked && m.enabled === true) {
      cards.push(
        el('div', { class: 'card', 'data-role': 'memory-on-card' },
          el('div', { class: 'section-head' },
            el('h2', { class: 'section-title' }, t('memoryOnTitle')),
            el('span', { class: 'pill warn', 'data-role': 'memory-status', 'data-memory-state': 'on' }, t('memoryLabelOn')),
          ),
          el('div', { class: 'history-confirm', 'data-role': 'memory-on-warning' }, t('memoryOnWarning')),
          el('div', { class: 'btn-row' },
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'memory-turn-off-btn',
              disabled: state.busy,
              onclick: onTurnOffMemory,
            }, t('memoryTurnOffBtn')),
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'privacy-recheck-btn',
              disabled: state.busy,
              onclick: onCheckPrivacy,
            }, t('privacyRecheckBtn')),
          ),
        ),
      );
    }
    if (state.privacyCheckIncomplete && (!h.checked || !m.checked)) {
      cards.push(
        el('div', { class: 'card', 'data-role': 'privacy-incomplete-card' },
          el('div', { class: 'section-head' },
            el('h2', { class: 'section-title' }, t('privacyCheckIncompleteTitle')),
            el('span', { class: 'pill warn', 'data-role': 'privacy-incomplete-pill' }, t('privacyIncompletePill')),
          ),
          el('div', { class: 'history-confirm', 'data-role': 'privacy-incomplete-warning' }, t('privacyCheckIncompleteBody')),
          el('div', { class: 'btn-row' },
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'privacy-recheck-btn',
              disabled: state.busy,
              onclick: onCheckPrivacy,
            }, t('privacyRecheckBtn')),
          ),
        ),
      );
    }
    return cards;
  }

  function sameGatewayOrigin(a, b) {
    if (!a || !b) return false;
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  }

  function renderGatewayConfigCard() {
    const gw = state.gateway || {};
    const hostChanged = Boolean(gw.url && state.gatewayUrlInput.trim() && !sameGatewayOrigin(gw.url, state.gatewayUrlInput.trim()));
    const syncGatewayDirtyDom = () => {
      const testBtn = root.querySelector('[data-role="gateway-test-btn"]');
      if (testBtn) testBtn.disabled = Boolean(state.busy || state.gatewayDirty);
      const refreshBtn = root.querySelector('[data-role="gateway-refresh-btn"]');
      if (refreshBtn) refreshBtn.disabled = Boolean(state.busy || state.gatewayDirty);
      const agyEnableBtn = root.querySelector('[data-role="antigravity-enable-btn"], [data-role="antigravity-sync-btn"], [data-role="antigravity-confirm-enable-btn"]');
      if (agyEnableBtn) agyEnableBtn.disabled = Boolean(state.busy || state.gatewayDirty || !(state.antigravityRouting && state.antigravityRouting.canEnable));
      const nextHostChanged = Boolean(gw.url && state.gatewayUrlInput.trim() && !sameGatewayOrigin(gw.url, state.gatewayUrlInput.trim()));
      const keyInputEl = root.querySelector('[data-role="gateway-apikey-input"]');
      if (keyInputEl) {
        keyInputEl.setAttribute(
          'placeholder',
          gw.hasApiKey && gw.apiKeyMask && !nextHostChanged
            ? t('gatewayApiKeySavedPlaceholder', { mask: gw.apiKeyMask })
            : t('gatewayApiKeyOptionalPlaceholder'),
        );
      }
      const clearRowEl = root.querySelector('[data-role="gateway-clear-key-row"]');
      if (clearRowEl) {
        const hideClear = Boolean(state.gatewayApiKeyInput || nextHostChanged);
        clearRowEl.style.display = hideClear ? 'none' : '';
        const cb = clearRowEl.querySelector('[data-role="gateway-clear-key-checkbox"]');
        if (cb && hideClear) {
          cb.checked = false;
          state.gatewayClearApiKey = false;
        }
      }
      const dirtyNoteEl = root.querySelector('[data-role="gateway-dirty-note"]');
      if (dirtyNoteEl) {
        dirtyNoteEl.style.display = state.gatewayDirty ? '' : 'none';
      }
      if (!clearGatewaySnapshotMatchesCurrent(state.confirmClearGatewaySnapshot)) {
        const confirmNote = root.querySelector('[data-role="gateway-clear-confirm-note"]');
        if (confirmNote) confirmNote.style.display = 'none';
        const cancelClearBtn = root.querySelector('[data-role="gateway-clear-cancel-btn"]');
        if (cancelClearBtn) cancelClearBtn.style.display = 'none';
        const clearBtn = root.querySelector('[data-role="gateway-clear-btn"]');
        if (clearBtn) clearBtn.textContent = t('gatewayClearBtn');
      }
    };
    const urlInput = el('input', {
      id: 'gateway-url-input',
      type: 'url',
      inputmode: 'url',
      autocomplete: 'url',
      autocorrect: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      'data-role': 'gateway-url-input',
      placeholder: 'http://127.0.0.1:18989',
      value: state.gatewayUrlInput,
      disabled: state.busy || Boolean(state.features && state.features.corrupt),
      oninput: (e) => {
        state.gatewayUrlInput = e.target.value;
        state.gatewayDirty = true;
        state.confirmClearGatewaySnapshot = null;
        syncGatewayDirtyDom();
      },
      onkeydown: (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          onSaveGatewayConfig();
        }
      },
    });
    const keyPlaceholder = gw.hasApiKey && gw.apiKeyMask && !hostChanged
      ? t('gatewayApiKeySavedPlaceholder', { mask: gw.apiKeyMask })
      : t('gatewayApiKeyOptionalPlaceholder');
    const keyInput = el('input', {
      id: 'gateway-apikey-input',
      type: state.showGatewayApiKey ? 'text' : 'password',
      'data-role': 'gateway-apikey-input',
      autocomplete: 'off',
      autocorrect: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      placeholder: keyPlaceholder,
      value: state.gatewayApiKeyInput,
      disabled: state.busy || Boolean(state.features && state.features.corrupt),
      oninput: (e) => {
        state.gatewayApiKeyInput = e.target.value;
        state.gatewayDirty = true;
        state.confirmClearGatewaySnapshot = null;
        if (state.gatewayApiKeyInput) {
          state.gatewayClearApiKey = false;
        }
        syncGatewayDirtyDom();
      },
      onkeydown: (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          onSaveGatewayConfig();
        }
      },
    });
    const keyVisibilityBtn = el('button', {
      type: 'button',
      class: 'sm',
      'data-role': 'gateway-apikey-visibility-btn',
      'aria-pressed': state.showGatewayApiKey ? 'true' : 'false',
      'aria-controls': 'gateway-apikey-input',
      disabled: state.busy || Boolean(state.features && state.features.corrupt),
      onclick: (e) => {
        state.showGatewayApiKey = !state.showGatewayApiKey;
        const nextType = state.showGatewayApiKey ? 'text' : 'password';
        const inputEl = root.querySelector('[data-role="gateway-apikey-input"]');
        if (inputEl) {
          inputEl.type = nextType;
          if (typeof inputEl.setAttribute === 'function') inputEl.setAttribute('type', nextType);
        }
        const btnEl = e.currentTarget || e.target;
        if (btnEl) {
          btnEl.setAttribute('aria-pressed', state.showGatewayApiKey ? 'true' : 'false');
          btnEl.textContent = state.showGatewayApiKey ? t('gatewayApiKeyHide') : t('gatewayApiKeyShow');
        }
      },
    }, state.showGatewayApiKey ? t('gatewayApiKeyHide') : t('gatewayApiKeyShow'));
    const clearKeyRow = gw.hasApiKey
      ? el('label', {
          class: 'check-row',
          'data-role': 'gateway-clear-key-row',
          ...(state.gatewayApiKeyInput || hostChanged ? { style: 'display:none' } : {}),
        },
          el('input', {
            type: 'checkbox',
            'data-role': 'gateway-clear-key-checkbox',
            checked: state.gatewayClearApiKey,
            disabled: state.busy,
            onchange: (e) => {
              state.gatewayClearApiKey = Boolean(e.target.checked);
              state.gatewayDirty = true;
              state.confirmClearGatewaySnapshot = null;
              syncGatewayDirtyDom();
            },
          }),
          el('span', null, t('gatewayClearKeyCheckbox')),
        )
      : null;

    const clearGatewayConfirmActive = clearGatewaySnapshotMatchesCurrent(state.confirmClearGatewaySnapshot);
    return el('div', { class: 'card', 'data-role': 'gateway-config-card' },
      el('div', { class: 'section-head' },
        el('h2', { class: 'section-title' }, t('gatewaySection')),
        el('span', { class: 'subtitle' }, 'gemini-app2api'),
      ),
      el('div', { class: 'subtitle' }, t('gatewayIntro')),
      el('div', { class: 'field-group' },
        el('label', { class: 'field-label', for: 'gateway-url-input' }, t('gatewayUrlLabel')),
        urlInput,
      ),
      el('div', { class: 'field-group' },
        el('label', { class: 'field-label', for: 'gateway-apikey-input' }, t('gatewayApiKeyLabel')),
        el('div', { class: 'input-row' }, keyInput, keyVisibilityBtn),
      ),
      clearKeyRow,
      el('div', {
        class: 'dirty-note',
        'data-role': 'gateway-dirty-note',
        ...(state.gatewayDirty ? {} : { style: 'display:none' }),
      }, t('gatewayUnsavedChanges')),
      clearGatewayConfirmActive
        ? el('div', { class: 'history-notice', 'data-role': 'gateway-clear-confirm-note' }, t('gatewayClearConfirmDesc'))
        : null,
      el('div', { class: 'btn-row' },
        el('button', {
          type: 'button',
          class: 'primary',
          'data-role': 'gateway-save-btn',
          disabled: state.busy || Boolean(state.features && state.features.corrupt),
          onclick: onSaveGatewayConfig,
        }, state.busy && state.busyAction === 'save_gateway_config' ? t('gatewaySaving') : t('gatewaySaveAndTest')),
        gw.configured
          ? el('button', {
              type: 'button',
              'data-role': 'gateway-test-btn',
              disabled: state.busy || state.gatewayDirty,
              onclick: onTestGatewayConnection,
            }, t('gatewayTestBtn'))
          : null,
        gw.configured
          ? el('button', {
              type: 'button',
              class: 'danger sm',
              'data-role': 'gateway-clear-btn',
              disabled: state.busy,
              onclick: onClearGatewayConfig,
            }, clearGatewayConfirmActive ? t('gatewayClearConfirmBtn') : t('gatewayClearBtn'))
          : null,
        clearGatewayConfirmActive
          ? el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'gateway-clear-cancel-btn',
              disabled: state.busy,
              onclick: () => { state.confirmClearGatewaySnapshot = null; render(); scheduleAutoRefresh(); },
            }, t('cancel'))
          : null,
      ),
      state.directAccountPreserved || state.signedIn ? el('div', { class: 'subtitle' }, t('gatewayDirectPreservedHint')) : null,
    );
  }

  function formatTierDisplayName(tier) {
    const key = String(tier || 'unknown').toLowerCase();
    if (key === 'ultra_neon') return 'Google AI Ultra (Neon)';
    if (key === 'ultra') return 'Google AI Ultra';
    if (key === 'pro') return 'Google AI Pro';
    if (key === 'plus') return 'Google AI Plus';
    if (key === 'free') return t('tierFree');
    return tier ? String(tier) : t('tierUnknown');
  }

  function renderTierQuotaGroup(tierInfo) {
    const rows = [];
    if (Array.isArray(tierInfo.windows) && tierInfo.windows.length > 0) {
      for (const win of tierInfo.windows) {
        const pct = typeof win.avgRemainingPercent === 'number' && Number.isFinite(win.avgRemainingPercent)
          ? Math.max(0, Math.min(100, Math.round(win.avgRemainingPercent)))
          : null;
        const minPct = typeof win.minRemainingPercent === 'number' && Number.isFinite(win.minRemainingPercent)
          ? Math.max(0, Math.min(100, Math.round(win.minRemainingPercent)))
          : pct;
        const fillClass = pct === null ? '' : pct <= 15 ? 'err' : pct <= 35 ? 'warn' : '';
        let track = null;
        if (pct !== null) {
          const fill = el('div', { class: 'bar-fill ' + fillClass });
          fill.style.width = pct + '%';
          track = el('div', { class: 'bar-track' }, fill);
        }
        const valText = pct === null
          ? t('quotaAvailable')
          : win.accountCount > 1
            ? t('gatewayTierAvgMin', { avg: pct, min: minPct })
            : t('quotaPercentLeft', { pct });
        rows.push(
          el('div', { class: 'quota-row' },
            el('div', { class: 'quota-meta' },
              el('span', { class: 'quota-label' }, String(win.label || t('quotaUsageWindow'))),
              el('span', { class: 'quota-val' }, valText),
            ),
            track,
          ),
        );
      }
    } else if (typeof tierInfo.remainingPercentAvg === 'number' && Number.isFinite(tierInfo.remainingPercentAvg)) {
      const pct = Math.max(0, Math.min(100, Math.round(tierInfo.remainingPercentAvg)));
      const minPct = typeof tierInfo.remainingPercentMin === 'number' && Number.isFinite(tierInfo.remainingPercentMin)
        ? Math.max(0, Math.min(100, Math.round(tierInfo.remainingPercentMin)))
        : pct;
      const fillClass = pct <= 15 ? 'err' : pct <= 35 ? 'warn' : '';
      const fill = el('div', { class: 'bar-fill ' + fillClass });
      fill.style.width = pct + '%';
      const valText = tierInfo.remainingPercentCount > 1
        ? t('gatewayTierAvgMin', { avg: pct, min: minPct })
        : t('quotaPercentLeft', { pct });
      rows.push(
        el('div', { class: 'quota-row' },
          el('div', { class: 'quota-meta' },
            el('span', { class: 'quota-label' }, t('quotaUsageWindow')),
            el('span', { class: 'quota-val' }, valText),
          ),
          el('div', { class: 'bar-track' }, fill),
        ),
      );
    } else if (typeof tierInfo.snapshotCount === 'number' && tierInfo.snapshotCount > 0) {
      rows.push(el('div', { class: 'subtitle' }, t('gatewayTierNonPctSnapshot')));
    } else {
      rows.push(el('div', { class: 'subtitle' }, t('gatewayTierNoSnapshot')));
    }

    const totalAcc = tierInfo.accountCount || 0;
    const snapAcc = typeof tierInfo.snapshotCount === 'number' ? tierInfo.snapshotCount : totalAcc;
    const countLabel = snapAcc > 0 && snapAcc < totalAcc
      ? t('gatewayTierAccountsPartial', { total: totalAcc, snaps: snapAcc })
      : t('gatewayTierAccounts', { count: totalAcc });

    return el('div', { class: 'tier-quota-group', 'data-tier': String(tierInfo.tier || 'unknown') },
      el('div', { class: 'tier-quota-head' },
        el('span', { class: 'tier-quota-name' }, formatTierDisplayName(tierInfo.tier)),
        el('span', { class: 'subtitle' }, countLabel),
      ),
      ...rows,
    );
  }

  function renderGatewayPoolCard() {
    const gw = state.gateway || {};
    if (!gw.configured) return null;
    const parsed = gw.quotaParsed;
    const metricNodes = [];
    if (parsed && typeof parsed.ready === 'boolean') {
      metricNodes.push(
        el('div', { class: 'gw-metric-row' },
          el('span', { class: 'gw-metric-label' }, t('gatewayReadyLabel')),
          el('span', { class: 'pill ' + (parsed.ready ? 'ok' : 'warn') }, parsed.ready ? t('gatewayReadyYes') : t('gatewayReadyNo')),
        ),
      );
    }
    if (parsed && typeof parsed.eligibleAccounts === 'number' && typeof parsed.totalAccounts === 'number') {
      metricNodes.push(
        el('div', { class: 'gw-metric-row' },
          el('span', { class: 'gw-metric-label' }, t('gatewayAccountsLabel')),
          el('span', { class: 'gw-metric-val' }, t('gatewayAccountsValue', {
            eligible: parsed.eligibleAccounts,
            total: parsed.totalAccounts,
            verified: typeof parsed.verifiedAccounts === 'number' ? parsed.verifiedAccounts : 0,
          })),
        ),
      );
    }
    const tierGroups = parsed && Array.isArray(parsed.tiers) && parsed.tiers.length > 0
      ? el('div', { class: 'tier-quota-list', 'data-role': 'tier-quota-list' }, ...parsed.tiers.map(renderTierQuotaGroup))
      : null;
    if (!tierGroups && parsed && parsed.subscriptionTiers) {
      metricNodes.push(
        el('div', { class: 'gw-metric-row' },
          el('span', { class: 'gw-metric-label' }, t('gatewayTiersLabel')),
          el('span', { class: 'gw-metric-val' }, String(parsed.subscriptionTiers)),
        ),
      );
    }
    const modelsSection = Array.isArray(gw.models) && gw.models.length
      ? el('details', {
          class: 'models-details',
          'data-role': 'models-details',
          ...(state.openDetails.models ? { open: true } : {}),
          ontoggle: (e) => {
            state.openDetails.models = Boolean(e.target && e.target.open);
            reportSize();
          },
        },
          el('summary', null, t('availableModelsSummary', { count: gw.models.length })),
          el('div', { class: 'chips' }, ...gw.models.map((m) => el('span', { class: 'chip' }, String(m)))),
        )
      : null;

    let bodyNode = null;
    if (gw.error) {
      bodyNode = el('div', { class: 'subtitle' }, gw.error);
    } else if (gw.connected) {
      const noSnapshotsYet = Boolean(parsed && parsed.snapshotCount === 0);
      bodyNode = el('div', { class: 'gw-metrics' },
        ...metricNodes,
        tierGroups,
        noSnapshotsYet ? el('div', { class: 'subtitle' }, t('gatewayNoSnapshotsHint')) : null,
        parsed && parsed.snapshotNote ? el('div', { class: 'subtitle' }, String(parsed.snapshotNote)) : null,
        !parsed && gw.mcpNote ? el('div', { class: 'subtitle' }, String(gw.mcpNote)) : null,
      );
    } else {
      bodyNode = el('div', { class: 'subtitle' }, t('gatewayClickRefresh'));
    }

    return el('div', { class: 'card', 'data-role': 'gateway-pool-card' },
      el('div', { class: 'section-head' },
        el('h2', { class: 'section-title' }, t('gatewayPoolSection')),
        el('button', {
          type: 'button',
          class: 'sm',
          'data-role': 'gateway-refresh-btn',
          disabled: state.busy || state.gatewayDirty,
          onclick: () => callTool('gemini_account_ui_action', { action: 'refresh_quota' }),
        }, state.busy && state.busyAction === 'refresh_quota' ? t('refreshing') : t('refresh')),
      ),
      bodyNode,
      modelsSection,
    );
  }

  function renderWorkerCard() {
    const features = state.features;
    if (!features) return null;
    const workerItem = Array.isArray(features.items) ? features.items.find((i) => i && i.id === 'worker') : null;
    const workerEnabled = workerItem ? Boolean(workerItem.enabled) : true;
    const isGateway = state.connectionMode === 'gateway';
    const gw = state.gateway || {};
    const savedDefault = isGateway
      ? (typeof gw.defaultModel === 'string' && gw.defaultModel ? gw.defaultModel : 'auto')
      : (typeof features.defaultModel === 'string' && features.defaultModel ? features.defaultModel : 'auto');
    const eligible = isGateway
      ? (Array.isArray(gw.models) && gw.models.length > 0 ? gw.models : state.availableModels)
      : (state.signedIn && state.tierConfirmed && state.eligibleModels.length
          ? state.eligibleModels
          : state.availableModels);
    const autoResolved = isGateway
      ? (gw.autoResolvedModel || null)
      : (state.signedIn && state.tierConfirmed ? state.autoResolvedModel : null);
    const autoLabel = isGateway
      ? (autoResolved ? t('workerAutoGatewayDefaultResolved', { model: autoResolved }) : t('workerAutoGatewayDefault'))
      : autoResolved
        ? t('workerAutoByPlanResolved', { model: autoResolved })
        : t('workerAutoByPlan');
    const savedUnavailable = savedDefault !== 'auto' && eligible.indexOf(savedDefault) === -1;

    const seenOpts = new Set(['auto']);
    const optionSpecs = [{ value: 'auto', label: autoLabel }];
    if (savedUnavailable && !seenOpts.has(savedDefault)) {
      seenOpts.add(savedDefault);
      optionSpecs.push({
        value: savedDefault,
        label: isGateway ? savedDefault : t('workerModelUnavailableOpt', { model: savedDefault }),
      });
    }
    for (const id of eligible) {
      if (typeof id !== 'string' || !id || seenOpts.has(id)) continue;
      seenOpts.add(id);
      optionSpecs.push({ value: id, label: id });
    }

    const selectEl = el(
      'select',
      {
        id: 'worker-default-model-select',
        'aria-labelledby': 'worker-default-model-label',
        'aria-describedby': 'worker-default-model-desc',
        'data-role': 'worker-default-model',
        disabled: state.busy || Boolean(features.corrupt) || !workerEnabled || (isGateway && !gw.configured),
        onchange: (e) => onSetDefaultModel(e.target.value),
      },
      ...optionSpecs.map((opt) =>
        el('option', { value: opt.value, selected: opt.value === savedDefault }, opt.label),
      ),
    );
    selectEl.value = savedDefault;

    const workerToggle = el('button', {
      type: 'button',
      class: 'switch',
      role: 'switch',
      'data-feature-toggle': 'worker',
      'aria-checked': workerEnabled ? 'true' : 'false',
      'aria-labelledby': 'worker-section-title',
      disabled: state.busy || Boolean(features.corrupt),
      onclick: () => onToggleFeature('worker', !workerEnabled),
    }, el('span', { class: 'switch-knob', 'aria-hidden': 'true' }));

    return el('div', { class: 'card' },
      el('div', { class: 'section-head' },
        el('h2', { id: 'worker-section-title', class: 'section-title' }, t('workerSection')),
        el('div', { class: 'btn-row' },
          el('span', { class: 'subtitle' }, 'gemini-app-worker'),
          workerToggle,
        ),
      ),
      el('div', { class: 'feature-row' },
        el('div', { class: 'feature-info' },
          el('div', { id: 'worker-default-model-label', class: 'feature-name' }, t('workerDefaultModel')),
          el('div', { id: 'worker-default-model-desc', class: 'feature-desc' }, t('workerDefaultModelDesc')),
        ),
        selectEl,
      ),
      !workerEnabled
        ? el('div', { class: 'subtitle', 'data-role': 'worker-disabled-desc' }, t('workerDisabledDesc'))
        : (!isGateway && savedUnavailable && autoResolved
            ? el('div', { class: 'subtitle' }, t('workerModelFallbackNote', {
                saved: savedDefault,
                tier: (state.tierConfirmed && state.tierLabel) ? state.tierLabel : t('thisPlan'),
                fallback: autoResolved,
              }))
            : null),
    );
  }

  function renderFeaturesCard() {
    const features = state.features;
    if (!features || !Array.isArray(features.items)) return null;
    const toggleItems = features.items.filter((item) => item && item.id !== 'worker');
    if (!toggleItems.length) return null;
    const rows = toggleItems.map((item) => {
      const checked = Boolean(item.enabled);
      const keys = FEATURE_I18N_KEYS[item.id];
      const featureLabel = keys ? t(keys[0]) : String(item.label || item.id);
      const featureDesc = keys ? t(keys[1]) : String(item.description || '');
      const labelId = 'feature-label-' + String(item.id);
      const descId = 'feature-desc-' + String(item.id);
      const toggle = el('button', {
        type: 'button',
        class: 'switch',
        role: 'switch',
        'data-feature-toggle': String(item.id),
        'aria-checked': checked ? 'true' : 'false',
        'aria-labelledby': labelId,
        ...(featureDesc ? { 'aria-describedby': descId } : {}),
        disabled: state.busy || Boolean(features.corrupt),
        onclick: () => onToggleFeature(item.id, !checked),
      }, el('span', { class: 'switch-knob', 'aria-hidden': 'true' }));
      return el('div', { class: 'feature-row', 'data-feature': String(item.id) },
        el('div', { class: 'feature-info' },
          el('div', { id: labelId, class: 'feature-name' }, featureLabel),
          el('div', { id: descId, class: 'feature-desc' }, featureDesc),
        ),
        toggle,
      );
    });
    return el('div', { class: 'card' },
      el('div', { class: 'section-head' },
        el('h2', { class: 'section-title' }, t('toolRoutingSection')),
        features.profile && features.profile !== 'default'
          ? el('span', { class: 'subtitle' }, t('profileBadge', { profile: String(features.profile) }))
          : null,
      ),
      features.corrupt
        ? el('div', { class: 'banner err' },
            String(features.errorMessage || t('settingsUnreadable')),
            el('div', { class: 'btn-row', style: 'margin-top:8px' },
              el('button', { type: 'button', class: 'primary sm', disabled: state.busy, onclick: onResetFeatures }, t('resetSettings')),
            ),
          )
        : null,
      el('div', { class: 'feature-list' }, ...rows),
      el('div', { class: 'subtitle' }, t('toolRoutingFoot')),
    );
  }

  function formatQuotaCountdown(diffMs) {
    if (!Number.isFinite(diffMs) || diffMs < 60000) return null;
    const totalMins = Math.ceil(diffMs / 60000);
    const d = Math.floor(totalMins / 1440);
    const h = Math.floor((totalMins % 1440) / 60);
    const m = totalMins % 60;
    if (d >= 1) return h > 0 ? t('quotaInDaysHours', { d, h }) : t('quotaInDays', { d });
    if (h >= 1) return m > 0 ? t('quotaInHoursMins', { h, m }) : t('quotaInHours', { h });
    return t('quotaInMins', { m });
  }

  function formatQuotaResetLabel(raw) {
    const isIso = /^\\d{4}-\\d{2}-\\d{2}T/.test(raw);
    const ms = isIso ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(ms)) return null;
    let localText = raw;
    try {
      const fmtOpts = { dateStyle: 'medium', timeStyle: 'short' };
      if (hostTimeZone) fmtOpts.timeZone = hostTimeZone;
      localText = new Intl.DateTimeFormat(currentLocale(), fmtOpts).format(new Date(ms));
    } catch {
      localText = raw;
    }
    const diffMs = ms - Date.now();
    if (diffMs <= 0) {
      return { text: t('quotaResetPassedAt', { local: localText }), future: false };
    }
    const countdown = formatQuotaCountdown(diffMs);
    const text = countdown
      ? t('quotaResetsWithCountdown', { countdown, local: localText })
      : t('quotaResetSoonAt', { local: localText });
    return { text, future: true };
  }

  function formatQuotaResetNode(rawReset) {
    const raw = typeof rawReset === 'string' ? rawReset.trim() : '';
    if (!raw) return null;
    const formatted = formatQuotaResetLabel(raw);
    if (!formatted) {
      return t('quotaResets', { reset: raw });
    }
    return el('time', { datetime: raw, title: raw, 'data-role': 'quota-reset-time' }, formatted.text);
  }

  function renderQuotaRow(row) {
    const hasPct = typeof row.remainingPercent === 'number' && Number.isFinite(row.remainingPercent);
    const pct = hasPct ? Math.max(0, Math.min(100, Math.round(row.remainingPercent))) : null;
    const fillClass = pct === null ? '' : pct <= 15 ? 'err' : pct <= 35 ? 'warn' : '';
    const rightNodes = [];
    if (pct !== null) rightNodes.push(t('quotaPercentLeft', { pct }));
    else if (row.valueText) rightNodes.push(String(row.valueText));
    const resetNode = row.resetText ? formatQuotaResetNode(String(row.resetText)) : null;
    if (resetNode) {
      if (rightNodes.length > 0) rightNodes.push(' · ');
      rightNodes.push(resetNode);
    }
    if (rightNodes.length === 0) rightNodes.push(t('quotaAvailable'));
    let track = null;
    if (pct !== null) {
      const fill = el('div', { class: 'bar-fill ' + fillClass });
      fill.style.width = pct + '%';
      track = el('div', { class: 'bar-track' }, fill);
    }
    return el('div', { class: 'quota-row' },
      el('div', { class: 'quota-meta' },
        el('span', { class: 'quota-label' }, String(row.label || t('quotaUsageWindow'))),
        el('span', { class: 'quota-val' }, ...rightNodes),
      ),
      track,
    );
  }

  function updateBannerOnly() {
    const existing = root.querySelector('[data-role="banner"]');
    const container = root.querySelector('main') || root;
    if (state.banner) {
      const node = el('div', {
        class: 'banner ' + state.banner.kind,
        role: state.banner.kind === 'err' ? 'alert' : 'status',
        'data-role': 'banner',
      }, resolveBannerText(state.banner));
      if (existing) existing.replaceWith(node);
      else if (container === root && root.children.length > 1) root.insertBefore(node, root.children[1]);
      else if (container !== root && container.children && container.children.length > 0) container.insertBefore(node, container.children[0]);
      else container.appendChild(node);
    } else if (existing) {
      existing.remove();
    }
    reportSize();
  }

  let updateInfo = null, versionBusy = false, versionTimer = null;
  async function checkRuntime(manual) {
    if (disposed || versionBusy || !initialized) return;
    versionBusy = true;
    if (manual) render();
    try {
      // Do not apply an update response as an account snapshot or modify OAuth state.
      const reply = await sendRequest('tools/call', { name: 'gemini_account_ui_action', arguments: { action: 'check_updates', manual } }, 9000);
      updateInfo = reply?.structuredContent?.update || {};
    } catch { updateInfo = {}; }
    finally {
      versionBusy = false;
      if (!disposed) {
        const old = root.querySelector('[data-role="runtime-update"]');
        if (old && typeof old.replaceWith === 'function') { old.replaceWith(runtimeUpdates()); reportSize(); }
        else if (manual) render();
      }
    }
  }
  function runtimeUpdates() {
    const button = (label, onclick) => el('button', {type:'button',class:'sm',onclick}, label);
    const info = updateInfo;
    return el('div', { class: 'card', 'data-role': 'runtime-update' },
      el('div', { class: 'section-head' }, el('h2', { class: 'section-title' }, t('updateTitle')),
        el('button', {type:'button',class:'sm',disabled:versionBusy,onclick:()=>checkRuntime(true)}, t(versionBusy ? 'versionChecking' : 'checkVersion'))),
      info && el('div', { class:'subtitle',role:'status'}, info.latest ? t(info.available ? 'versionNew' : 'versionCurrent', info) : t('versionOffline')),
      el('div', { class:'subtitle' }, t('versionGuide')),
      el('div', { class:'btn-row' }, button(t('updateNotes'), () => sendRequest('ui/open-link', {url:'https://github.com/ShawTim/gemini-app2api/releases/latest'}).catch(()=>{})),
        el('button', {
          type: 'button',
          class: 'sm',
          'data-role': 'copy-package-btn',
          onclick: async (e) => {
            const value = 'mcp-gemini-app@latest', target = e.currentTarget || e.target;
            try { await navigator.clipboard.writeText(value); } catch { if (!copyWithExecCommand(value)) return; }
            target.textContent = t('packageCopied');
            if (pkgCopiedResetTimer) clearTimeout(pkgCopiedResetTimer);
            pkgCopiedResetTimer = setTimeout(() => {
              pkgCopiedResetTimer = null;
              if (disposed) return;
              const activeBtn = typeof root.querySelector === 'function' ? root.querySelector('[data-role="copy-package-btn"]') : target;
              if (activeBtn) activeBtn.textContent = t('copyPackage');
            }, COPIED_LABEL_MS);
          },
        }, t('copyPackage'))));
  }
  function renderLangSwitch() {
    const active = currentLocale();
    return el(
      'div',
      { class: 'lang-switch', role: 'group', 'aria-label': t('langSwitchLabel') },
      ...LANG_OPTIONS.map(([code, shortLabel, fullName]) =>
        el('button', {
          type: 'button',
          class: 'lang-btn',
          'data-role': 'lang-toggle',
          'data-lang': code,
          'aria-pressed': active === code ? 'true' : 'false',
          title: fullName,
          onclick: () => setManualLocale(code),
        }, shortLabel),
      ),
    );
  }`;
