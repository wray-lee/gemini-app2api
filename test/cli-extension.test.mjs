import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  CLI_AUTH_OWNER,
  CLI_VERSION,
  GEMINI_CLI_HISTORY_OFF_WARNING,
  createCliAuthManager,
  runGeminiCli,
} from '../extensions/cli/cli.js';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.js';
import { createMcpToolHandlers } from '../extensions/mcp/tools.js';
import { createReadonlyToolExecutor } from '../extensions/cli/readonly-tools.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b0AAAAASUVORK5CYII=',
  'base64',
);

function makeCapture() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk) { out += String(chunk); return true; } },
    stderr: { write(chunk) { err += String(chunk); return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

function makeStdin(text = '', { isTTY = false } = {}) {
  const stream = Readable.from(text ? [Buffer.from(text, 'utf8')] : []);
  stream.isTTY = isTTY;
  return stream;
}

function makeDirectAuth(tier = 'pro') {
  return {
    getValidCredential: async ({ forceRefresh = false } = {}) => ({
      type: 'oauth',
      refresh: 'r-cli-test',
      access: forceRefresh ? 'tok-refreshed' : 'tok-initial',
      expires: Date.now() + 600_000,
      subscriptionTier: tier,
      accountEpoch: 1,
    }),
  };
}

function makeNativeFrame(text, { responseId = 'resp-1', complete = true } = {}) {
  const str = (n, value) => m(n, Buffer.from(value));
  const inner = [
    m(1, Buffer.concat([str(1, responseId), m(2, str(1, text))])),
    v(9, complete ? 1 : 0),
    str(30, 'Used 4 Neon High model'),
    v(41, 3),
    v(42, 2),
  ];
  return m(1003, m(1, Buffer.concat(inner)));
}

test('CLI help, version, unknown commands, and usage validation return clean exit codes without hanging', async () => {
  for (const argv of [[], ['--help'], ['-h'], ['help'], ['ask', '--help']]) {
    const cap = makeCapture();
    const code = await runGeminiCli(argv, { stdout: cap.stdout, stderr: cap.stderr, stdin: makeStdin('', { isTTY: true }) });
    assert.equal(code, 0);
    assert.match(cap.out, /gemini-app-cli v/);
    assert.match(cap.out, /gemini-app ask/);
  }

  {
    const cap = makeCapture();
    const code = await runGeminiCli(['--version'], { stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 0);
    assert.equal(cap.out.trim(), CLI_VERSION);
  }

  {
    const cap = makeCapture();
    const code = await runGeminiCli(['bogus'], { stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 2);
    assert.match(cap.err, /Unknown command: bogus/);
  }

  for (const badArgv of [
    ['ask'],
    ['ask', '--unknown-flag', 'hi'],
    ['ask', '-m'],
    ['ask', '--timeout', '0', 'hi'],
    ['ask', '--timeout', '999', 'hi'],
    ['ask', '--system', 'a', '--system-file', 'b.txt', 'hi'],
    ['search'],
    ['models', 'extra'],
    ['quota', '--stream'],
  ]) {
    const cap = makeCapture();
    const code = await runGeminiCli(badArgv, {
      stdout: cap.stdout,
      stderr: cap.stderr,
      stdin: makeStdin('', { isTTY: true }),
      env: {},
    });
    assert.equal(code, 2, `Expected exit 2 for ${JSON.stringify(badArgv)}, got ${code} (err: ${cap.err})`);
    assert.equal(cap.out, '');
    assert.ok(cap.err.length > 0);
  }
});

test('check-update is explicit, needs no account, and does not install anything', async () => {
  const cap = makeCapture();
  const result = {current:'1.0.0',latest:'1.1.0',available:true,checkedAt:1};
  const opts = {stdout:cap.stdout,stderr:cap.stderr,checkUpdates:async ({manual})=>{assert.equal(manual,true);return result;}};
  assert.equal(await runGeminiCli(['check-update','--json'],opts),0);
  assert.deepEqual(JSON.parse(cap.out), result);
  assert.equal(cap.err,'');
  assert.equal(await runGeminiCli(['check-update','--install'],opts),2);
});

test('models command lists direct oauth models in text and JSON (ignoring GEMINI_GATEWAY_URL)', async () => {
  const oauthCap = makeCapture();
  assert.equal(await runGeminiCli(['models', '--json'], { stdout: oauthCap.stdout, stderr: oauthCap.stderr, env: {} }), 0);
  const oauthData = JSON.parse(oauthCap.out);
  assert.equal(oauthData.ok, true);
  assert.equal(oauthData.mode, 'oauth');
  const neon = oauthData.models.find((m) => m.id === 'gemini-neon');
  const auto = oauthData.models.find((m) => m.id === 'gemini-auto');
  assert.deepEqual(neon, {
    id: 'gemini-neon',
    contextWindow: 256000,
    maxOutputTokens: 16384,
    thinking: true,
    default: true,
  });
  assert.deepEqual(auto, {
    id: 'gemini-auto',
    contextWindow: 128000,
    maxOutputTokens: 8192,
    thinking: false,
    default: false,
  });

  const envCap = makeCapture();
  assert.equal(
    await runGeminiCli(['models', '--json'], {
      stdout: envCap.stdout,
      stderr: envCap.stderr,
      env: { GEMINI_GATEWAY_URL: 'http://127.0.0.1:18989' },
    }),
    0,
  );
  const envData = JSON.parse(envCap.out);
  assert.equal(envData.mode, 'oauth');
  assert.equal(envData.models.some((m) => m.id === 'gemini-auto'), true);

  const textCap = makeCapture();
  assert.equal(await runGeminiCli(['models'], { stdout: textCap.stdout, stderr: textCap.stderr, env: {} }), 0);
  assert.match(textCap.out, /gemini-neon/);
  assert.match(textCap.out, /\(default\)/);
});

test('models command lists gemini-carbon with Neon-equivalent metadata in the direct oauth mode without making it the default', async () => {
  const oauthCap = makeCapture();
  assert.equal(await runGeminiCli(['models', '--json'], { stdout: oauthCap.stdout, stderr: oauthCap.stderr, env: {} }), 0);
  const oauthData = JSON.parse(oauthCap.out);
  assert.deepEqual(oauthData.models.map((m) => m.id), ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite', 'gemini-auto']);
  assert.deepEqual(oauthData.models.find((m) => m.id === 'gemini-carbon'), {
    id: 'gemini-carbon',
    contextWindow: 256000,
    maxOutputTokens: 16384,
    thinking: true,
    default: false,
  });
  assert.deepEqual(oauthData.models.filter((m) => m.default).map((m) => m.id), ['gemini-neon']);

  const textCap = makeCapture();
  assert.equal(await runGeminiCli(['models'], { stdout: textCap.stdout, stderr: textCap.stderr, env: {} }), 0);
  assert.match(textCap.out, /gemini-carbon/);
  const helpCap = makeCapture();
  assert.equal(await runGeminiCli(['--help'], { stdout: helpCap.stdout, stderr: helpCap.stderr, env: {} }), 0);
  assert.match(helpCap.out, /gemini-carbon/);
});

test('ask supports positional prompts, stdin piping, -- separator, --system-file, -i images, -o output, and --json', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-ask-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sysFile = path.join(dir, 'system.txt');
  fs.writeFileSync(sysFile, 'Be ultra concise.');
  const imgFile = path.join(dir, 'pixel.png');
  fs.writeFileSync(imgFile, ONE_PIXEL_PNG);
  const outFile = path.join(dir, 'reply.txt');

  const seenCalls = [];
  const toolHandlers = {
    async runAskGemini(args, opts) {
      seenCalls.push({ args, opts });
      if (opts?.onTextDelta) {
        opts.onTextDelta('Hello ');
        opts.onTextDelta('world');
      }
      return {
        content: 'Hello world',
        model: args.model || 'gemini-neon',
        annotations: [],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        incomplete: false,
        incompleteReason: null,
        streamed: Boolean(opts?.onTextDelta),
      };
    },
    formatError: (e) => e.message,
  };

  // Combined positional + piped stdin + --system-file + -i + streaming
  {
    const cap = makeCapture();
    const code = await runGeminiCli(
      ['ask', '-m', 'gemini-helium', '-t', 'low', '--system-file', sysFile, '-i', imgFile, '--timeout', '45', '--', 'Review', 'this'],
      {
        stdin: makeStdin('diff --git a/x b/x\n+const y = 1;\n'),
        stdout: cap.stdout,
        stderr: cap.stderr,
        toolHandlers,
      },
    );
    assert.equal(code, 0);
    assert.equal(cap.out, 'Hello world\n');
    assert.equal(cap.err, '');
    const call = seenCalls.at(-1);
    assert.equal(call.args.model, 'gemini-helium');
    assert.equal(call.args.thinking_level, 'low');
    assert.equal(call.args.system, 'Be ultra concise.');
    assert.deepEqual(call.args.images, [{ path: imgFile }]);
    assert.equal(call.args.prompt, 'Review this\n\ndiff --git a/x b/x\n+const y = 1;');
    assert.equal(call.opts.timeoutMs, 45_000);
    assert.equal(typeof call.opts.onTextDelta, 'function');
  }

  // --json disables raw token streaming and emits structured JSON
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--json', '--', '-v is literal'], {
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers,
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(cap.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.content, 'Hello world');
    assert.equal(parsed.usage.total_tokens, 12);
    assert.equal(seenCalls.at(-1).args.prompt, '-v is literal');
    assert.equal(seenCalls.at(-1).opts.onTextDelta, undefined);
  }

  // --output writes file safely without printing to stdout
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-o', outFile, 'Save me'], {
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers,
    });
    assert.equal(code, 0);
    assert.equal(cap.out, '');
    assert.equal(fs.readFileSync(outFile, 'utf8'), 'Hello world\n');
  }

  // Symlinked --system-file and symlinked --output are refused
  const symSys = path.join(dir, 'sym-system.txt');
  fs.symlinkSync(sysFile, symSys);
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--system-file', symSys, 'hi'], {
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers,
    });
    assert.equal(code, 1);
    assert.match(cap.err, /symlink refused/i);
  }

  const symOut = path.join(dir, 'sym-out.txt');
  fs.symlinkSync(outFile, symOut);
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-o', symOut, 'hi'], {
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers,
    });
    assert.equal(code, 1);
    assert.match(cap.err, /symlink/i);
  }
});

test('ask streams direct native deltas and fails closed on truncated direct streams', async () => {
  // Clean multi-frame direct native stream
  {
    const handlers = createMcpToolHandlers({
      authManager: makeDirectAuth(),
      clientLabel: CLI_AUTH_OWNER,
      loginCommand: 'npx gemini-app-cli login',
      openTurn: () => ({
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeNativeFrame('Part 1 ', { complete: false }) };
          yield { type: 'frame', bytes: makeNativeFrame('Part 1 Part 2', { complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
    });
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', 'hello'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.out, 'Part 1 Part 2\n');
    assert.equal(cap.err, '');
  }

  // Truncated direct stream (complete: false, no end event) exits 1
  {
    const handlers = createMcpToolHandlers({
      authManager: makeDirectAuth(),
      clientLabel: CLI_AUTH_OWNER,
      loginCommand: 'npx gemini-app-cli login',
      openTurn: () => ({
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeNativeFrame('Halfway', { complete: false }) };
        })(),
      }),
    });
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', 'hello'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 1);
    assert.match(cap.err, /INCOMPLETE_NATIVE_RESPONSE/);
  }
});

test('search renders citations, honors --no-sources, and emits structured JSON with sources', async () => {
  const seenQueries = [];
  const handlers = {
    async runGeminiSearch(args) {
      seenQueries.push(args);
      return {
        content: 'Node 24 is Active LTS.',
        model: 'gemini-neon',
        annotations: [
          { type: 'url_citation', url_citation: { title: 'Node Releases', url: 'https://nodejs.org/en/about/previous-releases' } },
          { type: 'url_citation', url_citation: { title: 'Duplicate', url: 'https://nodejs.org/en/about/previous-releases' } },
        ],
        usage: null,
        incomplete: false,
        incompleteReason: null,
        streamed: false,
      };
    },
    formatError: (e) => e.message,
  };

  // Default text includes Sources
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['search', 'Node 24 LTS'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0);
    assert.equal(seenQueries.at(-1).query, 'Node 24 LTS');
    assert.match(cap.out, /Node 24 is Active LTS\./);
    assert.match(cap.out, /### Sources/);
    assert.match(cap.out, /\[Node Releases\]\(https:\/\/nodejs\.org\/en\/about\/previous-releases\)/);
  }

  // --no-sources omits Sources section
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['search', '--no-sources'], {
      env: {},
      stdin: makeStdin('Node 24 LTS'),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0);
    assert.equal(cap.out, 'Node 24 is Active LTS.\n');
  }

  // --json returns deduped sources array
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['search', '--json', 'Node 24 LTS'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(cap.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.content, 'Node 24 is Active LTS.');
    assert.deepEqual(parsed.sources, [
      { title: 'Node Releases', url: 'https://nodejs.org/en/about/previous-releases' },
    ]);
  }
});

test('CLI auth isolates owner from mcp-gemini-app: allows read-only reuse but refuses overwrite/delete', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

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
    const cap = makeCapture();
    const code = await runGeminiCli(['status'], { env: envPointingAtMcp, stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 0);
    const info = JSON.parse(cap.out);
    assert.equal(info.signedIn, true);
    assert.equal(info.readOnlyExternal, true);
    assert.equal(info.subscriptionTier, 'pro');
  }

  // CLI logout refuses to delete MCP-owned auth file
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['logout'], { env: envPointingAtMcp, stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 1);
    assert.match(cap.err, /GEMINI_CLI_AUTH_PATH/);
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
    const cap = makeCapture();
    const code = await runGeminiCli(['login'], { env: cliEnv, authManager: cliAuth, historyFetch: async () => null, stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 0);
    assert.equal(cliTermsCalls, 1, 'default gemini-app login accepts native Gemini Terms after upfront disclosure');
    assert.match(cap.err, /accepts native Gemini Terms of Service/i);
    const saved = JSON.parse(fs.readFileSync(path.join(cliHome, 'auth.json'), 'utf8'));
    assert.equal(saved.owner, CLI_AUTH_OWNER);
  }

  {
    const cap = makeCapture();
    const code = await runGeminiCli(['login', '--no-accept-terms'], { env: cliEnv, authManager: cliAuth, historyFetch: async () => null, stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 0);
    assert.equal(cliTermsCalls, 1, '--no-accept-terms must skip acceptGoogleMainTerms');
    assert.match(cap.err, /Native Gemini Terms of Service acceptance is disabled/i);
  }

  {
    const cap = makeCapture();
    const code = await runGeminiCli(['login', '--accept-terms', '--no-accept-terms'], { env: cliEnv, authManager: cliAuth, stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 2);
    assert.match(cap.err, /Cannot combine --accept-terms and --no-accept-terms/);
  }

  // MCP manager treats CLI-owned auth file as external read-only too
  const mcpViewingCli = createMcpAuthManager({ authPath: path.join(cliHome, 'auth.json') });
  assert.equal(mcpViewingCli.status().readOnlyExternal, true);

  {
    const cap = makeCapture();
    const code = await runGeminiCli(['logout', '--json'], { env: cliEnv, stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 0);
    assert.equal(JSON.parse(cap.out).removed, true);
    assert.equal(fs.existsSync(path.join(cliHome, 'auth.json')), false);
  }
});

test('direct auth-required error mentions npx gemini-app-cli login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-noauth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cap = makeCapture();
  const code = await runGeminiCli(['ask', 'hello'], {
    env: { GEMINI_CLI_HOME: dir },
    stdin: makeStdin('', { isTTY: true }),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 1);
  assert.match(cap.err, /npx gemini-app-cli login/);
});

test('direct streaming honors getOutputCommitState before/after 2 KiB commit threshold and retries 403 once', async () => {
  const makeNativeFrame = (text, responseId = 'resp-1') => {
    const str = (n, value) => m(n, Buffer.from(value));
    const inner = [
      m(1, Buffer.concat([str(1, responseId), m(2, str(1, text))])),
      v(9, 1),
      str(30, 'Used 4 Neon High model'),
      v(41, 3),
      v(42, 2),
    ];
    return m(1003, m(1, Buffer.concat(inner)));
  };

  const authManager = {
    getValidCredential: async ({ forceRefresh = false } = {}) => ({
      type: 'oauth',
      refresh: 'r-cli',
      access: forceRefresh ? 'tok-refreshed' : 'tok-initial',
      expires: Date.now() + 600_000,
      subscriptionTier: 'pro',
      accountEpoch: 1,
    }),
  };

  // 1. Pre-commit same-id draft revision (< 2 KiB) cleanly resets without NON_MONOTONIC_NATIVE_RESPONSE
  {
    const handlers = createMcpToolHandlers({
      authManager,
      env: {},
      clientLabel: CLI_AUTH_OWNER,
      loginCommand: 'npx gemini-app-cli login',
      openTurn: () => ({
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeNativeFrame('Draft answer that gets revised') };
          yield { type: 'frame', bytes: makeNativeFrame('Revised final answer!') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
    });
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', 'hello'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.out, 'Revised final answer!\n');
  }

  // 2. Post-commit non-monotonic rewrite (>= 2 KiB) fails closed with NON_MONOTONIC_NATIVE_RESPONSE
  {
    const bigDraft = 'A'.repeat(2_200);
    const handlers = createMcpToolHandlers({
      authManager,
      env: {},
      clientLabel: CLI_AUTH_OWNER,
      loginCommand: 'npx gemini-app-cli login',
      openTurn: () => ({
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeNativeFrame(bigDraft) };
          yield { type: 'frame', bytes: makeNativeFrame('Completely different rewrite') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
    });
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', 'hello'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 1);
    assert.match(cap.err, /NON_MONOTONIC_NATIVE_RESPONSE/);
  }

  // 3. Direct HTTP 403 (NATIVE_PERMISSION_REJECTED) before publish refreshes once and succeeds
  {
    const seenTokens = [];
    const handlers = createMcpToolHandlers({
      authManager,
      env: {},
      clientLabel: CLI_AUTH_OWNER,
      loginCommand: 'npx gemini-app-cli login',
      openTurn: (accessToken) => {
        seenTokens.push(accessToken);
        if (seenTokens.length === 1) {
          return {
            cancel() {},
            getSafeStatus: () => ({ httpStatus: 403, grpcStatus: 7, ended: true }),
            events: (async function* () {
              yield { type: 'end', httpStatus: 403, grpcStatus: 7 };
            })(),
          };
        }
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (async function* () {
            yield { type: 'frame', bytes: makeNativeFrame('Recovered after 403') };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', 'hello'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.out, 'Recovered after 403\n');
    assert.deepEqual(seenTokens, ['tok-initial', 'tok-refreshed']);
  }
});

test('CLI rejects missing value before flags, hard-linked output, invalid models as exit 2, JSON errors, and aborts open stdin pipes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-edge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // -o --json must fail as missing value (exit 2) with JSON error on stderr
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-o', '--json', 'hi'], {
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2);
    const errObj = JSON.parse(cap.err);
    assert.equal(errObj.ok, false);
    assert.equal(errObj.code, 'CLI_USAGE');
  }

  // Unknown command with --json emits JSON error on stderr
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['nope', '--json'], { stdout: cap.stdout, stderr: cap.stderr });
    assert.equal(code, 2);
    assert.equal(JSON.parse(cap.err).ok, false);
  }

  // Invalid model name exits 2 (usage error)
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-m', 'not-a-real-model', 'hi'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2);
    assert.match(cap.err, /Unsupported model/i);
  }

  // Hard-linked --output target is refused
  const origFile = path.join(dir, 'orig.txt');
  const hardLink = path.join(dir, 'hard.txt');
  fs.writeFileSync(origFile, 'keep');
  fs.linkSync(origFile, hardLink);
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-o', hardLink, 'hi'], {
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: {
        runAskGemini: async () => ({ content: 'new', model: 'gemini-neon', annotations: [], usage: null, incomplete: false, incompleteReason: null, streamed: false }),
        formatError: (e) => e.message,
      },
    });
    assert.equal(code, 1);
    assert.match(cap.err, /hard-linked/i);
    assert.equal(fs.readFileSync(origFile, 'utf8'), 'keep');
  }

  // quota --timeout forwards timeoutMs to handleGeminiQuota
  {
    let seenTimeout = null;
    const cap = makeCapture();
    const code = await runGeminiCli(['quota', '--timeout', '7', '--json'], {
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: {
        handleGeminiQuota: async (_args, opts) => {
          seenTimeout = opts?.timeoutMs;
          return { content: [{ type: 'text', text: 'Pro · 90% left' }], _meta: { subscriptionTier: 'pro' } };
        },
        formatError: (e) => e.message,
      },
    });
    assert.equal(code, 0);
    assert.equal(seenTimeout, 7000);
    assert.equal(JSON.parse(cap.out).subscriptionTier, 'pro');
  }

  // Aborting signal while piped stdin stays open unblocks immediately
  {
    const openPipe = new PassThrough();
    openPipe.isTTY = false;
    const ac = new AbortController();
    const cap = makeCapture();
    const promise = runGeminiCli(['ask'], {
      stdin: openPipe,
      stdout: cap.stdout,
      stderr: cap.stderr,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(Object.assign(new Error('Interrupted'), { code: 'SIGINT' })), 15);
    const code = await promise;
    assert.equal(code, 1);
    assert.match(cap.err, /Interrupted/);
  }
});

test('ask supports -f/--file attachments and --schema validated structured outputs (inline & file)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-schema-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const codeFile = path.join(dir, 'sample.js');
  fs.writeFileSync(codeFile, 'export const answer = 42;\n');
  const binFile = path.join(dir, 'bin.dat');
  fs.writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03]));
  const schemaFile = path.join(dir, 'audit.schema.json');
  fs.writeFileSync(
    schemaFile,
    JSON.stringify({
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'score'],
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail'] },
        score: { type: 'integer' },
      },
    }),
  );

  let seenTurn = null;
  let directReply = '{"verdict":"pass","score":95}';
  const handlers = createMcpToolHandlers({
    authManager: makeDirectAuth(),
    clientLabel: CLI_AUTH_OWNER,
    loginCommand: 'npx gemini-app-cli login',
    openTurn: (_token, opts) => {
      seenTurn = opts;
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () {
          yield { type: 'frame', bytes: makeNativeFrame(directReply) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  // 1. -f file + --schema file in plain text mode prints validated JSON (no streaming)
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-f', codeFile, '--schema', schemaFile, 'Audit this'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    assert.equal(seenTurn.emitHeaders, false);
    const fullPrompt = seenTurn.messages.map((x) => x.content).join('\n');
    assert.match(fullPrompt, /BEGIN ATTACHMENT_/);
    assert.match(fullPrompt, /export const answer = 42;/);
    assert.deepEqual(JSON.parse(cap.out), { verdict: 'pass', score: 95 });
  }

  // 2. Inline --schema + --json returns parsed object alongside content
  {
    const cap = makeCapture();
    const inlineSchema = JSON.stringify({
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'score'],
      properties: { verdict: { type: 'string' }, score: { type: 'integer' } },
    });
    const code = await runGeminiCli(['ask', '--schema', inlineSchema, '--json', 'Check'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    const out = JSON.parse(cap.out);
    assert.equal(out.ok, true);
    assert.deepEqual(out.parsed, { verdict: 'pass', score: 95 });
  }

  // 3. Schema mismatch from upstream fails closed with exit 1
  {
    directReply = '{"verdict":"maybe","score":"bad"}';
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--schema', schemaFile, 'Audit'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 1);
    assert.equal(cap.out, '');
    assert.match(cap.err, /STRUCTURED_OUTPUT_SCHEMA_MISMATCH|SCHEMA/i);
  }

  // 4. Invalid --schema JSON exits 2 before making any network call
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--schema', '{broken', 'Audit'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 2);
    assert.match(cap.err, /Invalid JSON in --schema/);
  }

  // 5. Binary -f file is rejected
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-f', binFile, 'Inspect'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 1);
    assert.match(cap.err, /binary/i);
  }
});

test('read-only workspace harness (--tools readonly) executes multi-turn ls/find/grep/read, enforces sandbox & secret denylist, and supports --schema', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-harness-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-outside-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), 'export function refreshToken() {\n  return "ok";\n}\n');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_TOKEN=super-secret-value\n');
  fs.writeFileSync(path.join(dir, '.env.example'), 'SECRET_TOKEN=\n');
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n');
  fs.writeFileSync(path.join(outsideDir, 'escape.txt'), 'outside-secret\n');
  fs.symlinkSync(path.join(outsideDir, 'escape.txt'), path.join(dir, 'src', 'escape-link.txt'));

  // Reject unsafe non-readonly tool names and --cwd/--max-turns without --tools
  for (const badArgs of [
    ['ask', '--tools', 'bash', 'hi'],
    ['ask', '--tools', 'read,write', 'hi'],
    ['ask', '--cwd', dir, 'hi'],
    ['ask', '--max-turns', '5', 'hi'],
    ['ask', '--tools', 'readonly', '--max-turns', '0', 'hi'],
    ['ask', '--tools', 'readonly', '--max-turns', '99', 'hi'],
  ]) {
    const cap = makeCapture();
    const code = await runGeminiCli(badArgs, {
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2, `Expected exit 2 for ${JSON.stringify(badArgs)}, got ${code}`);
  }

  // Multi-turn harness loop exercising ls, find, grep, read + symlink/escape/.env denial + final --schema
  const requests = [];
  const handlers = {
    async runChatTurn(payload) {
      requests.push(structuredClone(payload));
      if (requests.length === 1) {
        return {
          model: 'gemini-neon',
          content: '',
          toolCalls: [
            { id: 'c1', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } },
            { id: 'c2', type: 'function', function: { name: 'find', arguments: '{"pattern":"*.mjs"}' } },
            { id: 'c3', type: 'function', function: { name: 'grep', arguments: '{"pattern":"refreshToken"}' } },
          ],
          annotations: [],
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      }
      if (requests.length === 2) {
        return {
          model: 'gemini-neon',
          content: '',
          toolCalls: [
            { id: 'c4', type: 'function', function: { name: 'read', arguments: '{"path":"src/auth.mjs"}' } },
            { id: 'c5', type: 'function', function: { name: 'read', arguments: '{"path":".env"}' } },
            { id: 'c6', type: 'function', function: { name: 'read', arguments: '{"path":"src/escape-link.txt"}' } },
            { id: 'c7', type: 'function', function: { name: 'read', arguments: '{"path":"../escape.txt"}' } },
          ],
          annotations: [],
          usage: { prompt_tokens: 150, completion_tokens: 40, total_tokens: 190 },
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      }
      return {
        model: 'gemini-neon',
        content: JSON.stringify({ file: 'src/auth.mjs', functionName: 'refreshToken' }),
        toolCalls: [],
        annotations: [],
        usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        incomplete: false,
        incompleteReason: null,
        streamed: false,
      };
    },
    formatError: (e) => e.message,
  };

  const schema = JSON.stringify({
    type: 'object',
    additionalProperties: false,
    required: ['file', 'functionName'],
    properties: { file: { type: 'string' }, functionName: { type: 'string' } },
  });

  const cap = makeCapture();
  const code = await runGeminiCli(
    ['ask', '--tools', 'readonly', '--cwd', dir, '--max-turns', '5', '--verbose', '--schema', schema, '--json', 'Find token refresh'],
    {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    },
  );
  assert.equal(code, 0, cap.err);
  assert.equal(requests.length, 3);
  assert.match(cap.err, /\[turn 1\] ls\(\.\)/);
  assert.match(cap.err, /\[turn 2\] read\(src\/auth\.mjs\)/);

  const out = JSON.parse(cap.out);
  assert.equal(out.ok, true);
  assert.equal(out.turns, 3);
  assert.equal(out.toolCalls.length, 7);
  assert.deepEqual(out.parsed, { file: 'src/auth.mjs', functionName: 'refreshToken' });
  assert.equal(out.usage.total_tokens, 540);

  // Verify tool outputs sent in turn 2 and turn 3 enforced security boundaries
  const turn2Messages = requests[1].messages;
  const lsOut = turn2Messages.find((m) => m.tool_call_id === 'c1')?.content || '';
  assert.match(lsOut, /src\//);
  assert.match(lsOut, /\.env\.example/);
  assert.doesNotMatch(lsOut, /(?:^|\n)\.env(?:\n|$)/);
  assert.doesNotMatch(lsOut, /\.git/);

  const turn3Messages = requests[2].messages;
  assert.match(turn3Messages.find((m) => m.tool_call_id === 'c4')?.content || '', /L1: export function refreshToken/);
  assert.match(turn3Messages.find((m) => m.tool_call_id === 'c5')?.content || '', /Access denied for protected secret path/);
  assert.match(turn3Messages.find((m) => m.tool_call_id === 'c6')?.content || '', /Refusing symlink path/);
  assert.match(turn3Messages.find((m) => m.tool_call_id === 'c7')?.content || '', /escapes workspace root/);

  // Max turns exceeded fails cleanly with exit 1
  {
    const loopHandlers = {
      async runChatTurn() {
        return {
          model: 'gemini-neon',
          content: '',
          toolCalls: [{ id: 'loop1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
          annotations: [],
          usage: null,
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      },
      formatError: (e) => e.message,
    };
    const loopCap = makeCapture();
    const loopCode = await runGeminiCli(
      ['ask', '--tools', 'ls', '--cwd', dir, '--max-turns', '2', '--json', 'Loop forever'],
      {
        env: {},
        stdin: makeStdin('', { isTTY: true }),
        stdout: loopCap.stdout,
        stderr: loopCap.stderr,
        toolHandlers: loopHandlers,
      },
    );
    assert.equal(loopCode, 1);
    const errObj = JSON.parse(loopCap.err);
    assert.equal(errObj.ok, false);
    assert.equal(errObj.code, 'MAX_TURNS_EXCEEDED');
    assert.equal(errObj.turns, 2);
    assert.equal(errObj.toolCalls.length, 1);
  }
});

test('read-only tools harden glob/grep termination, case-folded & cwd-root secrets, platform aliases, tool-call batch IDs, strict UTF-8 -f, and direct --schema recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-sec-'));
  const credDir = path.join(dir, '.gemini-app2api-cli');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'auth.json'), '{"refresh":"secret"}\n');
  fs.writeFileSync(path.join(dir, 'a'.repeat(80) + '.txt'), 'hello\n');
  const badUtf8 = path.join(dir, 'bad-utf8.txt');
  fs.writeFileSync(badUtf8, Buffer.from([0x61, 0xff, 0xfe, 0x62]));

  // 1. Non-NUL invalid UTF-8 -f file is rejected
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '-f', badUtf8, 'Inspect'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 1);
    assert.match(cap.err, /not valid UTF-8/i);
  }

  // 2. When --cwd IS ~/.gemini-app2api-cli, reading auth.json is still denied; case-folded .ENV / NTFS / trailing-dot / regex grep / evil glob all safe
  {
    const seen = [];
    const handlers = {
      async runChatTurn(payload) {
        seen.push(structuredClone(payload));
        if (seen.length === 1) {
          return {
            model: 'gemini-neon',
            content: '',
            toolCalls: [
              { id: '', type: 'function', function: { name: 'read', arguments: '{"path":"auth.json"}' } },
              { id: 'dup', type: 'function', function: { name: 'read', arguments: '{"path":".ENV"}' } },
              { id: 'dup', type: 'function', function: { name: 'read', arguments: '{"path":".env."}' } },
              { id: 'ntfs', type: 'function', function: { name: 'read', arguments: '{"path":"foo:stream"}' } },
              { id: 're', type: 'function', function: { name: 'grep', arguments: '{"pattern":"(a+)+$","regex":true}' } },
            ],
            annotations: [],
            usage: null,
            incomplete: false,
            incompleteReason: null,
            streamed: false,
          };
        }
        return {
          model: 'gemini-neon',
          content: 'all blocked',
          toolCalls: [],
          annotations: [],
          usage: null,
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      },
      formatError: (e) => e.message,
    };
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--tools', 'readonly', '--cwd', credDir, '--json', 'Probe'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    const out = JSON.parse(cap.out);
    // All 5 normalized IDs are non-empty and unique across assistant.tool_calls and role:tool
    const assistantCalls = seen[1].messages.find((m) => m.role === 'assistant').tool_calls;
    const toolMsgs = seen[1].messages.filter((m) => m.role === 'tool');
    assert.equal(assistantCalls.length, 5);
    assert.equal(new Set(assistantCalls.map((c) => c.id)).size, 5);
    assert.deepEqual(assistantCalls.map((c) => c.id), toolMsgs.map((m) => m.tool_call_id));
    assert.match(toolMsgs[0].content, /Access denied for protected secret path/);
    assert.match(toolMsgs[1].content, /Access denied for protected secret path/);
    assert.match(toolMsgs[2].content, /Refusing unsafe path segment/);
    assert.match(toolMsgs[3].content, /Refusing unsafe path segment/);
    assert.match(toolMsgs[4].content, /Regex search is disabled/);
    assert.equal(out.toolCalls.length, 5);
  }

  // 3. Linear-time glob handles multi-wildcard pathological pattern quickly without backtracking hang
  {
    const seen = [];
    const handlers = {
      async runChatTurn(payload) {
        seen.push(structuredClone(payload));
        if (seen.length === 1) {
          return {
            model: 'gemini-neon',
            content: '',
            toolCalls: [
              { id: 'g1', type: 'function', function: { name: 'find', arguments: '{"pattern":"*a*a*a*a*a*a*a*a*a*a*b"}' } },
            ],
            annotations: [],
            usage: null,
            incomplete: false,
            incompleteReason: null,
            streamed: false,
          };
        }
        return {
          model: 'gemini-neon',
          content: 'done',
          toolCalls: [],
          annotations: [],
          usage: null,
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      },
      formatError: (e) => e.message,
    };
    const t0 = Date.now();
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--tools', 'find', '--cwd', dir, 'Find'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    assert.ok(Date.now() - t0 < 2000, 'Linear glob must finish fast without backtracking');
    assert.equal(seen[1].messages.find((m) => m.tool_call_id === 'g1')?.content, '(no matching files)');
  }

  // 4. Direct HTTP/2 --schema performs 1x automatic structured_output recovery on invalid first response
  {
    const makeNativeFrame = (text, id = 'resp-so-1') => {
      const str = (n, value) => m(n, Buffer.from(value));
      const inner = [
        m(1, Buffer.concat([str(1, id), m(2, str(1, text))])),
        v(9, 1),
        str(30, 'Used 4 Neon High model'),
        v(41, 3),
        v(42, 2),
      ];
      return m(1003, m(1, Buffer.concat(inner)));
    };
    let attempts = 0;
    const handlers = createMcpToolHandlers({
      authManager: {
        getValidCredential: async () => ({
          type: 'oauth',
          refresh: 'r-so',
          access: 'tok-so',
          expires: Date.now() + 600_000,
          subscriptionTier: 'pro',
        }),
      },
      env: {},
      clientLabel: CLI_AUTH_OWNER,
      loginCommand: 'npx gemini-app-cli login',
      openTurn: () => {
        attempts += 1;
        const reply = attempts === 1 ? 'Not valid json at all' : '{"ok":true}';
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (async function* () {
            yield { type: 'frame', bytes: makeNativeFrame(reply, `resp-so-${attempts}`) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });
    const schema = JSON.stringify({
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--schema', schema, 'Return ok'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    assert.equal(attempts, 2);
    assert.deepEqual(JSON.parse(cap.out), { ok: true });
  }
});

test('Carbon review regressions: src/**/*.ts glob, emoji grep truncation, symlinked parent -o, --json -o, budget edge, and call ID sanitization', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-carbon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, 'src', 'a', 'b'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src_other'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const root = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'a', 'b', 'deep.ts'), 'export const deep = 2;\n');
  fs.writeFileSync(path.join(dir, 'src_other', 'nope.ts'), 'export const nope = 3;\n');
  fs.writeFileSync(path.join(dir, '..notes.txt'), 'leading double-dot regular file\n');
  // Put an emoji surrogate pair right across UTF-16 index 299..300 so naive slice(0, 300) splits it
  fs.writeFileSync(path.join(dir, 'emoji.txt'), `${'x'.repeat(299)}😀${'y'.repeat(40)} MATCH_ME\n`);
  // Large text file to test cumulative 256 KiB budget edge without deadlock
  fs.writeFileSync(path.join(dir, 'big.txt'), `${'z'.repeat(200)}\n`.repeat(200));

  // Symlinked parent directory (like macOS /tmp -> private/tmp)
  const realOutDir = path.join(dir, 'real-out');
  fs.mkdirSync(realOutDir, { recursive: true });
  const symOutDir = path.join(dir, 'sym-out');
  fs.symlinkSync(realOutDir, symOutDir, 'dir');

  // 1. src/**/*.ts matches both src/index.ts and src/a/b/deep.ts; emoji grep stays well-formed; call:bad normalized; ..notes.txt allowed
  {
    const seen = [];
    const handlers = {
      async runChatTurn(payload) {
        seen.push(structuredClone(payload));
        if (seen.length === 1) {
          return {
            model: 'gemini-neon',
            content: '',
            toolCalls: [
              { id: 'call:bad/id', type: 'function', function: { name: 'find', arguments: '{"pattern":"src/**/*.ts"}' } },
              { id: 'c_rel', type: 'function', function: { name: 'find', arguments: '{"pattern":"./src/**/*.ts"}' } },
              { id: 'c_emoji', type: 'function', function: { name: 'grep', arguments: '{"pattern":"MATCH_ME","path":"emoji.txt"}' } },
              { id: 'c_dot', type: 'function', function: { name: 'read', arguments: '{"path":"..notes.txt"}' } },
            ],
            annotations: [],
            usage: null,
            incomplete: false,
            incompleteReason: null,
            streamed: false,
          };
        }
        return {
          model: 'gemini-neon',
          content: 'verified',
          toolCalls: [],
          annotations: [],
          usage: null,
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      },
      formatError: (e) => e.message,
    };
    const outJsonPath = path.join(symOutDir, 'report.json');
    const cap = makeCapture();
    const code = await runGeminiCli(
      ['ask', '--tools', 'readonly', '--cwd', dir, '--json', '-o', outJsonPath, 'Check all'],
      {
        env: {},
        stdin: makeStdin('', { isTTY: true }),
        stdout: cap.stdout,
        stderr: cap.stderr,
        toolHandlers: handlers,
      },
    );
    assert.equal(code, 0, cap.err);
    // --json -o writes to file inside symlinked parent dir and keeps stdout empty
    assert.equal(cap.out, '');
    const written = JSON.parse(fs.readFileSync(outJsonPath, 'utf8'));
    assert.equal(written.ok, true);
    assert.equal(written.content, 'verified');

    const turn2 = seen[1].messages;
    const assistantCalls = turn2.find((m) => m.role === 'assistant').tool_calls;
    assert.match(assistantCalls[0].id, /^[A-Za-z0-9_-]{1,256}$/);
    const findOut = turn2.find((m) => m.tool_call_id === assistantCalls[0].id).content;
    assert.match(findOut, /src\/index\.ts/);
    assert.match(findOut, /src\/a\/b\/deep\.ts/);
    assert.doesNotMatch(findOut, /src_other\/nope\.ts/);
    assert.equal(turn2.find((m) => m.tool_call_id === 'c_rel').content, findOut);

    const emojiOut = turn2.find((m) => m.tool_call_id === 'c_emoji').content;
    assert.equal(emojiOut.isWellFormed(), true);
    assert.equal(Buffer.from(emojiOut).toString('utf8'), emojiOut);

    const dotOut = turn2.find((m) => m.tool_call_id === 'c_dot').content;
    assert.match(dotOut, /leading double-dot regular file/);
  }

  // 2. Cumulative 256 KiB budget cleanly switches to budgetExhaustedNotice (never deadlocks to empty string)
  {
    const seen = [];
    const handlers = {
      async runChatTurn(payload) {
        seen.push(structuredClone(payload));
        if (seen.length === 1) {
          // 12 reads of ~32 KiB each exceeds 256 KiB cumulative budget
          const calls = Array.from({ length: 12 }, (_, idx) => ({
            id: `r_${idx}`,
            type: 'function',
            function: { name: 'read', arguments: '{"path":"big.txt","offset":1,"limit":200}' },
          }));
          return {
            model: 'gemini-neon',
            content: '',
            toolCalls: calls,
            annotations: [],
            usage: null,
            incomplete: false,
            incompleteReason: null,
            streamed: false,
          };
        }
        return {
          model: 'gemini-neon',
          content: 'budget-handled',
          toolCalls: [],
          annotations: [],
          usage: null,
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      },
      formatError: (e) => e.message,
    };
    const cap = makeCapture();
    const code = await runGeminiCli(['ask', '--tools', 'read', '--cwd', dir, 'Read lots'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    const toolResults = seen[1].messages.filter((m) => m.role === 'tool').map((m) => m.content);
    assert.ok(toolResults.every((txt) => txt.length > 0), 'No tool result may deadlock to empty string');
    assert.ok(toolResults.some((txt) => txt.includes('cumulative read-only tool output budget reached')));
  }

  // 3. search --json -o writes structured JSON to file
  {
    const searchOut = path.join(symOutDir, 'search.json');
    const handlers = {
      async runGeminiSearch() {
        return {
          model: 'gemini-neon',
          content: 'Found it',
          annotations: [],
          usage: null,
          incomplete: false,
          incompleteReason: null,
          streamed: false,
        };
      },
      formatError: (e) => e.message,
    };
    const cap = makeCapture();
    const code = await runGeminiCli(['search', '--json', '-o', searchOut, 'test query'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.out, '');
    assert.equal(JSON.parse(fs.readFileSync(searchOut, 'utf8')).content, 'Found it');
  }
});

test('readonly grep preserves case-insensitive matching and cursor BFS order', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-grep-case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'a', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'root.txt'), 'NOTHING_HERE\n');
  fs.writeFileSync(path.join(dir, 'a', 'upper.txt'), 'LINE1\nFOO_BAR_TARGET\n');
  fs.writeFileSync(path.join(dir, 'a', 'nested', 'deep.txt'), 'foo_bar_target\n');
  fs.writeFileSync(path.join(dir, 'b', 'mixed.txt'), 'Foo_Bar_Target\n');

  const exec = createReadonlyToolExecutor(dir);
  const caseSensitive = exec.execute('grep', { pattern: 'foo_bar_target' });
  assert.equal(caseSensitive.ok, true);
  assert.match(caseSensitive.output, /a\/nested\/deep\.txt:1: foo_bar_target/);
  assert.doesNotMatch(caseSensitive.output, /FOO_BAR_TARGET|Foo_Bar_Target/);

  const caseInsensitive = exec.execute('grep', { pattern: 'foo_bar_target', case_sensitive: false });
  assert.equal(caseInsensitive.ok, true);
  // BFS order: a/upper.txt and b/mixed.txt (depth 1) appear before a/nested/deep.txt (depth 2).
  const lines = caseInsensitive.output.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^a\/upper\.txt:2: FOO_BAR_TARGET$/);
  assert.match(lines[1], /^b\/mixed\.txt:1: Foo_Bar_Target$/);
  assert.match(lines[2], /^a\/nested\/deep\.txt:1: foo_bar_target$/);

  const found = exec.execute('find', {});
  assert.equal(found.ok, true);
  assert.deepEqual(found.output.split('\n'), [
    'root.txt',
    'a/upper.txt',
    'b/mixed.txt',
    'a/nested/deep.txt',
  ]);
});

test('CLI ask (plain and --tools) defaults confirmed Plus accounts to gemini-helium while preserving explicit -m gemini-neon and unconfirmed tiers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-plus-default-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'sample.txt'), 'hello\n');

  const str = (n, value) => m(n, Buffer.from(value));
  const frameForMode = (text, mode) =>
    m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([str(1, 'resp-plus'), m(2, str(1, text))])),
      v(9, 1),
      str(30, mode === 1 ? 'Used 4 Hydrogen model' : 'Used 4 Neon High model'),
      v(41, mode),
      v(42, 2),
    ])));

  const runCase = async ({ argv, subscriptionRpc }) => {
    const seenModes = [];
    const handlers = createMcpToolHandlers({
      authManager: {
        getValidCredential: async () => ({
          type: 'oauth',
          refresh: 'r-plus',
          access: 'tok-plus',
          expires: Date.now() + 600_000,
          subscriptionTier: 'plus',
          ...(subscriptionRpc ? { subscriptionRpc } : {}),
        }),
      },
      env: {},
      clientLabel: CLI_AUTH_OWNER,
      loginCommand: 'npx gemini-app-cli login',
      openTurn: (_token, opts) => {
        seenModes.push(opts.modeCategory);
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: (async function* () {
            yield { type: 'frame', bytes: frameForMode(`mode:${opts.modeCategory}`, opts.modeCategory) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      },
    });
    const cap = makeCapture();
    const code = await runGeminiCli(argv, {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: handlers,
    });
    assert.equal(code, 0, cap.err);
    return { seenModes, out: cap.out.trim() };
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

test('CLI image generates & edits images (default cwd, -o create-only, -o - raw bytes, -r references, --json, stdin, and usage guards)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-image-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refPng = path.join(dir, 'ref.png');
  fs.writeFileSync(refPng, ONE_PIXEL_PNG);
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

  const makeBinaryCapture = ({ stdoutIsTTY = false } = {}) => {
    const outChunks = [];
    let err = '';
    const stdout = {
      isTTY: stdoutIsTTY,
      write(chunk) {
        outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
        return true;
      },
    };
    const stderr = {
      write(chunk) {
        err += String(chunk);
        return true;
      },
    };
    return {
      stdout,
      stderr,
      get outBuf() { return Buffer.concat(outChunks); },
      get out() { return Buffer.concat(outChunks).toString('utf8'); },
      get err() { return err; },
    };
  };

  const calls = [];
  const makeImageHandlers = () => ({
    async runGeminiGenerateImage(args, opts) {
      calls.push({ args, opts });
      return {
        data: fakeJpeg,
        mimeType: 'image/jpeg',
        width: 1024,
        height: 576,
        model: args.model || 'nano-banana',
        attribution: 'Generated test image',
      };
    },
    formatError: (e) => e.message,
  });

  // 1. -o <path> with -r reference image, -a 16:9, -m gemini-neon, --json
  {
    const outPath = path.join(dir, 'out-1.jpg');
    const cap = makeBinaryCapture();
    const code = await runGeminiCli(
      ['image', '-r', refPng, '-a', '16:9', '-m', 'gemini-neon', '-o', outPath, '--json', 'Make it watercolor'],
      {
        env: {},
        cwd: dir,
        stdin: makeStdin('', { isTTY: true }),
        stdout: cap.stdout,
        stderr: cap.stderr,
        toolHandlers: makeImageHandlers(),
      },
    );
    assert.equal(code, 0, cap.err);
    assert.deepEqual(fs.readFileSync(outPath), fakeJpeg);
    const parsed = JSON.parse(cap.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.path, outPath);
    assert.equal(parsed.mimeType, 'image/jpeg');
    assert.equal(parsed.bytes, fakeJpeg.length);
    assert.equal(parsed.width, 1024);
    assert.equal(parsed.height, 576);
    assert.equal(parsed.model, 'gemini-neon');
    assert.equal(calls.at(-1).args.prompt, 'Make it watercolor');
    assert.equal(calls.at(-1).args.aspect_ratio, '16:9');
    assert.deepEqual(calls.at(-1).args.images, [{ path: path.resolve(dir, refPng) }]);

    // Existing file at -o refuses overwrite BEFORE calling runGeminiGenerateImage (0 wasted quota)
    const callsBeforeExisting = calls.length;
    const cap2 = makeBinaryCapture();
    const code2 = await runGeminiCli(
      ['image', '-o', outPath, 'Second try'],
      {
        env: {},
        cwd: dir,
        stdin: makeStdin('', { isTTY: true }),
        stdout: cap2.stdout,
        stderr: cap2.stderr,
        toolHandlers: makeImageHandlers(),
      },
    );
    assert.equal(code2, 1);
    assert.match(cap2.err, /Refusing to overwrite existing file/i);
    assert.equal(calls.length, callsBeforeExisting, 'Existing -o must fail before invoking image generation');
  }

  // 2. Default output (no -o) saves create-only in cwd and prints saved file path to stdout
  {
    const cap = makeBinaryCapture();
    const code = await runGeminiCli(['image'], {
      env: {},
      cwd: dir,
      stdin: makeStdin('A geometric compass from stdin\n', { isTTY: false }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: makeImageHandlers(),
    });
    assert.equal(code, 0, cap.err);
    const savedPath = cap.out.trim();
    assert.equal(path.dirname(savedPath), dir);
    assert.match(path.basename(savedPath), /^gemini-image-.*\.jpg$/);
    assert.deepEqual(fs.readFileSync(savedPath), fakeJpeg);
    assert.equal(calls.at(-1).args.prompt, 'A geometric compass from stdin');
  }

  // 3. -o - writes raw binary image bytes directly to stdout
  {
    const cap = makeBinaryCapture({ stdoutIsTTY: false });
    const code = await runGeminiCli(['image', '-o', '-', 'Raw bytes test'], {
      env: {},
      cwd: dir,
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: makeImageHandlers(),
    });
    assert.equal(code, 0, cap.err);
    assert.deepEqual(cap.outBuf, fakeJpeg);
  }

  // 4. Usage guards (exit 2): -o - on TTY, -o - with --json, >4 references, missing prompt, bad aspect ratio
  {
    const ttyCap = makeBinaryCapture({ stdoutIsTTY: true });
    assert.equal(
      await runGeminiCli(['image', '-o', '-', 'hi'], {
        env: {},
        cwd: dir,
        stdin: makeStdin('', { isTTY: true }),
        stdout: ttyCap.stdout,
        stderr: ttyCap.stderr,
      }),
      2,
    );
    assert.match(ttyCap.err, /TTY|terminal/i);

    const jsonDashCap = makeBinaryCapture({ stdoutIsTTY: false });
    assert.equal(
      await runGeminiCli(['image', '-o', '-', '--json', 'hi'], {
        env: {},
        cwd: dir,
        stdin: makeStdin('', { isTTY: true }),
        stdout: jsonDashCap.stdout,
        stderr: jsonDashCap.stderr,
      }),
      2,
    );
    assert.equal(JSON.parse(jsonDashCap.err).code, 'CLI_USAGE');

    const tooManyRefs = makeBinaryCapture();
    assert.equal(
      await runGeminiCli(
        ['image', '-r', refPng, '-r', refPng, '-r', refPng, '-r', refPng, '-r', refPng, 'hi'],
        {
          env: {},
          cwd: dir,
          stdin: makeStdin('', { isTTY: true }),
          stdout: tooManyRefs.stdout,
          stderr: tooManyRefs.stderr,
        },
      ),
      2,
    );
    assert.match(tooManyRefs.err, /max 4/i);

    const badAr = makeBinaryCapture();
    assert.equal(
      await runGeminiCli(['image', '-a', '99:1', 'hi'], {
        env: {},
        cwd: dir,
        stdin: makeStdin('', { isTTY: true }),
        stdout: badAr.stdout,
        stderr: badAr.stderr,
      }),
      2,
    );
    assert.match(badAr.err, /aspect/i);

    const noPrompt = makeBinaryCapture();
    assert.equal(
      await runGeminiCli(['image'], {
        env: {},
        cwd: dir,
        stdin: makeStdin('', { isTTY: true }),
        stdout: noPrompt.stdout,
        stderr: noPrompt.stderr,
      }),
      2,
    );
    assert.match(noPrompt.err, /prompt is required/i);
  }
});

test('CLI ask --pdf and standalone MCP ask_gemini documents load local PDFs safely, refuse symlinks, and guide binary -f to --pdf', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-pdf-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const validPdf = Buffer.from(
    '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
    'latin1',
  );
  const pdfPath = path.join(dir, 'sample.pdf');
  fs.writeFileSync(pdfPath, validPdf);
  const symPath = path.join(dir, 'link.pdf');
  fs.symlinkSync(pdfPath, symPath);

  const uploaded = [];
  const makeNativeFrame = (text) => {
    const str = (n, value) => m(n, Buffer.from(value));
    const inner = [
      m(1, Buffer.concat([str(1, 'resp-pdf-1'), m(2, str(1, text))])),
      v(9, 1),
      str(30, 'Used 4 Neon High model'),
      v(41, 3),
      v(42, 2),
    ];
    return m(1003, m(1, Buffer.concat(inner)));
  };
  const authManager = {
    getValidCredential: async () => ({
      type: 'oauth',
      refresh: 'r-pdf',
      access: 'tok-pdf',
      expires: Date.now() + 60_000,
      accountEpoch: 1,
      subscriptionTier: 'pro',
      subscriptionRpc: 'GetUserStatus',
    }),
    status: () => ({ signedIn: true, subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' }),
  };
  const handlers = createMcpToolHandlers({
    authManager,
    uploadImages: async (_tok, items) => {
      uploaded.push(...items.map((i) => ({ mimeType: i.mimeType, bytes: i.data.length })));
      return items.map((i, idx) => ({ blobId: `cli-pdf-blob-${idx}`, mimeType: i.mimeType }));
    },
    openTurn: (_tok, opts) => {
      assert.equal(opts.images?.length, 1);
      assert.equal(opts.images[0].mimeType, 'application/pdf');
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeNativeFrame('PDF summary complete.') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  // 1. CLI `gemini-app ask --pdf sample.pdf` uploads application/pdf and succeeds
  const cap = makeCapture();
  const code = await runGeminiCli(['ask', '--no-stream', '--pdf', pdfPath, 'Summarize this PDF'], {
    env: {},
    cwd: dir,
    stdin: makeStdin('', { isTTY: true }),
    stdout: cap.stdout,
    stderr: cap.stderr,
    authManager,
    toolHandlers: handlers,
  });
  assert.equal(code, 0, cap.err);
  assert.match(cap.out, /PDF summary complete/);
  assert.deepEqual(uploaded, [{ mimeType: 'application/pdf', bytes: validPdf.length }]);

  // 2. Standalone MCP `ask_gemini` with symlink path refuses symlink
  const symRes = await handlers.callTool('ask_gemini', {
    prompt: 'Read symlinked PDF',
    documents: [{ path: symPath }],
  });
  assert.equal(symRes.isError, true);
  assert.match(symRes.content[0].text, /symlink|not found/i);

  // 3. Passing a binary file with NUL bytes to `-f` guides user to `-i` / `--pdf`
  const binPath = path.join(dir, 'binary.pdf');
  fs.writeFileSync(binPath, Buffer.concat([validPdf, Buffer.from([0x00, 0x01])]));
  const capBin = makeCapture();
  const binCode = await runGeminiCli(['ask', '-f', binPath, 'Read'], {
    env: {},
    cwd: dir,
    stdin: makeStdin('', { isTTY: true }),
    stdout: capBin.stdout,
    stderr: capBin.stderr,
    authManager,
    toolHandlers: handlers,
  });
  assert.equal(binCode, 1);
  assert.match(capBin.err, /--pdf/);

  // 4. Review P2-3: shared cumulative byteBudget rejects combined image+PDF preload early before reading oversized next file
  const tightBudget = handlers.createAttachmentByteBudget(validPdf.length + 10);
  await handlers.loadLocalOrInlineDocumentPartsAsync([{ path: pdfPath }], { byteBudget: tightBudget });
  await assert.rejects(
    () => handlers.loadLocalOrInlineDocumentPartsAsync([{ path: pdfPath }], { byteBudget: tightBudget }),
    (err) => err?.code === 'IMAGES_TOO_LARGE' && err?.status === 413,
  );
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
  const run = async (argv, extra = {}) => {
    const cap = makeCapture();
    const code = await runGeminiCli(argv, {
      env: {},
      authManager: auth,
      historyFetch,
      stdout: cap.stdout,
      stderr: cap.stderr,
      ...extra,
    });
    return { code, out: cap.out, err: cap.err };
  };

  // 1. help documents the read-only history command without --yes or on/off write actions.
  {
    const cap = makeCapture();
    assert.equal(await runGeminiCli(['--help'], { env: {}, stdout: cap.stdout, stderr: cap.stderr }), 0);
    assert.match(cap.out, /gemini-app history \[status\]/);
    assert.doesNotMatch(cap.out, /gemini-app history \[status\|on\|off\]/);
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
    const cap = makeCapture();
    cap.stderr.isTTY = true;
    const reads = [];
    const code = await runGeminiCli(['ask', 'hello'], {
      env: {},
      stdin: makeStdin('', { isTTY: true }),
      stdout: cap.stdout,
      stderr: cap.stderr,
      toolHandlers: askHandlers,
      authManager,
      historyFetch: async (token) => { reads.push(token); return true; },
    });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.out, 'plain answer\n');
    assert.equal(cap.err, '');
    assert.deepEqual(reads, []);
  }

  // 2. login warns on stderr ONLY when History is explicitly OFF; stdout remains clean.
  {
    const cap = makeCapture();
    const code = await runGeminiCli(['login'], {
      env: {},
      stdout: cap.stdout,
      stderr: cap.stderr,
      authManager: { ...authManager, login: async () => ({ subscriptionTier: 'pro', authPath: '/tmp/synthetic/auth.json' }) },
      historyFetch: async () => false,
    });
    assert.equal(code, 0);
    assert.match(cap.out, /Signed in to Google Gemini \(tier: AI Pro\)/);
    assert.equal(cap.out.includes('History'), false);
    assert.equal(cap.err, `${GEMINI_CLI_HISTORY_OFF_WARNING}\n`);
    assert.match(cap.err, /forces Auto model selection/);
  }

  // 3. login stays silent when History is ON, Unknown (null), or lookup fails.
  for (const historyFetch of [async () => true, async () => null, async () => { throw new Error('offline'); }]) {
    const cap = makeCapture();
    const code = await runGeminiCli(['login'], {
      env: {},
      stdout: cap.stdout,
      stderr: cap.stderr,
      authManager: { ...authManager, login: async () => ({ subscriptionTier: 'pro', authPath: '/tmp/synthetic/auth.json' }) },
      historyFetch,
    });
    assert.equal(code, 0);
    assert.equal(cap.err, '');
  }
});
