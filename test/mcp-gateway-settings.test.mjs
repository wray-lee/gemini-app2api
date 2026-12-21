import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
  canonicalizeGatewayBaseUrl,
  createMcpFeatureSettingsStore,
  maskGatewayApiKey,
  normalizeConnectionMode,
  normalizeGatewayApiKey,
  normalizeGatewayDefaultModel,
  normalizeGatewayUrl,
} from '../extensions/mcp/settings.js';
import { joinGatewayEndpoint, parseGatewayPoolQuotaSummary } from '../extensions/mcp/gateway-client.js';
import { buildGatewayPoolQuotaSummary } from '../src/gateway/mcp-core.mjs';
import {
  createFakeAuthManager,
  createIsolatedMcpHandlers,
  makeTempDir,
  startMockGateway,
} from './helpers/mcp-gateway-helpers.mjs';

test('Gateway settings validation, URL normalization, secret masking, profile isolation, and fail-closed recovery', (t) => {
  const dir = makeTempDir(t, 'mcp-gw-settings-');
  const settingsPath = path.join(dir, 'settings.json');

  // URL normalization strips trailing slashes & known endpoint suffixes
  assert.equal(normalizeGatewayUrl('http://127.0.0.1:18989/'), 'http://127.0.0.1:18989');
  assert.equal(normalizeGatewayUrl('http://localhost:18989/v1'), 'http://localhost:18989');
  assert.equal(normalizeGatewayUrl('http://192.168.1.50:18989/mcp/'), 'http://192.168.1.50:18989');
  assert.equal(normalizeGatewayUrl('http://100.80.1.2:18989/v1/chat/completions'), 'http://100.80.1.2:18989');
  assert.equal(normalizeGatewayUrl('http://[::1]:18989/v1/models'), 'http://[::1]:18989');
  assert.equal(normalizeGatewayUrl('http://gateway.localhost:18989/'), 'http://gateway.localhost:18989');
  assert.equal(normalizeGatewayUrl('http://gateway:18989/'), 'http://gateway:18989');
  assert.equal(normalizeGatewayUrl('https://gw.example.com/gemini/v1'), 'https://gw.example.com/gemini');

  // URL rejection: plaintext public internet, cloud metadata, bad scheme, userinfo, query/hash
  for (const bad of [
    '',
    'http://api.example.com',
    'http://8.8.8.8:18989',
    'http://169.254.169.254',
    'http://metadata.google.internal',
    'http://metadata',
    'http://[::ffff:8.8.8.8]:18989',
    'ftp://127.0.0.1:18989',
    'http://user:pass@127.0.0.1:18989',
    'http://127.0.0.1:18989?foo=bar',
    'http://127.0.0.1:18989#frag',
    'http://127.0.0.1:18989\r\nX-Injected: 1',
  ]) {
    assert.throws(() => normalizeGatewayUrl(bad), { code: 'INVALID_GATEWAY_URL' }, `Expected reject for: ${bad}`);
  }

  // API key validation & masking
  assert.equal(normalizeGatewayApiKey(''), null);
  assert.equal(normalizeGatewayApiKey('  sk-test-12345678  '), 'sk-test-12345678');
  assert.throws(() => normalizeGatewayApiKey('sk-bad\r\nX-Test: 1'), { code: 'INVALID_GATEWAY_API_KEY' });
  assert.throws(() => normalizeGatewayApiKey('sk-has space'), { code: 'INVALID_GATEWAY_API_KEY' });
  assert.throws(() => normalizeGatewayApiKey('sk-smart—“quote”'), { code: 'INVALID_GATEWAY_API_KEY' });
  assert.equal(maskGatewayApiKey(null), null);
  assert.equal(maskGatewayApiKey('short'), '••••');
  assert.equal(maskGatewayApiKey('sk-test-12345678'), '••••5678');
  assert.equal(normalizeConnectionMode('gateway'), CONNECTION_MODE_GATEWAY);
  assert.throws(() => normalizeConnectionMode('proxy'), { code: 'INVALID_CONNECTION_MODE' });

  // Profile isolation + preserving secret on URL update + never leaking raw key in snapshotForUi()
  const agy = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  const def = createMcpFeatureSettingsStore({ settingsPath, profile: 'default' });
  assert.equal(agy.readState().connectionMode, CONNECTION_MODE_DIRECT);
  assert.equal(agy.readState().gateway, null);

  agy.setGatewayConfig({
    url: 'http://127.0.0.1:18989/v1',
    apiKey: 'sk-super-secret-9876',
    mode: CONNECTION_MODE_GATEWAY,
  });
  assert.equal(agy.readState().connectionMode, CONNECTION_MODE_GATEWAY);
  assert.equal(agy.readState().gateway.url, 'http://127.0.0.1:18989');
  assert.equal(agy.readState().gateway.apiKey, 'sk-super-secret-9876');
  assert.equal(def.readState().connectionMode, CONNECTION_MODE_DIRECT);
  assert.equal(def.readState().gateway, null);

  // Updating URL on the exact same origin keeps existing key and gateway defaultModel
  agy.setGatewayDefaultModel('claude-sonnet-4');
  assert.equal(agy.readState().gateway.defaultModel, 'claude-sonnet-4');
  assert.equal(agy.readState().defaultModel, 'auto', 'Direct defaultModel must remain independent');
  assert.throws(() => normalizeGatewayDefaultModel('bad model with space'), { code: 'INVALID_MODEL' });

  agy.setGatewayConfig({ url: 'http://127.0.0.1:18989/mcp' });
  assert.equal(agy.readState().gateway.url, 'http://127.0.0.1:18989');
  assert.equal(agy.readState().gateway.apiKey, 'sk-super-secret-9876');
  assert.equal(agy.readState().gateway.defaultModel, 'claude-sonnet-4');

  // Switching to a DIFFERENT port on loopback drops BOTH apiKey and gateway defaultModel
  agy.setGatewayConfig({ url: 'http://127.0.0.1:11434' });
  assert.equal(agy.readState().gateway.url, 'http://127.0.0.1:11434');
  assert.equal(agy.readState().gateway.apiKey, null);
  assert.equal(agy.readState().gateway.defaultModel, 'auto');

  // Switching to a DIFFERENT hostname also drops BOTH apiKey and gateway defaultModel
  agy.setGatewayConfig({ url: 'http://127.0.0.1:49688', apiKey: 'sk-super-secret-9876' });
  agy.setGatewayDefaultModel('gemini-helium');
  agy.setGatewayConfig({ url: 'https://other-gateway.example.com' });
  assert.equal(agy.readState().gateway.url, 'https://other-gateway.example.com');
  assert.equal(agy.readState().gateway.apiKey, null);
  assert.equal(agy.readState().gateway.defaultModel, 'auto');

  // Restore same-origin key for mask & explicit clear checks
  agy.setGatewayConfig({ url: 'http://127.0.0.1:49688', apiKey: 'sk-super-secret-9876' });

  const uiSnap = agy.snapshotForUi();
  assert.equal(uiSnap.connectionMode, CONNECTION_MODE_GATEWAY);
  assert.equal(uiSnap.gateway.configured, true);
  assert.equal(uiSnap.gateway.hasApiKey, true);
  assert.equal(uiSnap.gateway.apiKeyMask, '••••9876');
  assert.equal(JSON.stringify(uiSnap).includes('sk-super-secret-9876'), false);

  // Explicit clearApiKey removes only the key
  agy.setGatewayConfig({ url: 'http://127.0.0.1:49688', clearApiKey: true });
  assert.equal(agy.readState().gateway.apiKey, null);
  assert.equal(agy.snapshotForUi().gateway.hasApiKey, false);

  // Switching back to direct preserves gateway config
  agy.setConnectionMode(CONNECTION_MODE_DIRECT);
  assert.equal(agy.readState().connectionMode, CONNECTION_MODE_DIRECT);
  assert.equal(agy.readState().gateway.url, 'http://127.0.0.1:49688');

  // Corrupt gateway entry fails closed and resets cleanly
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  raw.profiles.antigravity.gateway = { url: 'http://public-plaintext.example.com' };
  fs.writeFileSync(settingsPath, JSON.stringify(raw));
  assert.equal(agy.readState().corrupt, true);
  assert.equal(agy.readState().connectionMode, CONNECTION_MODE_DIRECT);
  agy.resetFeatures();
  assert.equal(agy.readState().corrupt, false);
  assert.equal(agy.readState().gateway, null);
});

test('URL idempotence, legacy gateway.kind compatibility, base-URL model reset, and corrupt-settings fail-closed handlers', async (t) => {
  const tmpDir = makeTempDir(t, 'mcp-gw-settings-reg-');

  // URL normalization strips suffix once on user input and stays idempotent on reload & endpoint join
  assert.equal(normalizeGatewayUrl('https://proxy.example.com/mcp/v1'), 'https://proxy.example.com/mcp');
  assert.equal(canonicalizeGatewayBaseUrl('https://proxy.example.com/mcp'), 'https://proxy.example.com/mcp');
  assert.equal(joinGatewayEndpoint('https://proxy.example.com/mcp', '/v1/models'), 'https://proxy.example.com/mcp/v1/models');
  const idempPath = path.join(tmpDir, 'idemp-settings.json');
  const idempStore = createMcpFeatureSettingsStore({ settingsPath: idempPath, profile: 'antigravity' });
  idempStore.setGatewayConfig({ url: 'https://proxy.example.com/mcp/v1', mode: CONNECTION_MODE_GATEWAY });
  const reloadedIdemp = createMcpFeatureSettingsStore({ settingsPath: idempPath, profile: 'antigravity' }).readState();
  assert.equal(reloadedIdemp.gateway.url, 'https://proxy.example.com/mcp');
  idempStore.setGatewayConfig({ url: 'https://proxy.example.com/mcp', apiKey: 'sk-re-save-1234', mode: CONNECTION_MODE_GATEWAY });
  assert.equal(idempStore.readState().gateway.url, 'https://proxy.example.com/mcp');

  // Legacy settings.json containing gateway.kind is gracefully ignored on read (never corrupts settings)
  const legacyKindPath = path.join(tmpDir, 'legacy-kind-settings.json');
  fs.writeFileSync(
    legacyKindPath,
    JSON.stringify({
      version: 1,
      profiles: {
        antigravity: {
          features: {},
          connectionMode: 'gateway',
          gateway: { url: 'http://127.0.0.1:49688', kind: 'openai-compatible' },
        },
      },
    }),
    'utf8',
  );
  const legacyStore = createMcpFeatureSettingsStore({ settingsPath: legacyKindPath, profile: 'antigravity' });
  const legacyState = legacyStore.readState();
  assert.equal(legacyState.corrupt, false);
  assert.equal(legacyState.gateway.url, 'http://127.0.0.1:49688');

  // Changing canonical Gateway base URL on same origin resets gateway.defaultModel to auto
  const seenChatModels = [];
  const gw = await startMockGateway(t, (req, res, { jsonBody }) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gemini-neon' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      seenChatModels.push(jsonBody.model);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: jsonBody.model,
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const settingsPath = path.join(tmpDir, 'settings.json');
  const featureSettings = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  const authManager = createFakeAuthManager({
    accountEmail: 'secret-direct@example.com',
    throwOnCredential: false,
  });
  const handlers = createIsolatedMcpHandlers(t, {
    dir: tmpDir,
    authManager,
    featureSettings,
    defaultOutputDir: tmpDir,
  });

  featureSettings.setGatewayConfig({ url: `${gw.url}/proxy-a`, mode: CONNECTION_MODE_GATEWAY });
  featureSettings.setGatewayDefaultModel('gemini-helium');
  assert.equal(featureSettings.readState().gateway.defaultModel, 'gemini-helium');
  featureSettings.setGatewayConfig({ url: gw.url, mode: CONNECTION_MODE_GATEWAY });
  assert.equal(featureSettings.readState().gateway.defaultModel, 'auto');
  const nativeChatRes = await handlers.callTool('ask_gemini', { prompt: 'hello native' });
  assert.equal(nativeChatRes.isError, undefined);
  assert.equal(seenChatModels.at(-1), 'gemini-neon', 'Changing Gateway base URL must reset prior defaultModel to auto');

  // Corrupt settings.json fails closed across ask_gemini, gemini_quota, gemini_account, and Direct login
  fs.writeFileSync(settingsPath, '{not valid json', 'utf8');
  const corruptAsk = await handlers.callTool('ask_gemini', { prompt: 'should fail closed' });
  assert.equal(corruptAsk.isError, true);
  assert.match(corruptAsk.content[0].text, /SETTINGS_CORRUPT/);
  const corruptQuota = await handlers.callTool('gemini_quota', {});
  assert.equal(corruptQuota.isError, true);
  assert.match(corruptQuota.content[0].text, /SETTINGS_CORRUPT/);
  const corruptAccount = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(corruptAccount.isError, undefined);
  assert.match(corruptAccount.content[0].text, /SETTINGS_CORRUPT/);
  assert.equal(corruptAccount.structuredContent.features.corrupt, true);
  assert.equal(corruptAccount.structuredContent.accountEmail, null);
  assert.equal(corruptAccount.structuredContent.signedIn, false);
  assert.equal(JSON.stringify(corruptAccount).includes('secret-direct@example.com'), false);
  const corruptLogin = await handlers.callTool('gemini_account', { action: 'login' });
  assert.equal(corruptLogin.isError, true);
  assert.match(corruptLogin.content[0].text, /SETTINGS_CORRUPT/);
  assert.equal(authManager.getCredCalls, 0, 'Corrupt settings must never silently route to Direct OAuth');
  assert.equal(authManager.oauthMutations, 0);

  // Recovery via reset_features still works
  const resetRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'reset_features' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(resetRes.isError, undefined);
  assert.equal(resetRes.structuredContent.features.corrupt, false);
});

test('buildGatewayPoolQuotaSummary and parseGatewayPoolQuotaSummary handle disabled accounts, unspecified rows, and no-snapshot summaries', () => {
  const unspecSummary = buildGatewayPoolQuotaSummary({
    overviewData: { version: '1.16.4', ready: true, availability: { eligibleAccounts: 1, verifiedAccounts: 1 } },
    accountsList: [
      {
        subscription: { tier: 'pro' },
        quota: {
          source: 'official',
          remainingPercent: null,
          usageRows: [{ label: 'Current usage', providerPercent: 40, percentMeaning: 'unspecified' }],
        },
      },
    ],
  });
  assert.equal(unspecSummary.snapshotCount, 1);
  assert.deepEqual(unspecSummary.tiers[0].windows, []);

  const parsed = parseGatewayPoolQuotaSummary([
    'Gemini App2API Pool Status (v1.16.3)',
    '- Ready: no',
    '- Eligible accounts: 0 / 2 total (2 verified)',
    '- Subscription tiers: free: 2',
    '- Saved quota snapshots: none recorded yet',
  ].join('\n'));
  assert.equal(parsed.ready, false);
  assert.equal(parsed.eligibleAccounts, 0);
  assert.equal(parsed.totalAccounts, 2);
  assert.deepEqual(parsed.tiers, []);
  assert.match(parsed.snapshotNote, /none recorded yet/);

  const summary = buildGatewayPoolQuotaSummary({
    overviewData: {
      version: '1.17.1',
      ready: true,
      availability: { eligibleAccounts: 1, verifiedAccounts: 1 },
    },
    accountsList: [
      {
        enabled: true,
        status: 'ready',
        subscription: { tier: 'pro' },
        quota: {
          source: 'official',
          usageRows: [{ label: 'Current usage', providerPercent: 20, percentMeaning: 'used' }],
        },
      },
      {
        enabled: false,
        status: 'disabled',
        subscription: { tier: 'pro' },
        quota: {
          source: 'official',
          usageRows: [{ label: 'Current usage', providerPercent: 100, percentMeaning: 'used' }],
        },
      },
      {
        status: 'disabled',
        subscription: { tier: 'plus' },
        quota: { source: 'official', remainingPercent: 100, usageRows: [] },
      },
      {
        enabled: true,
        status: 'cooldown',
        subscription: { tier: 'free' },
        quota: { source: 'official', remainingPercent: 50, usageRows: [] },
      },
    ],
  });

  assert.equal(summary.eligibleAccounts, 1);
  assert.equal(summary.totalAccounts, 2);
  assert.equal(summary.snapshotCount, 2);
  assert.deepEqual(summary.tiers.map((row) => [row.tier, row.accountCount, row.snapshotCount]), [
    ['pro', 1, 1],
    ['free', 1, 1],
  ]);
  assert.equal(summary.tiers[0].windows[0].avgRemainingPercent, 80);
  assert.equal(summary.tiers[0].windows[0].minRemainingPercent, 80);
  assert.equal(summary.tiers[0].windows[0].accountCount, 1);
  assert.equal(summary.tiers[1].remainingPercentAvg, 50);

  const allDisabled = buildGatewayPoolQuotaSummary({
    overviewData: {
      version: '1.17.1',
      ready: false,
      availability: { eligibleAccounts: 0, verifiedAccounts: 0 },
    },
    accountsList: [
      { enabled: false, status: 'disabled', subscription: { tier: 'pro' }, quota: { source: 'official', remainingPercent: 90 } },
    ],
  });
  assert.equal(allDisabled.totalAccounts, 0);
  assert.equal(allDisabled.snapshotCount, 0);
  assert.deepEqual(allDisabled.tiers, []);
});
