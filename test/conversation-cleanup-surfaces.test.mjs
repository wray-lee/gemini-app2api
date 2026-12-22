import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {
  DELETE_CONVERSATION_RPC,
  LIST_CONVERSATIONS_RPC,
  clearAllNativeConversations,
} from '../src/gateway/native-conversation-cleanup.mjs';
import { runGeminiCli } from '../extensions/cli/cli.js';
import { runMcpCli } from '../extensions/mcp/cli.js';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import { createMcpDispatcher } from '../src/gateway/mcp-core.mjs';
import { registerGeminiAppExtension } from '../extensions/pi/provider.js';
import { createGeminiStreamHandler } from '../extensions/pi/stream.js';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { createGeminiAppOpenClawPlugin } from '../extensions/openclaw/index.js';
import {
  bufSink,
  fakeH2Connect,
  encodeListResp,
  makeFrame1014,
  makeFrame1003,
  createMcpAuthMock,
  createGatewayCleanupHarness,
  TestPiStream,
} from './helpers/conversation-cleanup-helpers.mjs';

test('Human-only surfaces: CLI, MCP CLI, MCP App-only UI action, Pi, and OpenClaw /gemini-clear-chats', async (t) => {
  const authMock = createMcpAuthMock();
  let cliClears = 0;
  const cliClearFn = async () => { cliClears += 1; return { ok: true, discovered: 2, attempted: 2, deleted: 2, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null }; };
  const s1 = bufSink(); const e1 = bufSink();
  assert.equal(await runGeminiCli(['conversations', 'clear-all'], { authManager: authMock, stdin: { isTTY: false }, stdout: s1.stream, stderr: e1.stream, clearAllConversations: cliClearFn }), 2);
  assert.equal(cliClears, 0);
  const s2 = bufSink(); const e2 = bufSink();
  assert.equal(await runGeminiCli(['conversations', 'clear-all', '--yes', '--json'], { authManager: authMock, stdin: { isTTY: false }, stdout: s2.stream, stderr: e2.stream, clearAllConversations: cliClearFn }), 0);
  assert.equal(JSON.parse(s2.text()).deleted, 2);

  let mcpClears = 0;
  const mcpClearFn = async () => { mcpClears += 1; return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null }; };
  const ms1 = bufSink(); const me1 = bufSink();
  assert.equal(await runMcpCli(['conversations', 'clear-all'], { authManager: authMock, stdin: { isTTY: false }, stdout: ms1.stream, stderr: me1.stream, clearAllConversations: mcpClearFn }), 2);
  assert.equal(mcpClears, 0);
  const ms2 = bufSink(); const me2 = bufSink();
  assert.equal(await runMcpCli(['conversations', 'clear-all', '--yes', '--json'], { authManager: authMock, stdin: { isTTY: false }, stdout: ms2.stream, stderr: me2.stream, clearAllConversations: mcpClearFn }), 0);
  assert.equal(JSON.parse(ms2.text()).deleted, 1);

  const handlers = createMcpToolHandlers({
    authManager: authMock,
    clearAllConversations: async () => ({ ok: true, discovered: 4, attempted: 4, deleted: 4, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null }),
  });
  t.after(() => handlers.dispose());
  const modelTools = (await createMcpDispatcher({ toolHandlers: handlers }).handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).result.tools;
  assert.equal(modelTools.some((tool) => tool.name === 'gemini_account_ui_action'), false);
  const acctDef = handlers.getTools().find((tool) => tool.name === 'gemini_account');
  assert.equal(acctDef.inputSchema.properties.action.enum.includes('clear_all_conversations'), false);
  assert.equal((await handlers.callTool('gemini_account', { action: 'clear_all_conversations' })).isError, true);
  assert.equal((await handlers.callTool('gemini_account_ui_action', { action: 'clear_all_conversations', confirmed: true })).isError, true);
  const uiPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  const srvId = uiPoll.structuredContent.serverInstanceId;
  assert.equal((await handlers.callTool('gemini_account_ui_action', { action: 'clear_all_conversations', expected_account_epoch: 2, expected_server_instance_id: srvId }, { clientSupportsMcpApps: true })).isError, true);
  const uiOk = await handlers.callTool('gemini_account_ui_action', { action: 'clear_all_conversations', confirmed: true, expected_account_epoch: 2, expected_server_instance_id: srvId }, { clientSupportsMcpApps: true });
  assert.equal(uiOk.isError, undefined);
  assert.match(uiOk.content[0].text, /deleted 4/);

  const piCmds = new Map();
  let piCleared = 0;
  registerGeminiAppExtension(
    { registerProvider() {}, registerCommand(n, s) { piCmds.set(n, s); } },
    { listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'p1' }], truncated: false }), clearAllNativeConversations: async () => { piCleared += 1; return { ok: true, deleted: 1, failed: 0, remaining: 0, verified: true }; } },
  );
  const piNotices = [];
  const piCtx = { modelRegistry: { getApiKeyForProvider: async () => 'tok_pi' }, ui: { notify: (m, l) => piNotices.push({ m, l }) } };
  await piCmds.get('gemini-clear-chats').handler('', piCtx);
  assert.equal(piCleared, 0);
  assert.match(piNotices.at(-1).m, /--confirm/);
  await piCmds.get('gemini-clear-chats').handler('--confirm', piCtx);
  assert.equal(piCleared, 1);

  const ocCmds = [];
  let ocCleared = 0;
  createGeminiAppOpenClawPlugin({
    listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'o1' }, { conversationId: 'o2' }], truncated: false }),
    clearAllNativeConversations: async () => { ocCleared += 1; return { ok: true, discovered: 2, deleted: 2, failed: 0, remaining: 0, verified: true }; },
  }).register({ registerProvider() {}, registerCommand: (c) => ocCmds.push(c) });
  const ocClear = ocCmds.find((c) => c.name === 'gemini-clear-chats');
  const preview = await ocClear.handler({ token: 'tok_oc', args: '' });
  assert.equal(ocCleared, 0);
  assert.match(preview.text, /DANGER: Found 2/);
  const executed = await ocClear.handler({ token: 'tok_oc', args: 'confirm' });
  assert.equal(ocCleared, 1);
  assert.match(executed.text, /deleted=2/);
});

test('Regression: clearAllNativeConversations shouldSkipId and Gateway/MCP busy guards during active turns', async (t) => {
  const dynamicSkip = new Set();
  const deletedOrder = [];
  let listPass = 0;
  const connect = fakeH2Connect(async ({ path: rpcPath, body }) => {
    if (rpcPath === LIST_CONVERSATIONS_RPC) {
      listPass += 1;
      const ids = listPass === 1 ? ['c1', 'c2', 'c3'] : ['c2', 'c3'];
      return { frame: encodeListResp(ids.map((id) => ({ id }))) };
    }
    assert.equal(rpcPath, DELETE_CONVERSATION_RPC);
    const id = body.subarray(7).toString('utf8');
    if (id === 'c1') dynamicSkip.add('c3'); // becomes active before second batch
    deletedOrder.push(id);
    return { httpStatus: 200, grpcStatus: 0 };
  });
  const skipRes = await clearAllNativeConversations({
    getAccessToken: async () => 'tok_ok',
    excludeIds: ['c2'],
    shouldSkipId: (id) => dynamicSkip.has(id),
    concurrency: 1,
    delayMs: 0,
    connect,
  });
  assert.equal(skipRes.ok, true);
  assert.deepEqual(deletedOrder, ['c1']);
  assert.equal(skipRes.skippedActive, 2);
  assert.equal(skipRes.remaining, 0);

  // Gateway 409 ACCOUNT_BUSY while a non-temporary turn is in flight on acc-0
  let releaseTurn;
  let turnEntered;
  const turnEnteredPromise = new Promise((r) => { turnEntered = r; });
  const turnGate = new Promise((r) => { releaseTurn = r; });
  let gwClearCalls = 0;
  const { admin, chat } = await createGatewayCleanupHarness(t, {
    prefix: 'gw-busy-clear-',
    openTurn: () => ({
      events: (async function* () {
        turnEntered();
        await turnGate;
        yield makeFrame1003('Hi', 'conv-busy-1');
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    }),
    clearAllConversations: async () => {
      gwClearCalls += 1;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });

  const chatPromise = chat();
  await turnEnteredPromise;

  const busyRes = await admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true });
  assert.equal(busyRes.status, 409);
  assert.equal((await busyRes.json()).error.code, 'ACCOUNT_BUSY');
  assert.equal(gwClearCalls, 0);

  releaseTurn();
  const chatDone = await chatPromise;
  assert.equal(chatDone.status, 200);
  await chatDone.json();

  const okClear = await admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true });
  assert.equal(okClear.status, 200);
  assert.equal(gwClearCalls, 1);

  // MCP [CONVERSATIONS_BUSY] while a direct generation is active
  let mcpTurnEntered;
  let mcpReleaseTurn;
  const mcpEnteredPromise = new Promise((r) => { mcpTurnEntered = r; });
  const mcpGate = new Promise((r) => { mcpReleaseTurn = r; });
  let mcpClearCalls = 0;
  const handlers = createMcpToolHandlers({
    authManager: createMcpAuthMock(),
    openTurn: () => ({
      events: (async function* () {
        mcpTurnEntered();
        await mcpGate;
        yield makeFrame1003('Hi', 'conv-mcp-1');
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    }),
    clearAllConversations: async () => {
      mcpClearCalls += 1;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => handlers.dispose());
  const uiPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  const srvId = uiPoll.structuredContent.serverInstanceId;
  const askPromise = handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon' });
  await mcpEnteredPromise;
  const mcpBusy = await handlers.callTool(
    'gemini_account_ui_action',
    { action: 'clear_all_conversations', confirmed: true, expected_account_epoch: 2, expected_server_instance_id: srvId },
    { clientSupportsMcpApps: true },
  );
  assert.equal(mcpBusy.isError, true);
  assert.match(mcpBusy.content[0].text, /^\[CONVERSATIONS_BUSY\]/);
  assert.equal(mcpClearCalls, 0);
  mcpReleaseTurn();
  await askPromise;

  // MCP Clear ALL getAccessToken() must fail closed (return null) if route switches to Gateway while awaiting credentials.
  const baseSettings = createMcpFeatureSettingsStore({ persist: false });
  let mode = 'direct';
  const switchSettings = {
    ...baseSettings,
    readState: () => ({ ...baseSettings.readState(), connectionMode: mode }),
  };
  let observedPostSwitchToken = 'unset';
  let credCalls = 0;
  const switchHandlers = createMcpToolHandlers({
    authManager: {
      ...createMcpAuthMock(),
      getValidCredential: async () => {
        credCalls += 1;
        if (credCalls === 2) mode = 'gateway';
        return { access: 'tok-switch', accountEpoch: 2 };
      },
    },
    featureSettings: switchSettings,
    clearAllConversations: async ({ getAccessToken }) => {
      observedPostSwitchToken = await getAccessToken();
      return { ok: false, discovered: 0, attempted: 0, deleted: 0, skippedActive: 0, failed: 0, remaining: 0, verified: false, truncated: false, code: 'ACCOUNT_CHANGED' };
    },
  });
  t.after(() => switchHandlers.dispose());
  const swPoll = await switchHandlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  const swRes = await switchHandlers.callTool(
    'gemini_account_ui_action',
    { action: 'clear_all_conversations', confirmed: true, expected_account_epoch: 2, expected_server_instance_id: swPoll.structuredContent.serverInstanceId },
    { clientSupportsMcpApps: true },
  );
  assert.equal(observedPostSwitchToken, null);
  assert.equal(swRes.isError, true);
});

test('Regression P1-3: Clear ALL in flight blocks new non-temporary turns on Gateway account (ACCOUNT_CLEAR_IN_PROGRESS) and MCP Direct (CONVERSATIONS_BUSY)', async (t) => {
  // 1. Single-account Gateway: Clear ALL in flight rejects non-temporary turn with 503 ACCOUNT_CLEAR_IN_PROGRESS
  let clearEntered, releaseClear;
  const clearEnteredPromise = new Promise((r) => { clearEntered = r; });
  const clearGate = new Promise((r) => { releaseClear = r; });
  let openTurnCalls = 0;
  const gw1 = await createGatewayCleanupHarness(t, {
    prefix: 'gw-clear-blocks-turn-',
    openTurn: () => {
      openTurnCalls += 1;
      return {
        events: (async function* () {
          yield makeFrame1003('OK', 'conv-after-clear');
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
        cancel() {},
      };
    },
    clearAllConversations: async () => {
      clearEntered();
      await clearGate;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });

  const clearPromise = gw1.admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true });
  await clearEnteredPromise;

  const blockedRes = await gw1.chat();
  assert.equal(blockedRes.status, 503);
  assert.equal((await blockedRes.json()).error.code, 'ACCOUNT_CLEAR_IN_PROGRESS');
  assert.equal(openTurnCalls, 0);

  releaseClear();
  assert.equal((await clearPromise).status, 200);

  const okAfter = await gw1.chat();
  assert.equal(okAfter.status, 200);
  assert.equal(openTurnCalls, 1);

  // 2. Multi-account Gateway: while acc-0 is clearing, turns route to acc-1 without touching acc-0
  let clear2Entered, releaseClear2;
  const clear2EnteredPromise = new Promise((r) => { clear2Entered = r; });
  const clear2Gate = new Promise((r) => { releaseClear2 = r; });
  const seenTokens = [];
  const gw2 = await createGatewayCleanupHarness(t, {
    prefix: 'gw-clear-routes-away-',
    accountIds: ['acc-0', 'acc-1'],
    openTurn: (tok) => {
      seenTokens.push(tok);
      return {
        events: (async function* () {
          yield makeFrame1003('Routed', 'conv-acc-1');
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
        cancel() {},
      };
    },
    clearAllConversations: async () => {
      clear2Entered();
      await clear2Gate;
      return { ok: true, discovered: 0, attempted: 0, deleted: 0, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });

  const clear2Promise = gw2.admin('accounts/acc-0/conversations/clear-all', 'POST', { confirmed: true });
  await clear2EnteredPromise;

  const routedRes = await gw2.chat();
  assert.equal(routedRes.status, 200);
  assert.deepEqual(seenTokens, ['tok-rt1']);
  releaseClear2();
  await clear2Promise;

  // 3. MCP Direct: while Clear ALL is in flight, starting ask_gemini rejects with [CONVERSATIONS_BUSY]
  let mcpClearEntered, releaseMcpClear;
  const mcpClearEnteredPromise = new Promise((r) => { mcpClearEntered = r; });
  const mcpClearGate = new Promise((r) => { releaseMcpClear = r; });
  let mcpOpenCalls = 0;
  const handlers = createMcpToolHandlers({
    authManager: createMcpAuthMock(),
    openTurn: () => {
      mcpOpenCalls += 1;
      return { events: (async function* () { yield { type: 'end', httpStatus: 200, grpcStatus: 0 }; })(), cancel() {} };
    },
    clearAllConversations: async () => {
      mcpClearEntered();
      await mcpClearGate;
      return { ok: true, discovered: 1, attempted: 1, deleted: 1, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
    },
  });
  t.after(() => handlers.dispose());
  const uiPoll = await handlers.callTool('gemini_account_ui_action', { action: 'poll' }, { clientSupportsMcpApps: true });
  const srvId = uiPoll.structuredContent.serverInstanceId;
  const mcpClearPromise = handlers.callTool(
    'gemini_account_ui_action',
    { action: 'clear_all_conversations', confirmed: true, expected_account_epoch: 2, expected_server_instance_id: srvId },
    { clientSupportsMcpApps: true },
  );
  await mcpClearEnteredPromise;
  const busyAsk = await handlers.callTool('ask_gemini', { prompt: 'hi', model: 'gemini-neon' });
  assert.equal(busyAsk.isError, true);
  assert.match(busyAsk.content[0].text, /^\[CONVERSATIONS_BUSY\]/);
  assert.equal(mcpOpenCalls, 0);
  releaseMcpClear();
  await mcpClearPromise;
});

test('Regression P1-1: standalone Pi and OpenCode auto-delete never enqueue mismatched CONTINUATION_STALE_HANDLE or temporary gemini-auto conversation IDs', async () => {
  const scriptedTurn = (prefix, phase, opts) => (async function* () {
    if (phase === 'seed') {
      yield makeFrame1014(`c_${prefix}_seed`, 'tok_c');
      yield makeFrame1003(`${prefix} Seed OK`, `c_${prefix}_seed`);
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      return;
    }
    if (phase === 'stale_then_fallback') {
      if (opts.continuation) {
        yield makeFrame1014(`c_${prefix}_mismatched_stale`, 'tok_c');
        yield makeFrame1003(`${prefix} Stale wrong`, `c_${prefix}_mismatched_stale`);
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        return;
      }
      yield makeFrame1014(`c_${prefix}_fallback`, 'tok_c');
      yield makeFrame1003(`${prefix} Fallback OK`, `c_${prefix}_fallback`);
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      return;
    }
    assert.equal(opts.temporaryChat, true);
    yield makeFrame1014(`c_${prefix}_temp_auto`, 'tok_c');
    yield makeFrame1003(`${prefix} Auto OK`, `c_${prefix}_temp_auto`, { mode: 6, attribution: null });
    yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
  })();

  // 1. Pi standalone stream handler
  const piDeleted = [];
  let piPhase = 'seed';
  const piHandler = createGeminiStreamHandler({
    createAssistantMessageEventStream: () => new TestPiStream(),
    getCurrentSystemPrompt: () => '',
    getCurrentTools: () => [],
    toToolDeclaration: () => ({}),
    prefixCache: true,
    autoDeleteConversations: true,
    deleteConversation: async (_tok, cid) => { piDeleted.push(cid); return { ok: true }; },
    openTurn: (_tok, opts) => ({ cancel() {}, events: scriptedTurn('pi', piPhase, opts) }),
  });
  const piNeon = { id: 'gemini-neon', provider: 'gemini-app', api: 'gemini-app-api' };
  const piAuto = { id: 'gemini-auto', provider: 'gemini-app', api: 'gemini-app-api' };
  for await (const _ of piHandler.streamSimple(piNeon, { messages: [{ role: 'user', content: 'Turn 1' }] }, { apiKey: 'tok-pi', sessionId: 's-pi' })) {}
  piPhase = 'stale_then_fallback';
  for await (const _ of piHandler.streamSimple(piNeon, {
    messages: [{ role: 'user', content: 'Turn 1' }, { role: 'assistant', content: [{ type: 'text', text: 'pi Seed OK' }] }, { role: 'user', content: 'Turn 2' }],
  }, { apiKey: 'tok-pi', sessionId: 's-pi' })) {}
  piPhase = 'auto';
  for await (const _ of piHandler.streamSimple(piAuto, { messages: [{ role: 'user', content: 'Auto turn' }] }, { apiKey: 'tok-pi', sessionId: 's-pi-auto' })) {}
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(piDeleted.includes('c_pi_mismatched_stale'), false);
  assert.equal(piDeleted.includes('c_pi_temp_auto'), false);

  // 2. OpenCode standalone fetch
  const ocDeleted = [];
  let ocPhase = 'seed';
  const ocFetch = createOpenCodeFetch({
    prefixCache: true,
    autoDeleteConversations: true,
    resolveAccessToken: async () => ({ accessToken: 'tok-oc', subscriptionTier: 'pro', accountEpoch: 1 }),
    deleteConversation: async (_tok, cid) => { ocDeleted.push(cid); return { ok: true }; },
    openTurn: (_tok, opts) => ({ cancel() {}, events: scriptedTurn('oc', ocPhase, opts) }),
  });
  const postOc = (body) => ocFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  await postOc({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'Turn 1' }] });
  ocPhase = 'stale_then_fallback';
  await postOc({
    model: 'gemini-neon',
    stream: false,
    messages: [{ role: 'user', content: 'Turn 1' }, { role: 'assistant', content: 'oc Seed OK' }, { role: 'user', content: 'Turn 2' }],
  });
  ocPhase = 'auto';
  await postOc({ model: 'gemini-auto', stream: false, messages: [{ role: 'user', content: 'Auto turn' }] });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ocDeleted.includes('c_oc_mismatched_stale'), false);
  assert.equal(ocDeleted.includes('c_oc_temp_auto'), false);
});

test('Regression P1-2: Clear ALL in CLI, MCP CLI, Pi, and OpenClaw fails closed if account identity changes between confirmation preview and execution', async () => {
  // 1 & 2. CLI and MCP CLI interactive confirmation: epoch changes from 2 to 3 before execution
  for (const [runCli, prefix, convId] of [[runGeminiCli, 'u', 'c-cli'], [runMcpCli, 'm', 'c-mcp']]) {
    let epoch = 2;
    let rpcCalls = 0;
    const stdin = new PassThrough();
    stdin.isTTY = true;
    const out = bufSink();
    const err = bufSink();
    const runPromise = runCli(['conversations', 'clear-all'], {
      authManager: createMcpAuthMock(() => epoch, prefix),
      stdin,
      stdout: out.stream,
      stderr: err.stream,
      clearAllConversations: (opts) => clearAllNativeConversations({
        ...opts,
        connect: fakeH2Connect(() => {
          rpcCalls += 1;
          return { frame: encodeListResp([{ id: convId }]) };
        }),
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    epoch = 3;
    stdin.end('DELETE ALL\n');
    const code = await runPromise;
    assert.notEqual(code, 0);
    assert.equal(rpcCalls, 0);
    assert.match(err.text(), /OAUTH_ACCOUNT_CHANGED/);
  }

  // 3. Pi /gemini-clear-chats: token/account switches while ui.confirm dialog is open
  const piCmds = new Map();
  let piCleared = 0;
  let piToken = 'tok_pi_A';
  registerGeminiAppExtension(
    { registerProvider() {}, registerCommand(n, s) { piCmds.set(n, s); } },
    {
      listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'p1' }], truncated: false }),
      clearAllNativeConversations: async () => { piCleared += 1; return { ok: true, deleted: 1, failed: 0, remaining: 0, verified: true }; },
    },
  );
  const piNotices = [];
  await piCmds.get('gemini-clear-chats').handler('', {
    modelRegistry: { getApiKeyForProvider: async () => piToken },
    ui: {
      notify: (msg, level) => piNotices.push({ msg, level }),
      confirm: async () => { piToken = 'tok_pi_B'; return true; },
    },
  });
  assert.equal(piCleared, 0);

  // 4. OpenClaw /gemini-clear-chats: account switches between preview ('') and 'confirm'
  const ocCmds = [];
  let ocCleared = 0;
  createGeminiAppOpenClawPlugin({
    listAllNativeConversations: async () => ({ ok: true, conversations: [{ conversationId: 'o1' }], truncated: false }),
    clearAllNativeConversations: async () => { ocCleared += 1; return { ok: true, discovered: 1, deleted: 1, failed: 0, remaining: 0, verified: true }; },
  }).register({ registerProvider() {}, registerCommand: (c) => ocCmds.push(c) });
  const ocClear = ocCmds.find((c) => c.name === 'gemini-clear-chats');
  await ocClear.handler({ token: 'tok_oc_A', args: '' });
  await ocClear.handler({ token: 'tok_oc_B', args: 'confirm' });
  assert.equal(ocCleared, 0);
});
