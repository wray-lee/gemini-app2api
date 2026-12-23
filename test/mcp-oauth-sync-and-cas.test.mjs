import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startLoopbackLogin as realStartLoopbackLogin,
  refreshNativeCredential as realRefreshNativeCredential,
} from '../native-wire/oauth-loopback.mjs';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.js';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import { createMcpServer } from '../extensions/mcp/server.js';
import {
  createAccountAppDomHarness,
  createIsolatedHandlers,
  createTempDir,
  initAppServer,
  isolatedEnvFor,
  makeSyntheticOAuthFetch,
} from './helpers/mcp-extension-helpers.mjs';

test('MCP App account UI resource, non-blocking OAuth login/callback/cancel/logout, and Antigravity plugin bundle work end-to-end', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-account-app-');
  const env = isolatedEnvFor(tmpDir);
  const authPath = path.join(tmpDir, 'auth.json');
  const { fetchImpl } = makeSyntheticOAuthFetch({
    refreshToken: 'refresh-ui-1',
    scopedPrefix: 'scoped-ui-tok',
  });

  let termsAccepted = 0;
  const auth = createMcpAuthManager({
    authPath,
    env,
    startLoopbackLogin: (cfg, opts) => realStartLoopbackLogin(cfg, { ...opts, fetchImpl }),
    refreshNativeCredential: (cfg, token, opts) => realRefreshNativeCredential(cfg, token, { ...opts, fetchImpl }),
    acceptGoogleMainTerms: async () => { termsAccepted++; },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'alice.test@example.com', subject: 'sub_ui_1' }),
  });
  t.after(() => auth.dispose());

  const handlers = createIsolatedHandlers(t, tmpDir, {
    authManager: auth,
    env,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Gemini Neon (5h)', providerPercent: 30, percentMeaning: 'used', providerTimestamp: '2026-12-13T20:00:00Z' }],
    }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  // 1. Server declares resources capability, serves SEP-1865 MCP App HTML, and gates app-only tools by io.modelcontextprotocol/ui capability
  const serverPlain = createMcpServer({ toolHandlers: handlers, version: '0.1.16' });
  const initPlain = await serverPlain.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.deepEqual(initPlain.result.capabilities, { tools: { listChanged: true }, resources: {} });
  const plainTools = await serverPlain.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(plainTools.result.tools.map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account']);
  const blockedUiCall = await serverPlain.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'logout' } },
  });
  assert.equal(blockedUiCall.result.isError, true);
  assert.match(blockedUiCall.result.content[0].text, /interactive MCP App UI/);

  const { server, callUi } = await initAppServer(handlers, { version: '0.1.16' });
  const appTools = await server.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/list' });
  assert.deepEqual(appTools.result.tools.map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action']);

  const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 12, method: 'resources/list' });
  assert.equal(listRes.result.resources.length, 1);
  assert.equal(listRes.result.resources[0].uri, 'ui://gemini-app/account.html');
  assert.equal(listRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

  const readRes = await server.handleMessage({ jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } });
  const html = readRes.result.contents[0].text;
  assert.equal(readRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  for (const needle of [/ui\/initialize/, /ui\/notifications\/initialized/, /ui\/open-link/, /ui\/notifications\/size-changed/, /event\.source !== window\.parent/, /isTrustedGoogleAuthUrl/, /pollInFlight/]) {
    assert.match(html, needle);
  }
  for (const forbidden of [/innerHTML/, /<form[\s>]/i, /<script[^>]+src=/i]) {
    assert.doesNotMatch(html, forbidden);
  }

  const missingRes = await server.handleMessage({ jsonrpc: '2.0', id: 14, method: 'resources/read', params: { uri: 'ui://gemini-app/nope.html' } });
  assert.equal(missingRes.error.code, -32002);

  // 2. Tool metadata: gemini_account exposes aux_pane + global entrypoints (no accept_terms); gemini_account_ui_action is app-only
  const accountTool = handlers.tools.find((tool) => tool.name === 'gemini_account');
  const uiActionTool = handlers.tools.find((tool) => tool.name === 'gemini_account_ui_action');
  assert.equal(accountTool._meta.ui.resourceUri, 'ui://gemini-app/account.html');
  assert.equal(Object.hasOwn(accountTool.inputSchema.properties, 'accept_terms'), false);
  assert.deepEqual(accountTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type), ['aux_pane', 'global']);
  assert.deepEqual(uiActionTool._meta.ui.visibility, ['app']);

  // 3. Initial signed-out status + [MCP_AUTH_REQUIRED] machine-readable prefix on ask_gemini
  const status0 = await handlers.callTool('gemini_account', {});
  assert.equal(status0.isError, undefined);
  assert.equal(status0.structuredContent.signedIn, false);
  assert.deepEqual(status0.structuredContent.eligibleModels, []);
  const unauthAsk = await handlers.callTool('ask_gemini', { prompt: 'hi' });
  assert.equal(unauthAsk.isError, true);
  assert.match(unauthAsk.content[0].text, /^\[MCP_AUTH_REQUIRED\]/);

  // 4. Model-visible login starts OAuth (acceptTerms always false), cancel works, and idle status omits auth URL
  const login1 = await handlers.callTool('gemini_account', { action: 'login' });
  assert.equal(login1.isError, undefined);
  assert.equal(login1.structuredContent.pendingLogin.state, 'pending');
  assert.equal(login1.structuredContent.pendingLogin.acceptTerms, false);
  assert.match(login1.structuredContent.pendingLogin.authorizationUrl, /^https:\/\/accounts\.google\.com\//);
  const statusPending = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(statusPending.structuredContent.pendingLogin.authorizationUrl, undefined);

  const cancelled = await handlers.callTool('gemini_account', { action: 'cancel_login', flow_id: login1.structuredContent.pendingLogin.flowId });
  assert.equal(cancelled.structuredContent.pendingLogin, null);
  assert.equal(cancelled.structuredContent.lastLoginOutcome.state, 'cancelled');

  // 5. App-only UI action login (with explicit accept_terms: true) + complete_callback persists 0600 credential
  const login2 = await callUi(20, { action: 'login', accept_terms: true });
  const authUrl = new URL(login2.result.structuredContent.pendingLogin.authorizationUrl);
  const stateParam = authUrl.searchParams.get('state');
  const redirectUri = authUrl.searchParams.get('redirect_uri');
  const callbackUrl = `${redirectUri}?state=${encodeURIComponent(stateParam)}&code=synthetic-auth-code`;

  const completed = await callUi(21, {
    action: 'complete_callback',
    flow_id: login2.result.structuredContent.pendingLogin.flowId,
    callback_url: callbackUrl,
  });
  assert.equal(completed.result.isError, undefined, completed.result.content?.[0]?.text);
  assert.equal(completed.result.structuredContent.signedIn, true);
  assert.equal(completed.result.structuredContent.accountEmail, 'alice.test@example.com');
  assert.equal(completed.result.structuredContent.subscriptionTier, 'pro');
  assert.equal(completed.result.structuredContent.tierLabel, 'AI Pro');
  assert.match(completed.result.content[0].text, /alice\.test@example\.com/);
  assert.deepEqual(completed.result.structuredContent.eligibleModels, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  assert.equal(completed.result.structuredContent.quotaRows.length, 1);
  assert.equal(completed.result.structuredContent.quotaRows[0].remainingPercent, 70);
  assert.equal(termsAccepted, 1);
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).accountEmail, 'alice.test@example.com');

  // Signed-in gemini_account & gemini_quota expose accountEmail in both text and structuredContent
  const acctAfter = await handlers.callTool('gemini_account', {});
  assert.equal(acctAfter.structuredContent.accountEmail, 'alice.test@example.com');
  assert.match(acctAfter.content[0].text, /Account: alice\.test@example\.com/);
  const quotaAfter = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaAfter.structuredContent.accountEmail, 'alice.test@example.com');
  assert.equal(quotaAfter._meta.accountEmail, 'alice.test@example.com');
  assert.match(quotaAfter.content[0].text, /Account: alice\.test@example\.com/);

  // 6. App-only logout clears stored credential cleanly
  const loggedOut = await callUi(22, { action: 'logout' });
  assert.equal(loggedOut.result.isError, undefined);
  assert.equal(loggedOut.result.structuredContent.signedIn, false);
  assert.equal(loggedOut.result.structuredContent.accountEmail, null);
  assert.equal(fs.existsSync(authPath), false);

  // 7. Antigravity plugin directory contains valid manifest, MCP config, logo, and skill
  const pluginDir = path.resolve(import.meta.dirname, '..', 'extensions', 'antigravity');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.equal(manifest.name, 'agy-gemini-app');
  assert.equal(manifest.displayName, 'Gemini App Bridge');
  assert.equal(mcpCfg.mcpServers.mcp.command, 'npx');
  assert.deepEqual(mcpCfg.mcpServers.mcp.args, ['-y', 'mcp-gemini-app', '--profile', 'antigravity']);
  assert.ok(fs.existsSync(path.join(pluginDir, 'assets', 'logo.png')));
  assert.ok(fs.existsSync(path.join(pluginDir, 'skills', 'agy-gemini-app', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(pluginDir, 'rules', 'AGENTS.md')));
  const rulesMd = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesMd, /agy-gemini-app_mcp/);
  assert.doesNotMatch(rulesMd, /gemini-app_gemini-app/);
  const workerMd = fs.readFileSync(path.join(pluginDir, 'agents', 'gemini-app-worker.md'), 'utf8');
  assert.match(workerMd, /^tools:\s*\[read_file\]$/m);
  assert.doesNotMatch(workerMd, /^tools:.*call_mcp_tool/m);
  assert.match(workerMd, /agy-gemini-app_mcp/);
  assert.doesNotMatch(workerMd, /gemini-app_gemini-app/);
});

test('Review regressions: quota preservation, verified tier sync, logout/login CAS, and strict model validation', async (t) => {
  const dir = createTempDir(t, 'gemini-mcp-review-reg-');
  const env = isolatedEnvFor(dir);
  const authPath = path.join(dir, 'auth.json');
  const settingsPath = path.join(dir, 'settings.json');

  // 1. Start with managed auth recording Pro, while live GetUserStatus now reports Plus
  writeStoredCredential(authPath, {
    refresh: 'ref-tier-sync-a',
    access: 'tok-tier-sync-a',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'sync@example.com',
  });

  let liveTier = 'plus';
  let capturedModeCategory = null;
  let capturedOpenTurnCount = 0;
  const auth = createMcpAuthManager({
    authPath,
    env,
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeSubscription: () => ({ tier: liveTier }),
  });
  t.after(() => auth.dispose());
  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath,
    profile: 'antigravity',
    persist: true,
  });
  const handlers = createIsolatedHandlers(t, dir, {
    authManager: auth,
    featureSettings: settingsStore,
    env,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Rolling Window', providerPercent: 30, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: liveTier }),
    openTurn: (_token, opts) => {
      capturedOpenTurnCount += 1;
      capturedModeCategory = opts.modeCategory;
      return {
        events: (async function* () {
          yield { type: 'end', grpcStatus: '0', httpStatus: 200 };
        })(),
        cancel() {},
      };
    },
  });
  const { server, callUi } = await initAppServer(handlers);

  // Live refresh_quota syncs Plus back into authManager and sets quotaIncluded: true + stateSeq
  const refreshRes = await callUi(2, { action: 'refresh_quota' });
  const s1 = refreshRes.result.structuredContent;
  assert.equal(s1.quotaIncluded, true);
  assert.equal(s1.quotaRows.length, 1);
  assert.equal(s1.subscriptionTier, 'plus');
  assert.equal(s1.autoResolvedModel, 'gemini-helium');
  assert.ok(Array.isArray(s1.availableModels) && s1.availableModels.includes('gemini-neon'));
  assert.equal(typeof s1.stateSeq, 'number');
  assert.equal(typeof s1.serverInstanceId, 'string');
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).subscriptionTier, 'plus');

  // Settings toggle does NOT claim quotaIncluded and increments stateSeq monotonically; tier stays Plus
  const toggleRes = await callUi(3, { action: 'set_feature', feature: 'search', enabled: false });
  const s2 = toggleRes.result.structuredContent;
  assert.equal(s2.quotaIncluded, false);
  assert.ok(s2.stateSeq > s1.stateSeq);
  assert.equal(s2.subscriptionTier, 'plus');
  assert.equal(s2.autoResolvedModel, 'gemini-helium');

  // Calling ask_gemini without explicit model now routes to gemini-helium (modeCategory 1), not Neon (modeCategory 3)
  await handlers.callTool('ask_gemini', { prompt: 'hello' }).catch(() => {});
  assert.equal(capturedOpenTurnCount, 1);
  assert.equal(capturedModeCategory, 1);

  // Reverse sync: Plus -> Pro recovers Neon routing (modeCategory 3)
  liveTier = 'pro';
  await callUi(4, { action: 'refresh_quota' });
  assert.equal(auth.status().subscriptionTier, 'pro');
  await handlers.callTool('ask_gemini', { prompt: 'hello again' }).catch(() => {});
  assert.equal(capturedOpenTurnCount, 2);
  assert.equal(capturedModeCategory, 3);

  // 2. set_default_model rejects missing or non-string model instead of resetting to auto
  await callUi(5, { action: 'set_default_model', model: 'gemini-carbon' });
  assert.equal(settingsStore.readState().defaultModel, 'gemini-carbon');
  const badModelRes = await callUi(6, { action: 'set_default_model' });
  assert.equal(badModelRes.result.isError, true);
  assert.match(badModelRes.result.content[0].text, /INVALID_MODEL/);
  assert.equal(settingsStore.readState().defaultModel, 'gemini-carbon');

  // 3. logout rejects stale expected_server_instance_id or stale expected_account_epoch without deleting Account B
  const staleServerLogout = await callUi(7, {
    action: 'logout',
    expected_account_epoch: auth.status().accountEpoch,
    expected_server_instance_id: 'old-server-id',
  });
  assert.equal(staleServerLogout.result.isError, true);
  assert.match(staleServerLogout.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(fs.existsSync(authPath), true);

  const epochBeforeExternalSwitch = auth.status().accountEpoch;
  writeStoredCredential(authPath, {
    refresh: 'ref-account-b-logout',
    access: 'tok-account-b-logout',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'b@example.com',
  });
  const staleEpochLogout = await callUi(8, {
    action: 'logout',
    expected_account_epoch: epochBeforeExternalSwitch,
    expected_server_instance_id: s1.serverInstanceId,
  });
  assert.equal(staleEpochLogout.result.isError, true);
  assert.match(staleEpochLogout.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).accountEmail, 'b@example.com');

  // 4. Cross-process pending OAuth login CAS: Process A must NOT overwrite Process B's newer login
  const casAuthPath = path.join(dir, 'cas-auth.json');
  let resolveFlowA;
  const authA = createMcpAuthManager({
    authPath: casAuthPath,
    env,
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=flowA',
      done: new Promise((resolve) => { resolveFlowA = resolve; }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    refreshNativeCredential: async (_cfg, refresh) => ({
      accessToken: `access-${refresh}`,
      refreshToken: refresh,
      expiresInSeconds: 3600,
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => authA.dispose());
  const flowA = await authA.beginLogin();
  assert.equal(flowA.state, 'pending');
  writeStoredCredential(casAuthPath, {
    refresh: 'ref-process-b',
    access: 'tok-process-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'ultra',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'process.b@example.com',
    loginId: 'login-b-id',
  });
  resolveFlowA({ refreshToken: 'ref-process-a', expiresInSeconds: 3600 });
  for (let i = 0; i < 50 && authA.getLoginFlow(flowA.flowId)?.state !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(authA.getLoginFlow(flowA.flowId)?.state, 'failed');
  assert.equal(authA.getLoginFlow(flowA.flowId)?.errorCode, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(JSON.parse(fs.readFileSync(casAuthPath, 'utf8')).accountEmail, 'process.b@example.com');

  // 4b. CLI login() also enforces cross-process CAS if another process updates auth.json mid-login.
  const cliCasAuthPath = path.join(dir, 'cas-cli-auth.json');
  let resolveCliLogin;
  const cliAuth = createMcpAuthManager({
    authPath: cliCasAuthPath,
    env,
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=cli-cas',
      done: new Promise((resolve) => { resolveCliLogin = resolve; }),
      close() {},
    }),
    refreshNativeCredential: async (_cfg, refresh) => ({
      accessToken: `access-${refresh}`,
      refreshToken: refresh,
      expiresInSeconds: 3600,
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => cliAuth.dispose());
  const cliOut = { write() {} };
  const cliLoginPromise = cliAuth.login({ acceptTerms: false, output: cliOut });
  await new Promise((r) => setTimeout(r, 15));
  writeStoredCredential(cliCasAuthPath, {
    refresh: 'ref-cli-process-b',
    access: 'tok-cli-process-b',
    expires: Date.now() + 600_000,
    accountEmail: 'cli.b@example.com',
    loginId: 'cli-b-id',
  });
  resolveCliLogin({ refreshToken: 'ref-cli-process-a', expiresInSeconds: 3600 });
  await assert.rejects(cliLoginPromise, (err) => err?.code === 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(JSON.parse(fs.readFileSync(cliCasAuthPath, 'utf8')).accountEmail, 'cli.b@example.com');

  // 5. External auth file verified subscription stays memory-only (never touches disk or creates .lock)
  const extPath = path.join(dir, 'external-pi-auth.json');
  const extInitial = JSON.stringify({
    'gemini-app': {
      refresh: 'ref-ext-tier',
      access: 'tok-ext-tier',
      expires: Date.now() + 600_000,
    },
  });
  fs.writeFileSync(extPath, extInitial, { mode: 0o600 });
  const extAuth = createMcpAuthManager({ authPath: extPath, env });
  t.after(() => extAuth.dispose());
  const extEpoch = extAuth.status().accountEpoch;
  assert.equal(extAuth.recordVerifiedSubscription('plus', { expectedAccountEpoch: extEpoch }), true);
  assert.equal(extAuth.status().subscriptionTier, 'plus');
  assert.equal(extAuth.status().subscriptionRpc, 'GetUserStatus');
  assert.equal(fs.readFileSync(extPath, 'utf8'), extInitial);
  assert.equal(fs.existsSync(`${extPath}.lock`), false);

  // 6. UI HTML uses server-driven models/snapshots without duplicated model tables
  const html = (await server.handleMessage({ jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }))
    .result.contents[0].text;
  for (const needle of [/stateSeq/, /quotaIncluded/, /confirmTermsSnapshot/, /confirmLogoutSnapshot/, /expected_server_instance_id/, /activePendingFlowHasUrl/]) {
    assert.match(html, needle);
  }
  assert.doesNotMatch(html, /ALL_MODEL_OPTIONS/);
  assert.doesNotMatch(html, /tierAutoDefaultModel/);
});

test('Quota ordering stays deterministic (Current usage -> Weekly limit) across MCP tools, formatQuotaDisplay, and MCP App UI with silent auto-refresh', async (t) => {
  // 1. Backend tools + formatQuotaDisplay sort reversed upstream rows deterministically
  const dir = createTempDir(t, 'mcp-quota-order-');
  const env = isolatedEnvFor(dir);
  const authPath = path.join(dir, 'auth.json');
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-order',
    access: 'tok-quota-order',
    expires: Date.now() + 3_600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'quota@example.com',
  });
  let fetchCount = 0;
  const auth = createMcpAuthManager({ authPath, env });
  t.after(() => auth.dispose());
  const handlers = createIsolatedHandlers(t, dir, {
    authManager: auth,
    env,
    fetchGoogleUsageInfo: async () => {
      fetchCount++;
      return { payload: Buffer.from(`mock-${fetchCount}`) };
    },
    decodeUsageInfo: () => ({
      usageRows: fetchCount % 2 === 1
        ? [
            { label: 'Weekly limit', providerPercent: 40, providerTimestamp: '2026-12-20T00:00:00Z' },
            { label: 'Bonus bucket', providerPercent: 10, providerTimestamp: null },
            { label: 'Current usage', providerPercent: 15, providerTimestamp: '2026-12-16T08:00:00Z' },
          ]
        : [
            { label: 'Current usage', providerPercent: 18, providerTimestamp: '2026-12-16T08:00:00Z' },
            { label: 'Weekly limit', providerPercent: 42, providerTimestamp: '2026-12-20T00:00:00Z' },
            { label: 'Bonus bucket', providerPercent: 10, providerTimestamp: null },
          ],
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('sub') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  const q1 = await handlers.callTool('gemini_quota', {});
  assert.deepEqual(q1.structuredContent.quotaRows.map((r) => r.label), ['Current usage', 'Weekly limit', 'Bonus bucket']);
  const idxCurrent1 = q1.content[0].text.indexOf('Current usage');
  const idxWeekly1 = q1.content[0].text.indexOf('Weekly limit');
  assert.ok(idxCurrent1 > 0 && idxWeekly1 > idxCurrent1, 'text output must place Current usage before Weekly limit');

  const q2 = await handlers.callTool('gemini_quota', {});
  assert.deepEqual(q2.structuredContent.quotaRows.map((r) => r.label), ['Current usage', 'Weekly limit', 'Bonus bucket']);

  // 2. MCP App UI defensively sorts reversed quotaRows AND runs silent auto-refresh (5m periodic + >60s resume)
  const h = createAccountAppDomHarness(t, {
    initHostContext: { locale: 'en' },
    navigatorLanguage: 'en-US',
    useFakeClock: true,
    initialNow: 1_000_000,
  });
  const refreshCalls = [];
  h.setToolHandler((params) => {
    if (params?.name === 'gemini_account_ui_action' && params?.arguments?.action === 'refresh_quota') {
      refreshCalls.push(h.getNow());
      const n = refreshCalls.length;
      return {
        structuredContent: {
          stateSeq: 10 + n,
          signedIn: true,
          accountEpoch: 1,
          accountEmail: 'quota@example.com',
          tierConfirmed: true,
          subscriptionTier: 'pro',
          tierLabel: 'Google AI Pro',
          termsAccepted: true,
          eligibleModels: ['gemini-neon'],
          quotaIncluded: true,
          quotaRows: [
            { label: 'Weekly limit', remainingPercent: 60 - n, usedPercent: 40 + n },
            { label: 'Current usage', remainingPercent: 85 - n, usedPercent: 15 + n },
          ],
        },
      };
    }
    return { structuredContent: { signedIn: true } };
  });
  await Promise.resolve();
  await Promise.resolve();

  h.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      stateSeq: 1,
      signedIn: true,
      accountEpoch: 1,
      accountEmail: 'quota@example.com',
      tierConfirmed: true,
      subscriptionTier: 'pro',
      tierLabel: 'Google AI Pro',
      termsAccepted: true,
      eligibleModels: ['gemini-neon'],
      quotaIncluded: true,
      quotaRows: [
        { label: 'Weekly limit', remainingPercent: 60, usedPercent: 40 },
        { label: 'Current usage', remainingPercent: 85, usedPercent: 15 },
      ],
    },
  });
  await h.flushMicrotasks();
  assert.deepEqual(h.rootEl.querySelectorAll('.quota-label').map((n) => n.textContent), ['Current usage', 'Weekly limit']);

  // Focus while fresh (<60s) -> must NOT auto-refresh
  h.advanceNow(30_000);
  for (const fn of h.winListeners.get('focus') || []) fn();
  await h.flushMicrotasks();
  assert.equal(refreshCalls.length, 0);

  // Focus while stale (>=60s) -> triggers silent refresh_quota and keeps deterministic order
  h.advanceNow(35_000);
  for (const fn of h.winListeners.get('focus') || []) fn();
  await h.flushMicrotasks();
  assert.equal(refreshCalls.length, 1);
  assert.deepEqual(h.rootEl.querySelectorAll('.quota-label').map((n) => n.textContent), ['Current usage', 'Weekly limit']);

  // Hidden panel at 5m boundary -> skips refresh while hidden (and stops spinning timers), then refreshes when visible again
  h.setDocHidden(true);
  await h.advanceTime(5 * 60 * 1000 + 100);
  assert.equal(refreshCalls.length, 1);
  assert.equal(h.timers.size, 0, 'hidden panel must not spin idle timers');
  h.setDocHidden(false);
  for (const fn of h.docListeners.get('visibilitychange') || []) fn();
  await h.flushMicrotasks();
  assert.equal(refreshCalls.length, 2);

  // Periodic 5-minute auto-refresh while visible
  await h.advanceTime(5 * 60 * 1000 + 100);
  assert.equal(refreshCalls.length, 3);

  // Teardown cleans up timers and visibility/focus listeners
  h.dispatchMessage({ jsonrpc: '2.0', id: 999, method: 'ui/resource-teardown' });
  await h.advanceTime(10 * 60 * 1000);
  for (const fn of h.winListeners.get('focus') || []) fn();
  await h.flushMicrotasks();
  assert.equal(refreshCalls.length, 3);
  assert.equal(h.docListeners.get('visibilitychange')?.size || 0, 0);
  assert.equal(h.winListeners.get('focus')?.size || 0, 0);
});

test('MCP App panel formats quota resets in local timezone with live countdown, past-time state, and top Usage & Models card (#64)', async (t) => {
  const { formatQuotaDisplay } = await import('../extensions/pi/provider.js');
  const baseNow = Date.parse('2026-12-22T15:45:00.000Z');
  const reset5h = '2026-12-22T18:00:00.000Z'; // +2h 15m (2026-12-23 02:00 Asia/Hong_Kong)
  const resetWeekly = '2026-12-26T18:45:00.000Z'; // +4d 3h
  const resetSoon = '2026-12-22T15:45:30.000Z'; // +30s
  const resetPast = '2026-12-22T15:44:00.000Z'; // -1m

  // 1. formatQuotaDisplay distinguishes future, <60s resetting soon, past reset time, and legacy text
  const textOut = formatQuotaDisplay(
    {
      usageRows: [
        { label: 'Current usage', providerPercent: 25, providerTimestamp: reset5h },
        { label: 'Weekly limit', providerPercent: 10, providerTimestamp: resetWeekly },
        { label: 'Soon bucket', providerPercent: 95, providerTimestamp: resetSoon },
        { label: 'Past bucket', providerPercent: 100, providerTimestamp: resetPast },
        { label: 'Legacy bucket', providerPercent: 5, providerTimestamp: 'tomorrow morning' },
      ],
    },
    { tier: 'pro' },
    { nowMs: baseNow },
  );
  assert.match(textOut, /Current usage: 75% remaining \(25% used\) \(resets in 2h 15m,/);
  assert.match(textOut, /Weekly limit: 90% remaining \(10% used\) \(resets in 4d 3h,/);
  assert.match(textOut, /Soon bucket: 5% remaining \(95% used\) \(resetting soon,/);
  assert.match(textOut, /Past bucket: 0% remaining \(100% used\) \(reset time passed,/);
  assert.match(textOut, /Legacy bucket: 95% remaining \(5% used\) \(resets: tomorrow morning\)/);

  // 2. MCP App UI renders Usage & Models card first, formats <time> in host timeZone, and ticks locally every 60s
  const h = createAccountAppDomHarness(t, {
    initHostContext: { locale: 'en', timeZone: 'Asia/Hong_Kong' },
    navigatorLanguage: 'en-US',
    useFakeClock: true,
    initialNow: baseNow,
  });
  let refreshRpcCount = 0;
  h.setToolHandler((params) => {
    if (params?.arguments?.action === 'refresh_quota') refreshRpcCount++;
    return { structuredContent: { signedIn: true } };
  });
  await h.flushMicrotasks();
  h.sendNotification('ui/notifications/tool-result', {
    structuredContent: {
      stateSeq: 1,
      signedIn: true,
      accountEpoch: 1,
      accountEmail: 'quota-ui@example.com',
      tierConfirmed: true,
      subscriptionTier: 'pro',
      tierLabel: 'Google AI Pro',
      termsAccepted: true,
      eligibleModels: ['gemini-neon', 'gemini-helium', 'gemini-auto'],
      history: { checked: true, enabled: true },
      memory: { checked: true, enabled: false },
      quotaIncluded: true,
      quotaRows: [
        { label: 'Current usage', remainingPercent: 80, resetText: reset5h },
        { label: 'Weekly limit', remainingPercent: 60, resetText: resetWeekly },
        { label: 'Soon bucket', remainingPercent: 50, resetText: resetSoon },
        { label: 'Past bucket', remainingPercent: 45, resetText: resetPast },
        { label: 'Text bucket', remainingPercent: 40, resetText: 'next cycle' },
      ],
    },
  });
  await h.flushMicrotasks();

  const cards = h.rootEl.querySelectorAll('.card');
  assert.equal(cards[0]?.getAttribute('data-role'), 'usage-models-card', 'Usage & Models card must render first after Connection Mode bar');
  assert.equal(cards[1]?.getAttribute('data-role'), 'account-card', 'Account card must follow Usage & Models card');

  const timeNodes = h.rootEl.querySelectorAll('[data-role="quota-reset-time"]');
  assert.equal(timeNodes.length, 4);
  assert.equal(timeNodes[0].getAttribute('datetime'), reset5h);
  assert.equal(timeNodes[0].getAttribute('title'), reset5h);
  assert.match(timeNodes[0].textContent, /resets in 2h 15m \(/);
  assert.match(timeNodes[0].textContent, /2:00\s*AM/i, 'must convert 18:00Z to 02:00 AM in Asia/Hong_Kong');
  assert.doesNotMatch(timeNodes[0].textContent, /18:00:00\.000Z/);
  assert.match(timeNodes[1].textContent, /resets in 4d 3h \(/);
  assert.match(timeNodes[2].textContent, /resetting soon \(/);
  assert.match(timeNodes[3].textContent, /reset time passed \(/);

  const vals = h.rootEl.querySelectorAll('.quota-val').map((n) => n.textContent);
  assert.match(vals[4], /resets next cycle/);
  assert.doesNotMatch(vals[4], /Invalid Date/);

  // 3. Advancing 60s updates countdown DOM in-place (in 2h 15m -> in 2h 14m; soon -> passed) with zero upstream RPCs
  await h.advanceTime(60_000);
  assert.equal(refreshRpcCount, 0, 'local 60s countdown tick must not call upstream refresh_quota');
  assert.match(timeNodes[0].textContent, /resets in 2h 14m \(/);
  assert.match(timeNodes[2].textContent, /reset time passed \(/);

  // 4. Invalid host timeZone falls back gracefully without throwing
  h.sendNotification('ui/notifications/host-context-changed', { timeZone: 'Invalid/Timezone_XYZ' });
  await h.flushMicrotasks();
  assert.match(h.rootEl.querySelectorAll('[data-role="quota-reset-time"]')[0].textContent, /resets in 2h 14m \(/);

  // 5. Switching UI locale to zh-HK localizes countdown & passed labels
  const zhBtn = h.rootEl.querySelector('[data-role="lang-toggle"][data-lang="zh-HK"]');
  assert.ok(zhBtn);
  await zhBtn.trigger('click');
  await h.flushMicrotasks();
  const zhTimes = h.rootEl.querySelectorAll('[data-role="quota-reset-time"]');
  assert.match(zhTimes[0].textContent, /2 小時 14 分鐘後重置/);
  assert.match(zhTimes[1].textContent, /4 天 2 小時後重置/);
  assert.match(zhTimes[2].textContent, /重置時間已過/);

  // 6. Teardown clears local countdown tick cleanly
  h.dispatchMessage({ jsonrpc: '2.0', id: 1001, method: 'ui/resource-teardown' });
  assert.equal(h.timers.size, 0);
});
