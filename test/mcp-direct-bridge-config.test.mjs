import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DIRECT_BRIDGE_PORT,
  ensureDirectBridgeConfig,
  probeDirectBridge,
  readDirectBridgeConfig,
  resolveDirectBridgeConfigPath,
} from '../extensions/mcp/direct-bridge-config.js';
import { createDirectOpenAiBridge } from '../extensions/mcp/direct-bridge.js';
import { runMcpCli } from '../extensions/mcp/cli.js';
import {
  createRoutingFixture,
  makeMockAuthManager,
  makeMockOpenTurn,
  makeTempDir,
  startTestHttpServer,
  successTurn,
} from './helpers/mcp-direct-bridge-helpers.mjs';

test('direct-bridge-config: atomic 0600 creation, port updates, symlink/corrupt guards, and strict probe', async (t) => {
  const tmpDir = makeTempDir(t, 'mcp-bridge-cfg-');
  const configPath = resolveDirectBridgeConfigPath({ env: { GEMINI_MCP_HOME: tmpDir } });
  assert.equal(configPath, path.join(tmpDir, 'direct-bridge.json'));

  const created = ensureDirectBridgeConfig(configPath);
  assert.equal(created.version, 1);
  assert.equal(created.port, DEFAULT_DIRECT_BRIDGE_PORT);
  assert.match(created.apiKey, /^gab_[0-9a-f]{48}$/);
  assert.match(created.bridgeId, /^[0-9a-f]{32}$/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  }

  // Subsequent calls preserve apiKey and bridgeId
  const second = ensureDirectBridgeConfig(configPath);
  assert.equal(second.apiKey, created.apiKey);
  assert.equal(second.bridgeId, created.bridgeId);
  assert.equal(second.port, DEFAULT_DIRECT_BRIDGE_PORT);

  // Explicit --port updates port atomically while preserving apiKey and bridgeId
  const updated = ensureDirectBridgeConfig(configPath, { port: 49777 });
  assert.equal(updated.port, 49777);
  assert.equal(updated.apiKey, created.apiKey);
  assert.equal(updated.bridgeId, created.bridgeId);
  const onDisk = readDirectBridgeConfig(configPath);
  assert.equal(onDisk.port, 49777);
  assert.equal(onDisk.apiKey, created.apiKey);
  assert.equal(onDisk.bridgeId, created.bridgeId);

  // Symlink fails closed with DIRECT_BRIDGE_CONFIG_UNSAFE
  const targetFile = path.join(tmpDir, 'target.json');
  fs.writeFileSync(targetFile, JSON.stringify(created), 'utf8');
  const symlinkPath = path.join(tmpDir, 'symlink-bridge.json');
  fs.symlinkSync(targetFile, symlinkPath);
  assert.throws(() => readDirectBridgeConfig(symlinkPath), { code: 'DIRECT_BRIDGE_CONFIG_UNSAFE' });
  assert.throws(() => ensureDirectBridgeConfig(symlinkPath), { code: 'DIRECT_BRIDGE_CONFIG_UNSAFE' });

  // Broken JSON fails closed with DIRECT_BRIDGE_CONFIG_CORRUPT
  const corruptPath = path.join(tmpDir, 'corrupt-bridge.json');
  fs.writeFileSync(corruptPath, '{broken json', 'utf8');
  assert.throws(() => readDirectBridgeConfig(corruptPath), { code: 'DIRECT_BRIDGE_CONFIG_CORRUPT' });
  assert.throws(() => ensureDirectBridgeConfig(corruptPath), { code: 'DIRECT_BRIDGE_CONFIG_CORRUPT' });

  // probeDirectBridge treats unrelated HTTP server returning 200 on /health as portConflict: true (zero Bearer leak)
  const foreignAuthHeaders = [];
  const foreignServer = await startTestHttpServer(t, (req, res) => {
    foreignAuthHeaders.push(req.headers.authorization);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'unrelated-service', status: 'healthy' }));
  });

  const probeForeign = await probeDirectBridge({
    port: foreignServer.port,
    apiKey: created.apiKey,
    bridgeId: created.bridgeId,
  });
  assert.equal(probeForeign.running, false);
  assert.equal(probeForeign.portConflict, true);
  assert.deepEqual(foreignAuthHeaders, [undefined]);
  assert.equal(JSON.stringify(probeForeign).includes(created.apiKey), false);

  // P1-1: Zero-leak HMAC probe on foreign HTTP server with distinct sentinel credentials
  const receivedAuthHeaders = [];
  const foreignSrv = await startTestHttpServer(t, (req, res) => {
    receivedAuthHeaders.push(req.headers.authorization);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'foreign-http-service' }));
  });
  const foreignProbe = await probeDirectBridge({
    port: foreignSrv.port,
    apiKey: 'gab_zero_leak_probe_key_0001',
    bridgeId: '0123456789abcdef0123456789abcdef',
  });
  assert.equal(foreignProbe.running, false);
  assert.equal(foreignProbe.portConflict, true);
  assert.deepEqual(receivedAuthHeaders, [undefined]);

  // probeDirectBridge against a real bridge returns running: true without leaking apiKey
  const authManager = makeMockAuthManager({ tier: 'pro' });
  const bridge = createDirectOpenAiBridge({
    authManager,
    config: { ...created, port: 0 },
    openTurn: makeMockOpenTurn(() => successTurn()),
  });
  const startInfo = await bridge.start();
  t.after(() => bridge.stop());

  const probeLive = await probeDirectBridge({
    port: startInfo.port,
    apiKey: created.apiKey,
    bridgeId: created.bridgeId,
  });
  assert.equal(probeLive.running, true);
  assert.equal(probeLive.portConflict, false);
  assert.equal(probeLive.signedIn, true);
  assert.equal(probeLive.subscriptionTier, 'pro');
  assert.equal(JSON.stringify(probeLive).includes(created.apiKey), false);
});

test('CLI proxy, proxy status, and antigravity-routing enable --direct', async (t) => {
  const { bridgeConfigPath, agyConfigPath, runCli } = createRoutingFixture(t, {
    prefix: 'mcp-bridge-cli-',
    agyConfigFilename: 'agy-config.json',
    agyStateFilename: 'agy-state.json',
  });

  // 1. proxy status -> exit 1 when not configured
  const unconfiguredStatus = await runCli(['proxy', 'status']);
  assert.equal(unconfiguredStatus.code, 1);
  assert.deepEqual(JSON.parse(unconfiguredStatus.out), {
    running: false,
    configured: false,
    port: DEFAULT_DIRECT_BRIDGE_PORT,
  });

  // 2. antigravity-routing enable --direct fails closed (exit 1) when bridge not running
  const enableWhenStopped = await runCli(['antigravity-routing', 'enable', '--direct']);
  assert.equal(enableWhenStopped.code, 1);
  assert.match(enableWhenStopped.err, /not running/i);

  // 3. proxy --port 0 is rejected by CLI port validation (1024..65535), while proxy with ephemeral port 0 bridge wrapper starts & aborts cleanly with exit 0
  const invalidZeroPort = await runCli(['proxy', '--port', '0']);
  assert.equal(invalidZeroPort.code, 2);

  const authManager = makeMockAuthManager({ signedIn: true, tier: 'pro' });
  const ac = new AbortController();
  let cliOut = '';
  let cliErr = '';
  let resolvedPort = null;
  let markListening;
  const listeningReady = new Promise((r) => {
    markListening = r;
  });

  const proxyRunPromise = runMcpCli(['proxy', '--port', '49788'], {
    env: {},
    signal: ac.signal,
    directBridgeConfigPath: bridgeConfigPath,
    authManager,
    stdout: {
      write: (s) => {
        cliOut += s;
        const mListening = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(cliOut);
        if (mListening) {
          resolvedPort = Number(mListening[1]);
          markListening();
        }
      },
    },
    stderr: {
      write: (s) => {
        cliErr += s;
      },
    },
    createBridge: (opts) =>
      createDirectOpenAiBridge({
        ...opts,
        config: { ...opts.config, port: 0 },
        openTurn: makeMockOpenTurn(() => successTurn()),
      }),
  });

  await listeningReady;
  assert.ok(Number.isInteger(resolvedPort) && resolvedPort > 0);
  assert.equal(cliErr, '');

  // Verify --port 49788 was persisted to bridgeConfigPath and point a probe helper at resolvedPort
  const savedBridgeCfg = readDirectBridgeConfig(bridgeConfigPath);
  assert.equal(savedBridgeCfg.port, 49788);

  const probeOnActualPort = (cfg) => probeDirectBridge({ ...cfg, port: resolvedPort });

  // 4. proxy status -> exit 0 with sanitized JSON (zero apiKey/bridgeId) when running
  const runningStatus = await runCli(['proxy', 'status'], { probeBridge: probeOnActualPort });
  assert.equal(runningStatus.code, 0);
  const parsedStatus = JSON.parse(runningStatus.out);
  assert.equal(parsedStatus.running, true);
  assert.equal(parsedStatus.configured, true);
  assert.equal(parsedStatus.signedIn, true);
  assert.deepEqual(parsedStatus.routableModels, [
    'gemini-neon',
    'gemini-carbon',
    'gemini-helium',
    'gemini-auto',
  ]);
  assert.equal(runningStatus.out.includes(savedBridgeCfg.apiKey), false);
  assert.equal(runningStatus.out.includes(savedBridgeCfg.bridgeId), false);

  // 5. antigravity-routing enable --direct succeeds (exit 0) and writes config.json
  const enabledRes = await runCli(['antigravity-routing', 'enable', '--direct'], {
    probeBridge: probeOnActualPort,
  });
  assert.equal(enabledRes.code, 0);
  assert.match(enabledRes.out, /Local Direct Bridge/);

  const writtenAgyCfg = JSON.parse(fs.readFileSync(agyConfigPath, 'utf8'));
  assert.equal(writtenAgyCfg.gateway.enabled, true);
  assert.equal(writtenAgyCfg.gateway.url, `http://127.0.0.1:${resolvedPort}`);
  assert.equal(writtenAgyCfg.gateway.apiKey, savedBridgeCfg.apiKey);
  assert.equal(writtenAgyCfg.gateway.wireProtocol, 'openai');
  assert.deepEqual(
    writtenAgyCfg.models.list.map((entry) => entry.modelId),
    ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
  );

  // Abort signal stops proxy cleanly with exit 0
  ac.abort();
  const proxyExit = await proxyRunPromise;
  assert.equal(proxyExit, 0);

  // After abort, bridge is no longer reachable and `proxy status` returns exit 1 (configured: true, running: false)
  const probeAfterStop = await probeDirectBridge({
    port: resolvedPort,
    apiKey: savedBridgeCfg.apiKey,
    bridgeId: savedBridgeCfg.bridgeId,
  });
  assert.equal(probeAfterStop.running, false);

  const stoppedStatus = await runCli(['proxy', 'status'], { probeBridge: probeOnActualPort });
  assert.equal(stoppedStatus.code, 1);
  const stoppedJson = JSON.parse(stoppedStatus.out);
  assert.equal(stoppedJson.running, false);
  assert.equal(stoppedJson.configured, true);
  assert.equal(stoppedStatus.out.includes(savedBridgeCfg.apiKey), false);
  assert.equal(stoppedStatus.out.includes(savedBridgeCfg.bridgeId), false);
});
