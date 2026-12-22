import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { CLI_VERSION } from '../extensions/cli/cli.js';
import {
  ONE_PIXEL_PNG,
  installIsolatedCliHome,
  makeDirectHandlers,
  makeNativeFrame,
  makeNativeTurn,
  makeTempDir,
  runCli,
} from './helpers/cli-extension-helpers.mjs';

installIsolatedCliHome();

test('CLI help, version, unknown commands, and usage validation return clean exit codes without hanging', async () => {
  for (const argv of [[], ['--help'], ['-h'], ['help'], ['ask', '--help']]) {
    const res = await runCli(argv);
    assert.equal(res.code, 0);
    assert.match(res.out, /gemini-app-cli v/);
    assert.match(res.out, /gemini-app ask/);
  }

  {
    const res = await runCli(['--version']);
    assert.equal(res.code, 0);
    assert.equal(res.out.trim(), CLI_VERSION);
  }

  {
    const res = await runCli(['bogus']);
    assert.equal(res.code, 2);
    assert.match(res.err, /Unknown command: bogus/);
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
    const res = await runCli(badArgv);
    assert.equal(res.code, 2, `Expected exit 2 for ${JSON.stringify(badArgv)}, got ${res.code} (err: ${res.err})`);
    assert.equal(res.out, '');
    assert.ok(res.err.length > 0);
  }
});

test('check-update is explicit, needs no account, and does not install anything', async () => {
  const result = { current: '1.0.0', latest: '1.1.0', available: true, checkedAt: 1 };
  const checkUpdates = async ({ manual }) => {
    assert.equal(manual, true);
    return result;
  };
  const res = await runCli(['check-update', '--json'], { checkUpdates });
  assert.equal(res.code, 0);
  assert.deepEqual(JSON.parse(res.out), result);
  assert.equal(res.err, '');
  const bad = await runCli(['check-update', '--install'], { checkUpdates });
  assert.equal(bad.code, 2);
});

test('models command lists direct oauth models in text and JSON (ignoring GEMINI_GATEWAY_URL)', async () => {
  const oauthRes = await runCli(['models', '--json']);
  assert.equal(oauthRes.code, 0);
  const oauthData = JSON.parse(oauthRes.out);
  assert.equal(oauthData.ok, true);
  assert.equal(oauthData.mode, 'oauth');
  assert.deepEqual(oauthData.models.find((m) => m.id === 'gemini-neon'), {
    id: 'gemini-neon',
    contextWindow: 256000,
    maxOutputTokens: 16384,
    thinking: true,
    default: true,
  });
  assert.deepEqual(oauthData.models.find((m) => m.id === 'gemini-auto'), {
    id: 'gemini-auto',
    contextWindow: 128000,
    maxOutputTokens: 8192,
    thinking: false,
    default: false,
  });

  const envRes = await runCli(['models', '--json'], {
    env: { GEMINI_GATEWAY_URL: 'http://127.0.0.1:18989' },
  });
  assert.equal(envRes.code, 0);
  const envData = JSON.parse(envRes.out);
  assert.equal(envData.mode, 'oauth');
  assert.equal(envData.models.some((m) => m.id === 'gemini-auto'), true);

  const textRes = await runCli(['models']);
  assert.equal(textRes.code, 0);
  assert.match(textRes.out, /gemini-neon/);
  assert.match(textRes.out, /\(default\)/);
});

test('models command lists gemini-carbon with Neon-equivalent metadata in the direct oauth mode without making it the default', async () => {
  const oauthRes = await runCli(['models', '--json']);
  assert.equal(oauthRes.code, 0);
  const oauthData = JSON.parse(oauthRes.out);
  assert.deepEqual(oauthData.models.map((m) => m.id), ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  assert.deepEqual(oauthData.models.find((m) => m.id === 'gemini-carbon'), {
    id: 'gemini-carbon',
    contextWindow: 256000,
    maxOutputTokens: 16384,
    thinking: true,
    default: false,
  });
  assert.deepEqual(oauthData.models.filter((m) => m.default).map((m) => m.id), ['gemini-neon']);

  const textRes = await runCli(['models']);
  assert.equal(textRes.code, 0);
  assert.match(textRes.out, /gemini-carbon/);
  const helpRes = await runCli(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.out, /gemini-carbon/);
});

test('ask supports positional prompts, stdin piping, -- separator, --system-file, -i images, -o output, and --json', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-ask-');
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
    const res = await runCli(
      ['ask', '-m', 'gemini-helium', '-t', 'low', '--system-file', sysFile, '-i', imgFile, '--timeout', '45', '--', 'Review', 'this'],
      { stdinText: 'diff --git a/x b/x\n+const y = 1;\n', stdinIsTTY: false, toolHandlers },
    );
    assert.equal(res.code, 0);
    assert.equal(res.out, 'Hello world\n');
    assert.equal(res.err, '');
    const call = seenCalls.at(-1);
    assert.equal(call.args.model, 'gemini-helium');
    assert.equal(call.args.thinking_level, 'low');
    assert.equal(call.args.system, 'Be ultra concise.');
    assert.deepEqual(call.args.images, [{ path: imgFile }]);
    assert.equal(call.args.prompt, 'Review this\n\ndiff --git a/x b/x\n+const y = 1;');
    assert.equal(call.opts.timeoutMs, 45_000);
    assert.equal(typeof call.opts.onTextDelta, 'function');
  }

  // -t 4 parses as numeric Medium (4)
  {
    const res = await runCli(['ask', '-t', '4', 'Medium check'], { toolHandlers });
    assert.equal(res.code, 0);
    assert.equal(seenCalls.at(-1).args.thinking_level, 4);
  }

  // --json disables raw token streaming and emits structured JSON
  {
    const res = await runCli(['ask', '--json', '--', '-v is literal'], { toolHandlers });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.content, 'Hello world');
    assert.equal(parsed.usage.total_tokens, 12);
    assert.equal(seenCalls.at(-1).args.prompt, '-v is literal');
    assert.equal(seenCalls.at(-1).opts.onTextDelta, undefined);
  }

  // --output writes file safely without printing to stdout
  {
    const res = await runCli(['ask', '-o', outFile, 'Save me'], { toolHandlers });
    assert.equal(res.code, 0);
    assert.equal(res.out, '');
    assert.equal(fs.readFileSync(outFile, 'utf8'), 'Hello world\n');
  }

  // Symlinked --system-file and symlinked --output are refused
  const symSys = path.join(dir, 'sym-system.txt');
  fs.symlinkSync(sysFile, symSys);
  {
    const res = await runCli(['ask', '--system-file', symSys, 'hi'], { toolHandlers });
    assert.equal(res.code, 1);
    assert.match(res.err, /symlink refused/i);
  }

  const symOut = path.join(dir, 'sym-out.txt');
  fs.symlinkSync(outFile, symOut);
  {
    const res = await runCli(['ask', '-o', symOut, 'hi'], { toolHandlers });
    assert.equal(res.code, 1);
    assert.match(res.err, /symlink/i);
  }
});

test('ask streams direct native deltas and fails closed on truncated direct streams', async () => {
  // Clean multi-frame direct native stream
  {
    const handlers = makeDirectHandlers({
      openTurn: () => makeNativeTurn([
        { type: 'frame', bytes: makeNativeFrame('Part 1 ', { complete: false }) },
        { type: 'frame', bytes: makeNativeFrame('Part 1 Part 2', { complete: true }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
    });
    const res = await runCli(['ask', 'hello'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    assert.equal(res.out, 'Part 1 Part 2\n');
    assert.equal(res.err, '');
  }

  // Truncated direct stream (complete: false, no end event) exits 1
  {
    const handlers = makeDirectHandlers({
      openTurn: () => makeNativeTurn(
        [{ type: 'frame', bytes: makeNativeFrame('Halfway', { complete: false }) }],
        { grpcStatus: null, ended: false },
      ),
    });
    const res = await runCli(['ask', 'hello'], { toolHandlers: handlers });
    assert.equal(res.code, 1);
    assert.match(res.err, /INCOMPLETE_NATIVE_RESPONSE/);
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
    const res = await runCli(['search', 'Node 24 LTS'], { toolHandlers: handlers });
    assert.equal(res.code, 0);
    assert.equal(seenQueries.at(-1).query, 'Node 24 LTS');
    assert.match(res.out, /Node 24 is Active LTS\./);
    assert.match(res.out, /### Sources/);
    assert.match(res.out, /\[Node Releases\]\(https:\/\/nodejs\.org\/en\/about\/previous-releases\)/);
  }

  // --no-sources omits Sources section
  {
    const res = await runCli(['search', '--no-sources'], {
      stdinText: 'Node 24 LTS',
      stdinIsTTY: false,
      toolHandlers: handlers,
    });
    assert.equal(res.code, 0);
    assert.equal(res.out, 'Node 24 is Active LTS.\n');
  }

  // --json returns deduped sources array
  {
    const res = await runCli(['search', '--json', 'Node 24 LTS'], { toolHandlers: handlers });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.content, 'Node 24 is Active LTS.');
    assert.deepEqual(parsed.sources, [
      { title: 'Node Releases', url: 'https://nodejs.org/en/about/previous-releases' },
    ]);
  }
});

test('direct streaming honors getOutputCommitState before/after 2 KiB commit threshold and retries 403 once', async () => {
  // 1. Pre-commit same-id draft revision (< 2 KiB) cleanly resets without NON_MONOTONIC_NATIVE_RESPONSE
  {
    const handlers = makeDirectHandlers({
      openTurn: () => makeNativeTurn([
        { type: 'frame', bytes: makeNativeFrame('Draft answer that gets revised') },
        { type: 'frame', bytes: makeNativeFrame('Revised final answer!') },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
    });
    const res = await runCli(['ask', 'hello'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    assert.equal(res.out, 'Revised final answer!\n');
  }

  // 2. Post-commit non-monotonic rewrite (>= 2 KiB) fails closed with NON_MONOTONIC_NATIVE_RESPONSE
  {
    const bigDraft = 'A'.repeat(2_200);
    const handlers = makeDirectHandlers({
      openTurn: () => makeNativeTurn([
        { type: 'frame', bytes: makeNativeFrame(bigDraft) },
        { type: 'frame', bytes: makeNativeFrame('Completely different rewrite') },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
    });
    const res = await runCli(['ask', 'hello'], { toolHandlers: handlers });
    assert.equal(res.code, 1);
    assert.match(res.err, /NON_MONOTONIC_NATIVE_RESPONSE/);
  }

  // 3. Direct HTTP 403 (NATIVE_PERMISSION_REJECTED) before publish refreshes once and succeeds
  {
    const seenTokens = [];
    const handlers = makeDirectHandlers({
      openTurn: (accessToken) => {
        seenTokens.push(accessToken);
        if (seenTokens.length === 1) {
          return makeNativeTurn([{ type: 'end', httpStatus: 403, grpcStatus: 7 }], { httpStatus: 403, grpcStatus: 7 });
        }
        return makeNativeTurn([
          { type: 'frame', bytes: makeNativeFrame('Recovered after 403') },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ]);
      },
    });
    const res = await runCli(['ask', 'hello'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    assert.equal(res.out, 'Recovered after 403\n');
    assert.deepEqual(seenTokens, ['tok-initial', 'tok-refreshed']);
  }
});

test('CLI rejects missing value before flags, hard-linked output, invalid models as exit 2, JSON errors, and aborts open stdin pipes', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-edge-');

  // -o --json must fail as missing value (exit 2) with JSON error on stderr
  {
    const res = await runCli(['ask', '-o', '--json', 'hi']);
    assert.equal(res.code, 2);
    const errObj = JSON.parse(res.err);
    assert.equal(errObj.ok, false);
    assert.equal(errObj.code, 'CLI_USAGE');
  }

  // Unknown command with --json emits JSON error on stderr
  {
    const res = await runCli(['nope', '--json']);
    assert.equal(res.code, 2);
    assert.equal(JSON.parse(res.err).ok, false);
  }

  // Invalid model name exits 2 (usage error)
  {
    const res = await runCli(['ask', '-m', 'not-a-real-model', 'hi']);
    assert.equal(res.code, 2);
    assert.match(res.err, /Unsupported model/i);
  }

  // Hard-linked --output target is refused
  const origFile = path.join(dir, 'orig.txt');
  const hardLink = path.join(dir, 'hard.txt');
  fs.writeFileSync(origFile, 'keep');
  fs.linkSync(origFile, hardLink);
  {
    const res = await runCli(['ask', '-o', hardLink, 'hi'], {
      toolHandlers: {
        runAskGemini: async () => ({ content: 'new', model: 'gemini-neon', annotations: [], usage: null, incomplete: false, incompleteReason: null, streamed: false }),
        formatError: (e) => e.message,
      },
    });
    assert.equal(res.code, 1);
    assert.match(res.err, /hard-linked/i);
    assert.equal(fs.readFileSync(origFile, 'utf8'), 'keep');
  }

  // quota --timeout forwards timeoutMs to handleGeminiQuota
  {
    let seenTimeout = null;
    const res = await runCli(['quota', '--timeout', '7', '--json'], {
      toolHandlers: {
        handleGeminiQuota: async (_args, opts) => {
          seenTimeout = opts?.timeoutMs;
          return { content: [{ type: 'text', text: 'Pro · 90% left' }], _meta: { subscriptionTier: 'pro' } };
        },
        formatError: (e) => e.message,
      },
    });
    assert.equal(res.code, 0);
    assert.equal(seenTimeout, 7000);
    assert.equal(JSON.parse(res.out).subscriptionTier, 'pro');
  }

  // Aborting signal while piped stdin stays open unblocks immediately
  {
    const openPipe = new PassThrough();
    openPipe.isTTY = false;
    const ac = new AbortController();
    const promise = runCli(['ask'], { stdin: openPipe, signal: ac.signal });
    setTimeout(() => ac.abort(Object.assign(new Error('Interrupted'), { code: 'SIGINT' })), 15);
    const res = await promise;
    assert.equal(res.code, 1);
    assert.match(res.err, /Interrupted/);
  }
});

test('ask supports -f/--file attachments and --schema validated structured outputs (inline & file)', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-schema-');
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
  const handlers = makeDirectHandlers({
    openTurn: (_token, opts) => {
      seenTurn = opts;
      return makeNativeTurn([
        { type: 'frame', bytes: makeNativeFrame(directReply) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]);
    },
  });

  // 1. -f file + --schema file in plain text mode prints validated JSON (no streaming)
  {
    const res = await runCli(['ask', '-f', codeFile, '--schema', schemaFile, 'Audit this'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    assert.equal(seenTurn.emitHeaders, false);
    const fullPrompt = seenTurn.messages.map((x) => x.content).join('\n');
    assert.match(fullPrompt, /BEGIN ATTACHMENT_/);
    assert.match(fullPrompt, /export const answer = 42;/);
    assert.deepEqual(JSON.parse(res.out), { verdict: 'pass', score: 95 });
  }

  // 2. Inline --schema + --json returns parsed object alongside content
  {
    const inlineSchema = JSON.stringify({
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'score'],
      properties: { verdict: { type: 'string' }, score: { type: 'integer' } },
    });
    const res = await runCli(['ask', '--schema', inlineSchema, '--json', 'Check'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    const out = JSON.parse(res.out);
    assert.equal(out.ok, true);
    assert.deepEqual(out.parsed, { verdict: 'pass', score: 95 });
  }

  // 3. Schema mismatch from upstream fails closed with exit 1
  {
    directReply = '{"verdict":"maybe","score":"bad"}';
    const res = await runCli(['ask', '--schema', schemaFile, 'Audit'], { toolHandlers: handlers });
    assert.equal(res.code, 1);
    assert.equal(res.out, '');
    assert.match(res.err, /STRUCTURED_OUTPUT_SCHEMA_MISMATCH|SCHEMA/i);
  }

  // 4. Invalid --schema JSON exits 2 before making any network call
  {
    const res = await runCli(['ask', '--schema', '{broken', 'Audit'], { toolHandlers: handlers });
    assert.equal(res.code, 2);
    assert.match(res.err, /Invalid JSON in --schema/);
  }

  // 5. Binary -f file is rejected
  {
    const res = await runCli(['ask', '-f', binFile, 'Inspect'], { toolHandlers: handlers });
    assert.equal(res.code, 1);
    assert.match(res.err, /binary/i);
  }
});
