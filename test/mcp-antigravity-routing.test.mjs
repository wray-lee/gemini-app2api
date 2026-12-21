import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
  createMcpFeatureSettingsStore,
  normalizeGatewayUrl,
} from '../extensions/mcp/settings.js';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { runMcpCli } from '../extensions/mcp/cli.js';
import {
  ANTIGRAVITY_MAX_CUSTOM_MODELS,
  buildAntigravityModelsConfig,
  createAntigravityRoutingManager,
  detectHigherPrecedenceOverrides,
  validateAntigravityGatewayUrl,
} from '../extensions/mcp/antigravity-routing.js';
import { ACCOUNT_APP_I18N, ACCOUNT_APP_LOCALES, renderAccountAppHtml } from '../extensions/mcp/account-app.js';

function createMockGateway(t, {
  models = ['gemini-neon', 'gemini-helium', 'gemini-helium-low', 'gemini-auto'],
  getRoutableModels = () => ['gemini-neon', 'gemini-helium', 'gemini-helium-low', 'gemini-auto'],
  getMcpStatus = () => 200,
} = {}) {
  const requestedUrls = [];
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      requestedUrls.push(req.url);
      if (req.url.endsWith('/v1/models')) {
        const list = typeof models === 'function' ? models() : models;
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ object: 'list', data: list.map((id) => (typeof id === 'string' ? { id } : id)) }));
      }
      if (req.url.endsWith('/mcp')) {
        const status = getMcpStatus();
        if (status === 500) return res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'upstream /mcp error' } }));
        if (status === 404) return res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found');
        const routable = getRoutableModels();
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: 'mcp-quota-1',
          result: {
            content: [{ type: 'text', text: 'Pool ready' }],
            structuredContent: {
              version: '1.18.0',
              ready: routable.length > 0,
              eligibleAccounts: routable.length > 0 ? 1 : 0,
              totalAccounts: 1,
              verifiedAccounts: routable.length > 0 ? 1 : 0,
              snapshotCount: 0,
              tiers: [],
              routableModels: routable,
            },
          },
        }));
      }
      res.writeHead(404);
      res.end();
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const gw = {
        url: `http://127.0.0.1:${addr.port}`,
        requestedUrls,
        close: () => new Promise((r) => server.close(() => r())),
      };
      if (t?.after) t.after(() => gw.close());
      resolve(gw);
    });
  });
}

const makeMgr = (configPath, statePath, extra = {}) =>
  createAntigravityRoutingManager({ configPath, statePath, adminSettingsPath: path.join(path.dirname(configPath), 'no-admin.json'), env: {}, ...extra });

const makeHandlers = (t, routingMgr, featureSettings) => {
  const h = createMcpToolHandlers({ authManager: { status: () => ({ signedIn: false }) }, featureSettings, antigravityRoutingManager: routingMgr, env: {} });
  t.after(() => h.dispose());
  return h;
};

test('Antigravity routing manager enforces strict URL policy, model eligibility dedupe, atomic restore, drift pause, and fail-closed guards', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-agy-routing-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Stricter Antigravity URL policy: HTTPS or loopback HTTP only (rejects private LAN & Tailscale HTTP)
  assert.equal(normalizeGatewayUrl('https://gw.example.com/v1beta/'), 'https://gw.example.com');
  assert.equal(normalizeGatewayUrl('http://127.0.0.1:49688/v1'), 'http://127.0.0.1:49688');
  assert.equal(normalizeGatewayUrl('https://proxy.example.com/team/v1/v1'), 'https://proxy.example.com/team/v1');
  assert.equal(validateAntigravityGatewayUrl('https://proxy.example.com/team/v1'), 'https://proxy.example.com/team/v1');
  assert.equal(validateAntigravityGatewayUrl('http://127.0.0.1:49688'), 'http://127.0.0.1:49688');
  assert.equal(validateAntigravityGatewayUrl('http://[::1]:18989'), 'http://[::1]:18989');
  assert.throws(() => validateAntigravityGatewayUrl('http://192.168.1.25:18989'), { code: 'ANTIGRAVITY_HTTPS_REQUIRED' });
  assert.throws(() => validateAntigravityGatewayUrl('http://100.64.0.10:18989'), { code: 'ANTIGRAVITY_HTTPS_REQUIRED' });
  assert.throws(() => validateAntigravityGatewayUrl('http://user:pass@127.0.0.1:49688'), { code: 'INVALID_GATEWAY_URL' });

  // 2. Model catalog projection: canonicalizes legacy gemini-helium-low and gemini-flash-lite -> gemini-auto and deduplicates, empty fails closed
  const paidModels = buildAntigravityModelsConfig({ routableModels: ['gemini-neon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite', 'gemini-auto'] });
  assert.equal(paidModels.defaultModelId, 'gemini-neon');
  assert.deepEqual(paidModels.list.map((m) => m.modelId), ['gemini-neon', 'gemini-helium', 'gemini-auto']);
  const neonEntry = paidModels.list.find((m) => m.modelId === 'gemini-neon');
  assert.equal(neonEntry.maxTokens, 256_000); assert.equal(neonEntry.maxOutputTokens, 16_384);
  assert.equal(Object.hasOwn(neonEntry, 'supportsThoughtCirculation'), false);

  const freeModels = buildAntigravityModelsConfig({ routableModels: ['gemini-helium-low', 'gemini-flash-lite', 'gemini-auto'] });
  assert.equal(freeModels.defaultModelId, 'gemini-auto');
  assert.deepEqual(freeModels.list.map((m) => m.modelId), ['gemini-auto']);
  assert.deepEqual(freeModels.tiers.pro, ['gemini-auto']);
  assert.throws(() => buildAntigravityModelsConfig({ routableModels: [] }), { code: 'NO_ROUTABLE_GATEWAY_MODELS' });

  // Cap at 32 custom models
  const many = Array.from({ length: 45 }, (_, i) => `custom-model-${i + 1}`);
  const capped = buildAntigravityModelsConfig({ routableModels: null, discoveredModels: many });
  assert.equal(capped.list.length, ANTIGRAVITY_MAX_CUSTOM_MODELS);

  // 3. Higher-precedence overrides (admin_settings.json + AGY_LLM_GATEWAY_* env var names only, never values)
  const adminPath = path.join(tmpDir, 'admin_settings.json');
  fs.writeFileSync(adminPath, '{"gateway":{"enabled":true}}', 'utf8');
  const overrides = detectHigherPrecedenceOverrides({ env: { AGY_LLM_GATEWAY_URL: 'https://corp.example', AGY_LLM_GATEWAY_API_KEY: 'sk-super-secret-env' }, adminSettingsPath: adminPath });
  assert.equal(overrides.hasAdminSettings, true); assert.deepEqual(overrides.envVars, ['AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY']);
  assert.equal(overrides.hasHigherPrecedenceOverride, true); assert.equal(JSON.stringify(overrides).includes('sk-super-secret-env'), false);

  // 4. Atomic enable + preserve unrelated keys + exact restore + drift pause + force restore
  const configPath = path.join(tmpDir, 'config.json'), statePath = path.join(tmpDir, 'routing-state.json');
  const initialConfig = {
    plugins: { enabled: ['agy-gemini-app'] },
    userSettings: { theme: 'dark' },
    gateway: { enabled: false, url: 'https://prev-disabled.example' },
  };
  fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), 'utf8');

  const mgr = makeMgr(configPath, statePath);
  const secretKey = 'sk-agy-dedicated-secret-0001';
  const enabledRes = mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: secretKey, routableModels: ['gemini-neon', 'gemini-helium', 'gemini-helium-low'] });
  assert.equal(enabledRes.restartRequired, true); assert.equal(enabledRes.status.enabled, true);
  assert.equal(enabledRes.status.managedByPlugin, true); assert.equal(enabledRes.status.externallyModified, false);
  assert.equal(enabledRes.status.defaultModelId, 'gemini-neon');
  assert.deepEqual(enabledRes.status.modelIds, ['gemini-neon', 'gemini-helium', 'gemini-auto']);
  assert.equal(JSON.stringify(enabledRes).includes(secretKey), false, 'status must never leak gateway.apiKey');

  const writtenCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(writtenCfg.plugins, initialConfig.plugins); assert.deepEqual(writtenCfg.userSettings, initialConfig.userSettings);
  assert.equal(writtenCfg.gateway.enabled, true); assert.equal(writtenCfg.gateway.wireProtocol, 'openai');
  assert.equal(writtenCfg.gateway.apiKey, secretKey);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
  }

  // External modification to unrelated key does NOT trigger drift; editing gateway DOES trigger drift
  writtenCfg.userSettings.theme = 'light';
  fs.writeFileSync(configPath, JSON.stringify(writtenCfg, null, 2), 'utf8');
  assert.equal(mgr.getStatus().externallyModified, false);

  writtenCfg.gateway.url = 'https://manual-edit.example';
  fs.writeFileSync(configPath, JSON.stringify(writtenCfg, null, 2), 'utf8');
  assert.equal(mgr.getStatus().externallyModified, true);
  assert.throws(() => mgr.disable({ force: false }), { code: 'ANTIGRAVITY_CONFIG_DRIFT' });

  // Force restore restores original disabled gateway & deletes models while keeping userSettings.theme='light'
  const restored = mgr.disable({ force: true });
  assert.equal(restored.restored, true); assert.equal(restored.forced, true);
  assert.equal(restored.status.enabled, false); assert.equal(restored.status.managedByPlugin, false);
  const afterRestore = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(afterRestore.gateway, initialConfig.gateway); assert.equal(Object.hasOwn(afterRestore, 'models'), false);
  assert.equal(afterRestore.userSettings.theme, 'light'); assert.deepEqual(afterRestore.plugins, initialConfig.plugins);

  // 5. Unmanaged active gateway conflict fails closed on both enable and non-force disable
  fs.writeFileSync(configPath, JSON.stringify({ gateway: { enabled: true, url: 'https://corp.example', apiKey: 'sk-corp', wireProtocol: 'openai' } }), 'utf8');
  assert.equal(mgr.getStatus().unmanagedConflict, true);
  assert.throws(() => mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: secretKey, routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_GATEWAY_CONFLICT' });
  assert.throws(() => mgr.disable({ force: false }), { code: 'ANTIGRAVITY_GATEWAY_UNMANAGED' });

  // 6. Corrupt JSON & symlinks fail closed
  fs.writeFileSync(configPath, '{broken json', 'utf8');
  assert.equal(mgr.getStatus().configCorrupt, true);
  assert.throws(() => mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: secretKey, routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_CONFIG_CORRUPT' });

  const symlinkTarget = path.join(tmpDir, 'target.json');
  fs.writeFileSync(symlinkTarget, '{}', 'utf8');
  const symlinkConfig = path.join(tmpDir, 'symlink-config.json');
  fs.symlinkSync(symlinkTarget, symlinkConfig);
  const symMgr = makeMgr(symlinkConfig, path.join(tmpDir, 'sym-state.json'));
  assert.equal(symMgr.getStatus().configCorrupt, true);
  assert.throws(() => symMgr.enable({ url: 'http://127.0.0.1:49688', apiKey: secretKey, routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_CONFIG_UNSAFE_PATH' });
});

test('MCP Antigravity routing UI actions, Direct-mode restore, CLI recovery, and trilingual i18n work end-to-end', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-agy-e2e-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const gwSecret = 'sk-agy-e2e-secret-7777';
  let currentRoutable = ['gemini-neon', 'gemini-helium', 'gemini-helium-low', 'gemini-auto'];
  const gw = await createMockGateway(t, { getRoutableModels: () => currentRoutable });

  const configPath = path.join(tmpDir, 'config.json'), statePath = path.join(tmpDir, 'routing-state.json');
  fs.writeFileSync(configPath, JSON.stringify({ plugins: { demo: true } }, null, 2), 'utf8');

  const routingMgr = makeMgr(configPath, statePath);
  const settingsStore = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'settings.json'), profile: 'antigravity' });
  settingsStore.setGatewayConfig({ url: gw.url, apiKey: gwSecret, mode: CONNECTION_MODE_GATEWAY });

  const handlers = makeHandlers(t, routingMgr, settingsStore);
  const app = { clientSupportsMcpApps: true };

  // 1. Model-callable gemini_account never leaks antigravityRouting local paths/state
  const modelStatus = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(modelStatus.isError, undefined); assert.equal(Object.hasOwn(modelStatus.structuredContent, 'antigravityRouting'), false);

  // 2. App-only enforcement & confirmation gate
  const nonApp = await handlers.callTool('gemini_account_ui_action', { action: 'refresh_antigravity_routing' }, { clientSupportsMcpApps: false });
  assert.equal(nonApp.isError, true);
  const unconfirmed = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing' }, app);
  assert.equal(unconfirmed.isError, true); assert.match(unconfirmed.content[0].text, /ANTIGRAVITY_CONFIRMATION_REQUIRED/);

  // 3. Confirmed enable probes live Gateway routableModels and writes config.json
  const initialPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
  assert.equal(initialPoll.structuredContent.antigravityRouting.restartRequired, false);
  assert.equal(initialPoll.structuredContent.antigravityRouting.restartKind, null);

  const enabled = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true }, app);
  assert.equal(enabled.isError, undefined); assert.equal(enabled.structuredContent.antigravityRouting.supported, true);
  assert.equal(enabled.structuredContent.antigravityRouting.enabled, true); assert.equal(enabled.structuredContent.antigravityRouting.managedByPlugin, true);
  assert.equal(enabled.structuredContent.antigravityRouting.restartRequired, true);
  assert.equal(enabled.structuredContent.antigravityRouting.restartKind, 'enabled');
  assert.deepEqual(enabled.structuredContent.antigravityRouting.modelIds, ['gemini-neon', 'gemini-helium', 'gemini-auto']);
  assert.equal(JSON.stringify(enabled).includes(gwSecret), false);

  // Fresh MCP server boot (simulating Antigravity restart) sees restartRequired === false
  const restartedHandlers = makeHandlers(t, routingMgr, settingsStore);
  const restartedPoll = await restartedHandlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
  assert.equal(restartedPoll.structuredContent.antigravityRouting.enabled, true);
  assert.equal(restartedPoll.structuredContent.antigravityRouting.restartRequired, false);
  assert.equal(restartedPoll.structuredContent.antigravityRouting.restartKind, null);
  // Sync with unchanged config stays restartRequired === false
  const syncedNoop = await restartedHandlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true }, app);
  assert.equal(syncedNoop.isError, undefined);
  assert.equal(syncedNoop.structuredContent.antigravityRouting.restartRequired, false);

  const lockedSwitch = await handlers.callTool('gemini_account_ui_action', { action: 'set_connection_mode', connection_mode: 'direct' }, app);
  assert.equal(lockedSwitch.isError, true);
  assert.match(lockedSwitch.content[0].text, /ANTIGRAVITY_ROUTING_ACTIVE/);
  const lockedOmittedSwitch = await handlers.callTool('gemini_account_ui_action', { action: 'set_connection_mode' }, app);
  assert.equal(lockedOmittedSwitch.isError, true);
  assert.match(lockedOmittedSwitch.content[0].text, /ANTIGRAVITY_ROUTING_ACTIVE/);
  assert.equal(settingsStore.readState().connectionMode, 'gateway');

  // Separate non-Antigravity profile is NOT cross-locked by Antigravity routing
  const otherProfileStore = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'other-profile-settings.json'), profile: 'default' });
  const otherProfileHandlers = makeHandlers(t, routingMgr, otherProfileStore);
  const otherModeSwitch = await otherProfileHandlers.callTool('gemini_account_ui_action', { action: 'set_connection_mode', connection_mode: CONNECTION_MODE_GATEWAY }, app);
  assert.equal(otherModeSwitch.isError, undefined);
  assert.equal(otherProfileStore.readState().connectionMode, CONNECTION_MODE_GATEWAY);

  // 4. Switching MCP back to Direct Mode STILL allows Disable & Restore
  settingsStore.setConnectionMode(CONNECTION_MODE_DIRECT);
  const lockedSaveGw = await handlers.callTool('gemini_account_ui_action', { action: 'save_gateway_config', gateway_url: gw.url, test_connection: false }, app);
  assert.equal(lockedSaveGw.isError, true);
  assert.match(lockedSaveGw.content[0].text, /ANTIGRAVITY_ROUTING_ACTIVE/);
  assert.equal(settingsStore.readState().connectionMode, CONNECTION_MODE_DIRECT);
  const directPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
  assert.equal(directPoll.structuredContent.antigravityRouting.enabled, true); assert.equal(directPoll.structuredContent.antigravityRouting.canEnable, false);
  const disabled = await handlers.callTool('gemini_account_ui_action', { action: 'disable_antigravity_routing', force: false }, app);
  assert.equal(disabled.isError, undefined); assert.equal(disabled.structuredContent.antigravityRouting.enabled, false);
  assert.equal(disabled.structuredContent.antigravityRouting.managedByPlugin, false);
  // Reverting back to boot state clears restartRequired; restarted server (which booted enabled) requires restart
  assert.equal(disabled.structuredContent.antigravityRouting.restartRequired, false);
  const restartedAfterDisable = await restartedHandlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
  assert.equal(restartedAfterDisable.structuredContent.antigravityRouting.restartRequired, true);
  assert.equal(restartedAfterDisable.structuredContent.antigravityRouting.restartKind, 'disabled');
  const restoredCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(Object.hasOwn(restoredCfg, 'gateway'), false); assert.equal(Object.hasOwn(restoredCfg, 'models'), false);
  assert.deepEqual(restoredCfg.plugins, { demo: true });
  const unlockedSwitch = await handlers.callTool('gemini_account_ui_action', { action: 'set_connection_mode', connection_mode: CONNECTION_MODE_GATEWAY }, app);
  assert.equal(unlockedSwitch.isError, undefined);
  assert.equal(settingsStore.readState().connectionMode, CONNECTION_MODE_GATEWAY);

  // 5. Empty live pool fails closed without touching config.json
  settingsStore.setConnectionMode(CONNECTION_MODE_GATEWAY);
  currentRoutable = [];
  const emptyFail = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true }, app);
  assert.equal(emptyFail.isError, true); assert.match(emptyFail.content[0].text, /NO_ROUTABLE_GATEWAY_MODELS/);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(configPath, 'utf8')), 'gateway'), false);

  // 6. Non-antigravity profile hides card when not managed
  const defaultProfileStore = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'default-settings.json'), profile: 'default' });
  const defaultHandlers = makeHandlers(t, routingMgr, defaultProfileStore);
  const defaultPoll = await defaultHandlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
  assert.equal(defaultPoll.structuredContent.antigravityRouting.supported, false);

  // 7. CLI `antigravity-routing status` and `disable [--force]` work offline without LLM/Gateway
  currentRoutable = ['gemini-helium-low'];
  await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true }, app);
  const runCli = async (argv) => {
    let out = '', err = '';
    const code = await runMcpCli(argv, { env: {}, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } }, antigravityRoutingManager: routingMgr });
    return { code, out, err };
  };
  const cliStatus = await runCli(['antigravity-routing', 'status']);
  assert.equal(cliStatus.code, 0); assert.equal(cliStatus.out.includes(gwSecret), false); assert.equal(JSON.parse(cliStatus.out).enabled, true);

  // Introduce external drift -> non-force CLI disable pauses (exit 1), --force succeeds (exit 0)
  const driftedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  driftedCfg.gateway.url = 'https://edited-by-hand.example';
  fs.writeFileSync(configPath, JSON.stringify(driftedCfg, null, 2), 'utf8');
  const cliDrift = await runCli(['antigravity-routing', 'disable']);
  assert.equal(cliDrift.code, 1); assert.match(cliDrift.err, /ANTIGRAVITY_CONFIG_DRIFT/); assert.match(cliDrift.err, /--force/);

  const cliForce = await runCli(['antigravity-routing', 'disable', '--force']);
  assert.equal(cliForce.code, 0); assert.match(cliForce.out, /Restart Antigravity/); assert.equal(routingMgr.getStatus().enabled, false);

  // 8. All Antigravity i18n keys exist in all 3 locales and ship in rendered HTML
  const html = renderAccountAppHtml();
  for (const key of Object.keys(ACCOUNT_APP_I18N).filter((k) => k.startsWith('agyRouting'))) {
    for (const loc of ACCOUNT_APP_LOCALES) {
      assert.equal(typeof ACCOUNT_APP_I18N[key][loc], 'string', `Missing ${key}.${loc}`);
      assert.ok(ACCOUNT_APP_I18N[key][loc].length > 0, `Empty ${key}.${loc}`);
    }
    assert.ok(html.includes(ACCOUNT_APP_I18N[key].en), `Missing ${key} in rendered HTML`);
  }
  for (const [key, entry] of Object.entries(ACCOUNT_APP_I18N)) {
    if (typeof entry['zh-HK'] === 'string') {
      assert.doesNotMatch(entry['zh-HK'], /[嘅唔喺啲咗佢畀俾嚟咩冇]/, `Colloquial Cantonese in ${key}.zh-HK`);
    }
  }
  for (const snippet of ['.pill.err', 'agy-top-restart-callout', 'agy-restart-stepper', 'agy-cli-copy-btn']) {
    assert.ok(html.includes(snippet), `Missing ${snippet} in rendered HTML`);
  }
  assert.ok(!html.includes('Zero MITM') && !html.includes('zero MITM'), 'Wire protocol Zero MITM text must not appear in rendered HTML');
});

test('Antigravity routing P0/P1/P2 hardening regression suite', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-agy-hardening-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1) P0-1: Shared statePath across two configPath files -> second manager reports ownershipMismatch: true
  // and rejects both enable() and disable({ force: true }) with ANTIGRAVITY_OWNERSHIP_PATH_MISMATCH.
  {
    const configPath1 = path.join(tmpDir, 'p0-1-cfg1.json'), configPath2 = path.join(tmpDir, 'p0-1-cfg2.json'), statePath = path.join(tmpDir, 'p0-1-state.json');
    fs.writeFileSync(configPath1, JSON.stringify({ app: 1 }), 'utf8'); fs.writeFileSync(configPath2, JSON.stringify({ app: 2 }), 'utf8');

    const mgr1 = makeMgr(configPath1, statePath), mgr2 = makeMgr(configPath2, statePath);
    mgr1.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-1', routableModels: ['gemini-neon'] });
    const st2 = mgr2.getStatus();
    assert.equal(st2.ownershipMismatch, true); assert.equal(st2.ownershipState, 'ownership_mismatch');

    assert.throws(() => mgr2.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-2', routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_OWNERSHIP_PATH_MISMATCH' });
    assert.throws(() => mgr2.disable({ force: true }), { code: 'ANTIGRAVITY_OWNERSHIP_PATH_MISMATCH' });
    mgr1.disable({ force: false });
  }

  // 2) P0-2: Original config with ~300 KiB models enables and restores cleanly;
  // config exceeding 2 MiB fails closed with ANTIGRAVITY_CONFIG_TOO_LARGE BEFORE modifying config.json;
  // corrupt statePath ({broken) is NOT deleted or bypassed by disable({ force: true }) (throws ANTIGRAVITY_STATE_CORRUPT and file still exists).
  {
    // Part A: ~300 KiB models enables and restores cleanly
    const configPath300k = path.join(tmpDir, 'p0-2-cfg-300k.json'), statePath300k = path.join(tmpDir, 'p0-2-state-300k.json');
    const heavyModelList = Array.from({ length: 1600 }, (_, i) => ({ modelId: `custom-model-${i}`, displayName: `Custom Model ${i}`, description: 'x'.repeat(60) }));
    fs.writeFileSync(configPath300k, JSON.stringify({ models: { list: heavyModelList }, customData: 'keep' }, null, 2), 'utf8');
    const origSize = fs.statSync(configPath300k).size;
    assert.ok(origSize >= 250 * 1024 && origSize <= 350 * 1024, `Expected ~300 KiB, got ${origSize}`);

    const mgr300k = makeMgr(configPath300k, statePath300k);
    mgr300k.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-300k', routableModels: ['gemini-neon'] });
    assert.equal(mgr300k.getStatus().enabled, true);
    mgr300k.disable({ force: false });
    assert.equal(mgr300k.getStatus().enabled, false);
    const restored300k = JSON.parse(fs.readFileSync(configPath300k, 'utf8'));
    assert.equal(restored300k.customData, 'keep'); assert.equal(restored300k.models.list.length, 1600);
    assert.equal(Object.hasOwn(restored300k, 'gateway'), false);

    // Part B: config exceeding 2 MiB fails closed with ANTIGRAVITY_CONFIG_TOO_LARGE BEFORE modifying config.json
    const configPath2m = path.join(tmpDir, 'p0-2-cfg-2m.json'), statePath2m = path.join(tmpDir, 'p0-2-state-2m.json');
    const largeContent = JSON.stringify({ padding: 'y'.repeat(2.5 * 1024 * 1024) });
    fs.writeFileSync(configPath2m, largeContent, 'utf8');

    const mgr2m = makeMgr(configPath2m, statePath2m);
    assert.throws(() => mgr2m.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-2m', routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_CONFIG_TOO_LARGE' });
    assert.equal(fs.readFileSync(configPath2m, 'utf8'), largeContent); assert.equal(fs.existsSync(statePath2m), false);

    // Part C: corrupt statePath ({broken) is NOT deleted or bypassed by disable({ force: true })
    const configPathCorrupt = path.join(tmpDir, 'p0-2-cfg-corrupt.json'), statePathCorrupt = path.join(tmpDir, 'p0-2-state-corrupt.json');
    fs.writeFileSync(configPathCorrupt, JSON.stringify({ gateway: { enabled: true } }), 'utf8');
    fs.writeFileSync(statePathCorrupt, '{broken', 'utf8');

    const mgrCorrupt = makeMgr(configPathCorrupt, statePathCorrupt);
    assert.throws(() => mgrCorrupt.disable({ force: true }), { code: 'ANTIGRAVITY_STATE_CORRUPT' });
    assert.equal(fs.existsSync(statePathCorrupt), true); assert.equal(fs.readFileSync(statePathCorrupt, 'utf8'), '{broken');
  }

  // 3) P1-1: Managed drift rejects ordinary enable() (Sync) with ANTIGRAVITY_CONFIG_DRIFT and preserves original backup in state file.
  {
    const configPath = path.join(tmpDir, 'p1-1-cfg.json'), statePath = path.join(tmpDir, 'p1-1-state.json');
    fs.writeFileSync(configPath, JSON.stringify({ models: { original: true, list: [] } }), 'utf8');

    const mgr = makeMgr(configPath, statePath);
    mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-p1-1', routableModels: ['gemini-neon'] });

    const stateBefore = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(stateBefore.hasOriginalModels, true); assert.deepEqual(stateBefore.originalModels, { original: true, list: [] });

    // Introduce external drift in config.json
    const driftedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    driftedCfg.gateway.url = 'https://drifted.example.com';
    fs.writeFileSync(configPath, JSON.stringify(driftedCfg, null, 2), 'utf8');

    assert.equal(mgr.getStatus().ownershipState, 'managed_drifted'); assert.equal(mgr.getStatus().externallyModified, true);
    assert.throws(() => mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-p1-1-updated', routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_CONFIG_DRIFT' });

    const stateAfter = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(stateAfter.hasOriginalModels, true); assert.deepEqual(stateAfter.originalModels, { original: true, list: [] });
    mgr.disable({ force: true });
  }

  // 4) P1-2: Simulate txState: 'pending' in state file where config.json still matches previousManagedFingerprint
  // -> getStatus().ownershipState === 'managed_clean', externallyModified === false, and disable({ force: false }) cleans up cleanly;
  // also test txState: 'pending' matching appliedFingerprint -> managed_clean.
  {
    const configPath = path.join(tmpDir, 'p1-2-cfg.json'), statePath = path.join(tmpDir, 'p1-2-state.json');
    fs.writeFileSync(configPath, JSON.stringify({ preserveMe: 42 }), 'utf8');

    const mgr = makeMgr(configPath, statePath);
    mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-p1-2', routableModels: ['gemini-neon'] });

    const stateObj = JSON.parse(fs.readFileSync(statePath, 'utf8'));

    // Case A: config.json matches previousManagedFingerprint, txState is 'pending'
    fs.writeFileSync(configPath, JSON.stringify({ preserveMe: 42 }), 'utf8');
    stateObj.txState = 'pending';
    fs.writeFileSync(statePath, JSON.stringify(stateObj, null, 2), 'utf8');

    const stPrev = mgr.getStatus();
    assert.equal(stPrev.ownershipState, 'managed_clean'); assert.equal(stPrev.externallyModified, false); assert.equal(stPrev.pendingTransaction, true);
    const disRes = mgr.disable({ force: false });
    assert.equal(disRes.restored, true); assert.equal(fs.existsSync(statePath), false);

    // Case B: config.json matches appliedFingerprint, txState is 'pending'
    mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-p1-2', routableModels: ['gemini-neon'] });
    const stateObjB = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    stateObjB.txState = 'pending';
    fs.writeFileSync(statePath, JSON.stringify(stateObjB, null, 2), 'utf8');

    const stAppl = mgr.getStatus();
    assert.equal(stAppl.ownershipState, 'managed_clean'); assert.equal(stAppl.externallyModified, false); assert.equal(stAppl.pendingTransaction, true);
    mgr.disable({ force: false });
  }

  // 5) P1-3: Managed config had original gateway: { enabled: false, url: 'https://orig.example' };
  // delete config.json after enable -> disable({ force: true }) recreates config.json with original gateway.
  {
    const configPath = path.join(tmpDir, 'p1-3-cfg.json'), statePath = path.join(tmpDir, 'p1-3-state.json');
    fs.writeFileSync(configPath, JSON.stringify({ gateway: { enabled: false, url: 'https://orig.example' } }), 'utf8');

    const mgr = makeMgr(configPath, statePath);
    mgr.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-p1-3', routableModels: ['gemini-neon'] });

    fs.rmSync(configPath, { force: true });
    assert.equal(fs.existsSync(configPath), false);

    const disRes = mgr.disable({ force: true });
    assert.equal(disRes.restored, true); assert.equal(fs.existsSync(configPath), true);
    const restored = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(restored.gateway, { enabled: false, url: 'https://orig.example' }); assert.equal(fs.existsSync(statePath), false);
  }

  // 6) P1-4: Dangling symlink at ${statePath}.lock throws ANTIGRAVITY_LOCK_UNSAFE;
  // active non-stale lock file with lockTimeoutMs: 60 throws ANTIGRAVITY_LOCK_TIMEOUT promptly (< 500ms).
  {
    const configPath = path.join(tmpDir, 'p1-4-cfg.json'), statePath = path.join(tmpDir, 'p1-4-state.json');
    const lockPath = `${statePath}.lock`;
    fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');

    // Part A: Dangling symlink
    const missingTarget = path.join(tmpDir, 'non-existent-lock-target');
    fs.symlinkSync(missingTarget, lockPath);
    const mgrSym = makeMgr(configPath, statePath);
    assert.throws(() => mgrSym.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-p1-4', routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_LOCK_UNSAFE' });
    fs.unlinkSync(lockPath);

    // Part B: Active non-stale lock file timeout
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'locked' }), 'utf8');
    const mgrTimeout = makeMgr(configPath, statePath, { lockTimeoutMs: 60 });
    const start = Date.now();
    assert.throws(() => mgrTimeout.enable({ url: 'http://127.0.0.1:49688', apiKey: 'key-p1-4', routableModels: ['gemini-neon'] }), { code: 'ANTIGRAVITY_LOCK_TIMEOUT' });
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `Expected prompt lock timeout (< 500ms), took ${elapsed}ms`);
    fs.unlinkSync(lockPath);
  }

  // 7) P1-6: End-to-end saved base URL with /team/v1
  // 8) P1-7: Mock Gateway returning HTTP 500 on /mcp fails closed with GATEWAY_ELIGIBILITY_UNAVAILABLE
  // 9) P1-8 & P2-3: Stale confirmation snapshot fails with ANTIGRAVITY_STATE_CHANGED; non-Antigravity unmanaged profile returns minimal { supported: false }
  {
    let mockMcpStatusCode = 200;
    const mockGw = await createMockGateway(t, {
      models: ['gemini-neon', 'gemini-helium', 'third-party-custom'],
      getRoutableModels: () => ['gemini-neon', 'gemini-helium'],
      getMcpStatus: () => mockMcpStatusCode,
    });
    const requestedUrls = mockGw.requestedUrls;

    const configPath = path.join(tmpDir, 'p1-6-7-8-cfg.json'), statePath = path.join(tmpDir, 'p1-6-7-8-state.json');
    fs.writeFileSync(configPath, JSON.stringify({ userSettings: { theme: 'dark' } }), 'utf8');

    const routingMgr = makeMgr(configPath, statePath);
    const settingsStore = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'p1-6-7-8-settings.json'), profile: 'antigravity' });

    // 7) P1-6: End-to-end saved base URL with /team/v1
    settingsStore.setGatewayConfig({ url: `${mockGw.url}/team/v1/v1`, apiKey: 'test-team-key', mode: CONNECTION_MODE_GATEWAY });
    const teamBaseUrl = settingsStore.readState().gateway.url;
    assert.equal(teamBaseUrl, `${mockGw.url}/team/v1`);

    const handlers = makeHandlers(t, routingMgr, settingsStore);
    const app = { clientSupportsMcpApps: true };

    requestedUrls.length = 0;
    const enableRes = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true }, app);
    assert.equal(enableRes.isError, undefined);
    assert.ok(requestedUrls.length >= 2);
    assert.ok(requestedUrls.every((u) => u.startsWith('/team/v1')), `All probed URLs must have prefix /team/v1: ${JSON.stringify(requestedUrls)}`);
    assert.ok(requestedUrls.includes('/team/v1/v1/models')); assert.ok(requestedUrls.includes('/team/v1/mcp'));

    const writtenConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(writtenConfig.gateway.url, teamBaseUrl, 'Written gateway.url must match saved base URL exactly without stripping /v1');
    assert.equal(writtenConfig.userSettings.theme, 'dark');

    // Reset routing for 8 and 9
    routingMgr.disable({ force: true });
    settingsStore.setGatewayConfig({ url: mockGw.url, apiKey: 'test-key-general', mode: CONNECTION_MODE_GATEWAY });

    // 8) P1-7: HTTP 500 on /mcp fails closed with GATEWAY_ELIGIBILITY_UNAVAILABLE
    mockMcpStatusCode = 500;
    const fail500 = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true }, app);
    assert.equal(fail500.isError, true); assert.match(fail500.content[0].text, /GATEWAY_ELIGIBILITY_UNAVAILABLE/);
    assert.equal(routingMgr.getStatus().enabled, false);

    // HTTP 404 on /mcp ('unsupported') allows third-party /v1/models fallback
    mockMcpStatusCode = 404;
    const ok404 = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true }, app);
    assert.equal(ok404.isError, undefined); assert.equal(ok404.structuredContent.antigravityRouting.enabled, true);
    assert.ok(ok404.structuredContent.antigravityRouting.modelIds.includes('third-party-custom'), 'Third-party model fallback must be included');

    // 9) P1-8 & P2-3: Stale confirmation snapshot fails with ANTIGRAVITY_STATE_CHANGED
    const staleGw = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true, expected_gateway_fingerprint: 'stale-gw-fingerprint' }, app);
    assert.equal(staleGw.isError, true); assert.match(staleGw.content[0].text, /ANTIGRAVITY_STATE_CHANGED/);

    const staleManaged = await handlers.callTool('gemini_account_ui_action', { action: 'enable_antigravity_routing', confirmed: true, expected_managed_fingerprint: 'stale-managed-fingerprint' }, app);
    assert.equal(staleManaged.isError, true); assert.match(staleManaged.content[0].text, /ANTIGRAVITY_STATE_CHANGED/);

    // Non-Antigravity unmanaged profile returns minimal { supported: false } without configPath
    routingMgr.disable({ force: true });
    const defaultStore = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'default-profile-settings.json'), profile: 'default' });
    const defaultHandlers = makeHandlers(t, routingMgr, defaultStore);

    const defaultPoll = await defaultHandlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
    assert.deepEqual(defaultPoll.structuredContent.antigravityRouting, { supported: false });
    assert.equal(Object.hasOwn(defaultPoll.structuredContent.antigravityRouting, 'configPath'), false);
  }
});
