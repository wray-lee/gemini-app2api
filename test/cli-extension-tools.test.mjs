import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createReadonlyToolExecutor } from '../extensions/cli/readonly-tools.js';
import {
  installIsolatedCliHome,
  makeDirectAuth,
  makeDirectHandlers,
  makeNativeFrame,
  makeNativeTurn,
  makeTempDir,
  makeToolTurnHandlers,
  runCli,
} from './helpers/cli-extension-helpers.mjs';

installIsolatedCliHome();

test('read-only workspace harness (--tools readonly) executes multi-turn ls/find/grep/read, enforces sandbox & secret denylist, and supports --schema', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-harness-');
  const outsideDir = makeTempDir(t, 'gemini-cli-outside-');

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
    const res = await runCli(badArgs);
    assert.equal(res.code, 2, `Expected exit 2 for ${JSON.stringify(badArgs)}, got ${res.code}`);
  }

  // Multi-turn harness loop exercising ls, find, grep, read + symlink/escape/.env denial + final --schema
  const requests = [];
  const handlers = makeToolTurnHandlers(requests, [
    {
      toolCalls: [
        { id: 'c1', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } },
        { id: 'c2', type: 'function', function: { name: 'find', arguments: '{"pattern":"*.mjs"}' } },
        { id: 'c3', type: 'function', function: { name: 'grep', arguments: '{"pattern":"refreshToken"}' } },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
    },
    {
      toolCalls: [
        { id: 'c4', type: 'function', function: { name: 'read', arguments: '{"path":"src/auth.mjs"}' } },
        { id: 'c5', type: 'function', function: { name: 'read', arguments: '{"path":".env"}' } },
        { id: 'c6', type: 'function', function: { name: 'read', arguments: '{"path":"src/escape-link.txt"}' } },
        { id: 'c7', type: 'function', function: { name: 'read', arguments: '{"path":"../escape.txt"}' } },
      ],
      usage: { prompt_tokens: 150, completion_tokens: 40, total_tokens: 190 },
    },
    {
      content: JSON.stringify({ file: 'src/auth.mjs', functionName: 'refreshToken' }),
      usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
    },
  ]);

  const schema = JSON.stringify({
    type: 'object',
    additionalProperties: false,
    required: ['file', 'functionName'],
    properties: { file: { type: 'string' }, functionName: { type: 'string' } },
  });

  const res = await runCli(
    ['ask', '--tools', 'readonly', '--cwd', dir, '--max-turns', '5', '--verbose', '--schema', schema, '--json', 'Find token refresh'],
    { toolHandlers: handlers },
  );
  assert.equal(res.code, 0, res.err);
  assert.equal(requests.length, 3);
  assert.match(res.err, /\[turn 1\] ls\(\.\)/);
  assert.match(res.err, /\[turn 2\] read\(src\/auth\.mjs\)/);

  const out = JSON.parse(res.out);
  assert.equal(out.ok, true);
  assert.equal(out.turns, 3);
  assert.equal(out.toolCalls.length, 7);
  assert.deepEqual(out.parsed, { file: 'src/auth.mjs', functionName: 'refreshToken' });
  assert.equal(out.usage.total_tokens, 540);

  // Verify tool outputs sent in turn 2 and turn 3 enforced security boundaries
  const lsOut = requests[1].messages.find((m) => m.tool_call_id === 'c1')?.content || '';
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
  const loopHandlers = makeToolTurnHandlers([], [
    { toolCalls: [{ id: 'loop1', type: 'function', function: { name: 'ls', arguments: '{}' } }] },
  ]);
  const loopRes = await runCli(
    ['ask', '--tools', 'ls', '--cwd', dir, '--max-turns', '2', '--json', 'Loop forever'],
    { toolHandlers: loopHandlers },
  );
  assert.equal(loopRes.code, 1);
  const errObj = JSON.parse(loopRes.err);
  assert.equal(errObj.ok, false);
  assert.equal(errObj.code, 'MAX_TURNS_EXCEEDED');
  assert.equal(errObj.turns, 2);
  assert.equal(errObj.toolCalls.length, 1);
});

test('read-only tools harden glob/grep termination, case-folded & cwd-root secrets, platform aliases, tool-call batch IDs, strict UTF-8 -f, and direct --schema recovery', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-sec-');
  const credDir = path.join(dir, '.gemini-app2api-cli');

  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'auth.json'), '{"refresh":"secret"}\n');
  fs.writeFileSync(path.join(dir, 'a'.repeat(80) + '.txt'), 'hello\n');
  const badUtf8 = path.join(dir, 'bad-utf8.txt');
  fs.writeFileSync(badUtf8, Buffer.from([0x61, 0xff, 0xfe, 0x62]));

  // 1. Non-NUL invalid UTF-8 -f file is rejected
  {
    const res = await runCli(['ask', '-f', badUtf8, 'Inspect']);
    assert.equal(res.code, 1);
    assert.match(res.err, /not valid UTF-8/i);
  }

  // 2. When --cwd IS ~/.gemini-app2api-cli, reading auth.json is still denied; case-folded .ENV / NTFS / trailing-dot / regex grep / evil glob all safe
  {
    const seen = [];
    const handlers = makeToolTurnHandlers(seen, [
      {
        toolCalls: [
          { id: '', type: 'function', function: { name: 'read', arguments: '{"path":"auth.json"}' } },
          { id: 'dup', type: 'function', function: { name: 'read', arguments: '{"path":".ENV"}' } },
          { id: 'dup', type: 'function', function: { name: 'read', arguments: '{"path":".env."}' } },
          { id: 'ntfs', type: 'function', function: { name: 'read', arguments: '{"path":"foo:stream"}' } },
          { id: 're', type: 'function', function: { name: 'grep', arguments: '{"pattern":"(a+)+$","regex":true}' } },
        ],
      },
      { content: 'all blocked' },
    ]);
    const res = await runCli(
      ['ask', '--tools', 'readonly', '--cwd', credDir, '--json', 'Probe'],
      { toolHandlers: handlers },
    );
    assert.equal(res.code, 0, res.err);
    const out = JSON.parse(res.out);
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
    const handlers = makeToolTurnHandlers(seen, [
      {
        toolCalls: [
          { id: 'g1', type: 'function', function: { name: 'find', arguments: '{"pattern":"*a*a*a*a*a*a*a*a*a*a*b"}' } },
        ],
      },
      { content: 'done' },
    ]);
    const t0 = Date.now();
    const res = await runCli(['ask', '--tools', 'find', '--cwd', dir, 'Find'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    assert.ok(Date.now() - t0 < 2000, 'Linear glob must finish fast without backtracking');
    assert.equal(seen[1].messages.find((m) => m.tool_call_id === 'g1')?.content, '(no matching files)');
  }

  // 4. Direct HTTP/2 --schema performs 1x automatic structured_output recovery on invalid first response
  {
    let attempts = 0;
    const handlers = makeDirectHandlers({
      authManager: makeDirectAuth({ refresh: 'r-so', access: 'tok-so', accountEpoch: undefined }),
      openTurn: () => {
        attempts += 1;
        const reply = attempts === 1 ? 'Not valid json at all' : '{"ok":true}';
        return makeNativeTurn([
          { type: 'frame', bytes: makeNativeFrame(reply, { responseId: `resp-so-${attempts}` }) },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ]);
      },
    });
    const schema = JSON.stringify({
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const res = await runCli(['ask', '--schema', schema, 'Return ok'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    assert.equal(attempts, 2);
    assert.deepEqual(JSON.parse(res.out), { ok: true });
  }
});

test('Carbon review regressions: src/**/*.ts glob, emoji grep truncation, symlinked parent -o, --json -o, budget edge, and call ID sanitization', async (t) => {
  const dir = makeTempDir(t, 'gemini-cli-carbon-');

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
    const handlers = makeToolTurnHandlers(seen, [
      {
        toolCalls: [
          { id: 'call:bad/id', type: 'function', function: { name: 'find', arguments: '{"pattern":"src/**/*.ts"}' } },
          { id: 'c_rel', type: 'function', function: { name: 'find', arguments: '{"pattern":"./src/**/*.ts"}' } },
          { id: 'c_emoji', type: 'function', function: { name: 'grep', arguments: '{"pattern":"MATCH_ME","path":"emoji.txt"}' } },
          { id: 'c_dot', type: 'function', function: { name: 'read', arguments: '{"path":"..notes.txt"}' } },
        ],
      },
      { content: 'verified' },
    ]);
    const outJsonPath = path.join(symOutDir, 'report.json');
    const res = await runCli(
      ['ask', '--tools', 'readonly', '--cwd', dir, '--json', '-o', outJsonPath, 'Check all'],
      { toolHandlers: handlers },
    );
    assert.equal(res.code, 0, res.err);
    // --json -o writes to file inside symlinked parent dir and keeps stdout empty
    assert.equal(res.out, '');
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
    // 12 reads of ~32 KiB each exceeds 256 KiB cumulative budget
    const calls = Array.from({ length: 12 }, (_, idx) => ({
      id: `r_${idx}`,
      type: 'function',
      function: { name: 'read', arguments: '{"path":"big.txt","offset":1,"limit":200}' },
    }));
    const handlers = makeToolTurnHandlers(seen, [
      { toolCalls: calls },
      { content: 'budget-handled' },
    ]);
    const res = await runCli(['ask', '--tools', 'read', '--cwd', dir, 'Read lots'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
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
    const res = await runCli(['search', '--json', '-o', searchOut, 'test query'], { toolHandlers: handlers });
    assert.equal(res.code, 0, res.err);
    assert.equal(res.out, '');
    assert.equal(JSON.parse(fs.readFileSync(searchOut, 'utf8')).content, 'Found it');
  }
});

test('readonly grep preserves case-insensitive matching and cursor BFS order', (t) => {
  const dir = makeTempDir(t, 'gemini-cli-grep-case-');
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
