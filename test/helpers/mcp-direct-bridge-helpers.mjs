import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createAntigravityRoutingManager } from '../../extensions/mcp/antigravity-routing.js';
import { runMcpCli } from '../../extensions/mcp/cli.js';
import { createDirectOpenAiBridge } from '../../extensions/mcp/direct-bridge.js';
import { createMcpFeatureSettingsStore } from '../../extensions/mcp/settings.js';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';

export function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function buildTextFrame(
  text,
  {
    mode = 3,
    thinking = 2,
    attribution = mode === 3
      ? 'Used 4 Neon High model'
      : mode === 8
        ? 'Used 4 Carbon High model'
        : mode === 1
          ? 'Used 4 Hydrogen High model'
          : null,
    conversationId = 'synthetic-conv-1',
  } = {},
) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, m(2, m(1, Buffer.from(text)))),
        m(2, m(1, Buffer.from(conversationId))),
        v(9, 1),
        v(11, 0),
        ...(typeof attribution === 'string' ? [m(30, Buffer.from(attribution))] : []),
        v(31, 0),
        ...(mode !== null && mode !== undefined ? [v(41, mode)] : []),
        ...(thinking !== null && thinking !== undefined ? [v(42, thinking)] : []),
      ]),
    ),
  );
}

export function buildContinuationFrame(conversationId = 'synthetic-conv-1', token = 'tok-1') {
  return m(
    1014,
    m(1, Buffer.concat([m(1, Buffer.from(conversationId)), m(2, Buffer.from(token))])),
  );
}

export function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined
        ? null
        : typeof body === 'string'
          ? body
          : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload !== null
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export function makeMockAuthManager({
  signedIn = true,
  tier = 'pro',
  subscriptionRpc = 'GetUserStatus',
  accountEmail = 'sentinel-user@example.invalid',
  accessToken = 'sentinel-access-token-001',
  accountEpoch = 1,
  authPath = undefined,
  onStatus = null,
  onGetValidCredential = null,
} = {}) {
  const state = {
    signedIn,
    tier,
    subscriptionRpc,
    accountEmail,
    accessToken,
    accountEpoch,
  };
  const credentialCalls = [];
  return {
    state,
    credentialCalls,
    ...(authPath ? { authPath } : {}),
    status() {
      if (onStatus) onStatus(state);
      return {
        signedIn: state.signedIn,
        subscriptionTier: state.tier,
        subscriptionRpc: state.subscriptionRpc,
        accountEmail: state.signedIn ? state.accountEmail : null,
        accountEpoch: state.accountEpoch,
      };
    },
    async getValidCredential(opts = {}) {
      credentialCalls.push({
        forceRefresh: Boolean(opts?.forceRefresh),
        expectedAccountEpoch: opts?.expectedAccountEpoch,
      });
      if (onGetValidCredential) {
        return await onGetValidCredential(opts, state);
      }
      if (!state.signedIn) {
        throw Object.assign(new Error('Sign in required'), { code: 'MCP_AUTH_REQUIRED', status: 401 });
      }
      return {
        access: opts?.forceRefresh ? `${state.accessToken}-refreshed` : state.accessToken,
        subscriptionTier: state.tier,
        subscriptionRpc: state.subscriptionRpc,
        accountEpoch: state.accountEpoch,
      };
    },
  };
}

export function makeMockOpenTurn(handler) {
  const calls = [];
  const openTurn = (token, options) => {
    calls.push({ token, options });
    return handler(token, options, calls.length);
  };
  openTurn.calls = calls;
  return openTurn;
}

export function successTurn({
  text = 'Hello from synthetic Gemini',
  mode = 3,
  thinking = 2,
  attribution,
  conversationId = 'synthetic-conv-1',
  includeContinuation = true,
  chunks = null,
} = {}) {
  return {
    events: {
      async *[Symbol.asyncIterator]() {
        if (Array.isArray(chunks) && chunks.length > 0) {
          for (const chunkText of chunks) {
            yield {
              type: 'frame',
              bytes: buildTextFrame(chunkText, { mode, thinking, attribution, conversationId }),
            };
          }
        } else {
          yield {
            type: 'frame',
            bytes: buildTextFrame(text, { mode, thinking, attribution, conversationId }),
          };
        }
        if (includeContinuation) {
          yield {
            type: 'frame',
            bytes: buildContinuationFrame(conversationId, 'tok-1'),
          };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      },
    },
    cancel() {},
  };
}

export async function allocateEphemeralPort() {
  const srv = http.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

export async function waitForCondition(fn, { timeoutMs = 1500, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await fn());
}

export async function startTestHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { server, port, url: `http://127.0.0.1:${port}` };
}

export function createOfflineBridgeFactory(turnHandler = () => successTurn()) {
  return (opts) =>
    createDirectOpenAiBridge({
      ...opts,
      openTurn: makeMockOpenTurn(turnHandler),
    });
}

export function createRoutingFixture(
  t,
  {
    prefix = 'mcp-bridge-',
    agyConfigFilename = 'config.json',
    agyStateFilename = 'routing-state.json',
    initialAgyConfig = { plugins: { enabled: ['agy-gemini-app'] } },
    connectionMode = null,
  } = {},
) {
  const tmpDir = makeTempDir(t, prefix);
  const bridgeConfigPath = path.join(tmpDir, 'direct-bridge.json');
  const agyConfigPath = path.join(tmpDir, agyConfigFilename);
  const agyStatePath = path.join(tmpDir, agyStateFilename);
  const adminSettingsPath = path.join(tmpDir, 'no-admin.json');
  fs.writeFileSync(agyConfigPath, JSON.stringify(initialAgyConfig, null, 2), 'utf8');

  const routingManager = createAntigravityRoutingManager({
    configPath: agyConfigPath,
    statePath: agyStatePath,
    adminSettingsPath,
    env: {},
  });

  let settingsStore = null;
  if (connectionMode) {
    settingsStore = createMcpFeatureSettingsStore({
      settingsPath: path.join(tmpDir, 'settings.json'),
      profile: 'antigravity',
    });
    settingsStore.setConnectionMode(connectionMode);
  }

  const runCli = async (argv, extraOpts = {}) => {
    let out = '';
    let err = '';
    const code = await runMcpCli(argv, {
      env: {},
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      directBridgeConfigPath: bridgeConfigPath,
      antigravityRoutingManager: routingManager,
      ...extraOpts,
    });
    return { code, out, err };
  };

  return {
    tmpDir,
    bridgeConfigPath,
    agyConfigPath,
    agyStatePath,
    adminSettingsPath,
    initialAgyConfig,
    routingManager,
    settingsStore,
    runCli,
  };
}

export async function createMockGatewayServer(t) {
  return startTestHttpServer(t, (req, res) => {
    if (req.url?.endsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gemini-neon' }, { id: 'gemini-auto' }] }));
      return;
    }
    if (req.url?.endsWith('/mcp')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'mcp-1',
          result: {
            content: [{ type: 'text', text: 'Ready' }],
            structuredContent: {
              version: '1.18.0',
              ready: true,
              eligibleAccounts: 1,
              totalAccounts: 1,
              verifiedAccounts: 1,
              snapshotCount: 0,
              tiers: [],
              routableModels: ['gemini-neon', 'gemini-auto'],
            },
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
}
