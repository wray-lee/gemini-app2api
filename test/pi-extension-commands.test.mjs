import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { varintField as v } from '../native-wire/protobuf.mjs';
import { MODELS } from '../extensions/pi/provider.js';
import {
  buildNativeFrame,
  buildUsagePayload,
  collectStream,
  createTempDir,
  installIsolatedPiHome,
  makeCommandUiContext,
  makeTurn,
  registerTestExtension,
} from './helpers/pi-extension-helpers.mjs';

installIsolatedPiHome();

test('/gemini-quota command fetches token via modelRegistry and formats usage rows', async () => {
  const notifications = [];
  const usagePayload = buildUsagePayload([
    [0.35, '5-hour limit'],
    [0.1, 'Weekly limit'],
  ]);

  const { registeredProvider, commands } = registerTestExtension({
    fetchGoogleUsageInfo: async (token) => {
      assert.equal(token, 'registry-scoped-token');
      return { payload: usagePayload };
    },
  });

  assert.equal(registeredProvider.id, 'gemini-app');
  assert.equal(MODELS.length, 4);
  assert.ok(commands.has('gemini-quota'));

  await commands.get('gemini-quota').handler('', {
    modelRegistry: {
      getApiKeyForProvider: async (id) => {
        assert.equal(id, 'gemini-app');
        return 'registry-scoped-token';
      },
    },
    ui: { notify: (msg, level) => notifications.push({ msg, level }) },
  });

  const finalNotice = notifications.at(-1);
  assert.equal(finalNotice.level, 'info');
  assert.match(finalNotice.msg, /5-hour limit: 65% remaining \(35% used\)/);
  assert.match(finalNotice.msg, /Weekly limit: 90% remaining \(10% used\)/);
});

test('/gemini-quota displays detected subscription tier header alongside usage rows', async () => {
  const notifications = [];
  let tierVarint = 1; // Free
  const usagePayload = buildUsagePayload([[0.2, '5-hour limit']]);

  const { commands } = registerTestExtension({
    fetchGoogleUsageInfo: async () => ({ payload: usagePayload }),
    fetchGoogleSubscription: async () => ({ payload: v(21, tierVarint) }),
  });

  await commands.get('gemini-quota').handler('', makeCommandUiContext({ notices: notifications }));
  assert.match(notifications.at(-1).msg, /Gemini Subscription: Free \(available models: gemini-auto\)/);
  assert.match(notifications.at(-1).msg, /5-hour limit: 80% remaining \(20% used\)/);

  tierVarint = 2; // AI Pro
  await commands.get('gemini-quota').handler('', makeCommandUiContext({ notices: notifications }));
  assert.match(notifications.at(-1).msg, /Gemini Subscription: AI Pro/);

  // QUOTA_AUTH_REJECTED surfaces Google Workspace / managed-account guidance (#63 parity)
  const { commands: errCommands } = registerTestExtension({
    fetchGoogleUsageInfo: async () => {
      throw Object.assign(new Error('HTTP 403'), { code: 'QUOTA_AUTH_REJECTED', status: 403 });
    },
  });
  const errNotices = [];
  await errCommands.get('gemini-quota').handler('', makeCommandUiContext({ notices: errNotices }));
  assert.equal(errNotices.at(-1).level, 'error');
  assert.match(errNotices.at(-1).msg, /QUOTA_AUTH_REJECTED/);
  assert.match(errNotices.at(-1).msg, /Google Workspace or managed accounts/);
  assert.match(errNotices.at(-1).msg, /\/login gemini-app/);
});

test('Pi CLI offline smoke test loads ./extensions/pi and registers gemini-app models without network', (t) => {
  const piCheck = spawnSync('pi', ['--version'], { encoding: 'utf8' });
  if (piCheck.status !== 0) {
    t.skip('pi CLI not available on PATH');
    return;
  }

  const tempDir = createTempDir(t, 'pi-ext-smoke-');
  const agentDir = path.join(tempDir, 'agent');
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(agentDir, 'auth.json'),
    JSON.stringify({
      'gemini-app': {
        type: 'oauth',
        refresh: 'fixture-refresh-token',
        access: 'fixture-access-token',
        expires: 9999999999999,
      },
    }),
    { mode: 0o600 },
  );

  const extPath = path.resolve(import.meta.dirname, '../extensions/pi');
  const result = spawnSync('pi', ['--no-extensions', '-e', extPath, '--list-models', 'gemini-app'], {
    cwd: tempDir,
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      HOME: tempDir,
      USERPROFILE: tempDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: '1',
    },
  });

  assert.equal(result.status, 0, `pi --list-models failed: ${result.stderr}`);
  assert.match(result.stdout, /gemini-neon/);
  assert.match(result.stdout, /gemini-carbon/);
  assert.match(result.stdout, /gemini-helium/);
  assert.doesNotMatch(result.stdout, /gemini-flash-lite/);
  assert.match(result.stdout, /gemini-auto/);
});

test('registerGeminiAppExtension streams end-to-end when transcript helpers are undefined (pi-ai < 0.99 / GooeyPi)', async () => {
  const openTurnBodies = [];
  const { registeredProvider } = registerTestExtension({
    createAssistantMessageEventStream: undefined,
    getCurrentSystemPrompt: undefined,
    getCurrentTools: undefined,
    toToolDeclaration: undefined,
    openTurn: (_token, config) => {
      openTurnBodies.push(config);
      return makeTurn([
        { type: 'frame', bytes: buildNativeFrame('Legacy host OK', { mode: 1, complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    },
  });

  const model = registeredProvider.models.find((m) => m.id === 'gemini-helium');
  const stream = registeredProvider.api.streamSimple(
    model,
    {
      systemPrompt: 'Legacy host system prompt',
      tools: [{ name: 'ls', description: 'List directory', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'list cwd', timestamp: 1 }],
    },
    { apiKey: 'fixture-token' },
  );

  const { events, finalMsg } = await collectStream(stream);
  assert.equal(finalMsg.stopReason, 'stop');
  assert.equal(finalMsg.content[0].text, 'Legacy host OK');
  assert.ok(typeof finalMsg.durationMs === 'number' && finalMsg.durationMs >= 0);
  assert.deepEqual(events.map((e) => e.type), ['start', 'text_start', 'text_delta', 'text_end', 'done']);
  assert.equal(openTurnBodies.length, 1);
  assert.match(openTurnBodies[0].messages[0].content, /Legacy host system prompt/);
  assert.match(openTurnBodies[0].messages[0].content, /ls/);
});

test('registerGeminiAppExtension falls back to 2-arg registerProvider(id, config) and OAuth adapter when createProvider is undefined', async () => {
  const notifications = [];
  const promptCalls = [];

  const { registeredByName } = registerTestExtension({
    createProvider: undefined,
    createAssistantMessageEventStream: undefined,
    auth: {
      name: 'Google Gemini App',
      login: async (interaction) => {
        interaction.notify({ type: 'auth_url', url: 'https://accounts.example.test/auth', instructions: 'Open link' });
        interaction.notify({ type: 'progress', message: 'Waiting for sign-in...' });
        const manualCode = await interaction.prompt({ type: 'manual_code', message: 'Paste redirect URL' });
        const textInput = await interaction.prompt({ type: 'text', message: 'Enter extra info', placeholder: 'optional' });
        assert.equal(manualCode, 'manual-callback-url');
        assert.equal(textInput, 'text-value');
        return { type: 'oauth', refresh: 'r-1', access: 'a-1', expires: 12345 };
      },
      refresh: async (cred) => ({ ...cred, access: 'a-refreshed', expires: 67890 }),
    },
    openTurn: () =>
      makeTurn([
        { type: 'frame', bytes: buildNativeFrame('2-arg host reply', { mode: 1, complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
  });

  assert.equal(registeredByName.length, 1);
  const { id, config } = registeredByName[0];
  assert.equal(id, 'gemini-app');
  assert.equal(config.api, 'gemini-app-api');
  assert.equal(config.models.length, 4);
  assert.equal(config.oauth.getApiKey({ access: 'cred-token' }), 'cred-token');

  const cred = await config.oauth.login({
    onAuth: (info) => notifications.push({ kind: 'auth', ...info }),
    onProgress: (message) => notifications.push({ kind: 'progress', message }),
    onManualCodeInput: async () => { promptCalls.push('manual'); return 'manual-callback-url'; },
    onPrompt: async (p) => { promptCalls.push(`prompt:${p.message}`); return 'text-value'; },
  });
  assert.equal(cred.access, 'a-1');
  assert.deepEqual(promptCalls, ['manual', 'prompt:Enter extra info']);
  assert.deepEqual(notifications, [
    { kind: 'auth', url: 'https://accounts.example.test/auth', instructions: 'Open link' },
    { kind: 'progress', message: 'Waiting for sign-in...' },
  ]);

  const refreshed = await config.oauth.refreshToken(cred);
  assert.equal(refreshed.access, 'a-refreshed');

  const result = await config
    .streamSimple(
      config.models.find((m) => m.id === 'gemini-helium'),
      { systemPrompt: '2-arg sys', messages: [{ role: 'user', content: 'hello', timestamp: 1 }] },
      { apiKey: 'fixture-token' },
    )
    .result();
  assert.equal(result.stopReason, 'stop');
  assert.equal(result.content[0].text, '2-arg host reply');
});

test('/gemini-history is read-only (ON/OFF/Unknown) and rejects write actions', async () => {
  const notices = [];
  const stderrChunks = [];
  const fakeStderr = { isTTY: true, write: (chunk) => { stderrChunks.push(String(chunk)); return true; } };
  const calls = [];
  let value = true;
  let failRead = null;
  let token = 'history-token';

  const { registeredProvider, commands } = registerTestExtension({
    env: {},
    stderr: fakeStderr,
    fetchGoogleHistory: async (tk, opts) => {
      calls.push(['read', tk, opts?.timeoutMs]);
      if (failRead) throw failRead;
      return value;
    },
  });

  assert.ok(registeredProvider);
  assert.ok(commands.has('gemini-history'));
  const cmd = commands.get('gemini-history');
  const uiCtx = (overrides = {}) => ({
    hasUI: true,
    modelRegistry: { getApiKeyForProvider: async (id) => { assert.equal(id, 'gemini-app'); return token; } },
    ui: { notify: (msg, level) => notices.push({ msg, level }) },
    ...overrides,
  });

  await cmd.handler('', uiCtx());
  assert.equal(notices.at(-1).level, 'info');
  assert.match(notices.at(-1).msg, /Gemini History: ON/);
  value = false;
  await cmd.handler('status', uiCtx());
  assert.equal(notices.at(-1).level, 'warning');
  assert.match(notices.at(-1).msg, /Gemini History: OFF/);
  assert.match(notices.at(-1).msg, /forces Auto model selection/);
  assert.match(notices.at(-1).msg, /myactivity\.google\.com\/product\/gemini/);
  value = null;
  await cmd.handler('status', uiCtx());
  assert.equal(notices.at(-1).level, 'info');
  assert.match(notices.at(-1).msg, /Gemini History: Unknown/);
  assert.deepEqual(calls, [['read', 'history-token', 10000], ['read', 'history-token', 10000], ['read', 'history-token', 10000]]);

  calls.length = 0;
  for (const arg of ['on', 'off', 'yes please']) {
    await cmd.handler(arg, uiCtx());
    assert.equal(notices.at(-1).level, 'warning');
    assert.match(notices.at(-1).msg, /Usage: \/gemini-history \[status\] \(read-only/);
  }
  assert.deepEqual(calls, []);

  value = false;
  await cmd.handler('status', {
    hasUI: false,
    modelRegistry: uiCtx().modelRegistry,
    ui: { notify: () => { throw new Error('must not notify without UI'); } },
  });
  assert.match(stderrChunks.at(-1), /Gemini History: OFF/);

  failRead = Object.assign(new Error('PRIVATE_UPSTREAM_SECRET'), { code: 'INVALID_HISTORY_PREFERENCE' });
  await cmd.handler('status', uiCtx());
  assert.match(notices.at(-1).msg, /Gemini History: Unknown/);
  assert.match(notices.at(-1).msg, /INVALID_HISTORY_PREFERENCE/);
  assert.doesNotMatch(notices.at(-1).msg, /PRIVATE_UPSTREAM_SECRET/);
  failRead = null;

  calls.length = 0;
  token = null;
  await cmd.handler('status', uiCtx());
  assert.match(notices.at(-1).msg, /No active Gemini App token/);
  assert.deepEqual(calls, []);
});

test('pi-gemini-app ordinary explicit-model turns stay silent (no unsolicited history notice)', async () => {
  const stderrChunks = [];
  const fakeStderr = { isTTY: true, write: (chunk) => { stderrChunks.push(String(chunk)); return true; } };
  const { registeredByName } = registerTestExtension({
    createProvider: undefined,
    env: {},
    stderr: fakeStderr,
    openTurn: (_token, config) =>
      makeTurn([
        { type: 'frame', bytes: buildNativeFrame('clean model text', { mode: config?.modeCategory ?? 6, complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
  });
  const providerConfig = registeredByName[0].config;
  const model = providerConfig.models.find((item) => item.id === 'gemini-neon');
  const first = await providerConfig.streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] }, { apiKey: 'fixture-token' }).result();
  assert.equal(first.stopReason, 'stop');
  assert.deepEqual(first.content, [{ type: 'text', text: 'clean model text' }]);
  assert.deepEqual(stderrChunks, []);
});
