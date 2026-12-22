export const ACCOUNT_APP_VIEWS_ANTIGRAVITY_JS = `  function renderAntigravityRestartCallout() {
    if (!state.antigravityPendingRestart || state.antigravityRestartDismissed) return null;
    const titleKey = state.antigravityPendingRestart === 'disabled'
      ? 'agyRoutingRestartDisabledTitle'
      : state.antigravityPendingRestart === 'synced'
        ? 'agyRoutingRestartSyncedTitle'
        : 'agyRoutingRestartEnabledTitle';
    const titleText = t(titleKey);
    return el('div', { class: 'agy-restart-callout', role: 'alert', 'data-role': 'agy-top-restart-callout' },
      el('div', { class: 'agy-restart-head' },
        el('span', { class: 'agy-restart-icon', 'aria-hidden': 'true' }, '↻'),
        el('div', { class: 'agy-restart-copy' },
          el('div', { class: 'agy-restart-badge' },
            el('span', { class: 'agy-pulse-dot', 'aria-hidden': 'true' }),
            t('agyRoutingRestartBadge'),
          ),
          el('div', { class: 'agy-restart-title' }, titleText),
          el('div', { class: 'agy-restart-desc' }, t('agyRoutingRestartActionDesc')),
        ),
        el('button', {
          type: 'button',
          class: 'sm agy-dismiss-btn',
          'data-role': 'agy-restart-dismiss-btn',
          onclick: () => { state.antigravityRestartDismissed = true; render(); },
        }, t('agyRoutingRestartDismiss')),
      ),
      el('div', { class: 'agy-kbd-row' },
        el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, '⌘Q'), t('agyRoutingKbdMac')),
        el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, 'Alt+F4'), t('agyRoutingKbdWin')),
      ),
      el('div', { class: 'agy-restart-foot' },
        el('span', null, t('agyRoutingRestartManualNote')),
      ),
    );
  }

  function renderAntigravityRoutingCard() {
    const agy = state.antigravityRouting;
    if (!agy || !agy.supported) return null;
    const isGateway = state.connectionMode === 'gateway';
    const gw = state.gateway || {};
    const overrides = agy.overrides || {};
    const bridge = agy.directBridge || null;
    const inProcessBridge = Boolean(bridge && bridge.inProcessSupported);
    const isPendingRestart = state.antigravityPendingRestart !== null;

    let pillClass = 'muted';
    let pillText = t('agyRoutingPillDisabled');
    if (agy.configCorrupt) {
      pillClass = 'err';
      pillText = t('agyRoutingPillCorrupt');
    } else if (agy.ownershipCorrupt || agy.ownershipMismatch) {
      pillClass = 'err';
      pillText = t('agyRoutingPillOwnershipIssue');
    } else if (agy.unmanagedConflict) {
      pillClass = 'warn';
      pillText = t('agyRoutingPillConflict');
    } else if (agy.externallyModified) {
      pillClass = 'warn';
      pillText = t('agyRoutingPillModified');
    } else if (state.antigravityPendingRestart === 'disabled') {
      pillClass = 'warn';
      pillText = t('agyRoutingRestartBadge');
    } else if (isPendingRestart && agy.enabled) {
      pillClass = 'warn';
      pillText = t('agyRoutingPillConfigured');
    } else if (agy.enabled && agy.managedByPlugin) {
      pillClass = 'ok';
      pillText = t('agyRoutingPillEnabled');
    } else if (agy.enabled) {
      pillClass = 'info';
      pillText = t('agyRoutingPillEnabled');
    }

    const alerts = [];
    if (overrides.adminSettingsState === 'unreadable') {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-override-admin' }, t('agyRoutingOverrideAdminUnreadable')));
    } else if (overrides.hasAdminSettings) {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-override-admin' }, t('agyRoutingOverrideAdmin')));
    }
    if (Array.isArray(overrides.envVars) && overrides.envVars.length > 0) {
      alerts.push(
        el('div', { class: 'history-notice', 'data-role': 'agy-override-env' },
          t('agyRoutingOverrideEnv', { vars: overrides.envVars.join(', ') }),
        ),
      );
    }
    if (agy.configCorrupt) {
      alerts.push(el('div', { class: 'banner err', 'data-role': 'agy-corrupt-banner' }, String(agy.configError || t('agyRoutingPillCorrupt'))));
    }
    if (agy.ownershipMismatch) {
      alerts.push(el('div', { class: 'banner err', 'data-role': 'agy-ownership-mismatch-banner' }, t('agyRoutingOwnershipMismatchBanner')));
    } else if (agy.ownershipCorrupt) {
      alerts.push(el('div', { class: 'banner err', 'data-role': 'agy-ownership-corrupt-banner' }, t('agyRoutingOwnershipCorruptBanner')));
    }
    if (agy.unmanagedConflict && !agy.ownershipMismatch && !agy.ownershipCorrupt) {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-conflict-banner' }, t('agyRoutingConflictBanner')));
    } else if (agy.externallyModified && !agy.ownershipMismatch && !agy.ownershipCorrupt) {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-drift-banner' }, t('agyRoutingDriftBanner')));
    }

    const restartCardTitle = state.antigravityPendingRestart === 'disabled'
      ? t('agyRoutingRestartDisabledTitle')
      : state.antigravityPendingRestart === 'enabled'
        ? t('agyRoutingRestartEnabledTitle')
        : state.antigravityPendingRestart === 'synced'
          ? t('agyRoutingRestartSyncedTitle')
          : t('agyRoutingRestartCardTitle');
    const restartStepper = isPendingRestart
      ? el('div', {
          class: 'agy-stepper pending',
          'data-role': 'agy-restart-stepper',
        },
          el('div', { class: 'agy-stepper-head' },
            el('span', { class: 'agy-stepper-icon', 'aria-hidden': 'true' }, '↻'),
            el('div', { class: 'agy-stepper-copy' },
              el('div', { class: 'agy-restart-badge' },
                el('span', { class: 'agy-pulse-dot', 'aria-hidden': 'true' }),
                t('agyRoutingRestartBadge'),
              ),
              el('div', { class: 'agy-stepper-title' }, restartCardTitle),
              el('div', { class: 'agy-stepper-note' }, t('agyRoutingRestartHint')),
              (agy.enabled && !agy.configCorrupt && agy.directBridgeTargetActive === true)
                ? el('div', { class: 'agy-stepper-note' }, t(inProcessBridge ? 'agyRoutingBridgeAutoManagedNote' : 'agyRoutingBridgeKeepRunningNote'))
                : null,
            ),
          ),
          el('div', { class: 'agy-stepper-kbds' },
            el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, '⌘Q'), t('agyRoutingKbdMac')),
            el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, 'Alt+F4'), t('agyRoutingKbdWin')),
          ),
        )
      : null;
    const activeBridgeNote = (!restartStepper && agy.enabled && !agy.configCorrupt && agy.directBridgeTargetActive === true)
      ? el('div', { class: 'subtitle', 'data-role': 'agy-bridge-active-note' }, t(inProcessBridge ? 'agyRoutingBridgeAutoManagedNote' : 'agyRoutingBridgeKeepRunningNote'))
      : null;

    const routedModelsSection = Array.isArray(agy.modelIds) && agy.modelIds.length > 0 && !agy.configCorrupt
      ? el('details', {
          class: 'models-details',
          'data-role': 'agy-models-details',
          ...(state.openDetails.agyModels ? { open: true } : {}),
          ontoggle: (e) => {
            state.openDetails.agyModels = Boolean(e.target && e.target.open);
            reportSize();
          },
        },
          el('summary', null, t('agyRoutingModelsLabel', { count: agy.modelIds.length })),
          el('div', { class: 'chips' }, ...agy.modelIds.map((m) => el('span', { class: 'chip' }, String(m)))),
        )
      : null;

    let preEnableHint = null;
    if (!agy.configCorrupt && !agy.unmanagedConflict) {
      if (!isGateway && !agy.enabled && !agy.managedByPlugin) {
        if (!state.signedIn) {
          preEnableHint = el('div', { class: 'subtitle', 'data-role': 'agy-direct-hint' }, t('agyRoutingDirectSignInFirst'));
        } else if (bridge && bridge.portConflict) {
          preEnableHint = el('div', { class: 'history-notice', 'data-role': 'agy-bridge-conflict' }, t('agyRoutingBridgePortConflict'));
        } else if (bridge && bridge.running) {
          preEnableHint = el('div', { class: 'agy-bridge-ready', 'data-role': 'agy-bridge-status' }, el('span', { class: 'dot' }), t('agyRoutingBridgeRunning'));
        } else if (inProcessBridge) {
          preEnableHint = null;
        } else {
          preEnableHint = el('div', { class: 'agy-bridge-box', 'data-role': 'agy-direct-hint' },
            el('div', { class: 'agy-bridge-label' }, t('agyRoutingBridgeStopped')),
            el('div', { class: 'agy-cli-cmd-row' },
              el('code', {
                class: 'agy-cli-code',
                tabindex: '0',
                role: 'region',
                'aria-label': t('agyRoutingBridgeCmdAria'),
              }, 'npx -y mcp-gemini-app proxy'),
              el('button', {
                type: 'button',
                class: 'sm',
                'data-role': 'agy-bridge-copy-btn',
                onclick: onCopyAgyBridgeCommand,
              }, state.agyBridgeCopied ? t('agyRoutingCopiedCmd') : t('agyRoutingCopyCmd')),
              el('button', {
                type: 'button',
                class: 'sm',
                'data-role': 'agy-bridge-check-btn',
                disabled: state.busy,
                onclick: onRefreshAntigravityRouting,
              }, t('agyRoutingBridgeCheckBtn')),
            ),
            state.agyBridgeCopyFailed ? createAgyManualCopyInput('npx -y mcp-gemini-app proxy', 'agy-bridge-manual-copy') : null,
          );
        }
      } else if (isGateway && !gw.configured) {
        preEnableHint = el('div', { class: 'subtitle', 'data-role': 'agy-need-gateway' }, t('agyRoutingNeedGatewayHint'));
      } else if (isGateway && !agy.urlEligible) {
        preEnableHint = el('div', { class: 'history-notice', 'data-role': 'agy-url-ineligible' },
          agy.urlErrorCode === 'ANTIGRAVITY_HTTPS_REQUIRED'
            ? t('agyRoutingHttpsRequiredHint')
            : String(agy.urlErrorMessage || t('agyRoutingHttpsRequiredHint')),
        );
      } else if (isGateway && !agy.hasGatewayApiKey) {
        preEnableHint = el('div', { class: 'subtitle', 'data-role': 'agy-need-apikey' }, t('agyRoutingNeedApiKeyHint'));
      }
    }

    const confirmingEnable = Boolean(
      antigravitySnapshotMatchesCurrent(state.confirmAntigravityAction) &&
      state.confirmAntigravityAction.kind === 'enable'
    );
    const confirmingForce = Boolean(
      antigravitySnapshotMatchesCurrent(state.confirmAntigravityAction) &&
      state.confirmAntigravityAction.kind === 'force_disable'
    );

    const confirmBlock = confirmingEnable
      ? el('div', { class: 'history-notice', 'data-role': 'agy-confirm-enable-box' },
          el('div', { class: 'agy-confirm-title' }, t('agyRoutingConfirmTitle')),
          el('ul', { class: 'agy-confirm-list' },
            el('li', null, t(isGateway ? 'agyRoutingConfirmItem1' : 'agyRoutingConfirmDirectItem1')),
            el('li', null, t('agyRoutingConfirmItem2')),
            el('li', null, t(isGateway ? 'agyRoutingConfirmItem3' : 'agyRoutingConfirmDirectItem3')),
            el('li', null, el('strong', null, t('agyRoutingConfirmItem4'))),
          ),
          el('div', { class: 'btn-row', style: 'margin-top:6px' },
            el('button', {
              type: 'button',
              class: 'primary sm',
              'data-role': 'antigravity-confirm-enable-btn',
              disabled: state.busy || !agy.canEnable || (isGateway && state.gatewayDirty),
              onclick: onEnableAntigravityRouting,
            }, t('agyRoutingConfirmEnableBtn')),
            el('button', {
              type: 'button',
              class: 'sm',
              disabled: state.busy,
              onclick: () => { state.confirmAntigravityAction = null; render(); scheduleAutoRefresh(); },
            }, t('cancel')),
          ),
        )
      : confirmingForce
        ? el('div', { class: 'history-confirm', 'data-role': 'agy-confirm-force-box' },
            el('div', null, t('agyRoutingConfirmForceDesc')),
            el('div', { class: 'btn-row', style: 'margin-top:6px' },
              el('button', {
                type: 'button',
                class: 'danger sm',
                'data-role': 'antigravity-confirm-force-disable-btn',
                disabled: state.busy,
                onclick: () => onDisableAntigravityRouting(true),
              }, t('agyRoutingConfirmForceBtn')),
              el('button', {
                type: 'button',
                class: 'sm',
                disabled: state.busy,
                onclick: () => { state.confirmAntigravityAction = null; render(); scheduleAutoRefresh(); },
              }, t('cancel')),
            ),
          )
        : null;

    const actionButtons = [];
    const canShowEnableOrSync = Boolean(
      (isGateway || agy.canEnable) &&
      !agy.configCorrupt &&
      !agy.unmanagedConflict &&
      !agy.externallyModified &&
      !agy.ownershipCorrupt &&
      !agy.ownershipMismatch &&
      !confirmingEnable &&
      !confirmingForce,
    );
    const canShowDisableControls = Boolean(
      (agy.managedByPlugin || agy.enabled) &&
      !agy.configCorrupt &&
      !agy.ownershipCorrupt &&
      !agy.ownershipMismatch &&
      !confirmingForce,
    );
    const pushEnableOrSyncBtn = () => {
      if (!canShowEnableOrSync) return;
      actionButtons.push(
        el('button', {
          type: 'button',
          ...(agy.enabled ? {} : { class: 'primary' }),
          'data-role': agy.enabled ? 'antigravity-sync-btn' : 'antigravity-enable-btn',
          disabled: state.busy || !agy.canEnable || (isGateway && state.gatewayDirty),
          onclick: onEnableAntigravityRouting,
        }, agy.enabled ? t('agyRoutingSyncBtn') : t('agyRoutingEnableBtn')),
      );
    };
    const pushDisableBtn = () => {
      if (!canShowDisableControls) return;
      if (agy.managedByPlugin && !agy.externallyModified) {
        actionButtons.push(
          el('button', {
            type: 'button',
            class: agy.enabled ? 'primary' : 'sm',
            'data-role': 'antigravity-disable-btn',
            disabled: state.busy,
            onclick: () => onDisableAntigravityRouting(false),
          }, t('agyRoutingDisableBtn')),
        );
      } else if (agy.externallyModified) {
        actionButtons.push(
          el('button', {
            type: 'button',
            class: 'danger sm',
            'data-role': 'antigravity-force-disable-btn',
            disabled: state.busy,
            onclick: () => onDisableAntigravityRouting(true),
          }, t('agyRoutingForceDisableBtn')),
        );
      }
    };
    if (agy.enabled) {
      pushDisableBtn();
      pushEnableOrSyncBtn();
    } else {
      pushEnableOrSyncBtn();
      pushDisableBtn();
    }
    if (agy.configCorrupt || agy.ownershipCorrupt || agy.ownershipMismatch || agy.unmanagedConflict || agy.externallyModified) {
      actionButtons.push(
        el('button', {
          type: 'button',
          class: 'sm',
          'data-role': 'antigravity-refresh-btn',
          disabled: state.busy,
          onclick: onRefreshAntigravityRouting,
        }, t('refresh')),
      );
    }

    const cliRecoveryRow = (agy.enabled || agy.managedByPlugin || agy.externallyModified || agy.unmanagedConflict)
      ? el('details', {
          class: 'agy-cli-details',
          'data-role': 'agy-cli-tip',
          ...(state.openDetails.agyCli ? { open: true } : {}),
          ontoggle: (e) => {
            state.openDetails.agyCli = Boolean(e.target && e.target.open);
            reportSize();
          },
        },
          el('summary', null, t('agyRoutingCliTip')),
          el('div', { class: 'agy-cli-cmd-row' },
            el('code', {
              class: 'agy-cli-code',
              tabindex: '0',
              role: 'region',
              'aria-label': t('agyRoutingCliCmdAria'),
            }, 'npx -y mcp-gemini-app antigravity-routing disable'),
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'agy-cli-copy-btn',
              onclick: onCopyAgyCliCommand,
            }, state.agyCliCopied ? t('agyRoutingCopiedCmd') : t('agyRoutingCopyCmd')),
          ),
          state.agyCliCopyFailed ? createAgyManualCopyInput('npx -y mcp-gemini-app antigravity-routing disable', 'agy-cli-manual-copy') : null,
        )
      : null;

    const cardClass = 'card' + (
      isPendingRestart
        ? ' agy-card-pending'
        : (agy.enabled && agy.managedByPlugin && !agy.configCorrupt && !agy.externallyModified ? ' agy-card-active' : '')
    );

    return el('div', { class: cardClass, 'data-role': 'antigravity-routing-card' },
      el('div', { class: 'section-head' },
        el('h2', { class: 'section-title' }, t('agyRoutingSection')),
        el('span', { class: 'pill ' + pillClass, 'data-role': 'antigravity-routing-pill' }, el('span', { class: 'dot', 'aria-hidden': 'true' }), pillText),
      ),
      el('div', { class: 'subtitle' }, t(isGateway ? 'agyRoutingIntro' : (inProcessBridge ? 'agyRoutingDirectIntro' : 'agyRoutingDirectBridgeIntro'))),
      ...alerts,
      restartStepper,
      activeBridgeNote,
      preEnableHint,
      confirmBlock,
      actionButtons.length ? el('div', { class: 'btn-row' }, ...actionButtons) : null,
      routedModelsSection,
      cliRecoveryRow,
    );
  }`;
