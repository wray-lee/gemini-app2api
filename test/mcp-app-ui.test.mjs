import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createMcpAuthManager } from '../extensions/mcp/auth.js';
import {
  ACCOUNT_APP_I18N,
  ACCOUNT_APP_LOCALES,
  renderAccountAppHtml,
  resolveAccountAppLocale,
} from '../extensions/mcp/account-app.js';
import {
  createAccountAppDomHarness,
  createIsolatedHandlers,
  createTempDir,
  isolatedEnvFor,
} from './helpers/mcp-extension-helpers.mjs';

test('Bridge update check is app-only, discloses package metadata only, and never queries the user account', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-update-check-');
  let calls = 0;
  const update = { current: '0.1.0', latest: '0.2.0', available: true, checkedAt: 1 };
  const handlers = createIsolatedHandlers(t, tmpDir, {
    authManager: {
      status() { throw Error('unexpected account lookup'); },
    },
    checkUpdates: async ({ manual }) => {
      calls++;
      assert.equal(manual, true);
      return update;
    },
  });

  const args = { action: 'check_updates', manual: true };
  assert.equal((await handlers.callTool('gemini_account_ui_action', args)).isError, true);
  assert.equal(calls, 0);

  const result = await handlers.callTool('gemini_account_ui_action', args, { clientSupportsMcpApps: true });
  assert.deepEqual(result.structuredContent, { update });
  assert.equal(calls, 1);

  const trimmed = await handlers.callTool('gemini_account_ui_action', { action: ' check_updates ', manual: true }, { clientSupportsMcpApps: true });
  assert.deepEqual(trimmed.structuredContent, { update });
  assert.equal(calls, 2);

  const badManual = await handlers.callTool('gemini_account_ui_action', { action: 'check_updates', manual: 'yes' }, { clientSupportsMcpApps: true });
  assert.equal(badManual.isError, true);
  assert.match(badManual.content[0].text, /INVALID_ARGUMENTS/);

  const nullArgs = await handlers.callTool('gemini_account_ui_action', null, { clientSupportsMcpApps: true });
  assert.equal(nullArgs.isError, true);
  assert.match(nullArgs.content[0].text, /INVALID_ARGUMENTS/);
  assert.equal(calls, 2);

  assert.match(renderAccountAppHtml(), /runtime-update/);
  assert.notEqual(renderAccountAppHtml(), renderAccountAppHtml({ autoCheckUpdates: true }));
});

test('MCP App UI (#31 Copy Link fallback, #32 manual Open vs Copy choice, #35 ToS UX & termsEvidence preservation)', async (t) => {
  // 1. Backend authManager.acceptTermsNow preserves termsEvidence (operation + rstCode) and reassures user sign-in stays active (#35)
  const tmpDir = createTempDir(t, 'mcp-tos-ev-');
  const authPath = path.join(tmpDir, 'auth.json');
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      type: 'oauth',
      owner: 'mcp-gemini-app',
      refresh: 'ref-tok',
      access: 'acc-tok',
      expires: Date.now() + 3_600_000,
    }),
    { mode: 0o600 },
  );
  const auth = createMcpAuthManager({
    authPath,
    env: isolatedEnvFor(tmpDir),
    acceptGoogleMainTerms: async () => {
      throw Object.assign(new Error('TOS_STREAM_RESET'), {
        code: 'TOS_STREAM_RESET',
        termsEvidence: { operation: 'version', upstreamHttpStatus: null, grpcStatus: null, upstreamMessage: null, rstCode: 8 },
      });
    },
  });
  t.after(() => auth.dispose());
  await assert.rejects(
    () => auth.acceptTermsNow({ expectedAccountEpoch: auth.status().accountEpoch }),
    (err) => {
      assert.equal(err.code, 'TOS_STREAM_RESET');
      assert.equal(err.termsEvidence?.operation, 'version');
      assert.equal(err.termsEvidence?.rstCode, 8);
      assert.match(err.message, /during version, rstCode=8/);
      assert.match(err.message, /sign-in is still active/i);
      return true;
    },
  );

  // 2. Execute renderAccountAppHtml() script in fake DOM harness to test #31, #32, #35 interactively
  const TRUSTED_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc';
  const flush = () => new Promise((r) => setTimeout(r, 20));
  const pendingState = {
    signedIn: false,
    pendingLogin: { flowId: 'flow-1', state: 'pending', authorizationUrl: TRUSTED_AUTH_URL },
  };

  // Case A (#32 + #31 dual-failure -> manual-copy-url input persists across samePendingFlow poll and clears on cancel)
  const h1 = createAccountAppDomHarness(t, {
    writeTextImpl: async () => { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); },
    execCommandImpl: () => false,
    openLinkResult: { isError: true },
  });
  h1.setToolHandler((params) => {
    if (params.arguments?.action === 'login') return { structuredContent: pendingState };
    if (params.arguments?.action === 'poll') return { structuredContent: pendingState };
    if (params.arguments?.action === 'cancel_login') return { structuredContent: { signedIn: false, pendingLogin: null } };
    return { structuredContent: { signedIn: false } };
  });
  h1.sendNotification('ui/notifications/tool-result', { structuredContent: { signedIn: false } });
  await flush();

  const signInBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent.includes('Sign in with Google'));
  assert.ok(signInBtn);
  await signInBtn.trigger('click');
  await flush();

  // #32: Sign in MUST NOT auto-call ui/open-link
  assert.equal(h1.posted.filter((p) => p.method === 'ui/open-link').length, 0, 'Sign in must not auto-open OS browser');

  // Explicit Open Google Sign-In DOES emit ui/open-link with trusted URL, and {isError: true} shows copy guidance
  const openBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent === 'Open Google Sign-In');
  assert.ok(openBtn);
  await openBtn.trigger('click');
  await flush();
  const openCalls = h1.posted.filter((p) => p.method === 'ui/open-link');
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].params.url, TRUSTED_AUTH_URL);
  assert.match(h1.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /Copy Link/i);

  // #31: Copy Link dual failure renders [data-role="manual-copy-url"] and persists across samePendingFlow poll
  const copyBtn = h1.rootEl.querySelector('[data-role="copy-link-btn"]');
  assert.ok(copyBtn);
  await copyBtn.trigger('click');
  await flush();
  const manualInput = h1.rootEl.querySelector('[data-role="manual-copy-url"]');
  assert.ok(manualInput, 'dual clipboard failure must mount readonly manual-copy-url input');
  assert.equal(manualInput.value, TRUSTED_AUTH_URL);
  assert.equal(manualInput.selected, true);

  h1.sendNotification('ui/notifications/tool-result', { structuredContent: pendingState });
  await flush();
  assert.equal(h1.rootEl.querySelector('[data-role="manual-copy-url"]'), manualInput, 'manual copy input must persist across samePendingFlow polls');

  const cancelBtn = h1.rootEl.querySelectorAll('button').find((b) => b.textContent === 'Cancel');
  await cancelBtn.trigger('click');
  await flush();
  assert.equal(h1.rootEl.querySelector('[data-role="manual-copy-url"]'), null);

  // Case B (#31 execCommand fallback succeeds + #35 collapsed ToS troubleshooting when signedIn & termsAccepted=false)
  let execCopied = false;
  const h2 = createAccountAppDomHarness(t, {
    writeTextImpl: async () => { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); },
    execCommandImpl: (cmd) => { if (cmd === 'copy') { execCopied = true; return true; } return false; },
  });
  h2.sendNotification('ui/notifications/tool-result', { structuredContent: pendingState });
  await flush();
  const copyBtn2 = h2.rootEl.querySelector('[data-role="copy-link-btn"]');
  await copyBtn2.trigger('click');
  await flush();
  assert.equal(execCopied, true);
  assert.equal(copyBtn2.textContent, 'Copied');
  assert.equal(h2.rootEl.querySelector('[data-role="manual-copy-url"]'), null);

  h2.sendNotification('ui/notifications/tool-result', {
    structuredContent: { signedIn: true, pendingLogin: null, accountEpoch: 1, accountEmail: 'u@example.com', termsAccepted: false, eligibleModels: ['gemini-neon'] },
  });
  await flush();
  const termsNode = h2.rootEl.querySelector('[data-role="terms-status"]');
  assert.equal(termsNode?.tagName, 'DETAILS', 'unconfirmed local terms receipt should be tucked into collapsible <details>');
  assert.equal(termsNode.open, false);
});

test('MCP App UI (#34 trilingual i18n: EN / zh-HK / zh-CN, hostContext.locale, manual pin, live banner, DOM preservation, zero localStorage)', async (t) => {
  // 1. Dictionary parity & placeholder parity across en / zh-HK / zh-CN
  const keys = Object.keys(ACCOUNT_APP_I18N);
  assert.ok(keys.length >= 60, `expected >= 60 i18n keys, got ${keys.length}`);
  const extractPlaceholders = (str) => [...new Set([...str.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))].sort();
  for (const key of keys) {
    const entry = ACCOUNT_APP_I18N[key];
    const enPlaceholders = extractPlaceholders(entry.en);
    for (const loc of ACCOUNT_APP_LOCALES) {
      assert.equal(typeof entry[loc], 'string', `missing ${loc} for key "${key}"`);
      assert.ok(entry[loc].trim().length > 0, `empty ${loc} for key "${key}"`);
      assert.deepEqual(extractPlaceholders(entry[loc]), enPlaceholders, `placeholder mismatch for key "${key}" (${loc})`);
    }
  }

  // 2. BCP-47 locale resolution matrix (script wins over region, POSIX safe, strict fallback to en)
  for (const [input, expected] of [
    ['zh', 'zh-CN'], ['zh-CN', 'zh-CN'], ['zh_CN.UTF-8', 'zh-CN'], ['zh-SG', 'zh-CN'],
    ['zh-Hans', 'zh-CN'], ['zh-Hans-HK', 'zh-CN'], ['zh-Hans-US', 'zh-CN'],
    ['zh-HK', 'zh-HK'], ['zh_HK', 'zh-HK'], ['zh-TW', 'zh-HK'], ['zh-MO', 'zh-HK'],
    ['zh-Hant', 'zh-HK'], ['zh-Hant-CN', 'zh-HK'], ['zh-TW-u-ca-roc', 'zh-HK'],
    ['zh-Latn', 'en'], ['zh-MY', 'en'], ['en-US', 'en'], ['ja-JP', 'en'],
    ['', 'en'], [null, 'en'], [undefined, 'en'], [123, 'en'], ['!!!', 'en'],
  ]) {
    assert.equal(resolveAccountAppLocale(input), expected, `resolveAccountAppLocale(${JSON.stringify(input)})`);
  }

  // 3. DOM harness with throwing localStorage getter & navigator.language = 'zh-CN'
  const flush = () => new Promise((r) => setTimeout(r, 20));
  const TRUSTED_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=i18n';

  // Case A: Missing hostContext.locale -> deterministic English default even with navigator.language = 'zh-CN'
  const hEn = createAccountAppDomHarness(t, {
    initHostContext: {},
    navigatorLanguage: 'zh-CN',
    writeTextImpl: async () => {},
  });
  hEn.sendNotification('ui/notifications/tool-result', { structuredContent: { signedIn: false } });
  await flush();
  assert.equal(hEn.docEl.lang, 'en');
  assert.match(hEn.rootEl.textContent, /Sign in with Google/);
  assert.equal(hEn.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]')?.getAttribute('aria-pressed'), 'true');

  // Case B: ui/initialize hostContext.locale = 'zh-TW' -> Traditional Chinese (zh-HK) + partial theme update preserves locale
  const hZh = createAccountAppDomHarness(t, {
    initHostContext: { locale: 'zh-TW', theme: 'light' },
    navigatorLanguage: 'en-US',
    writeTextImpl: async () => {},
  });
  hZh.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      signedIn: false,
      pendingLogin: { flowId: 'flow-i18n', state: 'pending', authorizationUrl: TRUSTED_AUTH_URL },
    },
  });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-HK');
  assert.match(hZh.rootEl.textContent, /開啟 Google 登入/);

  hZh.sendNotification('ui/notifications/host-context-changed', { theme: 'dark' });
  await flush();
  assert.equal(hZh.docEl.getAttribute('data-theme'), 'dark');
  assert.equal(hZh.docEl.lang, 'zh-HK');

  const pendingDetails = hZh.rootEl.querySelector('[data-role="pending-callback-details"]');
  assert.ok(pendingDetails);
  pendingDetails.open = true;
  await pendingDetails.trigger('toggle');
  const cbInput = pendingDetails.querySelector('input');
  cbInput.value = 'http://localhost:43123/callback?code=abc';
  await cbInput.trigger('input');
  await hZh.rootEl.querySelector('[data-role="copy-link-btn"]').trigger('click');
  await flush();
  assert.match(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /已複製登入連結/);

  hZh.sendNotification('ui/notifications/host-context-changed', { locale: 'zh-CN' });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-CN');
  assert.match(hZh.rootEl.textContent, /打开 Google 登录/);
  assert.match(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent || '', /已复制登录链接/);
  const pendingDetailsAfter = hZh.rootEl.querySelector('[data-role="pending-callback-details"]');
  assert.equal(pendingDetailsAfter?.open, true);
  assert.equal(pendingDetailsAfter?.querySelector('input')?.value, 'http://localhost:43123/callback?code=abc');

  // Manual pin to zh-CN -> subsequent host-context-changed({ locale: 'en-US', theme: 'light' }) updates theme ONLY, keeps zh-CN!
  await hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="zh-CN"]').trigger('click');
  await flush();
  hZh.sendNotification('ui/notifications/host-context-changed', { locale: 'en-US', theme: 'light' });
  await flush();
  assert.equal(hZh.docEl.lang, 'zh-CN', 'manual pin must survive host locale changes');
  assert.equal(hZh.docEl.getAttribute('data-theme'), 'light', 'manual pin must still allow host theme updates');

  // Server-returned errorMessage stays verbatim when toggling language manually to EN
  hZh.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      signedIn: true,
      pendingLogin: null,
      accountEpoch: 2,
      accountEmail: 'u@example.com',
      tierConfirmed: true,
      subscriptionTier: 'plus',
      tierLabel: 'Google AI Plus',
      termsAccepted: false,
      eligibleModels: ['gemini-helium'],
      errorMessage: 'Upstream HTTP 503 raw server error',
    },
  });
  await flush();
  const modelsDetails = hZh.rootEl.querySelector('[data-role="models-details"]');
  modelsDetails.open = true;
  await modelsDetails.trigger('toggle');
  const termsDetails = hZh.rootEl.querySelector('[data-role="terms-status"]');
  termsDetails.open = true;
  await termsDetails.trigger('toggle');

  await hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]').trigger('click');
  await flush();
  assert.equal(hZh.docEl.lang, 'en');
  assert.equal(hZh.rootEl.querySelector('[data-role="banner"]')?.textContent, 'Upstream HTTP 503 raw server error');
  assert.equal(hZh.rootEl.querySelector('[data-role="models-details"]')?.open, true);
  assert.equal(hZh.rootEl.querySelector('[data-role="terms-status"]')?.open, true);
  assert.equal(hZh.rootEl.querySelector('[data-role="lang-toggle"][data-lang="en"]')?.focused, true);
});

test('MCP App UI hides warning cards in Gateway mode and auto-detects History/Memory in Direct OAuth mode', async (t) => {
  const html = renderAccountAppHtml();

  // 1. Trilingual copy for History OFF, Memory ON, History toggle confirmations, and incomplete-check warning cards.
  for (const key of [
    'historyOffTitle', 'historyOffWarning', 'historyRowLabel', 'historyTurnOnBtn', 'historyTurnOffBtn',
    'historyConfirmTurnOn', 'historyConfirmTurnOff', 'historyConfirmOnDesc', 'historyConfirmOffDesc',
    'privacyRecheckBtn', 'memoryOnTitle', 'memoryOnWarning', 'memoryTurnOffBtn', 'historyOpenActivityBtn',
    'privacyCheckIncompleteTitle', 'privacyCheckIncompleteBody',
  ]) {
    const entry = ACCOUNT_APP_I18N[key];
    assert.ok(entry, `missing i18n key ${key}`);
    for (const loc of ACCOUNT_APP_LOCALES) {
      assert.ok(entry[loc] && entry[loc].trim().length > 0, `${key}.${loc} must be present`);
      assert.doesNotMatch(entry[loc], /\{/, `${key}.${loc} must not contain stray placeholders`);
    }
  }
  for (const loc of ACCOUNT_APP_LOCALES) {
    assert.match(ACCOUNT_APP_I18N.historyOffWarning[loc], /Auto/, `OFF warning must mention Auto (${loc})`);
  }
  assert.ok(html.includes('https://myactivity.google.com/product/gemini'));
  assert.doesNotMatch(html, /localStorage/);
  assert.doesNotMatch(html, /innerHTML/);

  const flush = () => new Promise((r) => setTimeout(r, 25));
  const SIGNED_IN_UNCHECKED = {
    connectionMode: 'direct',
    signedIn: true,
    accountEpoch: 7,
    serverInstanceId: 'srv-1',
    accountEmail: 'u@example.com',
    termsAccepted: true,
    tierLabel: 'AI Pro',
    subscriptionTier: 'pro',
    tierConfirmed: true,
    eligibleModels: ['gemini-neon'],
    quotaIncluded: false,
    quotaRows: [],
    history: { checked: false, enabled: null, checkedAt: null },
    memory: { checked: false, enabled: null, checkedAt: null },
  };

  // 2. Direct OAuth auto-detects History + Memory on signed-in load; History ON + Memory OFF shows clean UI (zero warning cards).
  const hClean = createAccountAppDomHarness(t);
  hClean.setToolHandler((params) => {
    if (params.arguments?.action === 'check_privacy') {
      return {
        structuredContent: {
          ...SIGNED_IN_UNCHECKED,
          history: { checked: true, enabled: true, checkedAt: '2026-12-13T20:00:00Z' },
          memory: { checked: true, enabled: false, checkedAt: '2026-12-13T20:00:00Z' },
        },
      };
    }
    return { structuredContent: SIGNED_IN_UNCHECKED };
  });
  hClean.sendNotification('ui/notifications/tool-result', { structuredContent: SIGNED_IN_UNCHECKED });
  await flush();
  await flush();
  assert.equal(hClean.toolCalls().filter((c) => c.arguments?.action === 'check_privacy').length, 1, 'signed-in Direct OAuth must auto-check History + Memory once');
  assert.equal(hClean.rootEl.querySelector('[data-role="history-off-card"]'), null, 'no History warning when History is ON');
  assert.equal(hClean.rootEl.querySelector('[data-role="memory-on-card"]'), null, 'no Memory warning when Memory is OFF');
  assert.equal(hClean.rootEl.querySelector('[data-role="privacy-card"]'), null);

  // 3. History OFF + Memory ON auto-detects and renders both warning cards; 1-click Turn off Memory + 2-step confirmed History ON/OFF work cleanly.
  const hWarn = createAccountAppDomHarness(t);
  let currentMem = { checked: true, enabled: true, checkedAt: '2026-12-13T20:05:00Z' };
  let currentHist = { checked: true, enabled: false, checkedAt: '2026-12-13T20:05:00Z' };
  hWarn.setToolHandler((params) => {
    if (params.arguments?.action === 'check_privacy') {
      return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem } };
    }
    if (params.arguments?.action === 'set_memory' && params.arguments?.enabled === false && params.arguments?.confirmed === true) {
      currentMem = { checked: true, enabled: false, checkedAt: '2026-12-13T20:06:00Z' };
      return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem, notice: 'Memory OFF', noticeKind: 'ok' } };
    }
    if (params.arguments?.action === 'set_history' && typeof params.arguments?.enabled === 'boolean' && params.arguments?.confirmed === true) {
      currentHist = { checked: true, enabled: params.arguments.enabled, checkedAt: '2026-12-13T20:07:00Z' };
      return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem, notice: 'History updated', noticeKind: 'ok' } };
    }
    return { structuredContent: { ...SIGNED_IN_UNCHECKED, history: currentHist, memory: currentMem } };
  });
  hWarn.sendNotification('ui/notifications/tool-result', { structuredContent: SIGNED_IN_UNCHECKED });
  await flush();
  await flush();
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-off-card"]'), 'History OFF must render warning card');
  assert.match(hWarn.rootEl.querySelector('[data-role="history-off-warning"]')?.textContent || '', /forces Auto model selection/);
  assert.ok(hWarn.rootEl.querySelector('[data-role="memory-on-card"]'), 'Memory ON must render warning card');
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]'), 'History OFF card must offer confirmed Turn on button');
  assert.ok(hWarn.rootEl.querySelector('[data-role="account-history-row"]'), 'Account card must show compact History status & toggle row');

  await hWarn.rootEl.querySelector('[data-role="history-activity-btn"]').trigger('click');
  await flush();
  const openCalls = hWarn.posted.filter((p) => p.method === 'ui/open-link').map((p) => JSON.parse(JSON.stringify(p.params)));
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].url, 'https://myactivity.google.com/product/gemini');

  await hWarn.rootEl.querySelector('[data-role="memory-turn-off-btn"]').trigger('click');
  await flush();
  assert.deepEqual(hWarn.toolCalls().at(-1), {
    name: 'gemini_account_ui_action',
    arguments: { action: 'set_memory', enabled: false, confirmed: true, expected_account_epoch: 7, expected_server_instance_id: 'srv-1' },
  });
  assert.equal(hWarn.rootEl.querySelector('[data-role="memory-on-card"]'), null, 'Memory warning card disappears once Memory is OFF');

  const callsBeforeHistOn = hWarn.toolCalls().length;
  await hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]').trigger('click');
  await flush();
  assert.equal(hWarn.toolCalls().length, callsBeforeHistOn, 'first click on Turn on History must only arm confirmation');
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-off-confirm-note"]'));
  await hWarn.rootEl.querySelector('[data-role="history-off-cancel-btn"]').trigger('click');
  await flush();
  assert.equal(hWarn.rootEl.querySelector('[data-role="history-off-confirm-note"]'), null);
  assert.equal(hWarn.toolCalls().length, callsBeforeHistOn, 'Cancel must send zero RPCs');

  await hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]').trigger('click');
  await flush();
  await hWarn.rootEl.querySelector('[data-role="history-turn-on-btn"]').trigger('click');
  await flush();
  assert.deepEqual(hWarn.toolCalls().at(-1), {
    name: 'gemini_account_ui_action',
    arguments: { action: 'set_history', enabled: true, confirmed: true, expected_account_epoch: 7, expected_server_instance_id: 'srv-1' },
  });
  assert.equal(hWarn.rootEl.querySelector('[data-role="history-off-card"]'), null, 'History OFF card disappears once History is ON');

  const callsBeforeHistOff = hWarn.toolCalls().length;
  await hWarn.rootEl.querySelector('[data-role="account-history-toggle-btn"]').trigger('click');
  await flush();
  assert.equal(hWarn.toolCalls().length, callsBeforeHistOff, 'first click on Account card Turn off History must only arm confirmation');
  assert.ok(hWarn.rootEl.querySelector('[data-role="account-history-confirm-note"]'));
  await hWarn.rootEl.querySelector('[data-role="account-history-toggle-btn"]').trigger('click');
  await flush();
  assert.deepEqual(hWarn.toolCalls().at(-1), {
    name: 'gemini_account_ui_action',
    arguments: { action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 7, expected_server_instance_id: 'srv-1' },
  });
  assert.ok(hWarn.rootEl.querySelector('[data-role="history-off-card"]'), 'History OFF warning reappears after turning History OFF');

  // 4. Gateway mode: ZERO privacy/history/memory warning cards and ZERO privacy RPC calls.
  const gwHarness = createAccountAppDomHarness(t);
  const gwSnapshot = {
    connectionMode: 'gateway',
    signedIn: false,
    accountEpoch: 0,
    gateway: { configured: true, url: 'http://127.0.0.1:18989', connected: true, models: ['gemini-neon'] },
    history: { checked: false, enabled: null, checkedAt: null },
    memory: { checked: false, enabled: null, checkedAt: null },
  };
  gwHarness.setToolHandler(() => ({ structuredContent: gwSnapshot }));
  gwHarness.sendNotification('ui/notifications/tool-result', { structuredContent: gwSnapshot });
  await flush();
  for (const role of ['privacy-card', 'history-off-card', 'memory-on-card', 'account-history-row', 'account-watermark-row', 'history-notice']) {
    assert.equal(gwHarness.rootEl.querySelector(`[data-role="${role}"]`), null);
  }
  assert.equal(gwHarness.toolCalls().filter((c) => ['check_history', 'check_privacy', 'set_history', 'set_memory', 'set_watermark'].includes(c.arguments?.action)).length, 0);

  // 5. Signed-out Direct mode renders clean sign-in UI with no warning cards and no privacy RPC calls.
  const outHarness = createAccountAppDomHarness(t);
  const outSnapshot = {
    connectionMode: 'direct',
    signedIn: false,
    accountEpoch: 0,
    history: { checked: false, enabled: null, checkedAt: null },
    memory: { checked: false, enabled: null, checkedAt: null },
  };
  outHarness.setToolHandler(() => ({ structuredContent: outSnapshot }));
  outHarness.sendNotification('ui/notifications/tool-result', { structuredContent: outSnapshot });
  await flush();
  for (const role of ['history-off-card', 'memory-on-card', 'account-history-row', 'account-watermark-row']) {
    assert.equal(outHarness.rootEl.querySelector(`[data-role="${role}"]`), null);
  }
  assert.equal(outHarness.toolCalls().filter((c) => ['check_history', 'check_privacy', 'set_history', 'set_memory', 'set_watermark'].includes(c.arguments?.action)).length, 0);

  // 5b. Account card Media Watermark row renders unset -> 2-step Lock off -> Off -> 2-step Turn on with zero top alert card.
  const wmHarness = createAccountAppDomHarness(t);
  let wmVal = null;
  const wmState = () => ({
    connectionMode: 'direct',
    signedIn: true,
    serverInstanceId: 'srv-wm',
    accountEpoch: 6,
    history: { checked: true, enabled: true, checkedAt: '2026-12-20T00:00:00Z' },
    memory: { checked: true, enabled: false, checkedAt: '2026-12-20T00:00:00Z' },
    watermark: { checked: true, enabled: wmVal, checkedAt: '2026-12-20T00:00:00Z' },
  });
  wmHarness.setToolHandler((params) => {
    if (params.arguments?.action === 'set_watermark') wmVal = params.arguments.enabled;
    return { structuredContent: wmState() };
  });
  wmHarness.sendNotification('ui/notifications/tool-result', { structuredContent: wmState() });
  await flush();
  assert.equal(wmHarness.rootEl.querySelector('[data-role="history-off-card"]'), null);
  assert.equal(wmHarness.rootEl.querySelector('[data-role="memory-on-card"]'), null);
  assert.equal(wmHarness.rootEl.querySelector('[data-role="account-watermark-status"]')?.getAttribute('data-watermark-state'), 'unset');
  const wmCallsBefore = wmHarness.toolCalls().length;
  await wmHarness.rootEl.querySelector('[data-role="account-watermark-toggle-btn"]').trigger('click');
  await flush();
  assert.equal(wmHarness.toolCalls().length, wmCallsBefore, 'first click on Lock off must only arm confirmation');
  assert.ok(wmHarness.rootEl.querySelector('[data-role="account-watermark-confirm-note"]'));
  await wmHarness.rootEl.querySelector('[data-role="account-watermark-toggle-btn"]').trigger('click');
  await flush();
  assert.deepEqual(wmHarness.toolCalls().at(-1), {
    name: 'gemini_account_ui_action',
    arguments: { action: 'set_watermark', enabled: false, confirmed: true, expected_account_epoch: 6, expected_server_instance_id: 'srv-wm' },
  });
  assert.equal(wmHarness.rootEl.querySelector('[data-role="account-watermark-status"]')?.getAttribute('data-watermark-state'), 'off');
  await wmHarness.rootEl.querySelector('[data-role="account-watermark-toggle-btn"]').trigger('click');
  await flush();
  await wmHarness.rootEl.querySelector('[data-role="account-watermark-toggle-btn"]').trigger('click');
  await flush();
  assert.equal(wmHarness.rootEl.querySelector('[data-role="account-watermark-status"]')?.getAttribute('data-watermark-state'), 'on');
  await wmHarness.rootEl.querySelector('[data-role="account-watermark-toggle-btn"]').trigger('click');
  await flush();
  assert.equal(wmHarness.rootEl.querySelector('[data-role="account-watermark-toggle-btn"]')?.textContent, 'Confirm turn off');
  await wmHarness.rootEl.querySelector('[data-role="account-watermark-cancel-btn"]').trigger('click');
  await flush();
  assert.equal(wmHarness.rootEl.querySelector('[data-role="account-watermark-confirm-note"]'), null);

  // 6. Partial auto check_privacy failure surfaces a compact incomplete-check card with Recheck, which clears once verified.
  const partialHarness = createAccountAppDomHarness(t);
  let partialAttempt = 0;
  partialHarness.setToolHandler((params) => {
    if (params.arguments?.action === 'check_privacy') {
      partialAttempt++;
      return {
        structuredContent: {
          connectionMode: 'direct',
          signedIn: true,
          serverInstanceId: 'srv-partial',
          accountEpoch: 5,
          history: { checked: true, enabled: true, checkedAt: '2026-04-18T00:00:00Z' },
          memory: partialAttempt === 1
            ? { checked: false, enabled: null, checkedAt: null }
            : { checked: true, enabled: false, checkedAt: '2026-04-18T00:00:01Z' },
        },
      };
    }
    return { structuredContent: { connectionMode: 'direct', signedIn: true, serverInstanceId: 'srv-partial', accountEpoch: 5 } };
  });
  partialHarness.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      connectionMode: 'direct',
      signedIn: true,
      serverInstanceId: 'srv-partial',
      accountEpoch: 5,
      history: { checked: false, enabled: null, checkedAt: null },
      memory: { checked: false, enabled: null, checkedAt: null },
    },
  });
  await flush();
  const incompleteCard = partialHarness.rootEl.querySelector('[data-role="privacy-incomplete-card"]');
  assert.ok(incompleteCard, 'partial check_privacy failure must surface a visible retry card');
  const recheckBtn = incompleteCard.querySelector('[data-role="privacy-recheck-btn"]');
  assert.ok(recheckBtn, 'incomplete-check card must offer a Recheck button');
  await recheckBtn.trigger('click');
  await flush();
  assert.equal(partialAttempt, 2);
  assert.equal(partialHarness.rootEl.querySelector('[data-role="privacy-incomplete-card"]'), null, 'successful Recheck must clear the incomplete-check card');
});

test('MCP App UI accessibility, landmarks, focus preservation, busyAction scoping, and auto-refresh guards', async (t) => {
  const html = renderAccountAppHtml();
  assert.match(html, /<meta name="color-scheme" content="light dark"/);
  assert.match(html, /color-scheme:\s*light;/);
  assert.match(html, /color-scheme:\s*dark;/);
  assert.match(html, /--accent-fill:\s*#2563eb;/);
  assert.match(html, /--accent-fg:\s*#ffffff;/);
  assert.match(html, /@media \(pointer: coarse\)/);
  assert.doesNotMatch(html, /localStorage/);
  assert.doesNotMatch(html, /innerHTML/);

  // 1. Semantic landmarks, heading hierarchy, zero headings inside <summary>, live-region roles, callback validation
  const h = createAccountAppDomHarness(t, { initHostContext: { locale: 'en' } });
  const pendingState = {
    signedIn: false,
    pendingLogin: { flowId: 'flow-a11y', state: 'pending', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=t&state=1' },
  };
  h.sendNotification('ui/notifications/tool-result', { structuredContent: pendingState });
  await h.flushMicrotasks();
  const findByTag = (node, tag) => {
    const out = [];
    const want = tag.toUpperCase();
    const walk = (n) => {
      for (const c of n.children || []) {
        if (c && c.tagName === want) out.push(c);
        if (c && c.children) walk(c);
      }
    };
    walk(node);
    return out;
  };
  assert.equal(h.rootEl.querySelectorAll('header').length, 1);
  assert.equal(h.rootEl.querySelectorAll('main').length, 1);
  assert.equal(h.rootEl.querySelectorAll('footer').length, 1);
  assert.equal(findByTag(h.rootEl, 'h1').length, 1);
  for (const s of h.rootEl.querySelectorAll('summary')) {
    assert.equal(findByTag(s, 'h1').length + findByTag(s, 'h2').length, 0, 'no headings inside <summary>');
  }
  const cbInput = h.rootEl.querySelector('[id="oauth-callback-input"]');
  assert.ok(cbInput?.getAttribute('aria-label'), 'callback input must have explicit aria-label');
  const submitBtn = h.rootEl.querySelectorAll('button').find((b) => b.textContent === 'Submit');
  await submitBtn.trigger('click');
  await h.flushMicrotasks();
  const errBanner = h.rootEl.querySelector('[data-role="banner"]');
  assert.equal(errBanner?.getAttribute('role'), 'alert');
  assert.match(errBanner?.textContent || '', /localhost redirect URL/i);

  // 2. Signed-in Direct mode: h2 headings, non-danger 1-click Memory off, Clear ALL count interpolation,
  //    focus preservation across render, busyAction scoping, and auto-refresh pause during Clear ALL confirm.
  const hClock = createAccountAppDomHarness(t, { useFakeClock: true, initHostContext: { locale: 'en' } });
  let resolveNonQuota;
  const nonQuotaCalls = [];
  hClock.setToolHandler((params) => {
    nonQuotaCalls.push(params.arguments?.action);
    if (params.arguments?.action === 'set_feature') {
      return new Promise((r) => { resolveNonQuota = () => r({ structuredContent: signedInState }); });
    }
    return { structuredContent: signedInState };
  });
  const signedInState = {
    connectionMode: 'direct',
    signedIn: true,
    serverInstanceId: 'srv-a11y',
    accountEpoch: 9,
    accountEmail: 'long.account.name@example.com',
    termsAccepted: true,
    tierConfirmed: true,
    tierLabel: 'Google AI Pro',
    subscriptionTier: 'pro',
    eligibleModels: ['gemini-neon'],
    history: { checked: true, enabled: true, checkedAt: '2026-12-20T00:00:00Z' },
    memory: { checked: true, enabled: true, checkedAt: '2026-12-20T00:00:00Z' },
    conversations: { checked: true, count: 42, truncated: false, checkedAt: '2026-12-20T00:00:00Z', lastClear: null },
    features: { profile: 'antigravity', corrupt: false, defaultModel: 'auto', items: [{ id: 'image', enabled: true }, { id: 'worker', enabled: true }] },
  };
  hClock.sendNotification('ui/notifications/tool-result', { structuredContent: signedInState });
  await hClock.flushMicrotasks();
  assert.ok(findByTag(hClock.rootEl, 'h2').length >= 3);
  const memBtn = hClock.rootEl.querySelector('[data-role="memory-turn-off-btn"]');
  assert.ok(memBtn && !String(memBtn.className).includes('danger'), 'Turn off Memory must not use danger style');
  const imgToggle = hClock.rootEl.querySelector('[data-feature-toggle="image"]');
  assert.ok(imgToggle?.getAttribute('aria-labelledby'), 'feature switch must use aria-labelledby');
  assert.ok(imgToggle?.getAttribute('aria-describedby'), 'feature switch must use aria-describedby');
  imgToggle.focus();
  const toggleClickPromise = imgToggle.trigger('click');
  await hClock.flushMicrotasks();
  assert.equal(hClock.rootEl.querySelector('[data-role="quota-refresh-btn"]')?.textContent, 'Refresh', 'non-quota action must not flip Quota button to Refreshing…');
  resolveNonQuota();
  await toggleClickPromise;
  await hClock.flushMicrotasks();
  assert.equal(hClock.rootEl.querySelector('[data-feature-toggle="image"]')?.focused, true, 'focus must restore to toggled feature switch');

  // Clear ALL confirmation interpolates count and pauses auto-refresh
  const clearBtn = hClock.rootEl.querySelector('[data-role="clear-conversations-btn"]');
  await clearBtn.trigger('click');
  await hClock.flushMicrotasks();
  assert.match(hClock.rootEl.querySelector('[data-role="clear-conversations-warning"]')?.textContent || '', /42/);
  const callsBeforePause = hClock.toolCalls().filter((c) => c.arguments?.action === 'refresh_quota').length;
  hClock.advanceNow(10 * 60 * 1000);
  await hClock.winListeners.get('focus') && [...hClock.winListeners.get('focus')].forEach((fn) => fn());
  await hClock.flushMicrotasks();
  assert.equal(hClock.toolCalls().filter((c) => c.arguments?.action === 'refresh_quota').length, callsBeforePause, 'auto-refresh must pause during Clear ALL confirmation');
});
