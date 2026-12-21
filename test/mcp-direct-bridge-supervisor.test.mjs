import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDirectBridgeConfig,
  probeDirectBridge,
  readDirectBridgeConfig,
} from '../extensions/mcp/direct-bridge-config.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import { createDirectBridgeSupervisor } from '../extensions/mcp/direct-bridge-supervisor.js';
import { buildAntigravityModelsConfig } from '../extensions/mcp/antigravity-routing.js';
import {
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
} from '../extensions/mcp/settings.js';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { renderAccountAppHtml } from '../extensions/mcp/account-app.js';
import {
  allocateEphemeralPort,
  createMockGatewayServer,
  createOfflineBridgeFactory,
  createRoutingFixture,
  makeMockAuthManager,
  makeMockOpenTurn,
  startTestHttpServer,
  successTurn,
  waitForCondition,
} from './helpers/mcp-direct-bridge-helpers.mjs';

const APP_CTX = { clientSupportsMcpApps: true };

test('MCP App tool handlers (tools-antigravity.js) and UI HTML (account-app.js) in Direct Mode', async (t) => {
  const initialAgyConfig = { plugins: { enabled: ['agy-gemini-app'] }, userSettings: { theme: 'dark' } };
  const { bridgeConfigPath, agyConfigPath, routingManager, settingsStore } = createRoutingFixture(t, {
    prefix: 'mcp-bridge-ui-',
    initialAgyConfig,
    connectionMode: CONNECTION_MODE_DIRECT,
  });

  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const cfg = ensureDirectBridgeConfig(bridgeConfigPath);
  const handlers = createMcpToolHandlers({
    authManager,
    featureSettings: settingsStore,
    antigravityRoutingManager: routingManager,
    directBridgeConfigPath: bridgeConfigPath,
    env: {},
  });
  t.after(() => handlers.dispose());

  // 1. Bridge stopped -> enable_antigravity_routing fails closed with DIRECT_BRIDGE_NOT_RUNNING
  const stoppedEnable = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'enable_antigravity_routing', confirmed: true },
    APP_CTX,
  );
  assert.equal(stoppedEnable.isError, true);
  assert.match(stoppedEnable.content[0].text, /DIRECT_BRIDGE_NOT_RUNNING/);

  // 2. Start real Direct Bridge on ephemeral port 0 and update direct-bridge.json port
  const bridge = createDirectOpenAiBridge({
    authManager,
    config: { ...cfg, port: 0 },
    openTurn: makeMockOpenTurn(() => successTurn()),
  });
  const startInfo = await bridge.start();
  t.after(() => bridge.stop());
  ensureDirectBridgeConfig(bridgeConfigPath, { port: startInfo.port });

  // 3. refresh_antigravity_routing returns directBridge.running === true, canEnable === true, zero apiKey/bridgeId
  const refreshed = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'refresh_antigravity_routing' },
    APP_CTX,
  );
  assert.equal(refreshed.isError, undefined);
  const agy = refreshed.structuredContent.antigravityRouting;
  assert.equal(agy.directBridge.running, true);
  assert.equal(agy.canEnable, true);
  assert.equal(JSON.stringify(refreshed).includes(cfg.apiKey), false);
  assert.equal(JSON.stringify(refreshed).includes(cfg.bridgeId), false);

  // 4. enable_antigravity_routing with confirmed: true writes config.json pointing at local Direct Bridge
  const enabled = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'enable_antigravity_routing', confirmed: true },
    APP_CTX,
  );
  assert.equal(enabled.isError, undefined);
  assert.equal(enabled.structuredContent.antigravityRouting.enabled, true);
  assert.equal(enabled.structuredContent.antigravityRouting.directBridgeTargetActive, true);
  assert.equal(JSON.stringify(enabled).includes(cfg.apiKey), false);
  assert.equal(JSON.stringify(enabled).includes(cfg.bridgeId), false);

  const writtenCfg = JSON.parse(fs.readFileSync(agyConfigPath, 'utf8'));
  assert.equal(writtenCfg.gateway.enabled, true);
  assert.equal(writtenCfg.gateway.url, `http://127.0.0.1:${startInfo.port}`);
  assert.equal(writtenCfg.gateway.apiKey, cfg.apiKey);
  assert.equal(writtenCfg.gateway.wireProtocol, 'openai');

  // 5. disable_antigravity_routing restores config.json cleanly
  const disabled = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'disable_antigravity_routing', force: false },
    APP_CTX,
  );
  assert.equal(disabled.isError, undefined);
  assert.equal(disabled.structuredContent.antigravityRouting.enabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(agyConfigPath, 'utf8')), initialAgyConfig);

  // 6. Rendered HTML includes Direct Bridge controls & zero child_process
  const html = renderAccountAppHtml();
  assert.equal(html.includes('agy-bridge-copy-btn'), true);
  assert.equal(html.includes('agy-bridge-check-btn'), true);
  assert.equal(html.includes('npx -y mcp-gemini-app proxy'), true);
  assert.equal(html.includes('child_process'), false);
});

test('createDirectBridgeSupervisor: leader -> follower -> seamless takeover and port conflict fail-closed', async (t) => {
  const { tmpDir, bridgeConfigPath: configPath, routingManager } = createRoutingFixture(t, {
    prefix: 'mcp-bridge-sup-',
  });
  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const offlineCreateBridge = createOfflineBridgeFactory();

  // 1. Leader -> Follower -> Seamless Takeover
  const freePort = await allocateEphemeralPort();
  const preCfg = ensureDirectBridgeConfig(configPath, { port: freePort });

  const sup1 = createDirectBridgeSupervisor({
    authManager,
    routingManager,
    configPath,
    followerPollMs: 60,
    createBridge: offlineCreateBridge,
  });
  t.after(() => sup1.dispose());

  const start1 = await sup1.ensureStarted({ persistAutoStart: true });
  assert.equal(start1.mode, 'leader');
  const state1 = sup1.getState();
  assert.equal(state1.mode, 'leader');
  assert.equal(state1.running, true);
  assert.equal(state1.port, freePort);
  assert.equal(readDirectBridgeConfig(configPath).autoStartInMcp, true);
  const state1Json = JSON.stringify(state1);
  assert.equal(state1Json.includes(preCfg.apiKey), false);
  assert.equal(state1Json.includes(preCfg.bridgeId), false);

  // Enable Antigravity routing so follower watcher stays active while monitoring leader
  routingManager.enable({
    url: `http://127.0.0.1:${freePort}`,
    apiKey: preCfg.apiKey,
    routableModels: ['gemini-auto'],
  });

  const sup2 = createDirectBridgeSupervisor({
    authManager,
    routingManager,
    configPath,
    followerPollMs: 60,
    createBridge: offlineCreateBridge,
  });
  t.after(() => sup2.dispose());

  const start2 = await sup2.ensureStarted({ persistAutoStart: false });
  assert.equal(start2.mode, 'follower');
  assert.equal(sup2.getState().mode, 'follower');
  assert.equal(sup2.getState().running, true);

  // Simulate Window 1 closing while keeping autoStartInMcp: true
  await sup1.dispose();
  assert.equal(sup1.getState().mode, 'stopped');
  assert.equal(readDirectBridgeConfig(configPath).autoStartInMcp, true);

  const promoted = await waitForCondition(() => sup2.getState().mode === 'leader');
  assert.equal(promoted, true, 'follower supervisor should take over as leader after previous leader disposes');
  assert.equal(sup2.getState().mode, 'leader');
  assert.equal(sup2.getState().running, true);

  const probeAfterTakeover = await probeDirectBridge(readDirectBridgeConfig(configPath));
  assert.equal(probeAfterTakeover.running, true);
  await sup2.dispose();

  // 2. Port Conflict Fail-Closed
  const dummyServer = await startTestHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'unrelated-process' }));
  });
  const conflictConfigPath = path.join(tmpDir, 'conflict-bridge.json');
  ensureDirectBridgeConfig(conflictConfigPath, { port: dummyServer.port });

  const supConflict = createDirectBridgeSupervisor({
    authManager,
    routingManager,
    configPath: conflictConfigPath,
    followerPollMs: 60,
    createBridge: offlineCreateBridge,
  });
  t.after(() => supConflict.dispose());

  await assert.rejects(() => supConflict.ensureStarted(), { code: 'DIRECT_BRIDGE_PORT_CONFLICT' });
  assert.equal(supConflict.getState().mode, 'conflict');
  assert.equal(supConflict.getState().running, false);
});

test('One-click Direct Mode enable, auto-start on next boot, disable & stop, and offline CLI disable', async (t) => {
  const initialAgyConfig = { plugins: { enabled: ['agy-gemini-app'] }, userSettings: { theme: 'dark' } };
  const { bridgeConfigPath, agyConfigPath, routingManager, settingsStore, runCli } = createRoutingFixture(t, {
    prefix: 'mcp-bridge-oneclick-',
    initialAgyConfig,
    connectionMode: CONNECTION_MODE_DIRECT,
  });

  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const freePort = await allocateEphemeralPort();
  const preCfg = ensureDirectBridgeConfig(bridgeConfigPath, { port: freePort });
  const offlineCreateBridge = createOfflineBridgeFactory();

  const supA = createDirectBridgeSupervisor({
    authManager,
    routingManager,
    configPath: bridgeConfigPath,
    createBridge: offlineCreateBridge,
  });
  const handlers = createMcpToolHandlers({
    authManager,
    featureSettings: settingsStore,
    antigravityRoutingManager: routingManager,
    directBridgeConfigPath: bridgeConfigPath,
    directBridgeSupervisor: supA,
    env: {},
  });
  t.after(() => handlers.dispose());

  // 1. poll before bridge is running -> canEnable === true and inProcessSupported === true
  const pollRes = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, APP_CTX);
  assert.equal(pollRes.isError, undefined);
  assert.equal(pollRes.structuredContent.antigravityRouting.canEnable, true);
  assert.equal(pollRes.structuredContent.antigravityRouting.directBridge.inProcessSupported, true);
  assert.equal(pollRes.structuredContent.antigravityRouting.directBridge.running, false);

  // 2. enable_antigravity_routing starts bridge automatically, persists autoStartInMcp, writes config.json, leaks zero secrets
  const enableRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'enable_antigravity_routing', confirmed: true },
    APP_CTX,
  );
  assert.equal(enableRes.isError, undefined);
  assert.equal(enableRes.structuredContent.antigravityRouting.enabled, true);
  assert.equal(enableRes.structuredContent.antigravityRouting.directBridgeTargetActive, true);
  assert.equal(supA.getState().mode, 'leader');
  assert.equal(readDirectBridgeConfig(bridgeConfigPath).autoStartInMcp, true);

  const writtenAgyCfg = JSON.parse(fs.readFileSync(agyConfigPath, 'utf8'));
  assert.equal(writtenAgyCfg.gateway.enabled, true);
  assert.equal(writtenAgyCfg.gateway.url, `http://127.0.0.1:${freePort}`);
  assert.equal(writtenAgyCfg.gateway.apiKey, preCfg.apiKey);

  const enableJson = JSON.stringify(enableRes);
  assert.equal(enableJson.includes(preCfg.apiKey), false);
  assert.equal(enableJson.includes(preCfg.bridgeId), false);

  // 3. Dispose supA (Antigravity closing) and create fresh supBoot -> autoStartIfEnabled starts leader
  await supA.dispose();
  assert.equal(supA.getState().mode, 'stopped');

  const supBoot = createDirectBridgeSupervisor({
    authManager,
    routingManager,
    configPath: bridgeConfigPath,
    createBridge: offlineCreateBridge,
  });
  const handlersBoot = createMcpToolHandlers({
    authManager,
    featureSettings: settingsStore,
    antigravityRoutingManager: routingManager,
    directBridgeConfigPath: bridgeConfigPath,
    directBridgeSupervisor: supBoot,
    env: {},
  });
  t.after(() => handlersBoot.dispose());

  const bootRes = await supBoot.autoStartIfEnabled();
  assert.equal(bootRes.started, true);
  assert.equal(bootRes.mode, 'leader');
  assert.equal(supBoot.getState().mode, 'leader');
  assert.equal(supBoot.getState().running, true);

  // 4. disable_antigravity_routing via handlers restores config.json, sets autoStartInMcp: false, stops bridge
  const disableRes = await handlersBoot.callTool(
    'gemini_account_ui_action',
    { action: 'disable_antigravity_routing', force: false },
    APP_CTX,
  );
  assert.equal(disableRes.isError, undefined);
  assert.equal(disableRes.structuredContent.antigravityRouting.enabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(agyConfigPath, 'utf8')), initialAgyConfig);
  assert.equal(readDirectBridgeConfig(bridgeConfigPath).autoStartInMcp, false);
  assert.equal(supBoot.getState().mode, 'stopped');
  assert.equal(supBoot.getState().running, false);

  const afterDisableBoot = await supBoot.autoStartIfEnabled();
  assert.equal(afterDisableBoot.started, false);

  // 5. Re-enable via handlers, then run offline CLI `antigravity-routing disable`
  const reEnableRes = await handlersBoot.callTool(
    'gemini_account_ui_action',
    { action: 'enable_antigravity_routing', confirmed: true },
    APP_CTX,
  );
  assert.equal(reEnableRes.isError, undefined);
  assert.equal(readDirectBridgeConfig(bridgeConfigPath).autoStartInMcp, true);
  assert.equal(supBoot.getState().mode, 'leader');

  const { code, out, err } = await runCli(['antigravity-routing', 'disable']);
  assert.equal(code, 0);
  assert.equal(err, '');
  assert.match(out, /disabled and config restored/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(agyConfigPath, 'utf8')), initialAgyConfig);
  assert.equal(readDirectBridgeConfig(bridgeConfigPath).autoStartInMcp, false);

  await supBoot.dispose();
});

test('Regression P1-2..P1-4 & P2-8: credential isolation, leader reconcile, Direct->Gateway stop, Direct CAS, and default alias', async (t) => {
  const initialAgyConfig = { plugins: { enabled: ['agy-gemini-app'] }, userSettings: { theme: 'dark' } };
  const { tmpDir, bridgeConfigPath, agyConfigPath, routingManager, settingsStore, runCli } = createRoutingFixture(t, {
    prefix: 'mcp-bridge-p1-regressions-',
    initialAgyConfig,
    connectionMode: CONNECTION_MODE_DIRECT,
  });

  const freePort = await allocateEphemeralPort();
  ensureDirectBridgeConfig(bridgeConfigPath, { port: freePort });

  const authA = makeMockAuthManager({
    signedIn: true,
    tier: 'pro',
    accountEpoch: 1,
    authPath: path.join(tmpDir, 'auth-a.json'),
  });
  const authB = makeMockAuthManager({
    signedIn: true,
    tier: 'pro',
    accountEpoch: 2,
    authPath: path.join(tmpDir, 'auth-b.json'),
  });
  const offlineCreateBridge = createOfflineBridgeFactory();

  const supLeader = createDirectBridgeSupervisor({
    authManager: authA,
    routingManager,
    configPath: bridgeConfigPath,
    followerPollMs: 60,
    createBridge: offlineCreateBridge,
  });
  t.after(() => supLeader.dispose());

  const supMismatch = createDirectBridgeSupervisor({
    authManager: authB,
    routingManager,
    configPath: bridgeConfigPath,
    followerPollMs: 60,
    createBridge: offlineCreateBridge,
  });
  t.after(() => supMismatch.dispose());

  const handlers = createMcpToolHandlers({
    authManager: authA,
    featureSettings: settingsStore,
    antigravityRoutingManager: routingManager,
    directBridgeConfigPath: bridgeConfigPath,
    directBridgeSupervisor: supLeader,
    env: {},
  });
  t.after(() => handlers.dispose());

  // P1-2: Credential-store isolation (same direct-bridge.json, different authManager.authPath)
  const directEnableRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'enable_antigravity_routing', confirmed: true },
    APP_CTX,
  );
  assert.equal(directEnableRes.isError, undefined);
  assert.equal(supLeader.getState().mode, 'leader');
  assert.equal(readDirectBridgeConfig(bridgeConfigPath).autoStartInMcp, true);

  await assert.rejects(() => supMismatch.ensureStarted(), { code: 'DIRECT_BRIDGE_CREDENTIAL_MISMATCH' });

  // P1-3 (Part 1): Offline CLI `antigravity-routing disable` causes running supLeader to reconcile & close port
  const { code, out, err } = await runCli(['antigravity-routing', 'disable']);
  assert.equal(code, 0);
  assert.equal(err, '');
  assert.match(out, /disabled and config restored/i);

  const leaderStopped = await waitForCondition(() => supLeader.getState().mode === 'stopped');
  assert.equal(leaderStopped, true, 'leader supervisor should reconcile disabled state and stop without dispose()');
  assert.equal(supLeader.getState().mode, 'stopped');
  assert.equal(supLeader.getState().running, false);

  const probeAfterReconcile = await probeDirectBridge(readDirectBridgeConfig(bridgeConfigPath));
  assert.equal(probeAfterReconcile.running, false);
  assert.equal(probeAfterReconcile.portConflict, false);

  // P1-3 (Part 2): Switching from Direct routing to Gateway routing stops Direct Bridge & clears autoStartInMcp
  const reEnableDirectRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'enable_antigravity_routing', confirmed: true },
    APP_CTX,
  );
  assert.equal(reEnableDirectRes.isError, undefined);
  assert.equal(supLeader.getState().mode, 'leader');
  assert.equal(readDirectBridgeConfig(bridgeConfigPath).autoStartInMcp, true);

  const mockGateway = await createMockGatewayServer(t);
  settingsStore.setGatewayConfig({
    url: mockGateway.url,
    apiKey: 'gw-test-secret-001',
    mode: CONNECTION_MODE_GATEWAY,
  });

  const gwEnableRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'enable_antigravity_routing', confirmed: true },
    APP_CTX,
  );
  assert.equal(gwEnableRes.isError, undefined, gwEnableRes.content?.[0]?.text);
  assert.equal(gwEnableRes.structuredContent.antigravityRouting.enabled, true);
  assert.equal(readDirectBridgeConfig(bridgeConfigPath).autoStartInMcp, false);
  assert.equal(supLeader.getState().mode, 'stopped');
  assert.equal(supLeader.getState().running, false);

  // P1-4: Direct CAS rejects mismatched expected_connection_mode or expected_account_epoch and leaves config.json untouched
  settingsStore.setConnectionMode(CONNECTION_MODE_DIRECT);
  const configBeforeCas = fs.readFileSync(agyConfigPath, 'utf8');

  const badModeCas = await handlers.callTool(
    'gemini_account_ui_action',
    {
      action: 'enable_antigravity_routing',
      confirmed: true,
      expected_connection_mode: CONNECTION_MODE_GATEWAY,
    },
    APP_CTX,
  );
  assert.equal(badModeCas.isError, true);
  assert.match(badModeCas.content[0].text, /ANTIGRAVITY_STATE_CHANGED/);
  assert.equal(fs.readFileSync(agyConfigPath, 'utf8'), configBeforeCas);

  const badEpochCas = await handlers.callTool(
    'gemini_account_ui_action',
    {
      action: 'enable_antigravity_routing',
      confirmed: true,
      expected_connection_mode: CONNECTION_MODE_DIRECT,
      expected_account_epoch: 999,
    },
    APP_CTX,
  );
  assert.equal(badEpochCas.isError, true);
  assert.match(badEpochCas.content[0].text, /ANTIGRAVITY_STATE_CHANGED/);
  assert.equal(fs.readFileSync(agyConfigPath, 'utf8'), configBeforeCas);

  // P2-8: Legacy alias 'gemini-flash-lite' in preferredDefaultModel canonicalizes to 'gemini-auto'
  const modelsCfg = buildAntigravityModelsConfig({
    routableModels: ['gemini-neon', 'gemini-auto'],
    preferredDefaultModel: 'gemini-flash-lite',
  });
  assert.equal(modelsCfg.defaultModelId, 'gemini-auto');
});
