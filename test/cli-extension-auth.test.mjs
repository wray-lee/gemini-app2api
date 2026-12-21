import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_AUTH_OWNER,
  GEMINI_CLI_HISTORY_OFF_WARNING,
  createCliAuthManager,
} from '../extensions/cli/cli.js';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.js';
import {
  installIsolatedCliHome,
  makeDirectAuth,
  makeDirectHandlers,
  makeNativeFrame,
  makeNativeTurn,
  makeTempDir,
  runCli,
} from './helpers/cli-extension-helpers.mjs';

installIsolatedCliHome();

test('CLI auth isolates owner from mcp-gemini-app: allows read-only reuse but refuses overwrite/delete', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-auth-');

  // Create an MCP-owned auth file
  const mcpAuthPath = path.join(dir, 'mcp-auth.json');
  writeStoredCredential(mcpAuthPath, {
    refresh: 'refresh-mcp-1',
    access: 'access-mcp-1',
    expires: Date.now() + 3600_000,
    subscriptionTier: 'pro',
  });

  const envPointingAtMcp = { GEMINI_CLI_AUTH_PATH: mcpAuthPath };

  // CLI status reads it as readOnlyExternal
  {
    const res = await runCli(['status'], { env: envPointingAtMcp });
    assert.equal(res.code, 0);
    const info = JSON.parse(res.out);
    assert.equal(info.signedIn, true);
    assert.equal(info.readOnlyExternal, true);
    assert.equal(info.subscriptionTier, 'pro');
  }

  // CLI logout refuses to delete MCP-owned auth file
  {
    const res = await runCli(['logout'], { env: envPointingAtMcp });
    assert.equal(res.code, 1);
    assert.match(res.err, /GEMINI_CLI_AUTH_PATH/);
    assert.equal(fs.existsSync(mcpAuthPath), true);
  }

  // CLI's own directory creates owner: 'gemini-app-cli' and logs out cleanly
  const cliHome = path.join(dir, 'cli-home');
  const cliEnv = { GEMINI_CLI_HOME: cliHome };
  let cliTermsCalls = 0;
  const cliAuth = createCliAuthManager({
    env: cliEnv,
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?mock=1',
      done: Promise.resolve({ refreshToken: 'refresh-cli-1', expiresInSeconds: 3600 }),
      close() {},
    }),
    refreshNativeCredential: async () => ({
      accessToken: 'access-cli-1',
      refreshToken: 'refresh-cli-1',
      expiresInSeconds: 3600,
    }),
    acceptGoogleMainTerms: async () => { cliTermsCalls++; },
    fetchGoogleSubscription: async () => ({ payload: null }),
  });

  {
    const res = await runCli(['login'], { env: cliEnv, authManager: cliAuth, historyFetch: async () => null });
    assert.equal(res.code, 0);
    assert.equal(cliTermsCalls, 1, 'default gemini-app login accepts native Gemini Terms after upfront disclosure');
    assert.match(res.err, /accepts native Gemini Terms of Service/i);
    const saved = JSON.parse(fs.readFileSync(path.join(cliHome, 'auth.json'), 'utf8'));
    assert.equal(saved.owner, CLI_AUTH_OWNER);
  }

  {
    const res = await runCli(['login', '--no-accept-terms'], { env: cliEnv, authManager: cliAuth, historyFetch: async () => null });
    assert.equal(res.code, 0);
    assert.equal(cliTermsCalls, 1, '--no-accept-terms must skip acceptGoogleMainTerms');
    assert.match(res.err, /Native Gemini Terms of Service acceptance is disabled/i);
  }

  {
    const res = await runCli(['login', '--accept-terms', '--no-accept-terms'], { env: cliEnv, authManager: cliAuth });
    assert.equal(res.code, 2);
    assert.match(res.err, /Cannot combine --accept-terms and --no-accept-terms/);
  }

  // MCP manager treats CLI-owned auth file as external read-only too
  const mcpViewingCli = createMcpAuthManager({ authPath: path.join(cliHome, 'auth.json') });
  assert.equal(mcpViewingCli.status().readOnlyExternal, true);

  {
    const res = await runCli(['logout', '--json'], { env: cliEnv });
    assert.equal(res.code, 0);
    assert.equal(JSON.parse(res.out).removed, true);
    assert.equal(fs.existsSync(path.join(cliHome, 'auth.json')), false);
  }
});

test('direct auth-required error mentions npx gemini-app-cli login', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-noauth-');
  const res = await runCli(['ask', 'hello'], { env: { GEMINI_CLI_HOME: dir } });
  assert.equal(res.code, 1);
  assert.match(res.err, /npx gemini-app-cli login/);
});

test('CLI ask (plain and --tools) defaults confirmed Plus accounts to gemini-helium while preserving explicit -m gemini-neon and unconfirmed tiers', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-plus-default-');
  fs.writeFileSync(path.join(dir, 'sample.txt'), 'hello\n');

  const runCase = async ({ argv, subscriptionRpc }) => {
    const seenModes = [];
    const handlers = makeDirectHandlers({
      authManager: makeDirectAuth({
        tier: 'plus',
        refresh: 'r-plus',
        access: 'tok-plus',
        accountEpoch: undefined,
        ...(subscriptionRpc ? { subscriptionRpc } : {}),
      }),
      openTurn: (_token, opts) => {
        seenModes.push(opts.modeCategory);
        return makeNativeTurn([
          { type: 'frame', bytes: makeNativeFrame(`mode:${opts.modeCategory}`, { responseId: 'resp-plus', mode: opts.modeCategory }) },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ]);
      },
    });
    const res = await runCli(argv, { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    return { seenModes, out: res.out.trim() };
  };

  // 1. Confirmed Plus + omitted -m -> defaults to gemini-helium (mode 1) for both plain ask and --tools ask.
  const plainPlus = await runCase({ argv: ['ask', 'hello'], subscriptionRpc: 'GetUserStatus' });
  assert.deepEqual(plainPlus.seenModes, [1]);
  assert.equal(plainPlus.out, 'mode:1');

  const toolsPlus = await runCase({ argv: ['ask', '--tools', 'read', '--cwd', dir, 'hello'], subscriptionRpc: 'GetUserStatus' });
  assert.deepEqual(toolsPlus.seenModes, [1]);
  assert.equal(toolsPlus.out, 'mode:1');

  // 2. Confirmed Plus + explicit -m gemini-neon -> keeps explicit gemini-neon (mode 3).
  const explicitPlus = await runCase({ argv: ['ask', '-m', 'gemini-neon', 'hello'], subscriptionRpc: 'GetUserStatus' });
  assert.deepEqual(explicitPlus.seenModes, [3]);

  const explicitToolsPlus = await runCase({ argv: ['ask', '--tools', 'read', '--cwd', dir, '-m', 'gemini-neon', 'hello'], subscriptionRpc: 'GetUserStatus' });
  assert.deepEqual(explicitToolsPlus.seenModes, [3]);

  // 3. Unconfirmed legacy Plus (missing subscriptionRpc) -> keeps default gemini-neon (mode 3).
  const unconfirmedPlus = await runCase({ argv: ['ask', 'hello'], subscriptionRpc: null });
  assert.deepEqual(unconfirmedPlus.seenModes, [3]);
});

test('gemini-app history is read-only (ON/OFF/Unknown) and rejects write actions', async () => {
  const calls = [];
  let value = true;
  let failRead = null;
  const auth = {
    getValidCredential: async ({ signal } = {}) => {
      assert.ok(signal, 'history credential lookup must carry the run signal');
      calls.push(['credential']);
      return { type: 'oauth', refresh: 'r-history', access: 'tok-history', expires: Date.now() + 600_000 };
    },
  };
  const historyFetch = async (token, opts) => {
    calls.push(['read', token, opts?.timeoutMs]);
    if (failRead) throw failRead;
    return value;
  };
  const run = (argv, extra = {}) => runCli(argv, { authManager: auth, historyFetch, ...extra });

  // 1. help documents the read-only history command without --yes or on/off write actions.
  {
    const res = await runCli(['--help']);
    assert.equal(res.code, 0);
    assert.match(res.out, /gemini-app history \[status\]/);
    assert.doesNotMatch(res.out, /gemini-app history \[status\|on\|off\]/);
  }

  // 2. status is read-only: ON / OFF / Unknown (absence of the flag is never treated as OFF).
  {
    const res = await run(['history']);
    assert.equal(res.code, 0, res.err);
    assert.equal(res.out, 'Gemini History: ON\n');
    assert.equal(res.err, '');
    value = false;
    const off = await run(['history', 'status']);
    assert.equal(off.code, 0, off.err);
    assert.match(off.out, /^Gemini History: OFF/);
    assert.match(off.out, /myactivity\.google\.com\/product\/gemini/);
    value = null;
    const unknown = await run(['history', 'status', '--json']);
    assert.equal(unknown.code, 0);
    assert.deepEqual(JSON.parse(unknown.out), { ok: true, history: 'unknown', enabled: null });
    value = true;
    const onJson = await run(['history', 'status', '--json']);
    assert.deepEqual(JSON.parse(onJson.out), { ok: true, history: 'on', enabled: true });
    assert.deepEqual(
      calls.filter((c) => c[0] === 'read').map((c) => [c[1], c[2]]),
      [['tok-history', 10000], ['tok-history', 10000], ['tok-history', 10000], ['tok-history', 10000]],
    );
  }

  // 3. Write actions and invalid flags/arguments exit 2 with zero RPCs and zero credential reads.
  calls.length = 0;
  for (const badArgv of [
    ['history', 'on'],
    ['history', 'off'],
    ['history', 'off', '--yes'],
    ['history', 'disable'],
    ['history', 'status', 'extra'],
    ['history', 'status', '--timeout', '30'],
    ['history', 'status', '--stream'],
  ]) {
    const res = await run(badArgv);
    assert.equal(res.code, 2, `expected exit 2 for ${JSON.stringify(badArgv)}: ${res.err}`);
    assert.equal(res.out, '');
  }
  assert.deepEqual(calls, []);

  // 4. The shared unary transport rejects timeoutMs > 15000, so 15s is the exact accepted ceiling.
  for (const [seconds, expectedMs] of [['15', 15000], ['1', 1000]]) {
    calls.length = 0;
    const res = await run(['history', 'status', '--timeout', seconds]);
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(calls, [['credential'], ['read', 'tok-history', expectedMs]]);
  }
  calls.length = 0;
  {
    const res = await run(['history', 'status', '--timeout', '15.0009']);
    assert.equal(res.code, 2);
    assert.match(res.err, /at most 15 seconds/);
    assert.deepEqual(calls, []);
  }

  // 5. Status read failures exit 1 with a safe code; upstream details stay hidden.
  calls.length = 0;
  failRead = Object.assign(new Error('PRIVATE_UPSTREAM_SECRET'), { code: 'INVALID_HISTORY_PREFERENCE' });
  {
    const res = await run(['history', 'status']);
    assert.equal(res.code, 1);
    assert.equal(res.out, '');
    assert.match(res.err, /Gemini History could not be read \(INVALID_HISTORY_PREFERENCE\)/);
    assert.doesNotMatch(res.err, /PRIVATE_UPSTREAM_SECRET/);
  }
  failRead = null;

  // 6. Not signed in: clean error pointing at login, no RPC attempted.
  calls.length = 0;
  {
    const res = await run(['history', 'status'], {
      authManager: { getValidCredential: async () => { throw Object.assign(new Error('no stored credential'), { code: 'ACCOUNT_LOGIN_REQUIRED' }); } },
    });
    assert.equal(res.code, 1);
    assert.equal(res.out, '');
    assert.match(res.err, /ACCOUNT_LOGIN_REQUIRED/);
    assert.match(res.err, /gemini-app login/);
    assert.deepEqual(calls, []);
  }
});

test('gemini-app login warns on stderr only when History is OFF; ask stays silent with zero extra history RPCs', async () => {
  const askHandlers = {
    runAskGemini: async (args) => ({
      content: 'plain answer',
      model: args.model || 'gemini-neon',
      annotations: [],
      usage: null,
      incomplete: false,
      incompleteReason: null,
      streamed: false,
    }),
    formatError: (e) => e.message,
  };
  const authManager = { getValidCredential: async () => ({ access: 'tok-history' }) };

  // 1. ask never prints a History-off notice or calls historyFetch.
  {
    const reads = [];
    const res = await runCli(['ask', 'hello'], {
      stderrIsTTY: true,
      toolHandlers: askHandlers,
      authManager,
      historyFetch: async (token) => { reads.push(token); return true; },
    });
    assert.equal(res.code, 0, res.err);
    assert.equal(res.out, 'plain answer\n');
    assert.equal(res.err, '');
    assert.deepEqual(reads, []);
  }

  // 2. login warns on stderr ONLY when History is explicitly OFF; stdout remains clean.
  {
    const res = await runCli(['login'], {
      authManager: { ...authManager, login: async () => ({ subscriptionTier: 'pro', authPath: '/tmp/synthetic/auth.json' }) },
      historyFetch: async () => false,
    });
    assert.equal(res.code, 0);
    assert.match(res.out, /Signed in to Google Gemini \(tier: AI Pro\)/);
    assert.equal(res.out.includes('History'), false);
    assert.equal(res.err, `${GEMINI_CLI_HISTORY_OFF_WARNING}\n`);
    assert.match(res.err, /forces Auto model selection/);
  }

  // 3. login stays silent when History is ON, Unknown (null), or lookup fails.
  for (const historyFetch of [async () => true, async () => null, async () => { throw new Error('offline'); }]) {
    const res = await runCli(['login'], {
      authManager: { ...authManager, login: async () => ({ subscriptionTier: 'pro', authPath: '/tmp/synthetic/auth.json' }) },
      historyFetch,
    });
    assert.equal(res.code, 0);
    assert.equal(res.err, '');
  }
});
