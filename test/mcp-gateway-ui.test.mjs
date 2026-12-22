import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccountAppHarness, tick } from './helpers/mcp-gateway-helpers.mjs';

test('MCP App UI supports Direct <-> Gateway switching, Save & Test, masked key, trilingual formal zh-HK, and dirty-guard auto-refresh', async (t) => {
  const { root, winListeners, toolCalls, buildMockState, pushState } = createAccountAppHarness(t, {
    locale: 'zh-HK',
  });

  // Deliver initial status snapshot
  await tick();
  pushState(buildMockState());

  // 1. Renders formal Traditional Chinese (zh-HK) mode bar in Direct mode
  const gwBtn = root.querySelector('[data-role="mode-btn"][data-mode="gateway"]');
  assert.ok(gwBtn, 'Expected Gateway mode switch button');
  assert.match(root.textContent, /連線模式/);
  assert.match(root.textContent, /直連 OAuth/);
  assert.doesNotMatch(root.textContent, /[嘅唔喺啲咗佢畀俾嚟咩冇]/, 'zh-HK UI must use formal written Chinese only');

  // 2. Click Gateway button -> triggers set_connection_mode and renders Gateway form
  gwBtn.click();
  await tick();
  assert.equal(toolCalls.at(-1).arguments.action, 'set_connection_mode');
  assert.equal(toolCalls.at(-1).arguments.connection_mode, 'gateway');

  const urlInput = root.querySelector('[data-role="gateway-url-input"]');
  const keyInput = root.querySelector('[data-role="gateway-apikey-input"]');
  const saveBtn = root.querySelector('[data-role="gateway-save-btn"]');
  assert.ok(urlInput && keyInput && saveBtn);

  // 3. Enter URL + API key and click Save & Test
  urlInput.value = 'http://127.0.0.1:18989';
  urlInput.fire('input');
  keyInput.value = 'sk-demo-key-9999';
  keyInput.fire('input');
  saveBtn.click();
  await tick();

  const saveCall = toolCalls.find((c) => c.arguments?.action === 'save_gateway_config');
  assert.ok(saveCall);
  assert.equal(saveCall.arguments.gateway_url, 'http://127.0.0.1:18989');
  assert.equal(saveCall.arguments.gateway_api_key, 'sk-demo-key-9999');

  // 4. Pool card renders per-tier quota cards, discovered models in Worker select, masked key, formal zh-HK
  assert.match(root.textContent, /Gateway 已連線/);
  assert.match(root.textContent, /gemini-app2api/);
  assert.match(root.textContent, /帳號池狀態與模型/);
  assert.match(root.textContent, /Google AI Pro/);
  assert.match(root.textContent, /Google AI Plus/);
  assert.match(root.textContent, /平均 78% · 最低 60%/);
  assert.match(root.textContent, /剩餘 95%/);
  assert.match(root.textContent, /3 \/ 共 3 個/);
  assert.doesNotMatch(root.textContent, /sk-demo-key-9999/);
  assert.doesNotMatch(root.textContent, /[嘅唔喺啲咗佢畀俾嚟咩冇]/);
  const workerSelect = root.querySelector('[data-role="worker-default-model"]');
  assert.ok(workerSelect, 'Expected Worker default model select');
  assert.match(workerSelect.textContent, /gpt-5/, 'Worker select should include discovered Gateway /v1/models');
  const keyInputAfter = root.querySelector('[data-role="gateway-apikey-input"]');
  assert.match(keyInputAfter.getAttribute('placeholder') || '', /••••9999/);

  // 5. Typing a new API key hides clear-key checkbox, disables Test & Refresh while dirty, and pauses focus auto-refresh
  const clearRow = root.querySelector('[data-role="gateway-clear-key-row"]');
  const testBtn = root.querySelector('[data-role="gateway-test-btn"]');
  const refreshBtn = root.querySelector('[data-role="gateway-refresh-btn"]');
  assert.ok(clearRow, 'Expected clear-key checkbox row when API key is saved');
  assert.equal(testBtn.disabled, false);
  assert.equal(refreshBtn.disabled, false);
  keyInputAfter.value = 'sk-typing-new-key';
  keyInputAfter.fire('input');
  assert.equal(clearRow.style.display, 'none');
  assert.equal(testBtn.disabled, true);
  assert.equal(refreshBtn.disabled, true);
  const callsBeforeFocus = toolCalls.length;
  winListeners.get('focus')?.();
  await tick();
  assert.equal(toolCalls.length, callsBeforeFocus, 'Auto-refresh must pause while Gateway inputs are dirty');

  // 6. Save clears dirty state; sanitized Direct projection (signedIn: false, directAccountPreserved: true)
  // still displays preserved hint and keeps fresh Gateway timestamp intact on focus
  const saveBtn2 = root.querySelector('[data-role="gateway-save-btn"]');
  saveBtn2.click();
  await tick();
  const freshNativeState = {
    ...buildMockState(),
    signedIn: false,
    directAccountPreserved: true,
    accountEmail: null,
  };
  freshNativeState.gateway = {
    ...freshNativeState.gateway,
    quotaUpdatedAt: new Date().toISOString(),
  };
  pushState(freshNativeState);
  assert.match(root.textContent, /您的直連 OAuth 登入狀態仍會保留/);
  const callsBeforeFreshFocus = toolCalls.length;
  winListeners.get('focus')?.();
  await tick();
  assert.equal(toolCalls.length, callsBeforeFreshFocus, 'Fresh Gateway quota timestamp must not be reset by Direct signedIn=false');

  // 7. Corrupt settings state hides Direct Sign-In button and shows Reset Settings recovery banner
  pushState({
    ...buildMockState(),
    connectionMode: 'direct',
    signedIn: false,
    features: { ...buildMockState().features, corrupt: true, errorMessage: 'Settings file is corrupt.' },
  });
  assert.match(root.textContent, /重設設定/);
  assert.doesNotMatch(root.textContent, /使用 Google 登入/);

  // 8. Antigravity Model Routing card DOM flow: Enable confirmation -> Disable in Direct Mode -> Force Restore on drift
  pushState({
    ...buildMockState(),
    connectionMode: 'gateway',
    antigravityRouting: {
      supported: true,
      enabled: false,
      managedByPlugin: false,
      externallyModified: false,
      unmanagedConflict: false,
      configCorrupt: false,
      canEnable: true,
      urlEligible: true,
      hasGatewayApiKey: true,
      gatewayModeActive: true,
      modelIds: [],
      overrides: { hasAdminSettings: false, envVars: [], hasHigherPrecedenceOverride: false },
    },
  });
  const agyEnableBtn = root.querySelector('[data-role="antigravity-enable-btn"]');
  assert.ok(agyEnableBtn, 'expected Antigravity Enable button');
  agyEnableBtn.click();
  const agyConfirmBtn = root.querySelector('[data-role="antigravity-confirm-enable-btn"]');
  assert.ok(agyConfirmBtn, 'expected inline confirmation box before writing config.json');
  const callsBeforeAgyEnable = toolCalls.length;
  agyConfirmBtn.click();
  await tick();
  const enableCall = toolCalls.slice(callsBeforeAgyEnable).find((c) => c.arguments?.action === 'enable_antigravity_routing');
  assert.ok(enableCall, 'expected confirmed enable_antigravity_routing tool call');
  assert.equal(enableCall.arguments.confirmed, true);
  assert.ok(root.querySelector('[data-role="agy-top-restart-callout"]'), 'expected top restart callout after enable');
  assert.ok(root.querySelector('[data-role="agy-restart-stepper"]'), 'expected restart stepper after enable');
  assert.match(root.textContent, /需要重新啟動/);
  assert.match(root.textContent, /已寫入路由設定/);
  assert.doesNotMatch(root.textContent, /[嘅唔喺啲咗佢畀俾嚟咩冇]/);
  const dismissBtn = root.querySelector('[data-role="agy-restart-dismiss-btn"]');
  assert.ok(dismissBtn, 'expected dismiss button on top restart callout');
  dismissBtn.click();
  assert.equal(root.querySelector('[data-role="agy-top-restart-callout"]'), null, 'expected top restart callout to dismiss');
  assert.ok(root.querySelector('[data-role="agy-restart-stepper"]'), 'expected restart stepper to remain visible after dismiss');

  // Already-restarted enabled state hides restart banners and renders Disable & Restore as primary button
  pushState({
    ...buildMockState(),
    connectionMode: 'gateway',
    antigravityRouting: {
      supported: true,
      enabled: true,
      managedByPlugin: true,
      externallyModified: false,
      unmanagedConflict: false,
      configCorrupt: false,
      canEnable: true,
      urlEligible: true,
      hasGatewayApiKey: true,
      gatewayModeActive: true,
      configuredUrl: 'http://127.0.0.1:49688',
      defaultModelId: 'gemini-neon',
      modelIds: ['gemini-neon', 'gemini-helium'],
      restartRequired: false,
      restartKind: null,
      overrides: { hasAdminSettings: false, envVars: [], hasHigherPrecedenceOverride: false },
    },
  });
  assert.equal(root.querySelector('[data-role="agy-top-restart-callout"]'), null, 'no top restart callout when restartRequired is false');
  assert.equal(root.querySelector('[data-role="agy-restart-stepper"]'), null, 'no in-card restart stepper when restartRequired is false');
  const primaryDisableBtn = root.querySelector('[data-role="antigravity-disable-btn"]');
  assert.ok(primaryDisableBtn, 'Disable & Restore must render when enabled');
  assert.equal(primaryDisableBtn.className, 'primary', 'Disable & Restore must use primary button style');

  // Direct mode with active managed routing still exposes Disable & Restore
  pushState({
    ...buildMockState(),
    connectionMode: 'direct',
    antigravityRouting: {
      supported: true,
      enabled: true,
      managedByPlugin: true,
      externallyModified: false,
      unmanagedConflict: false,
      configCorrupt: false,
      canEnable: false,
      urlEligible: true,
      hasGatewayApiKey: true,
      gatewayModeActive: false,
      configuredUrl: 'http://127.0.0.1:49688',
      defaultModelId: 'gemini-neon',
      modelIds: ['gemini-neon', 'gemini-helium'],
      overrides: { hasAdminSettings: false, envVars: [], hasHigherPrecedenceOverride: false },
    },
  });
  const agyDisableBtn = root.querySelector('[data-role="antigravity-disable-btn"]');
  assert.ok(agyDisableBtn, 'Disable & Restore must remain available in Direct Mode');
  assert.ok(root.querySelector('[data-role="agy-cli-tip"]'), 'CLI emergency restore tip must be visible');
  assert.ok(root.querySelector('[data-role="agy-cli-copy-btn"]'), 'CLI copy button must exist in recovery box');
  agyDisableBtn.click();
  await tick();
  const restartCalloutAfterDisable = root.querySelector('[data-role="agy-top-restart-callout"]');
  assert.ok(restartCalloutAfterDisable, 'expected top restart callout to reappear after disable');
  assert.match(restartCalloutAfterDisable.textContent, /已還原原始設定/);
  assert.ok(root.querySelector('[data-role="agy-restart-stepper"]'), 'expected restart stepper to remain visible after disable');

  // External drift exposes Force Restore + confirmation
  pushState({
    ...buildMockState(),
    connectionMode: 'direct',
    antigravityRouting: {
      supported: true,
      enabled: true,
      managedByPlugin: true,
      externallyModified: true,
      unmanagedConflict: false,
      configCorrupt: false,
      canEnable: false,
      urlEligible: true,
      hasGatewayApiKey: true,
      gatewayModeActive: false,
      configuredUrl: 'https://edited.example',
      defaultModelId: 'gemini-neon',
      modelIds: ['gemini-neon'],
      overrides: { hasAdminSettings: false, envVars: ['AGY_LLM_GATEWAY_URL'], hasHigherPrecedenceOverride: true },
    },
  });
  assert.ok(root.querySelector('[data-role="agy-override-env"]'), 'env override warning must render');
  const agyForceBtn = root.querySelector('[data-role="antigravity-force-disable-btn"]');
  assert.ok(agyForceBtn, 'expected Force Restore button on drift');
  agyForceBtn.click();
  const agyConfirmForceBtn = root.querySelector('[data-role="antigravity-confirm-force-disable-btn"]');
  assert.ok(agyConfirmForceBtn, 'expected Force Restore inline confirmation');
  const callsBeforeForce = toolCalls.length;
  agyConfirmForceBtn.click();
  await tick();
  const forceCall = toolCalls.slice(callsBeforeForce).find((c) => c.arguments?.action === 'disable_antigravity_routing');
  assert.ok(forceCall, 'expected disable_antigravity_routing force call');
  assert.equal(forceCall.arguments.force, true);
  assert.equal(forceCall.arguments.confirmed, true);

  // 9. A11y & safety regressions: linked Gateway <label for>, URL input type, API key visibility toggle,
  //    2-step Clear Gateway confirmation, mode-switch lock parity, stepper non-duplicate alert role,
  //    pending-restart pill text, Direct non-inProcess intro, and keyboard-scrollable command region.
  pushState({
    ...buildMockState(),
    connectionMode: 'gateway',
    antigravityRouting: {
      supported: true,
      enabled: true,
      managedByPlugin: true,
      modeSwitchLocked: false,
      externallyModified: false,
      unmanagedConflict: false,
      configCorrupt: false,
      canEnable: true,
      urlEligible: true,
      hasGatewayApiKey: true,
      gatewayModeActive: true,
      restartRequired: true,
      restartKind: 'enabled',
      modelIds: ['gemini-neon'],
      overrides: { hasAdminSettings: false, envVars: [], hasHigherPrecedenceOverride: false },
    },
  });
  assert.equal(root.querySelector('[data-role="agy-top-restart-callout"]')?.getAttribute('role'), 'alert');
  assert.equal(root.querySelector('[data-role="agy-restart-stepper"]')?.getAttribute('role'), null, 'stepper must not duplicate role="alert"');
  assert.match(root.querySelector('[data-role="antigravity-routing-pill"]')?.textContent || '', /已設定 · 需重啟生效/);
  const cliCode = root.querySelector('[data-role="agy-cli-tip"]')?.querySelector('code');
  assert.equal(cliCode?.getAttribute('tabindex'), '0');
  assert.equal(cliCode?.getAttribute('role'), 'region');
  assert.ok(cliCode?.getAttribute('aria-label'));

  const gwUrlInput = root.querySelector('[data-role="gateway-url-input"]');
  const gwKeyInput = root.querySelector('[data-role="gateway-apikey-input"]');
  assert.equal(gwUrlInput?.getAttribute('type'), 'url');
  assert.equal(gwUrlInput?.getAttribute('inputmode'), 'url');
  assert.equal(gwUrlInput?.getAttribute('spellcheck'), 'false');
  assert.equal(gwKeyInput?.getAttribute('spellcheck'), 'false');
  assert.equal(gwUrlInput?.getAttribute('aria-label'), null);
  assert.equal(gwKeyInput?.getAttribute('aria-label'), null);
  assert.ok(root.querySelector('label[for="gateway-url-input"]'));
  assert.ok(root.querySelector('label[for="gateway-apikey-input"]'));
  const visBtn = root.querySelector('[data-role="gateway-apikey-visibility-btn"]');
  assert.equal(visBtn?.getAttribute('aria-pressed'), 'false');
  visBtn.click();
  assert.equal(visBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(gwKeyInput.type, 'text');

  // Clear Gateway requires 2-step confirmation and binds to the armed gateway URL/instance snapshot
  const callsBeforeClear = toolCalls.length;
  root.querySelector('[data-role="gateway-clear-btn"]').click();
  assert.equal(toolCalls.length, callsBeforeClear, 'first click on Clear Gateway must only arm confirmation');
  assert.ok(root.querySelector('[data-role="gateway-clear-confirm-note"]'));
  // Switching to a different gateway URL mid-confirmation must disarm Clear Gateway (P1 snapshot guard)
  pushState({
    ...buildMockState(),
    gateway: {
      ...buildMockState().gateway,
      url: 'http://127.0.0.1:19999',
    },
  });
  assert.equal(root.querySelector('[data-role="gateway-clear-confirm-note"]'), null);
  root.querySelector('[data-role="gateway-clear-btn"]').click();
  assert.equal(toolCalls.length, callsBeforeClear, 'confirming after gateway URL change must re-arm rather than clear Gateway B');
  // Editing input disarms confirmation in DOM immediately
  const editedUrl = root.querySelector('[data-role="gateway-url-input"]');
  editedUrl.value = 'http://127.0.0.1:20000';
  editedUrl.fire('input');
  assert.equal(root.querySelector('[data-role="gateway-clear-confirm-note"]')?.style?.display, 'none');
  // Re-arm and complete 2-step clear cleanly
  root.querySelector('[data-role="gateway-clear-btn"]').click();
  root.querySelector('[data-role="gateway-clear-cancel-btn"]').click();
  assert.equal(root.querySelector('[data-role="gateway-clear-confirm-note"]'), null);
  root.querySelector('[data-role="gateway-clear-btn"]').click();
  root.querySelector('[data-role="gateway-clear-btn"]').click();
  await tick();
  assert.equal(toolCalls.at(-1).arguments.action, 'clear_gateway_config');

  // Mode-switch lock parity: modeSwitchLocked=false allows switch even when managedByPlugin=true
  const switchToDirectBtn = root.querySelector('[data-role="mode-btn"][data-mode="direct"]');
  assert.equal(switchToDirectBtn.disabled, false);
  const callsBeforeSwitch = toolCalls.length;
  switchToDirectBtn.click();
  await tick();
  const switchCall = toolCalls.slice(callsBeforeSwitch).find((c) => c.arguments?.action === 'set_connection_mode');
  assert.ok(switchCall, 'expected set_connection_mode call when modeSwitchLocked is false');
  assert.equal(switchCall.arguments.connection_mode, 'direct');

  // Direct mode non-inProcess intro does not mention "through this Gateway"
  pushState({
    ...buildMockState(),
    connectionMode: 'direct',
    signedIn: true,
    antigravityRouting: {
      supported: true,
      enabled: false,
      managedByPlugin: false,
      canEnable: false,
      directBridge: { inProcessSupported: false, running: false, portConflict: false },
      overrides: { hasAdminSettings: false, envVars: [], hasHigherPrecedenceOverride: false },
    },
  });
  assert.match(root.querySelector('[data-role="antigravity-routing-card"]')?.textContent || '', /本機輕量橋接/);
  assert.doesNotMatch(root.querySelector('[data-role="antigravity-routing-card"]')?.textContent || '', /使用此 Gateway/);
});
