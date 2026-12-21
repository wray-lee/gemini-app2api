import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
  createMcpFeatureSettingsStore,
} from '../extensions/mcp/settings.js';
import { ACCOUNT_APP_I18N, ACCOUNT_APP_LOCALES, renderAccountAppHtml } from '../extensions/mcp/account-app.js';
import {
  TINY_GIF,
  TINY_MP3,
  TINY_MP4,
  TINY_PDF,
  TINY_PNG,
  createFakeAuthManager,
  createIsolatedMcpHandlers,
  makeTempDir,
  sendJson,
  startE2eMockGateway,
  startMockGateway,
  tick,
} from './helpers/mcp-gateway-helpers.mjs';

test('Gateway Mode routes ask_gemini, search, youtube, image, music, video, and quota end-to-end with local file bridges', async (t) => {
  const dir = makeTempDir(t, 'mcp-gw-e2e-');
  const refImgPath = path.join(dir, 'ref.png');
  const refPdfPath = path.join(dir, 'doc.pdf');
  fs.writeFileSync(refImgPath, TINY_PNG);
  fs.writeFileSync(refPdfPath, TINY_PDF);

  const apiKey = 'sk-gateway-test-key-4321';
  const mockGw = await startE2eMockGateway(t, { apiKey });
  const { requests } = mockGw;

  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath: path.join(dir, 'settings.json'),
    profile: 'antigravity',
    youtubeDefault: true,
  });
  const authManager = createFakeAuthManager({ signedIn: true });
  const handlers = createIsolatedMcpHandlers(t, {
    dir,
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

  // 4. Custom Gateway models, array content parts, missing choices, and upstream auth error non-misattribution
  const customModelRes = await handlers.callTool('ask_gemini', { prompt: 'Hello custom', model: 'claude-sonnet-4' });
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

  // 5. gemini_search & gemini_youtube
  const searchRes = await handlers.callTool('gemini_search', { query: 'latest news' });
  assert.equal(searchRes.isError, undefined);
  assert.match(searchRes.content[0].text, /Latest release summary/);
  assert.match(searchRes.content[0].text, /https:\/\/example\.com\/news/);
  assert.equal(searchRes._meta.citations, 1);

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

  // 6. Image, music, and video generation with local file bridges + committed error propagation
  const imgOut = path.join(dir, 'generated.png');
  const imgRes = await handlers.callTool('gemini_generate_image', {
    prompt: 'A glowing prism',
    aspect_ratio: '16:9',
    images: [{ path: refImgPath }],
    output_path: imgOut,
  });
  assert.equal(imgRes.isError, undefined);
  assert.deepEqual(fs.readFileSync(imgOut), TINY_PNG);
  const imgReq = requests.find((r) => r.url === '/v1/images/generations');
  assert.equal(imgReq.body.output_path, undefined);
  assert.equal(imgReq.body.model, undefined, 'Omitting args.model should let Gateway pick pool default');
  assert.match(imgReq.body.images[0], /^data:image\/png;base64,/);

  for (const prompt of ['FAIL_COMMITTED', 'TRUNCATED_200']) {
    const errRes = await handlers.callTool('gemini_generate_image', { prompt });
    assert.equal(errRes.isError, true);
    assert.equal(errRes._meta?.generationCommitted, true);
    assert.equal(errRes._meta?.retryable, false);
  }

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
  const gifRes = await handlers.callTool('gemini_generate_video', { prompt: 'Looping neon wave', format: 'gif', output_path: gifOut });
  assert.equal(gifRes.isError, undefined);
  assert.deepEqual(fs.readFileSync(gifOut), TINY_GIF);
  assert.equal(gifRes.content[1]?.type, 'image');
  assert.equal(gifRes.content[1]?.mimeType, 'image/gif');

  await handlers.runGeminiGenerateVideo({ prompt: 'Model test', model: 'veo-3' }, { allowModel: true });
  assert.equal(requests.at(-1).url, '/v1/videos/generations');
  assert.equal(requests.at(-1).body.model, 'veo-3');

  // 7. gemini_quota and UI refresh_quota with /mcp enabled, disabled, and unreachable
  const quotaRes = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaRes.isError, undefined);
  assert.match(quotaRes.content[0].text, /Eligible accounts: 3 \/ 4/);
  assert.equal(quotaRes._meta.mcpAvailable, true);

  const uiRefreshRes = await handlers.callTool('gemini_account_ui_action', { action: 'refresh_quota' }, { clientSupportsMcpApps: true });
  assert.equal(uiRefreshRes.isError, undefined);
  assert.equal(uiRefreshRes.structuredContent.gateway.connected, true);

  mockGw.setMcpEnabled(false);
  const quotaNoMcp = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaNoMcp.isError, undefined);
  assert.equal(quotaNoMcp._meta.mcpAvailable, false);
  assert.match(quotaNoMcp.content[0].text, /Connected \(3 model\(s\) via \/v1\/models\)/);

  await mockGw.close();
  const downRes = await handlers.callTool('gemini_quota', {});
  assert.equal(downRes.isError, true);
  assert.match(downRes.content[0].text, /GATEWAY_UNREACHABLE/);
  const pollAfterDown = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  assert.equal(pollAfterDown.structuredContent.gateway.connected, false);
  assert.match(pollAfterDown.structuredContent.gateway.error || '', /GATEWAY_UNREACHABLE/);
  assert.equal(authManager.getCredCalls, 0);
});

test('Gateway Mode refuses HTTP redirects, never leaks API key on 401, and degrades cleanly on unavailable/ungrounded endpoints', async (t) => {
  const secretKey = 'sk-never-leak-this-secret-key';
  let sawRedirectTarget = false;
  const targetServer = await startMockGateway(t, (_req, res) => {
    sawRedirectTarget = true;
    sendJson(res, 200, { data: [] });
  });

  let mode = 'redirect';
  const gwServer = await startMockGateway(t, (req, res, { jsonBody }) => {
    if (mode === 'redirect') {
      res.writeHead(302, { Location: `${targetServer.url}/v1/models` });
      res.end();
      return;
    }
    if (mode === '401') {
      return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: `Bad key: ${secretKey}` } });
    }
    if (req.url === '/mcp') {
      if (mode === 'mcp-404') return sendJson(res, 404, { error: { message: 'Not found' } });
      return sendJson(res, 200, { jsonrpc: '2.0', id: 'mcp-quota-1', result: { content: [{ type: 'text', text: 'Hello from an unrelated MCP server' }] } });
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      return sendJson(res, 200, { object: 'list', data: [{ id: 'gemini-neon', object: 'model' }, { id: 'gemini-helium', object: 'model' }] });
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      return sendJson(res, 200, { model: jsonBody.model, choices: [{ message: { content: `Ungrounded reply from ${jsonBody.model}` } }] });
    }
    return sendJson(res, 404, { error: { message: 'Not found' } });
  });

  const settingsStore = createMcpFeatureSettingsStore({ persist: false, youtubeDefault: true });
  settingsStore.setGatewayConfig({ url: gwServer.url, apiKey: secretKey, mode: CONNECTION_MODE_GATEWAY });
  const handlers = createIsolatedMcpHandlers(t, {
    authManager: createFakeAuthManager({ signedIn: false }),
    featureSettings: settingsStore,
  });

  const redirRes = await handlers.callTool('gemini_quota', {});
  assert.equal(redirRes.isError, true);
  assert.equal(sawRedirectTarget, false);

  mode = '401';
  const authErrRes = await handlers.callTool('gemini_quota', {});
  assert.equal(authErrRes.isError, true);
  assert.match(authErrRes.content[0].text, /GATEWAY_AUTH_FAILED/);
  assert.equal(authErrRes.content[0].text.includes(secretKey), false);

  mode = 'mcp-404';
  const saveRes = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'save_gateway_config', gateway_url: gwServer.url, clear_api_key: true, test_connection: true },
    { clientSupportsMcpApps: true },
  );
  assert.equal(saveRes.isError, undefined);
  assert.equal(saveRes.structuredContent.gateway.connected, true);
  assert.equal(saveRes.structuredContent.gateway.mcpAvailable, false);
  assert.match(saveRes.structuredContent.gateway.mcpNote || '', /gemini-app2api Gateway/i);

  mode = 'mcp-unrelated';
  const unrelatedRes = await handlers.callTool('gemini_account_ui_action', { action: 'test_gateway_connection' }, { clientSupportsMcpApps: true });
  assert.equal(unrelatedRes.structuredContent.gateway.connected, true);
  assert.equal(unrelatedRes.structuredContent.gateway.mcpAvailable, false);
  assert.match(unrelatedRes.structuredContent.gateway.mcpNote || '', /valid gemini-app2api pool quota/i);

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

test('Route pinning, Direct identity isolation, quota redaction, 413 vs 502 commit, OAuth guards, and mixed-case key protection', async (t) => {
  const tmpDir = makeTempDir(t, 'mcp-gw-reg-');
  const secretKey = 'Sk-MixedCase-Secret-9999';
  let quotaMode = 'structured';
  let releaseQuotaProbe = null;

  const gwA = await startMockGateway(t, async (req, res) => {
    if (req.url === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: [
          { id: 'gemini-neon' },
          { id: 'invalid model with spaces' },
          { id: 'models/demo' },
          { id: secretKey },
          { id: `prefix-${secretKey.toLowerCase()}` },
        ],
      });
    }
    if (req.url === '/mcp') {
      if (releaseQuotaProbe) await releaseQuotaProbe();
      if (quotaMode === 'structured') {
        return sendJson(res, 200, {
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
              tiers: [{
                tier: `pro-${secretKey}`,
                accountCount: 1,
                snapshotCount: 1,
                windows: [{ label: 'Current usage', accountCount: 1, avgRemainingPercent: 88, minRemainingPercent: 88, maxRemainingPercent: 88 }],
                remainingPercentAvg: null,
                remainingPercentMin: null,
                remainingPercentCount: 0,
              }],
            },
          },
        });
      }
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: 'mcp-quota-1',
        result: { content: [{ type: 'text', text: `Gemini App2API Pool Status (v1.16.4)\n- Ready: yes\nLeaked: ${secretKey} and Bearer sk-other-leak` }] },
      });
    }
    if (req.url === '/v1/images/generations') {
      if (req.headers['x-test-case'] === '413') {
        return sendJson(res, 413, { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Image payload too large' } }, { 'X-Should-Retry': 'false' });
      }
      if (req.headers['x-test-case'] === '502') {
        return sendJson(res, 502, { error: { code: 'UPSTREAM_FAILED', message: 'Upstream died after start' } }, { 'X-Should-Retry': 'false' });
      }
      return sendJson(res, 200, { model: 'gpt-image-1', data: [{ b64_json: TINY_PNG.toString('base64'), mime_type: 'image/png' }] });
    }
    return sendJson(res, 404, {});
  });

  const gwBCalls = [];
  const gwB = await startMockGateway(t, (req, res) => {
    gwBCalls.push(req.url);
    sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: 'from-B' }, finish_reason: 'stop' }] });
  });

  const brokenModelsGw = await startMockGateway(t, (req, res) => {
    if (req.url === '/v1/models') return sendJson(res, 200, { error: { message: 'models endpoint disabled' } });
    return sendJson(res, 404, {});
  });

  const featureSettings = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'settings.json'), profile: 'antigravity' });
  featureSettings.setGatewayConfig({ url: gwA.url, apiKey: secretKey, mode: CONNECTION_MODE_GATEWAY });

  const authManager = createFakeAuthManager({
    signedIn: true,
    accountEpoch: 7,
    accountEmail: 'secret-direct@example.com',
    subscriptionTier: 'ultra',
    termsAcceptedAt: '2026-01-01T00:00:00.000Z',
    pendingLogin: { flowId: 'flow-secret', state: 'pending' },
    throwOnCredential: false,
  });

  let forceImageHeader = null;
  const handlers = createIsolatedMcpHandlers(t, {
    dir: tmpDir,
    authManager,
    featureSettings,
    defaultOutputDir: tmpDir,
    gatewayFetch: (url, init) => (
      forceImageHeader && String(url).endsWith('/v1/images/generations')
        ? fetch(url, { ...init, headers: { ...init.headers, 'x-test-case': forceImageHeader } })
        : fetch(url, init)
    ),
  });

  // Direct OAuth actions are blocked in Gateway mode
  for (const [toolName, toolArgs, opts] of [
    ['gemini_account', { action: 'login' }, {}],
    ['gemini_account', { action: 'cancel_login' }, {}],
    ['gemini_account_ui_action', { action: 'login' }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'logout', expected_account_epoch: 7 }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'accept_terms', confirmed: true, expected_account_epoch: 7 }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'complete_callback', callback_url: 'http://127.0.0.1/cb' }, { clientSupportsMcpApps: true }],
    ['gemini_account_ui_action', { action: 'check_history' }, { clientSupportsMcpApps: true }],
  ]) {
    const res = await handlers.callTool(toolName, toolArgs, opts);
    assert.equal(res.isError, true, `${toolName}(${toolArgs.action}) must be rejected in Gateway mode`);
    assert.match(res.content[0].text, /GATEWAY_MODE_ACTIVE/);
  }
  assert.equal(authManager.oauthMutations, 0);

  // Direct identity isolation + mixed-case secret redaction + invalid/secret model filtering
  const qRes = await handlers.callTool('gemini_quota', {});
  assert.equal(qRes.isError, undefined);
  assert.equal(qRes.structuredContent.directAccountPreserved, true);
  assert.equal(qRes.structuredContent.signedIn, false);
  assert.equal(qRes.structuredContent.accountEmail, null);
  assert.equal(qRes.structuredContent.subscriptionTier, 'unknown');
  assert.equal(qRes.structuredContent.termsAcceptedAt, null);
  assert.equal(qRes.structuredContent.pendingLogin, null);
  const serializedQuota = JSON.stringify(qRes);
  assert.equal(serializedQuota.includes('secret-direct@example.com'), false);
  assert.equal(serializedQuota.toLowerCase().includes(secretKey.toLowerCase()), false);
  assert.equal(serializedQuota.includes('MALICIOUS REFLECTION'), false);
  assert.match(qRes.content[0].text, /Current usage 88% left/);
  assert.deepEqual(qRes.structuredContent.gateway.models, ['gemini-neon', 'models/demo']);

  // Legacy text-only fallback redacts reflected API key and Bearer token
  quotaMode = 'legacy-text';
  const qLegacy = await handlers.callTool('gemini_quota', {});
  assert.equal(qLegacy.isError, undefined);
  assert.equal(qLegacy.content[0].text.includes(secretKey), false);
  assert.equal(qLegacy.content[0].text.includes('sk-other-leak'), false);
  assert.match(qLegacy.content[0].text, /\[redacted\]/);

  // HTTP 413 vs 502 with X-Should-Retry: false
  forceImageHeader = '413';
  const res413 = await handlers.callTool('gemini_generate_image', { prompt: 'huge image' });
  assert.equal(res413.isError, true);
  assert.equal(res413._meta?.retryable, false);
  assert.equal(res413._meta?.generationCommitted, undefined);
  assert.doesNotMatch(res413.content[0].text, /Generation already committed upstream/);

  forceImageHeader = '502';
  const res502 = await handlers.callTool('gemini_generate_image', { prompt: 'midstream fail' });
  assert.equal(res502.isError, true);
  assert.equal(res502._meta?.retryable, false);
  assert.equal(res502._meta?.generationCommitted, true);
  assert.match(res502.content[0].text, /Generation already committed upstream/);
  forceImageHeader = null;

  // Switching Gateway destination during async attachment load aborts before sending to Gateway B
  const imgFile = path.join(tmpDir, 'race.png');
  fs.writeFileSync(imgFile, TINY_PNG);
  const racePromise = handlers.callTool('ask_gemini', { prompt: 'describe', images: [{ path: imgFile }] });
  featureSettings.setGatewayConfig({ url: gwB.url, mode: CONNECTION_MODE_GATEWAY });
  const raceRes = await racePromise;
  assert.equal(raceRes.isError, true);
  assert.match(raceRes.content[0].text, /GATEWAY_ROUTE_CHANGED/);
  assert.equal(gwBCalls.length, 0, 'Must NEVER send Gateway A request attachments to Gateway B');

  // Switching Gateway -> Direct mid-flight during gemini_quota aborts cleanly
  featureSettings.setGatewayConfig({ url: gwA.url, apiKey: secretKey, mode: CONNECTION_MODE_GATEWAY });
  let unblock;
  releaseQuotaProbe = () => new Promise((resolve) => { unblock = resolve; });
  const inFlightQuota = handlers.callTool('gemini_quota', {});
  while (!unblock) await tick(5);
  featureSettings.setConnectionMode(CONNECTION_MODE_DIRECT);
  unblock();
  releaseQuotaProbe = null;
  const raceQuotaRes = await inFlightQuota;
  assert.equal(raceQuotaRes.isError, true);
  assert.match(raceQuotaRes.content[0].text, /GATEWAY_ROUTE_CHANGED/);
  assert.equal(JSON.stringify(raceQuotaRes).includes('secret-direct@example.com'), false);

  // Invalid /v1/models non-array envelope fails testConnection cleanly
  featureSettings.setGatewayConfig({ url: brokenModelsGw.url, mode: CONNECTION_MODE_GATEWAY });
  const brokenTestRes = await handlers.callTool('gemini_account_ui_action', { action: 'test_gateway_connection' }, { clientSupportsMcpApps: true });
  assert.equal(brokenTestRes.structuredContent.gateway.connected, false);
});

test('Gateway mode never reads or writes a private Google account’s Gemini History and only points at the Gateway admin', async (t) => {
  const tmpDir = makeTempDir(t, 'mcp-gw-history-');
  const featureSettings = createMcpFeatureSettingsStore({ settingsPath: path.join(tmpDir, 'settings.json'), profile: 'antigravity' });
  featureSettings.setGatewayConfig({ url: 'http://127.0.0.1:18989', mode: CONNECTION_MODE_GATEWAY });

  const calls = { credential: 0, fetch: 0, update: 0 };
  const handlers = createIsolatedMcpHandlers(t, {
    dir: tmpDir,
    authManager: {
      status: () => ({ signedIn: true, accountEpoch: 2, accountEmail: 'direct-protected@example.com', subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }),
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

  const app = { clientSupportsMcpApps: true };
  const check = await handlers.callTool('gemini_account_ui_action', { action: 'check_history' }, app);
  assert.equal(check.isError, true);
  assert.match(check.content[0].text, /GATEWAY_MODE_ACTIVE/);
  assert.match(check.content[0].text, /Admin Panel/);

  const setRes = await handlers.callTool('gemini_account_ui_action', {
    action: 'set_history',
    enabled: true,
    confirmed: true,
    expected_account_epoch: 2,
    expected_server_instance_id: check.structuredContent.serverInstanceId,
  }, app);
  assert.equal(setRes.isError, true);
  assert.match(setRes.content[0].text, /GATEWAY_MODE_ACTIVE/);
  assert.deepEqual(calls, { credential: 0, fetch: 0, update: 0 });
  assert.equal(JSON.stringify([check, setRes]).includes('direct-protected@example.com'), false);

  const poll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, app);
  assert.equal(poll.isError, undefined);
  assert.deepEqual(poll.structuredContent.history, { checked: false, enabled: null, checkedAt: null });
  assert.deepEqual(calls, { credential: 0, fetch: 0, update: 0 });

  fs.writeFileSync(path.join(tmpDir, 'settings.json'), '{corrupt', 'utf8');
  const corruptRes = await handlers.callTool('gemini_account_ui_action', { action: 'check_history' }, app);
  assert.equal(corruptRes.isError, true);
  assert.match(corruptRes.content[0].text, /SETTINGS_CORRUPT/);
  assert.deepEqual(calls, { credential: 0, fetch: 0, update: 0 });

  const html = renderAccountAppHtml();
  for (const loc of ACCOUNT_APP_LOCALES) {
    assert.match(ACCOUNT_APP_I18N.historyGatewayBody[loc], /Gateway/);
    assert.match(ACCOUNT_APP_I18N.historyGatewayBody[loc], /Accounts/);
    assert.ok(html.includes(ACCOUNT_APP_I18N.historyGatewayBody[loc]));
  }
});
