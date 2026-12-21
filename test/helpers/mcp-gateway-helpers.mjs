import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createAntigravityRoutingManager } from '../../extensions/mcp/antigravity-routing.js';
import { renderAccountAppHtml } from '../../extensions/mcp/account-app.js';
import { createMcpFeatureSettingsStore, maskGatewayApiKey } from '../../extensions/mcp/settings.js';
import { createMcpToolHandlers } from '../../extensions/mcp/tools.js';
import { buildGatewayPoolQuotaSummary, formatGatewayPoolQuotaSummary } from '../../src/gateway/mcp-core.mjs';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
export const TINY_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);
export const TINY_MP3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x00fake-mp3-payload', 'latin1');
export const TINY_MP4 = Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2fake-mp4', 'latin1');
export const TINY_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');

export const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** Create an isolated temporary directory cleaned up when the test finishes. */
export function makeTempDir(t, prefix = 'mcp-gw-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const sendJson = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

/** Start a local HTTP mock gateway server; auto-closes via t.after when TestContext is supplied. */
export function startMockGateway(t, handler) {
  assert.ok(t && typeof t.after === 'function', 'startMockGateway requires TestContext t');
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
      const gw = {
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => {
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      };
      t.after(() => gw.close());
      resolve(gw);
    });
  });
}

/** Build a fake authManager that tracks Direct OAuth calls and optional mutation attempts. */
export function createFakeAuthManager({
  signedIn = true,
  accountEpoch = 1,
  accountEmail = 'direct@example.com',
  subscriptionTier = 'pro',
  termsAcceptedAt = undefined,
  pendingLogin = null,
  throwOnCredential = true,
} = {}) {
  let getCredCalls = 0;
  let oauthMutations = 0;
  return {
    get getCredCalls() {
      return getCredCalls;
    },
    get oauthMutations() {
      return oauthMutations;
    },
    status() {
      return {
        signedIn,
        readOnlyExternal: false,
        accountEpoch,
        accountEmail: signedIn ? accountEmail : null,
        termsAccepted: true,
        termsVersion: 2,
        ...(termsAcceptedAt !== undefined ? { termsAcceptedAt } : {}),
        subscriptionTier,
        subscriptionRpc: 'GetUserStatus',
        pendingLogin,
        lastLoginOutcome: null,
      };
    },
    async getValidCredential() {
      getCredCalls += 1;
      if (throwOnCredential) {
        throw Object.assign(new Error('Direct OAuth must not be called in Gateway mode'), {
          code: 'UNEXPECTED_DIRECT_CALL',
        });
      }
      return { access: 'tok-direct', accountEpoch };
    },
    async beginLogin() {
      oauthMutations += 1;
      return { flowId: 'f1', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' };
    },
    cancelLogin() { oauthMutations += 1; },
    async completeLoginCallback() { oauthMutations += 1; return { state: 'completed' }; },
    logout() { oauthMutations += 1; },
    async acceptTermsNow() { oauthMutations += 1; return { version: 1 }; },
  };
}

/** Build an Antigravity routing manager isolated from host ~/.gemini and MDM admin_settings. */
export function createIsolatedAntigravityRoutingManager(dir) {
  return createAntigravityRoutingManager({
    configPath: path.join(dir, 'agy-config.json'),
    statePath: path.join(dir, 'agy-routing-state.json'),
    adminSettingsPath: path.join(dir, 'agy-admin-settings.json'),
    env: {},
  });
}

/** Create MCP tool handlers with isolated routing, bridge config, and env paths (never touching host ~/.gemini). */
export function createIsolatedMcpHandlers(t, opts = {}) {
  const dir = opts.dir ?? makeTempDir(t, 'mcp-gw-isolated-');
  const { dir: _ignoredDir, env: customEnv, ...rest } = opts;
  const isolatedEnv = {
    HOME: dir,
    GEMINI_HOME: path.join(dir, '.gemini'),
    GEMINI_MCP_HOME: path.join(dir, '.gemini-mcp'),
    ...(customEnv || {}),
  };
  const handlers = createMcpToolHandlers({
    authManager: rest.authManager ?? createFakeAuthManager(),
    featureSettings: rest.featureSettings ?? createMcpFeatureSettingsStore({ persist: false }),
    antigravityRoutingManager: rest.antigravityRoutingManager ?? createIsolatedAntigravityRoutingManager(dir),
    directBridgeConfigPath: rest.directBridgeConfigPath ?? path.join(dir, 'direct-bridge-config.json'),
    env: isolatedEnv,
    ...rest,
  });
  t.after(() => handlers.dispose?.());
  return handlers;
}

/** Sample pool quota summary + formatted text fixture for mock /mcp responses. */
export function buildSamplePoolQuotaPayload() {
  const input = {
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
  };
  return {
    structuredContent: buildGatewayPoolQuotaSummary(input),
    text: formatGatewayPoolQuotaSummary(input),
  };
}

/** Start the full E2E mock Gateway supporting /v1/models, /mcp, chat, search, youtube, image, music, and video. */
export async function startE2eMockGateway(t, { apiKey }) {
  const requests = [];
  let mcpEnabled = true;
  const gw = await startMockGateway(t, (req, res, { jsonBody }) => {
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || null,
      mcpProto: req.headers['mcp-protocol-version'] || null,
      body: jsonBody,
    });
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } });
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: [
          { id: 'gemini-neon', object: 'model' },
          { id: 'gemini-helium', object: 'model' },
          { id: 'claude-sonnet-4', object: 'model' },
        ],
      });
    }
    if (req.method === 'POST' && req.url === '/mcp') {
      if (!mcpEnabled) {
        return sendJson(res, 403, { error: { code: 'MCP_DISABLED', message: 'MCP endpoint disabled' } });
      }
      const pool = buildSamplePoolQuotaPayload();
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: jsonBody?.id ?? 1,
        result: { content: [{ type: 'text', text: pool.text }], structuredContent: pool.structuredContent },
      });
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const firstContent = jsonBody?.messages?.[0]?.content;
      if (firstContent === 'UPSTREAM_POOL_AUTH_FAIL') {
        return sendJson(res, 502, { error: { code: 'NATIVE_PERMISSION_OR_AUTH', message: 'Gateway pool account expired' } });
      }
      if (firstContent === 'BAD_NO_CHOICES') return sendJson(res, 200, { ok: true });
      if (firstContent === 'ARRAY_PARTS') {
        return sendJson(res, 200, {
          model: 'claude-sonnet-4',
          choices: [{ message: { content: [{ type: 'text', text: 'Part 1 ' }, { type: 'text', text: 'Part 2' }] } }],
        });
      }
      if (jsonBody?.native_search) {
        return sendJson(res, 200, {
          model: 'gemini-helium',
          choices: [{
            message: {
              content: 'Latest release summary.',
              annotations: [{ url_citation: { url: 'https://example.com/news', title: 'Example News' } }],
            },
          }],
        });
      }
      if (jsonBody?.native_youtube) {
        const missingEvidence = JSON.stringify(jsonBody.messages || []).includes('MISSING_YT_EVIDENCE');
        return sendJson(res, 200, {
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
        });
      }
      return sendJson(res, 200, {
        model: jsonBody?.model || 'gemini-neon',
        choices: [{ message: { content: `Answered via ${jsonBody?.model}` } }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      });
    }
    if (req.method === 'POST' && req.url === '/v1/images/generations') {
      if (jsonBody?.prompt?.includes('FAIL_COMMITTED')) {
        return sendJson(res, 502, { error: { code: 'GENERATED_IMAGE_DOWNLOAD_FAILED', message: 'Post-commit failure' } }, { 'X-Should-Retry': 'false' });
      }
      if (jsonBody?.prompt?.includes('TRUNCATED_200')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"data":[{"b64_json":"truncated');
        return;
      }
      return sendJson(res, 200, {
        model: jsonBody?.model || 'nano-banana',
        attribution: 'Nano Banana Gateway',
        data: [{ b64_json: TINY_PNG.toString('base64'), mime_type: 'image/png', width: 1, height: 1 }],
      });
    }
    if (req.method === 'POST' && req.url === '/v1/music/generations') {
      return sendJson(res, 200, {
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
      });
    }
    if (req.method === 'POST' && req.url === '/v1/videos/generations') {
      const isGif = jsonBody?.format === 'gif';
      return sendJson(res, 200, {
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
      });
    }
    return sendJson(res, 404, { error: { code: 'ENDPOINT_NOT_FOUND', message: 'Not found' } });
  });
  return {
    ...gw,
    requests,
    setMcpEnabled(val) { mcpEnabled = Boolean(val); },
  };
}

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

/** Run the MCP Account App inline script in a fake-DOM sandbox with automatic pagehide timer cleanup. */
export function createAccountAppHarness(t, { locale = 'zh-HK' } = {}) {
  const html = renderAccountAppHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline script in account app HTML');

  const root = new MockNode('div');
  const docListeners = new Map();
  const winListeners = new Map();
  const sentMessages = [];
  const toolCalls = [];

  t.after(() => winListeners.get('pagehide')?.());

  const mockDoc = {
    hidden: false,
    documentElement: new MockNode('html'),
    body: Object.assign(new MockNode('body'), { scrollHeight: 640 }),
    getElementById: (id) => (id === 'root' ? root : null),
    createElement: (tag) => new MockNode(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    addEventListener: (ev, fn) => { docListeners.set(ev, fn); },
    removeEventListener: (ev) => { docListeners.delete(ev); },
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
                tier: 'pro', accountCount: 2, snapshotCount: 2,
                windows: [
                  { label: 'Current usage', accountCount: 2, avgRemainingPercent: 78, minRemainingPercent: 60, maxRemainingPercent: 96 },
                  { label: 'Weekly limit', accountCount: 2, avgRemainingPercent: 72, minRemainingPercent: 55, maxRemainingPercent: 89 },
                ],
                remainingPercentAvg: null, remainingPercentMin: null, remainingPercentCount: 0,
              },
              {
                tier: 'plus', accountCount: 1, snapshotCount: 1,
                windows: [{ label: 'Current usage', accountCount: 1, avgRemainingPercent: 95, minRemainingPercent: 95, maxRemainingPercent: 95 }],
                remainingPercentAvg: null, remainingPercentMin: null, remainingPercentCount: 0,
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
    availableModels: ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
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

  const buildRoutingPayload = (enabled) => ({
    supported: true,
    enabled,
    managedByPlugin: enabled,
    externallyModified: false,
    unmanagedConflict: false,
    configCorrupt: false,
    canEnable: !enabled,
    urlEligible: true,
    hasGatewayApiKey: true,
    gatewayModeActive: enabled,
    ...(enabled ? { configuredUrl: 'http://127.0.0.1:49688', defaultModelId: 'gemini-neon' } : {}),
    modelIds: enabled ? ['gemini-neon', 'gemini-helium'] : [],
    overrides: { hasAdminSettings: false, envVars: [], hasHigherPrecedenceOverride: false },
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
              data: { jsonrpc: '2.0', id: msg.id, result: { hostContext: { locale } } },
            });
          });
        } else if (msg.method === 'tools/call') {
          toolCalls.push(msg.params);
          const args = msg.params.arguments || {};
          let customStructuredContent = null;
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
          } else if (args.action === 'enable_antigravity_routing') {
            customStructuredContent = {
              ...buildMockState({ notice: 'Configured' }),
              connectionMode: 'gateway',
              antigravityRouting: buildRoutingPayload(true),
            };
          } else if (args.action === 'disable_antigravity_routing') {
            customStructuredContent = {
              ...buildMockState({ notice: 'Restored' }),
              connectionMode: 'direct',
              antigravityRouting: buildRoutingPayload(false),
            };
          }
          queueMicrotask(() => {
            winListeners.get('message')?.({
              source: mockWindow.parent,
              origin: 'https://host.local',
              data: {
                jsonrpc: '2.0',
                id: msg.id,
                result: { structuredContent: customStructuredContent || buildMockState({ notice: 'OK' }) },
              },
            });
          });
        }
      },
    },
    addEventListener: (ev, fn) => { winListeners.set(ev, fn); },
    removeEventListener: (ev) => { winListeners.delete(ev); },
  };

  vm.runInNewContext(scriptMatch[1], {
    window: mockWindow, document: mockDoc, navigator: {},
    crypto: { getRandomValues: (arr) => arr.fill(42) },
    URL, setTimeout, clearTimeout, Date, Object, Array, Map, Set, Promise, Error, Math, JSON, String, Number, Boolean, RegExp,
  });

  const pushState = (structuredContent) => {
    winListeners.get('message')?.({
      source: mockWindow.parent,
      origin: 'https://host.local',
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent },
      },
    });
  };

  return {
    root,
    docListeners,
    winListeners,
    sentMessages,
    toolCalls,
    buildMockState,
    pushState,
  };
}
