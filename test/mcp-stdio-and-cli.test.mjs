import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { MCP_TOOL_DEFINITIONS } from '../extensions/mcp/tools.js';
import { createMcpServer } from '../extensions/mcp/server.js';
import { LOGIN_CHAT_PRIVACY_NOTICE } from '../extensions/mcp/cli.js';
import {
  createIsolatedRoutingManager,
  createTempDir,
  isolatedEnvFor,
  runCli,
} from './helpers/mcp-extension-helpers.mjs';

test('MCP stdio server handles initialize, ping, tools/list, invalid JSON, unknown method, and cancellation', async () => {
  let aborted = false;
  let releaseTool;
  const toolHandlers = {
    tools: MCP_TOOL_DEFINITIONS,
    callTool: async (name, args, { signal }) => {
      if (name === 'ask_gemini' && args.prompt === 'hang') {
        return await new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve({ isError: true, content: [{ type: 'text', text: 'aborted' }] });
          }, { once: true });
          releaseTool = () => resolve({ content: [{ type: 'text', text: 'done' }] });
        });
      }
      return { content: [{ type: 'text', text: `ok:${name}` }] };
    },
  };

  const server = createMcpServer({ toolHandlers, version: '0.1.0' });
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      lines.push(JSON.parse(line));
    }
  });

  const runner = server.startStdio({ input, output });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }) + '\n');
  input.write('{bad json\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask_gemini', arguments: { prompt: 'hang' } } }) + '\n');
  await new Promise((r) => setTimeout(r, 20));
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'user cancel' } }) + '\n');
  await new Promise((r) => setTimeout(r, 20));
  input.end();
  await runner.done;
  releaseTool?.();

  assert.equal(aborted, true);
  assert.equal(lines.find((l) => l.id === 1).result.protocolVersion, '2025-03-26');
  assert.deepEqual(lines.find((l) => l.id === 2).result, {});
  assert.deepEqual(
    lines.find((l) => l.id === 3).result.tools.map((tool) => tool.name),
    ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account'],
  );
  assert.equal(lines.find((l) => l.id === 4).error.code, -32601);
  assert.equal(lines.find((l) => l.id === null).error.code, -32700);
  // Cancelled request id=5 must not emit a response.
  assert.equal(lines.find((l) => l.id === 5), undefined);
});

test('MCP stdio server drops only an oversized line and continues serving subsequent lines in the same chunk', async () => {
  const server = createMcpServer({
    toolHandlers: { tools: MCP_TOOL_DEFINITIONS, callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', (c) => {
    for (const l of c.toString('utf8').split('\n').filter(Boolean)) lines.push(JSON.parse(l));
  });
  const runner = server.startStdio({ input, output, maxLineBytes: 128 });
  const oversized = 'x'.repeat(200) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }) + '\n';
  input.end(oversized);
  await runner.done;
  assert.equal(lines.length, 2);
  assert.equal(lines[0].error.code, -32600);
  assert.equal(lines[1].id, 9);
  assert.deepEqual(lines[1].result, {});
});

test('MCP CLI --version, --help, and unknown command return expected exit codes', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-cli-basic-');
  const env = isolatedEnvFor(tmpDir);
  const antigravityRoutingManager = createIsolatedRoutingManager(tmpDir);

  const v = await runCli(['--version'], { env, antigravityRoutingManager });
  assert.equal(v.code, 0);
  assert.match(v.out.trim(), /^\d+\.\d+\.\d+$/);

  const h = await runCli(['--help'], { env, antigravityRoutingManager });
  assert.equal(h.code, 0);
  assert.match(h.out, /mcp-gemini-app/);

  const bad = await runCli(['bogus'], { env, antigravityRoutingManager });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /Unknown command/);
});

test('MCP CLI login validates flags strictly so malformed opt-out flags fail closed before OAuth', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-cli-flags-');
  const env = isolatedEnvFor(tmpDir);
  const antigravityRoutingManager = createIsolatedRoutingManager(tmpDir);
  const calls = [];
  const authManager = {
    login: async (opts) => {
      calls.push({ remote: opts.remote, acceptTerms: opts.acceptTerms });
      return { subscriptionTier: 'pro', accountEmail: 'dev@example.com', authPath: '/tmp/auth.json' };
    },
  };

  assert.equal((await runCli(['login'], { env, authManager, antigravityRoutingManager })).code, 0);
  assert.equal((await runCli(['login', '--no-accept-terms'], { env, authManager, antigravityRoutingManager })).code, 0);
  assert.equal((await runCli(['login', '--remote', '--accept-terms'], { env, authManager, antigravityRoutingManager })).code, 0);
  assert.deepEqual(calls, [
    { remote: false, acceptTerms: true },
    { remote: false, acceptTerms: false },
    { remote: true, acceptTerms: true },
  ]);

  const conflict = await runCli(['login', '--accept-terms', '--no-accept-terms'], { env, authManager, antigravityRoutingManager });
  assert.equal(conflict.code, 1);
  assert.match(conflict.err, /Cannot combine --accept-terms and --no-accept-terms/);

  for (const badArgv of [
    ['login', '--accept-terms=false'],
    ['login', '--no-accept-term'],
    ['login', '--no-accept-terms=true'],
    ['login', '--accept-terms', 'false'],
  ]) {
    const res = await runCli(badArgv, { env, authManager, antigravityRoutingManager });
    assert.equal(res.code, 1, `expected failure for ${badArgv.join(' ')}`);
    assert.match(res.err, /Unknown argument for `login`/);
  }
  assert.equal(calls.length, 3, 'invalid or conflicting login flags must never invoke auth.login');
});

test('MCP CLI chat-privacy reminder goes to stderr only, keeping stdout machine-readable (pipeline/JSON safe)', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-cli-privacy-');
  const env = isolatedEnvFor(tmpDir);
  const antigravityRoutingManager = createIsolatedRoutingManager(tmpDir);

  // 1. login: reminder on stderr, stdout keeps exactly the one signed-in line.
  const loginAuth = {
    login: async () => ({ subscriptionTier: 'pro', accountEmail: 'dev@example.com', authPath: '/tmp/auth.json' }),
  };
  const login = await runCli(['login'], { env, authManager: loginAuth, antigravityRoutingManager });
  assert.equal(login.code, 0);
  assert.equal(login.out.split('\n').filter(Boolean).length, 1, 'stdout must stay a single machine-readable line');
  assert.match(login.out, /^Signed in to Google Gemini.*Credentials saved to \/tmp\/auth\.json\n$/);
  for (const needle of ['Chat privacy', '私隱提醒', '隐私提醒', 'myactivity.google.com', 'Neon / Helium / Carbon']) {
    assert.equal(login.out.includes(needle), false, `stdout must not contain the reminder (${needle})`);
  }
  // Full trilingual notice is delivered on stderr, byte-identical to the exported constant.
  assert.ok(login.err.endsWith(LOGIN_CHAT_PRIVACY_NOTICE), 'login reminder must be written to stderr');
  assert.match(login.err, /Neon \/ Helium \/ Carbon/);
  assert.match(login.err, /dedicated Google account/);
  assert.match(login.err, /私隱提醒：明確指定模型（Neon \/ Helium \/ Carbon）/);
  assert.match(login.err, /隐私提醒：明确指定模型（Neon \/ Helium \/ Carbon）/);
  assert.match(login.err, /https:\/\/myactivity\.google\.com\/product\/gemini/);
  assert.equal(LOGIN_CHAT_PRIVACY_NOTICE.includes('dev@example.com'), false, 'reminder must never embed the account email');

  // 2. `login --remote` behaves identically.
  const remote = await runCli(['login', '--remote', '--no-accept-terms'], { env, authManager: loginAuth, antigravityRoutingManager });
  assert.equal(remote.code, 0);
  assert.equal(remote.out.split('\n').filter(Boolean).length, 1);
  assert.equal(remote.out.includes('Chat privacy'), false);
  assert.ok(remote.err.includes(LOGIN_CHAT_PRIVACY_NOTICE));

  // 3. `status` keeps stdout as pure JSON (no reminder injected).
  const statusAuth = { status: () => ({ signedIn: true, mode: 'direct', accountEmail: 'dev@example.com' }) };
  const status = await runCli(['status'], { env, authManager: statusAuth, antigravityRoutingManager });
  assert.equal(status.code, 0);
  assert.deepEqual(JSON.parse(status.out), { signedIn: true, mode: 'direct', accountEmail: 'dev@example.com' });
  assert.equal(status.err, '', 'status must not print any reminder to stderr');
  assert.equal(status.out.includes('Chat privacy'), false);
});
