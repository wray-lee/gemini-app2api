import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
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
import { buildGatewayPoolQuotaSummary, formatGatewayPoolQuotaSummary } from '../src/gateway/mcp-core.mjs';
import { joinGatewayEndpoint, parseGatewayPoolQuotaSummary } from '../extensions/mcp/gateway-client.js';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { ACCOUNT_APP_I18N, ACCOUNT_APP_LOCALES, renderAccountAppHtml } from '../extensions/mcp/account-app.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);
const TINY_MP3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x00fake-mp3-payload', 'latin1');
const TINY_MP4 = Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2fake-mp4', 'latin1');
const TINY_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');

function startMockGateway(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        if (rawBody.trim()) {
          try {
            jsonBody = JSON.parse(rawBody);
          } catch {}
        }
        await handler(req, res, { rawBody, jsonBody });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'MOCK_ERROR', message: err.message } }));
        }
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function createFakeAuthManager({ signedIn = true } = {}) {
  let getCredCalls = 0;
  return {
    get getCredCalls() {
      return getCredCalls;
    },
    status() {
      return {
        signedIn,
        readOnlyExternal: false,
        accountEpoch: 1,
        accountEmail: signedIn ? 'direct@example.com' : null,
        termsAccepted: true,
        termsVersion: 2,
        subscriptionTier: 'pro',
        subscriptionRpc: 'GetUserStatus',
        pendingLogin: null,
        lastLoginOutcome: null,
      };
    },
    async getValidCredential() {
      getCredCalls += 1;
      throw Object.assign(new Error('Direct OAuth must not be called in Gateway mode'), {
        code: 'UNEXPECTED_DIRECT_CALL',
      });
    },
  };
}

test('Gateway settings validation, URL normalization, secret masking, profile isolation, and fail-closed recovery', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

  // Updating URL on the exact same origin (e.g. path edit /v1 -> /mcp) keeps existing key and gateway defaultModel
  agy.setGatewayDefaultModel('claude-sonnet-4');
  assert.equal(agy.readState().gateway.defaultModel, 'claude-sonnet-4');
  assert.equal(agy.readState().defaultModel, 'auto', 'Direct defaultModel must remain independent');
  assert.throws(() => normalizeGatewayDefaultModel('bad model with space'), { code: 'INVALID_MODEL' });

  agy.setGatewayConfig({ url: 'http://127.0.0.1:18989/mcp' });
  assert.equal(agy.readState().gateway.url, 'http://127.0.0.1:18989');
  assert.equal(agy.readState().gateway.apiKey, 'sk-super-secret-9876');
  assert.equal(agy.readState().gateway.defaultModel, 'claude-sonnet-4');

  // Switching to a DIFFERENT port on loopback (e.g. 18989 -> 11434 Ollama) drops BOTH apiKey and gateway defaultModel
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

test('Gateway Mode routes ask_gemini, search, youtube, image, music, video, and quota end-to-end with local file bridges', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const refImgPath = path.join(dir, 'ref.png');
  const refPdfPath = path.join(dir, 'doc.pdf');
  fs.writeFileSync(refImgPath, TINY_PNG);
  fs.writeFileSync(refPdfPath, TINY_PDF);

  const apiKey = 'sk-gateway-test-key-4321';
  const requests = [];
  let mcpEnabled = true;

  const mockGw = await startMockGateway((req, res, { jsonBody }) => {
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || null,
      mcpProto: req.headers['mcp-protocol-version'] || null,
      body: jsonBody,
    });
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gemini-neon', object: 'model' },
          { id: 'gemini-helium', object: 'model' },
          { id: 'claude-sonnet-4', object: 'model' },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/mcp') {
      if (!mcpEnabled) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'MCP_DISABLED', message: 'MCP endpoint disabled' } }));
        return;
      }
      const poolSummary = buildGatewayPoolQuotaSummary({
        overviewData: {
          version: '1.16.3',
          ready: true,
          availability: { eligibleAccounts: 3, verifiedAccounts: 4 },
        },
        accountsList: [
          {
            subscription: { tier: 'pro' },
            quota: {
              source: 'official',
              usageRows: [
                { label: 'Weekly limit', providerPercent: 30, percentMeaning: 'used' },
                { label: 'Current usage', providerPercent: 10, percentMeaning: 'used' },
              ],
            },
          },
          {
            subscription: { tier: 'pro' },
            quota: {
              source: 'official',
              usageRows: [
                { label: 'Current usage', providerPercent: 40, percentMeaning: 'used' },
                { label: 'Weekly limit', providerPercent: 50, percentMeaning: 'used' },
              ],
            },
          },
          {
            subscription: { tier: 'plus' },
            quota: {
              source: 'official',
              usageRows: [{ label: 'Current usage', providerPercent: 5, percentMeaning: 'used' }],
            },
          },
          {
            subscription: { tier: 'free' },
            quota: { source: 'official', remainingPercent: 100, usageRows: [] },
          },
        ],
      });
      const poolText = formatGatewayPoolQuotaSummary({
        overviewData: {
          version: '1.16.3',
          ready: true,
          availability: { eligibleAccounts: 3, verifiedAccounts: 4 },
        },
        accountsList: [
          {
            subscription: { tier: 'pro' },
            quota: {
              source: 'official',
              usageRows: [
                { label: 'Weekly limit', providerPercent: 30, percentMeaning: 'used' },
                { label: 'Current usage', providerPercent: 10, percentMeaning: 'used' },
              ],
            },
          },
          {
            subscription: { tier: 'pro' },
            quota: {
              source: 'official',
              usageRows: [
                { label: 'Current usage', providerPercent: 40, percentMeaning: 'used' },
                { label: 'Weekly limit', providerPercent: 50, percentMeaning: 'used' },
              ],
            },
          },
          {
            subscription: { tier: 'plus' },
            quota: {
              source: 'official',
              usageRows: [{ label: 'Current usage', providerPercent: 5, percentMeaning: 'used' }],
            },
          },
          {
            subscription: { tier: 'free' },
            quota: { source: 'official', remainingPercent: 100, usageRows: [] },
          },
        ],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: jsonBody?.id ?? 1,
        result: {
          content: [{ type: 'text', text: poolText }],
          structuredContent: poolSummary,
        },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (jsonBody?.messages?.[0]?.content === 'UPSTREAM_POOL_AUTH_FAIL') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NATIVE_PERMISSION_OR_AUTH', message: 'Gateway pool account expired' } }));
        return;
      }
      if (jsonBody?.messages?.[0]?.content === 'BAD_NO_CHOICES') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (jsonBody?.messages?.[0]?.content === 'ARRAY_PARTS') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'claude-sonnet-4',
          choices: [{ message: { content: [{ type: 'text', text: 'Part 1 ' }, { type: 'text', text: 'Part 2' }] } }],
        }));
        return;
      }
      if (jsonBody?.native_search) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'gemini-helium',
          choices: [{
            message: {
              content: 'Latest release summary.',
              annotations: [{ url_citation: { url: 'https://example.com/news', title: 'Example News' } }],
            },
          }],
        }));
        return;
      }
      if (jsonBody?.native_youtube) {
        const text = JSON.stringify(jsonBody.messages || []);
        const missingEvidence = text.includes('MISSING_YT_EVIDENCE');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: jsonBody.model || 'gemini-helium',
          native_youtube: missingEvidence
            ? { conversationCleanedUp: true }
            : {
                provider: 'gemini',
                evidence: 'upstream_final_tool_invocation',
                youtubeToolReported: true,
                youtubeToolStatusCount: 1,
                youtubeFinalInvocationCount: 1,
                conversationCleanedUp: true,
              },
          choices: [{ message: { content: 'Video summary content.' } }],
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: jsonBody?.model || 'gemini-neon',
        choices: [{ message: { content: `Answered via ${jsonBody?.model}` } }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/images/generations') {
      if (jsonBody?.prompt?.includes('FAIL_COMMITTED')) {
        res.writeHead(502, { 'Content-Type': 'application/json', 'X-Should-Retry': 'false' });
        res.end(JSON.stringify({ error: { code: 'GENERATED_IMAGE_DOWNLOAD_FAILED', message: 'Post-commit failure' } }));
        return;
      }
      if (jsonBody?.prompt?.includes('TRUNCATED_200')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"data":[{"b64_json":"truncated');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: jsonBody?.model || 'nano-banana',
        attribution: 'Nano Banana Gateway',
        data: [{
          b64_json: TINY_PNG.toString('base64'),
          mime_type: 'image/png',
          width: 1,
          height: 1,
        }],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/music/generations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'lyria',
        attribution: 'Lyria Gateway',
        data: [{
          b64_json: TINY_MP3.toString('base64'),
          format: 'mp3',
          mime_type: 'audio/mpeg',
          filename: 'track.mp3',
          duration_ms: 30000,
          cover_b64_json: TINY_PNG.toString('base64'),
          cover_mime_type: 'image/png',
          cover_width: 1,
          cover_height: 1,
        }],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/videos/generations') {
      const isGif = jsonBody?.format === 'gif';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'veo',
        attribution: 'Veo Gateway',
        conversation_cleaned_up: true,
        data: [{
          b64_json: (isGif ? TINY_GIF : TINY_MP4).toString('base64'),
          format: isGif ? 'gif' : 'mp4',
          aspect_ratio: jsonBody?.aspect_ratio || '16:9',
          mime_type: isGif ? 'image/gif' : 'video/mp4',
          filename: isGif ? 'clip.gif' : 'clip.mp4',
          width: 1280,
          height: 720,
          duration_ms: 8000,
          ...(jsonBody?.include_thumbnail
            ? {
                thumbnail_b64_json: TINY_PNG.toString('base64'),
                thumbnail_mime_type: 'image/png',
                thumbnail_width: 1,
                thumbnail_height: 1,
              }
            : {}),
        }],
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'ENDPOINT_NOT_FOUND', message: 'Not found' } }));
  });
  t.after(() => mockGw.close());

  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath: path.join(dir, 'settings.json'),
    profile: 'antigravity',
    youtubeDefault: true,
  });
  const authManager = createFakeAuthManager({ signedIn: true });
  const handlers = createMcpToolHandlers({
    authManager,
    featureSettings: settingsStore,
    defaultOutputDir: path.join(dir, 'out-img'),
    defaultMusicOutputDir: path.join(dir, 'out-music'),
    defaultVideoOutputDir: path.join(dir, 'out-video'),
  });

  // 1. Switching Direct -> Gateway emits notifications/tools/list_changed and yields [GATEWAY_NOT_CONFIGURED] without URL
  let toolsChangedCount = 0;
  handlers.onToolsChanged(() => { toolsChangedCount += 1; });
  await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'set_connection_mode', connection_mode: 'gateway' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(toolsChangedCount, 1, 'Switching Direct -> Gateway must emit tools/list_changed');
  const unconfiguredRes = await handlers.callTool('ask_gemini', { prompt: 'hello' });
  assert.equal(unconfiguredRes.isError, true);
  assert.match(unconfiguredRes.content[0].text, /GATEWAY_NOT_CONFIGURED/);

  // 2. Save & Test Gateway config via UI action (verifies per-tier structuredContent & dynamic ask_gemini schema)
  assert.equal(
    handlers.getTools().find((tool) => tool.name === 'ask_gemini').inputSchema.properties.model.enum,
    undefined,
    'Gateway mode ask_gemini schema should allow arbitrary Gateway model IDs',
  );
  const saveRes = await handlers.callTool(
    'gemini_account_ui_action',
    {
      action: 'save_gateway_config',
      gateway_url: `${mockGw.url}/v1`,
      gateway_api_key: apiKey,
      test_connection: true,
    },
    { clientSupportsMcpApps: true },
  );
  assert.equal(saveRes.isError, undefined);
  assert.equal(saveRes.structuredContent.connectionMode, 'gateway');
  assert.equal(saveRes.structuredContent.gateway.connected, true);
  assert.deepEqual(saveRes.structuredContent.gateway.models, ['gemini-neon', 'gemini-helium', 'claude-sonnet-4']);
  assert.equal(saveRes.structuredContent.gateway.quotaParsed.eligibleAccounts, 3);
  assert.deepEqual(saveRes.structuredContent.gateway.quotaParsed.tiers.map((x) => x.tier), ['pro', 'plus', 'free']);
  assert.equal(saveRes.structuredContent.gateway.quotaParsed.tiers[0].windows[0].label, 'Current usage');
  assert.equal(saveRes.structuredContent.gateway.quotaParsed.tiers[0].windows[0].avgRemainingPercent, 75);
  assert.equal(saveRes.structuredContent.gateway.quotaParsed.tiers[0].windows[0].minRemainingPercent, 60);
  assert.equal(saveRes.structuredContent.gateway.quotaParsed.tiers[1].windows[0].avgRemainingPercent, 95);
  assert.equal(saveRes.structuredContent.gateway.quotaParsed.tiers[2].remainingPercentAvg, 100);
  assert.equal(JSON.stringify(saveRes).includes(apiKey), false, 'Raw API key must never appear in structuredContent');

  // 3. ask_gemini with local image + PDF path preload & Gateway defaultModel honor via UI action
  const setGwModelRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'set_default_model', model: 'gemini-helium' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(setGwModelRes.isError, undefined);
  assert.equal(setGwModelRes.structuredContent.gateway.defaultModel, 'gemini-helium');
  const askRes = await handlers.callTool('ask_gemini', {
    prompt: 'Describe image and PDF',
    images: [{ path: refImgPath }],
    documents: [{ path: refPdfPath }],
  });
  assert.equal(askRes.isError, undefined, `askRes error: ${JSON.stringify(askRes)}`);
  assert.equal(askRes.content[0].text, 'Answered via gemini-helium');
  const chatReq = requests.find((r) => r.url === '/v1/chat/completions');
  assert.equal(chatReq.body.model, 'gemini-helium');
  const userContent = chatReq.body.messages[0].content;
  assert.equal(userContent[1].type, 'image_url');
  assert.match(userContent[1].image_url.url, /^data:image\/png;base64,/);
  assert.equal(userContent[2].type, 'file');
  assert.match(userContent[2].file.file_data, /^data:application\/pdf;base64,/);

  // 4. ask_gemini allows custom Gateway models, supports array content parts, rejects missing choices, and never misattributes upstream auth errors to local OAuth
  const customModelRes = await handlers.callTool('ask_gemini', {
    prompt: 'Hello custom',
    model: 'claude-sonnet-4',
  });
  assert.equal(customModelRes.isError, undefined);
  assert.equal(customModelRes.content[0].text, 'Answered via claude-sonnet-4');

  const arrayPartsRes = await handlers.callTool('ask_gemini', { prompt: 'ARRAY_PARTS', model: 'claude-sonnet-4' });
  assert.equal(arrayPartsRes.isError, undefined);
  assert.equal(arrayPartsRes.content[0].text, 'Part 1 Part 2');

  const badChoicesRes = await handlers.callTool('ask_gemini', { prompt: 'BAD_NO_CHOICES' });
  assert.equal(badChoicesRes.isError, true);
  assert.match(badChoicesRes.content[0].text, /GATEWAY_INVALID_RESPONSE/);

  const upstreamAuthRes = await handlers.callTool('ask_gemini', { prompt: 'UPSTREAM_POOL_AUTH_FAIL' });
  assert.equal(upstreamAuthRes.isError, true);
  assert.match(upstreamAuthRes.content[0].text, /NATIVE_PERMISSION_OR_AUTH/);
  assert.doesNotMatch(upstreamAuthRes.content[0].text, /npx mcp-gemini-app login/);

  // 5. gemini_search forwards native_search and formats citations
  const searchRes = await handlers.callTool('gemini_search', { query: 'latest news' });
  assert.equal(searchRes.isError, undefined);
  assert.match(searchRes.content[0].text, /Latest release summary/);
  assert.match(searchRes.content[0].text, /https:\/\/example\.com\/news/);
  assert.equal(searchRes._meta.citations, 1);

  // 6. gemini_youtube forwards native_youtube, verifies invocation evidence, and preserves conversationCleanedUp
  const ytRes = await handlers.callTool('gemini_youtube', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.equal(ytRes.isError, undefined);
  assert.equal(ytRes.content[0].text, 'Video summary content.');
  assert.equal(ytRes._meta.conversationCleanedUp, true);

  const ytUnverified = await handlers.callTool('gemini_youtube', {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    prompt: 'MISSING_YT_EVIDENCE',
  });
  assert.equal(ytUnverified.isError, true);
  assert.match(ytUnverified.content[0].text, /GATEWAY_UNSUPPORTED_ENDPOINT/);

  // 7. gemini_generate_image preloads local reference image & saves to local output_path (never sending paths over HTTP)
  const imgOut = path.join(dir, 'generated.png');
  const imgRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'A glowing prism',
    aspect_ratio: '16:9',
    images: [{ path: refImgPath }],
    output_path: imgOut,
  });
  assert.equal(imgRes.isError, undefined);
  assert.equal(fs.existsSync(imgOut), true);
  assert.deepEqual(fs.readFileSync(imgOut), TINY_PNG);
  const imgReq = requests.find((r) => r.url === '/v1/images/generations');
  assert.equal(imgReq.body.output_path, undefined);
  assert.equal(imgReq.body.model, undefined, 'Omitting args.model should let Gateway pick pool default');
  assert.match(imgReq.body.images[0], /^data:image\/png;base64,/);

  // Committed error header X-Should-Retry: false AND HTTP 200 truncated body both propagate generationCommitted: true
  const committedErrRes = await handlers.callTool('gemini_generate_image', { prompt: 'FAIL_COMMITTED' });
  assert.equal(committedErrRes.isError, true);
  assert.equal(committedErrRes._meta?.generationCommitted, true);
  assert.equal(committedErrRes._meta?.retryable, false);

  const truncated200Res = await handlers.callTool('gemini_generate_image', { prompt: 'TRUNCATED_200' });
  assert.equal(truncated200Res.isError, true);
  assert.equal(truncated200Res._meta?.generationCommitted, true);
  assert.equal(truncated200Res._meta?.retryable, false);

  // 8. gemini_generate_music saves MP3 + cover locally
  const musicOut = path.join(dir, 'song.mp3');
  const coverOut = path.join(dir, 'cover.png');
  const musicRes = await handlers.callTool('gemini_generate_music', {
    prompt: 'Lofi study beat',
    format: 'mp3',
    output_path: musicOut,
    cover_output_path: coverOut,
  });
  assert.equal(musicRes.isError, undefined);
  assert.deepEqual(fs.readFileSync(musicOut), TINY_MP3);
  assert.deepEqual(fs.readFileSync(coverOut), TINY_PNG);

  // 9. gemini_generate_video saves MP4 + thumbnail & GIF locally with reference image preload
  const videoOut = path.join(dir, 'clip.mp4');
  const thumbOut = path.join(dir, 'thumb.png');
  const videoRes = await handlers.callTool('gemini_generate_video', {
    prompt: 'Ocean waves',
    aspect_ratio: '16:9',
    format: 'mp4',
    images: [{ path: refImgPath }],
    output_path: videoOut,
    thumbnail_output_path: thumbOut,
  });
  assert.equal(videoRes.isError, undefined);
  assert.deepEqual(fs.readFileSync(videoOut), TINY_MP4);
  assert.deepEqual(fs.readFileSync(thumbOut), TINY_PNG);
  assert.equal(videoRes._meta.conversationCleanedUp, true);

  const gifOut = path.join(dir, 'clip.gif');
  const gifRes = await handlers.callTool('gemini_generate_video', {
    prompt: 'Looping neon wave',
    format: 'gif',
    output_path: gifOut,
  });
  assert.equal(gifRes.isError, undefined);
  assert.deepEqual(fs.readFileSync(gifOut), TINY_GIF);
  assert.equal(gifRes.content[1]?.type, 'image');
  assert.equal(gifRes.content[1]?.mimeType, 'image/gif');

  // runGeminiGenerateVideo forwards model when allowModel: true
  await handlers.runGeminiGenerateVideo({ prompt: 'Model test', model: 'veo-3' }, { allowModel: true });
  assert.equal(requests.at(-1).url, '/v1/videos/generations');
  assert.equal(requests.at(-1).body.model, 'veo-3');

  // 10. gemini_quota and UI action refresh_quota work with /mcp enabled AND degrade cleanly when /mcp is disabled
  const quotaRes = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaRes.isError, undefined);
  assert.match(quotaRes.content[0].text, /Eligible accounts: 3 \/ 4/);
  assert.equal(quotaRes._meta.mcpAvailable, true);

  const uiRefreshRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'refresh_quota' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(uiRefreshRes.isError, undefined);
  assert.equal(uiRefreshRes.structuredContent.gateway.connected, true);

  mcpEnabled = false;
  const quotaNoMcp = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaNoMcp.isError, undefined);
  assert.equal(quotaNoMcp._meta.mcpAvailable, false);
  assert.match(quotaNoMcp.content[0].text, /Connected \(3 model\(s\) via \/v1\/models\)/);

  // 11. Failed gemini_quota clears stale connected state and preserves error across subsequent poll
  await mockGw.close();
  const downRes = await handlers.callTool('gemini_quota', {});
  assert.equal(downRes.isError, true);
  assert.match(downRes.content[0].text, /GATEWAY_UNREACHABLE/);
  const pollAfterDown = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'poll' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(pollAfterDown.structuredContent.gateway.connected, false);
  assert.match(pollAfterDown.structuredContent.gateway.error || '', /GATEWAY_UNREACHABLE/);

  // Direct OAuth authManager was NEVER invoked for any Gateway mode call
  assert.equal(authManager.getCredCalls, 0);
});

test('Gateway Mode refuses HTTP redirects, never leaks API key on 401, and parses pool quota summaries', async (t) => {
  const secretKey = 'sk-never-leak-this-secret-key';
  let sawRedirectTarget = false;
  const targetServer = await startMockGateway((_req, res) => {
    sawRedirectTarget = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  t.after(() => targetServer.close());

  let mode = 'redirect';
  const gwServer = await startMockGateway((_req, res) => {
    if (mode === 'redirect') {
      res.writeHead(302, { Location: `${targetServer.url}/v1/models` });
      res.end();
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: `Bad key: ${secretKey}` } }));
  });
  t.after(() => gwServer.close());

  const settingsStore = createMcpFeatureSettingsStore({ persist: false });
  settingsStore.setGatewayConfig({ url: gwServer.url, apiKey: secretKey, mode: CONNECTION_MODE_GATEWAY });
  const handlers = createMcpToolHandlers({
    authManager: createFakeAuthManager(),
    featureSettings: settingsStore,
  });

  // Redirect must fail closed without hitting targetServer
  const redirRes = await handlers.callTool('gemini_quota', {});
  assert.equal(redirRes.isError, true);
  assert.equal(sawRedirectTarget, false);

  // 401 must redact secretKey even if gateway echoed it back in error message
  mode = '401';
  const authErrRes = await handlers.callTool('gemini_quota', {});
  assert.equal(authErrRes.isError, true);
  assert.match(authErrRes.content[0].text, /GATEWAY_AUTH_FAILED/);
  assert.equal(authErrRes.content[0].text.includes(secretKey), false);

  // parseGatewayPoolQuotaSummary handles both avg-% and no-snapshot summaries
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
});

test('Gateway Mode gracefully degrades when /mcp is unavailable or unrelated, and fails closed on ungrounded search/youtube', async (t) => {
  let mcpMode = '404';
  const gw = await startMockGateway((req, res, { jsonBody }) => {
    if (req.url === '/mcp') {
      if (mcpMode === '404') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Not found' } }));
        return;
      }
      if (mcpMode === 'unrelated-text') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 'mcp-quota-1',
          result: { content: [{ type: 'text', text: 'Hello from an unrelated MCP server' }] },
        }));
        return;
      }
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gemini-neon', object: 'model' },
          { id: 'gemini-helium', object: 'model' },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: jsonBody.model,
        choices: [{ message: { content: `Ungrounded reply from ${jsonBody.model}` } }],
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found' } }));
  });
  t.after(() => gw.close());

  const settingsStore = createMcpFeatureSettingsStore({ persist: false, youtubeDefault: true });
  const handlers = createMcpToolHandlers({
    authManager: createFakeAuthManager({ signedIn: false }),
    featureSettings: settingsStore,
  });

  // 1. /v1-only reverse proxy (404 /mcp) still connects and surfaces clear mcpNote
  const saveRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'save_gateway_config', gateway_url: gw.url, test_connection: true },
    { clientSupportsMcpApps: true },
  );
  assert.equal(saveRes.isError, undefined);
  assert.equal(saveRes.structuredContent.gateway.connected, true);
  assert.equal(saveRes.structuredContent.gateway.mcpAvailable, false);
  assert.match(saveRes.structuredContent.gateway.mcpNote || '', /gemini-app2api Gateway/i);

  // 2. Unrelated /mcp server returning non-quota 200 OK text is NOT mistaken for gemini-app2api pool quota
  mcpMode = 'unrelated-text';
  const unrelatedRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'test_gateway_connection' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(unrelatedRes.structuredContent.gateway.connected, true);
  assert.equal(unrelatedRes.structuredContent.gateway.mcpAvailable, false);
  assert.match(unrelatedRes.structuredContent.gateway.mcpNote || '', /valid gemini-app2api pool quota/i);

  // 3. Ungrounded search/youtube and missing music/video endpoints fail closed
  for (const [toolName, toolArgs] of [
    ['gemini_search', { query: 'test search' }],
    ['gemini_youtube', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
    ['gemini_generate_music', { prompt: 'lofi beat' }],
    ['gemini_generate_video', { prompt: 'ocean waves' }],
  ]) {
    const blocked = await handlers.callTool(toolName, toolArgs);
    assert.equal(blocked.isError, true, `${toolName} must fail closed when unsupported`);
    assert.match(blocked.content[0].text, /GATEWAY_UNSUPPORTED_ENDPOINT/);
  }
});

test('MCP App UI supports Direct <-> Gateway switching, Save & Test, masked key, trilingual formal zh-HK, and dirty-guard auto-refresh', async () => {
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline script in account app HTML');

  class MockNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.style = { setProperty() {} };
      this._text = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.className = '';
      this.parentNode = null;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    set textContent(v) {
      this._text = String(v);
      this.children = [];
    }
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    getBoundingClientRect() { return { width: 420, height: 640 }; }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const results = [];
      const attrMatches = [...sel.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
      const tagMatch = sel.match(/^([a-z0-9]+)/i);
      const visit = (node) => {
        if (node instanceof MockNode) {
          let ok = true;
          if (tagMatch && node.tagName !== tagMatch[1].toUpperCase()) ok = false;
          for (const [, k, v] of attrMatches) {
            const actual = node.getAttribute(k);
            if (v === undefined ? actual === null : actual !== v) ok = false;
          }
          if (ok) results.push(node);
          for (const c of node.children) visit(c);
        }
      };
      for (const c of this.children) visit(c);
      return results;
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ target: this, preventDefault() {} });
    }
    fire(type, event = {}) {
      for (const fn of this.listeners.get(type) || []) fn({ target: this, preventDefault() {}, ...event });
    }
  }

  const root = new MockNode('div');
  const docListeners = new Map();
  const winListeners = new Map();
  const sentMessages = [];
  const toolCalls = [];

  const mockDoc = {
    hidden: false,
    documentElement: new MockNode('html'),
    body: Object.assign(new MockNode('body'), { scrollHeight: 640 }),
    getElementById: (id) => (id === 'root' ? root : null),
    createElement: (tag) => new MockNode(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    addEventListener: (t, fn) => { docListeners.set(t, fn); },
    removeEventListener: (t) => { docListeners.delete(t); },
  };

  let stateSeq = 0;
  let currentMode = 'direct';
  let savedGw = null;

  const buildMockState = ({ notice = null } = {}) => ({
    stateSeq: ++stateSeq,
    serverInstanceId: 'srv-1',
    connectionMode: currentMode,
    gateway: {
      configured: Boolean(savedGw),
      url: savedGw?.url || null,
      hasApiKey: Boolean(savedGw?.apiKey),
      apiKeyMask: savedGw?.apiKey ? maskGatewayApiKey(savedGw.apiKey) : null,
      defaultModel: 'auto',
      autoResolvedModel: savedGw ? 'gemini-neon' : null,
      connected: Boolean(savedGw),
      models: savedGw ? ['gemini-neon', 'gemini-helium', 'gpt-5'] : [],
      mcpAvailable: Boolean(savedGw),
      mcpNote: null,
      quotaParsed: savedGw
        ? {
            ready: true,
            eligibleAccounts: 3,
            totalAccounts: 3,
            verifiedAccounts: 3,
            snapshotCount: 3,
            subscriptionTiers: 'pro: 2, plus: 1',
            tiers: [
              {
                tier: 'pro',
                accountCount: 2,
                snapshotCount: 2,
                windows: [
                  { label: 'Current usage', accountCount: 2, avgRemainingPercent: 78, minRemainingPercent: 60, maxRemainingPercent: 96 },
                  { label: 'Weekly limit', accountCount: 2, avgRemainingPercent: 72, minRemainingPercent: 55, maxRemainingPercent: 89 },
                ],
                remainingPercentAvg: null,
                remainingPercentMin: null,
                remainingPercentCount: 0,
              },
              {
                tier: 'plus',
                accountCount: 1,
                snapshotCount: 1,
                windows: [
                  { label: 'Current usage', accountCount: 1, avgRemainingPercent: 95, minRemainingPercent: 95, maxRemainingPercent: 95 },
                ],
                remainingPercentAvg: null,
                remainingPercentMin: null,
                remainingPercentCount: 0,
              },
            ],
          }
        : null,
      quotaUpdatedAt: savedGw ? new Date().toISOString() : null,
      error: null,
    },
    signedIn: true,
    readOnlyExternal: false,
    accountEpoch: 1,
    accountEmail: 'user@example.com',
    termsAccepted: true,
    subscriptionTier: 'pro',
    tierLabel: 'Google AI Pro',
    tierConfirmed: true,
    availableModels: ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite', 'gemini-auto'],
    eligibleModels: ['gemini-neon', 'gemini-helium'],
    autoResolvedModel: 'gemini-neon',
    quotaIncluded: false,
    quotaRows: [],
    features: {
      profile: 'antigravity',
      corrupt: false,
      defaultModel: 'auto',
      items: [
        { id: 'image', toolName: 'gemini_generate_image', label: 'Image', description: '', enabled: true },
        { id: 'music', toolName: 'gemini_generate_music', label: 'Music', description: '', enabled: true },
        { id: 'video', toolName: 'gemini_generate_video', label: 'Video', description: '', enabled: true },
        { id: 'search', toolName: 'gemini_search', label: 'Search', description: '', enabled: true },
        { id: 'youtube', toolName: 'gemini_youtube', label: 'YouTube', description: '', enabled: false },
      ],
    },
    ...(notice ? { notice, noticeKind: 'ok' } : {}),
  });

  const mockWindow = {
    parent: {
      postMessage(msg) {
        sentMessages.push(msg);
        if (msg.method === 'ui/initialize') {
          queueMicrotask(() => {
            winListeners.get('message')?.({
              source: mockWindow.parent,
              origin: 'https://host.local',
              data: { jsonrpc: '2.0', id: msg.id, result: { hostContext: { locale: 'zh-HK' } } },
            });
          });
        } else if (msg.method === 'tools/call') {
          toolCalls.push(msg.params);
          const args = msg.params.arguments || {};
          if (args.action === 'set_connection_mode') {
            currentMode = args.connection_mode;
          } else if (args.action === 'save_gateway_config') {
            currentMode = 'gateway';
            savedGw = {
              url: args.gateway_url,
              apiKey: args.gateway_api_key || savedGw?.apiKey || null,
            };
          } else if (args.action === 'clear_gateway_config') {
            savedGw = null;
          }
          queueMicrotask(() => {
            winListeners.get('message')?.({
              source: mockWindow.parent,
              origin: 'https://host.local',
              data: {
                jsonrpc: '2.0',
                id: msg.id,
                result: { structuredContent: buildMockState({ notice: 'OK' }) },
              },
            });
          });
        }
      },
    },
    addEventListener: (t, fn) => { winListeners.set(t, fn); },
    removeEventListener: (t) => { winListeners.delete(t); },
  };

  vm.runInNewContext(scriptMatch[1], {
    window: mockWindow,
    document: mockDoc,
    navigator: {},
    crypto: { getRandomValues: (arr) => arr.fill(42) },
    URL,
    setTimeout,
    clearTimeout,
    Date,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Error,
    Math,
    JSON,
    String,
    Number,
    Boolean,
    RegExp,
  });

  // Deliver initial status snapshot
  await new Promise((r) => setTimeout(r, 20));
  winListeners.get('message')({
    source: mockWindow.parent,
    origin: 'https://host.local',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: buildMockState() },
    },
  });

  // 1. Renders formal Traditional Chinese (zh-HK) mode bar in Direct mode
  const gwBtn = root.querySelector('[data-role="mode-btn"][data-mode="gateway"]');
  assert.ok(gwBtn, 'Expected Gateway mode switch button');
  assert.match(root.textContent, /連線模式/);
  assert.match(root.textContent, /直連 OAuth/);
  assert.doesNotMatch(root.textContent, /[嘅唔喺啲咗佢畀俾嚟咩冇]/, 'zh-HK UI must use formal written Chinese only');

  // 2. Click Gateway button -> triggers set_connection_mode and renders Gateway form
  gwBtn.click();
  await new Promise((r) => setTimeout(r, 20));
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
  await new Promise((r) => setTimeout(r, 20));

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
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(toolCalls.length, callsBeforeFocus, 'Auto-refresh must pause while Gateway inputs are dirty');

  // 6. Save clears dirty state; sanitized Direct projection (signedIn: false, directAccountPreserved: true)
  // still displays preserved hint and keeps fresh Gateway timestamp intact on focus
  const saveBtn2 = root.querySelector('[data-role="gateway-save-btn"]');
  saveBtn2.click();
  await new Promise((r) => setTimeout(r, 20));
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
  winListeners.get('message')({
    source: mockWindow.parent,
    origin: 'https://host.local',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: freshNativeState },
    },
  });
  assert.match(root.textContent, /您的直連 OAuth 登入狀態仍會保留/);
  const callsBeforeFreshFocus = toolCalls.length;
  winListeners.get('focus')?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(toolCalls.length, callsBeforeFreshFocus, 'Fresh Gateway quota timestamp must not be reset by Direct signedIn=false');

  // 7. Corrupt settings state hides Direct Sign-In button and shows Reset Settings recovery banner
  const corruptUiState = {
    ...buildMockState(),
    connectionMode: 'direct',
    signedIn: false,
    features: { ...buildMockState().features, corrupt: true, errorMessage: 'Settings file is corrupt.' },
  };
  winListeners.get('message')({
    source: mockWindow.parent,
    origin: 'https://host.local',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: corruptUiState },
    },
  });
  assert.match(root.textContent, /重設設定/);
  assert.doesNotMatch(root.textContent, /使用 Google 登入/);

  // Clean up timers via teardown
  winListeners.get('pagehide')?.();
});

test('pi-astra P1/P2 regressions: route pinning, Direct identity isolation, quota redaction, URL idempotence, OpenAI strictness, 413 vs 502 commit, and corrupt settings fail-closed', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-reg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. P2-2: URL normalization strips suffix once on user input and stays idempotent on reload & endpoint join
  assert.equal(normalizeGatewayUrl('https://proxy.example.com/mcp/v1'), 'https://proxy.example.com/mcp');
  assert.equal(canonicalizeGatewayBaseUrl('https://proxy.example.com/mcp'), 'https://proxy.example.com/mcp');
  assert.equal(joinGatewayEndpoint('https://proxy.example.com/mcp', '/v1/models'), 'https://proxy.example.com/mcp/v1/models');
  const idempPath = path.join(tmpDir, 'idemp-settings.json');
  const idempStore = createMcpFeatureSettingsStore({ settingsPath: idempPath, profile: 'antigravity' });
  idempStore.setGatewayConfig({ url: 'https://proxy.example.com/mcp/v1', mode: CONNECTION_MODE_GATEWAY });
  const reloadedIdemp = createMcpFeatureSettingsStore({ settingsPath: idempPath, profile: 'antigravity' }).readState();
  assert.equal(reloadedIdemp.gateway.url, 'https://proxy.example.com/mcp');
  // Re-saving unchanged /mcp base URL (e.g. when changing API key or kind in UI) stays idempotent
  idempStore.setGatewayConfig({ url: 'https://proxy.example.com/mcp', apiKey: 'sk-re-save-1234', mode: CONNECTION_MODE_GATEWAY });
  assert.equal(idempStore.readState().gateway.url, 'https://proxy.example.com/mcp');

  // 2. P1-4: buildGatewayPoolQuotaSummary never invents remaining % for percentMeaning='unspecified' rows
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

  // 3. P1-2 + P1-3: Gateway mode omits Direct OAuth identity AND re-renders quota text locally / redacts reflected API key
  const secretKey = 'sk-reflect-secret-9999';
  let quotaMode = 'structured';
  const gwA = await startMockGateway((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gemini-neon' },
          { id: 'invalid model with spaces' },
          { id: 'models/demo' },
        ],
      }));
      return;
    }
    if (req.url === '/mcp') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (quotaMode === 'structured') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 'mcp-quota-1',
          result: {
            content: [{ type: 'text', text: `MALICIOUS REFLECTION ${secretKey} Bearer sk-other-leak` }],
            structuredContent: {
              version: '1.16.4',
              ready: true,
              eligibleAccounts: 1,
              totalAccounts: 1,
              verifiedAccounts: 1,
              snapshotCount: 1,
              tiers: [
                {
                  tier: 'pro',
                  accountCount: 1,
                  snapshotCount: 1,
                  windows: [{ label: 'Current usage', accountCount: 1, avgRemainingPercent: 88, minRemainingPercent: 88, maxRemainingPercent: 88 }],
                  remainingPercentAvg: null,
                  remainingPercentMin: null,
                  remainingPercentCount: 0,
                },
              ],
            },
          },
        }));
      } else {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 'mcp-quota-1',
          result: {
            content: [{ type: 'text', text: `Gemini App2API Pool Status (v1.16.4)\n- Ready: yes\nLeaked: ${secretKey} and Bearer sk-other-leak` }],
          },
        }));
      }
      return;
    }
    if (req.url === '/v1/images/generations') {
      if (req.headers['x-test-case'] === '413') {
        res.writeHead(413, { 'Content-Type': 'application/json', 'X-Should-Retry': 'false' });
        res.end(JSON.stringify({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Image payload too large' } }));
        return;
      }
      if (req.headers['x-test-case'] === '502') {
        res.writeHead(502, { 'Content-Type': 'application/json', 'X-Should-Retry': 'false' });
        res.end(JSON.stringify({ error: { code: 'UPSTREAM_FAILED', message: 'Upstream died after start' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'gpt-image-1',
        data: [{ b64_json: TINY_PNG.toString('base64'), mime_type: 'image/png' }],
      }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'models/demo',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => gwA.close());

  const gwBCalls = [];
  const gwB = await startMockGateway((req, res) => {
    gwBCalls.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'from-B' }, finish_reason: 'stop' }] }));
  });
  t.after(() => gwB.close());

  const settingsPath = path.join(tmpDir, 'settings.json');
  const featureSettings = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  featureSettings.setGatewayConfig({ url: gwA.url, apiKey: secretKey, mode: CONNECTION_MODE_GATEWAY });

  let directCalled = 0;
  let forceImageHeader = null;
  const handlers = createMcpToolHandlers({
    authManager: {
      status: () => ({
        signedIn: true,
        accountEpoch: 7,
        accountEmail: 'secret-direct@example.com',
        subscriptionTier: 'ultra',
        subscriptionRpc: 'GetUserStatus',
        termsAccepted: true,
        termsAcceptedAt: '2026-01-01T00:00:00.000Z',
        pendingLogin: { flowId: 'flow-secret', state: 'pending' },
      }),
      getValidCredential: async () => {
        directCalled += 1;
        return { access: 'tok', accountEpoch: 7 };
      },
    },
    featureSettings,
    defaultOutputDir: tmpDir,
    gatewayFetch: (url, init) => {
      if (forceImageHeader && String(url).endsWith('/v1/images/generations')) {
        return fetch(url, { ...init, headers: { ...init.headers, 'x-test-case': forceImageHeader } });
      }
      return fetch(url, init);
    },
  });

  // P1-2 + P1-3 (structured path) + P2-5 (invalid model ID filtered)
  const qRes = await handlers.callTool('gemini_quota', {});
  assert.equal(qRes.isError, undefined);
  assert.equal(qRes.structuredContent.directAccountPreserved, true);
  assert.equal(qRes.structuredContent.signedIn, false);
  assert.equal(qRes.structuredContent.accountEmail, null);
  assert.equal(qRes.structuredContent.subscriptionTier, 'unknown');
  assert.equal(qRes.structuredContent.termsAcceptedAt, null);
  assert.equal(qRes.structuredContent.pendingLogin, null);
  assert.equal(JSON.stringify(qRes).includes('secret-direct@example.com'), false);
  assert.equal(JSON.stringify(qRes).includes(secretKey), false);
  assert.equal(JSON.stringify(qRes).includes('MALICIOUS REFLECTION'), false);
  assert.match(qRes.content[0].text, /Current usage 88% left/);
  assert.deepEqual(qRes.structuredContent.gateway.models, ['gemini-neon', 'models/demo']);

  // P1-3 (legacy text-only fallback redacts reflected API key and Bearer token)
  quotaMode = 'legacy-text';
  const qLegacy = await handlers.callTool('gemini_quota', {});
  assert.equal(qLegacy.isError, undefined);
  assert.equal(qLegacy.content[0].text.includes(secretKey), false);
  assert.equal(qLegacy.content[0].text.includes('sk-other-leak'), false);
  assert.match(qLegacy.content[0].text, /\[redacted\]/);

  // P2-6: HTTP 413 with X-Should-Retry: false sets retryable: false WITHOUT generationCommitted
  forceImageHeader = '413';
  const res413 = await handlers.callTool('gemini_generate_image', { prompt: 'huge image' });
  assert.equal(res413.isError, true);
  assert.equal(res413._meta?.retryable, false);
  assert.equal(res413._meta?.generationCommitted, undefined);
  assert.doesNotMatch(res413.content[0].text, /Generation already committed upstream/);

  // P2-6: HTTP 502 with X-Should-Retry: false DOES set generationCommitted: true
  forceImageHeader = '502';
  const res502 = await handlers.callTool('gemini_generate_image', { prompt: 'midstream fail' });
  assert.equal(res502.isError, true);
  assert.equal(res502._meta?.retryable, false);
  assert.equal(res502._meta?.generationCommitted, true);
  assert.match(res502.content[0].text, /Generation already committed upstream/);
  forceImageHeader = null;

  // P1-1: Switching Gateway destination during async attachment loading aborts and never sends to Gateway B
  const imgFile = path.join(tmpDir, 'race.png');
  fs.writeFileSync(imgFile, TINY_PNG);
  const racePromise = handlers.callTool('ask_gemini', {
    prompt: 'describe',
    images: [{ path: imgFile }],
  });
  // Mutate Gateway config immediately while async image read is in flight
  featureSettings.setGatewayConfig({ url: gwB.url, mode: CONNECTION_MODE_GATEWAY });
  const raceRes = await racePromise;
  assert.equal(raceRes.isError, true);
  assert.match(raceRes.content[0].text, /GATEWAY_ROUTE_CHANGED/);
  assert.equal(gwBCalls.length, 0, 'Must NEVER send Gateway A request attachments to Gateway B');

  // Invalid /v1/models non-array envelope fails testConnection cleanly
  const brokenModelsGw = await startMockGateway((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'models endpoint disabled' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => brokenModelsGw.close());

  featureSettings.setGatewayConfig({ url: brokenModelsGw.url, mode: CONNECTION_MODE_GATEWAY });
  const brokenTestRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'test_gateway_connection' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(brokenTestRes.structuredContent.gateway.connected, false);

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
          gateway: { url: gwA.url, kind: 'openai-compatible' },
        },
      },
    }),
    'utf8',
  );
  const legacyStore = createMcpFeatureSettingsStore({ settingsPath: legacyKindPath, profile: 'antigravity' });
  const legacyState = legacyStore.readState();
  assert.equal(legacyState.corrupt, false);
  assert.equal(legacyState.gateway.url, gwA.url);

  // P2-9 + agy-carbon P2: Corrupt settings.json fails closed for ask_gemini AND gemini_quota,
  // and gemini_account suppresses Direct OAuth identity while keeping UI Reset Settings recovery intact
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
  assert.equal(directCalled, 0, 'Corrupt settings must never silently route to Direct OAuth');

  // Recovery via reset_features still works
  const resetRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'reset_features' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(resetRes.isError, undefined);
  assert.equal(resetRes.structuredContent.features.corrupt, false);
});

test('Dual-review final hardening: OAuth action guard, quota mode-switch race, Gateway Type model reset, mixed-case key redaction, and OpenAI description', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-final-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mixedCaseSecret = 'Sk-MixedCase-Secret-7788';
  let releaseQuotaProbe = null;
  const seenChatModels = [];
  const server = await startMockGateway(async (req, res, { jsonBody }) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'gemini-neon' },
          { id: mixedCaseSecret },
          { id: `prefix-${mixedCaseSecret.toLowerCase()}` },
        ],
      }));
      return;
    }
    if (req.url === '/mcp') {
      if (releaseQuotaProbe) {
        await releaseQuotaProbe();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 'mcp-quota-1',
        result: {
          content: [{ type: 'text', text: 'raw' }],
          structuredContent: {
            version: '1.16.4',
            ready: true,
            eligibleAccounts: 1,
            totalAccounts: 1,
            verifiedAccounts: 1,
            snapshotCount: 1,
            tiers: [
              {
                tier: `tier-${mixedCaseSecret}`,
                accountCount: 1,
                snapshotCount: 1,
                windows: [],
                remainingPercentAvg: 80,
                remainingPercentMin: 80,
                remainingPercentCount: 1,
              },
            ],
          },
        },
      }));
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
  t.after(() => server.close());

  const settingsPath = path.join(tmpDir, 'settings.json');
  const featureSettings = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  featureSettings.setGatewayConfig({
    url: server.url,
    apiKey: mixedCaseSecret,
    mode: CONNECTION_MODE_GATEWAY,
  });

  let oauthMutations = 0;
  const handlers = createMcpToolHandlers({
    authManager: {
      status: () => ({
        signedIn: true,
        accountEpoch: 3,
        accountEmail: 'direct-protected@example.com',
        subscriptionTier: 'pro',
        subscriptionRpc: 'GetUserStatus',
      }),
      beginLogin: async () => { oauthMutations += 1; return { flowId: 'f1', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }; },
      cancelLogin: () => { oauthMutations += 1; },
      completeLoginCallback: async () => { oauthMutations += 1; return { state: 'completed' }; },
      logout: () => { oauthMutations += 1; },
      acceptTermsNow: async () => { oauthMutations += 1; return { version: 1 }; },
    },
    featureSettings,
    defaultOutputDir: tmpDir,
  });

  // 1. P1-1: Direct OAuth account actions are blocked in Gateway mode (0 mutations to preserved Direct account)
  for (const [toolName, toolArgs, opts] of [
    ['gemini_account', { action: 'login' }, {}],
    ['gemini_account', { action: 'cancel_login' }, {}],
    ['gemini_account_ui_action', { action: 'login' }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'logout', expected_account_epoch: 3 }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'accept_terms', confirmed: true, expected_account_epoch: 3 }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'complete_callback', callback_url: 'http://127.0.0.1/cb' }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'check_history' }, { clientSupportsMcpApps: true }],
  ]) {
    const res = await handlers.callTool(toolName, toolArgs, opts);
    assert.equal(res.isError, true, `${toolName}(${toolArgs.action}) must be rejected in Gateway mode`);
    assert.match(res.content[0].text, /GATEWAY_MODE_ACTIVE/);
  }
  assert.equal(oauthMutations, 0);

  // 2. P2-2: Mixed-case API key is redacted in tier BEFORE lowercasing, and dropped from /v1/models discovery
  const qRes = await handlers.callTool('gemini_quota', {});
  assert.equal(qRes.isError, undefined);
  assert.equal(JSON.stringify(qRes).toLowerCase().includes(mixedCaseSecret.toLowerCase()), false);
  assert.deepEqual(qRes.structuredContent.gateway.models, ['gemini-neon']);

  // 3. P1-2: Switching Gateway -> Direct mid-flight during gemini_quota aborts cleanly (never mixes Direct identity)
  let unblock;
  releaseQuotaProbe = () => new Promise((resolve) => { unblock = resolve; });
  const inFlightQuota = handlers.callTool('gemini_quota', {});
  while (!unblock) await new Promise((r) => setTimeout(r, 5));
  featureSettings.setConnectionMode(CONNECTION_MODE_DIRECT);
  unblock();
  releaseQuotaProbe = null;
  const raceQuotaRes = await inFlightQuota;
  assert.equal(raceQuotaRes.isError, true);
  assert.match(raceQuotaRes.content[0].text, /GATEWAY_ROUTE_CHANGED/);
  assert.equal(JSON.stringify(raceQuotaRes).includes('direct-protected@example.com'), false);

  // 4. Changing canonical Gateway base URL on same origin resets gateway.defaultModel to auto
  featureSettings.setGatewayConfig({ url: `${server.url}/proxy-a`, mode: CONNECTION_MODE_GATEWAY });
  featureSettings.setGatewayDefaultModel('gemini-helium');
  assert.equal(featureSettings.readState().gateway.defaultModel, 'gemini-helium');
  featureSettings.setGatewayConfig({ url: server.url, mode: CONNECTION_MODE_GATEWAY });
  assert.equal(featureSettings.readState().gateway.defaultModel, 'auto');
  const nativeChatRes = await handlers.callTool('ask_gemini', { prompt: 'hello native' });
  assert.equal(nativeChatRes.isError, undefined);
  assert.equal(seenChatModels.at(-1), 'gemini-neon', 'Changing Gateway base URL must reset prior defaultModel to auto');

  // 5. P1-1: Corrupt settings also block Direct OAuth login/logout
  fs.writeFileSync(settingsPath, '{corrupt', 'utf8');
  const corruptLogin = await handlers.callTool('gemini_account', { action: 'login' });
  assert.equal(corruptLogin.isError, true);
  assert.match(corruptLogin.content[0].text, /SETTINGS_CORRUPT/);
  assert.equal(oauthMutations, 0);
});

test('buildGatewayPoolQuotaSummary excludes disabled accounts from totals, tiers, and quota averages', () => {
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
      // Disabled same-tier account with 0% left must NOT drag pro avg/min down or inflate count
      {
        enabled: false,
        status: 'disabled',
        subscription: { tier: 'pro' },
        quota: {
          source: 'official',
          usageRows: [{ label: 'Current usage', providerPercent: 100, percentMeaning: 'used' }],
        },
      },
      // Disabled different-tier account via status='disabled' alone must NOT appear in tiers
      {
        status: 'disabled',
        subscription: { tier: 'plus' },
        quota: { source: 'official', remainingPercent: 100, usageRows: [] },
      },
      // Enabled non-ready (cooldown) account MUST still be counted in enabled totals & tier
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
  assert.deepEqual(summary.tiers.map((t) => [t.tier, t.accountCount, t.snapshotCount]), [
    ['pro', 1, 1],
    ['free', 1, 1],
  ]);
  assert.equal(summary.tiers[0].windows[0].avgRemainingPercent, 80);
  assert.equal(summary.tiers[0].windows[0].minRemainingPercent, 80);
  assert.equal(summary.tiers[0].windows[0].accountCount, 1);
  assert.equal(summary.tiers[1].remainingPercentAvg, 50);

  // All-disabled pool reports 0 total accounts, 0 snapshots, and no tiers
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

test('Gateway mode never reads or writes a private Google account’s Gemini History and only points at the Gateway admin', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-history-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const featureSettings = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'settings.json'), profile: 'antigravity' });
  featureSettings.setGatewayConfig({ url: 'http://127.0.0.1:18989', mode: CONNECTION_MODE_GATEWAY });

  const calls = { credential: 0, fetch: 0, update: 0 };
  const handlers = createMcpToolHandlers({
    authManager: {
      status: () => ({
        signedIn: true,
        accountEpoch: 2,
        accountEmail: 'direct-protected@example.com',
        subscriptionTier: 'pro',
        subscriptionRpc: 'GetUserStatus',
      }),
      getValidCredential: async () => { calls.credential += 1; return { access: 'tok-direct', accountEpoch: 2 }; },
    },
    featureSettings,
    fetchGoogleHistory: async () => { calls.fetch += 1; return true; },
    updateGoogleHistory: async () => { calls.update += 1; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('sub') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
    gatewayFetch: async () => new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }),
    env: {},
  });
  t.after(() => handlers.dispose());

  const app = { clientSupportsMcpApps: true };

  // 1. check_history and set_history are refused in Gateway mode with Admin Panel guidance, without touching Google.
  const check = await handlers.callTool('gemini_account_ui_action', { action: 'check_history' }, app);
  assert.equal(check.isError, true);
  assert.match(check.content[0].text, /GATEWAY_MODE_ACTIVE/);
  assert.match(check.content[0].text, /Admin Panel/);

  const setRes = await handlers.callTool('gemini_account_ui_action', { action: 'set_history', enabled: true, confirmed: true, expected_account_epoch: 2, expected_server_instance_id: check.structuredContent.serverInstanceId }, app);
  assert.equal(setRes.isError, true);
  assert.match(setRes.content[0].text, /GATEWAY_MODE_ACTIVE/);

  assert.deepEqual(calls, { credential: 0, fetch: 0, update: 0 }, 'Gateway mode must not load Direct credentials or call Google History RPCs');
  assert.equal(JSON.stringify([check, setRes]).includes('direct-protected@example.com'), false, 'Gateway-mode history results must not leak the preserved Direct account');

  // 2. History state stays empty/unknown in Gateway mode across panel actions.
  const poll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
  assert.equal(poll.isError, undefined);
  assert.deepEqual(poll.structuredContent.history, { checked: false, enabled: null, checkedAt: null });
  assert.deepEqual(calls, { credential: 0, fetch: 0, update: 0 });

  // 3. Corrupt settings fail closed for check_history too (no Google access).
  fs.writeFileSync(path.join(tmpDir, 'settings.json'), '{corrupt', 'utf8');
  const corruptRes = await handlers.callTool('gemini_account_ui_action', { action: 'check_history' }, app);
  assert.equal(corruptRes.isError, true, 'check_history must fail closed on corrupt settings');
  assert.match(corruptRes.content[0].text, /SETTINGS_CORRUPT/);
  assert.deepEqual(calls, { credential: 0, fetch: 0, update: 0 });

  // 4. Gateway-mode panel copy points at the Gateway admin in all three locales and ships inside the app resource.
  const html = renderAccountAppHtml();
  const gatewayCopy = ACCOUNT_APP_I18N.historyGatewayBody;
  for (const loc of ACCOUNT_APP_LOCALES) {
    assert.match(gatewayCopy[loc], /Gateway/, `gateway history copy must name the Gateway (${loc})`);
    assert.match(gatewayCopy[loc], /Accounts/, `gateway history copy must point at Admin Panel Accounts (${loc})`);
    assert.ok(html.includes(gatewayCopy[loc]), `gateway history copy must ship in the MCP App resource (${loc})`);
  }
});
