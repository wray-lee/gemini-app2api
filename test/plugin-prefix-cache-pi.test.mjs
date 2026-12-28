import test from 'node:test';
import assert from 'node:assert/strict';
import { ContinuationCache } from '../src/gateway/continuation-cache.mjs';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { createGeminiStreamHandler } from '../extensions/pi/stream.js';
import { registerGeminiAppExtension } from '../extensions/pi/provider.js';
import {
  LONG_SYSTEM_BRIEF,
  PI_TEST_MODEL,
  contFrame,
  drainStream,
  makeOAuthCred,
  makeTurn,
  okTurn,
  responseFrame,
} from './helpers/plugin-prefix-cache-helpers.mjs';

test('Pi: opt-in prefix cache hits across encoded tool calls, onPayload replacement, OAuth refresh lineage, accurate compaction usage, pre-output fallback, thought commit boundary, and cacheRetention:none opt-out', async () => {
  const seen = [];
  let mode = 'tool_call';
  let refreshCalls = 0;
  let lastPiConvId = 'c_pi_1';

  let registered = null;
  registerGeminiAppExtension(
    {
      registerProvider: (_id, cfg) => { registered = cfg; },
      registerCommand: () => {},
    },
    {
      env: { GEMINI_PI_PREFIX_CACHE: '1', GEMINI_PI_STREAM_THOUGHTS: '1' },
      auth: {
        name: 'Mock Pi OAuth',
        login: async () => makeOAuthCred('pi-1'),
        refresh: async (cred) => {
          refreshCalls++;
          return {
            ...cred,
            refresh: 'r-pi-1-rotated',
            access: `a-pi-refreshed-${refreshCalls}`,
            expires: Date.now() + 3600_000,
          };
        },
        toAuth: async (cred) => ({ apiKey: cred.access }),
      },
      openTurn: (tok, opts) => {
        seen.push({ tok, opts });
        const callMode = mode;
        return makeTurn(async function* () {
          if (callMode === 'tool_call') {
            const wirePrompt = opts.messages?.[0]?.content || '';
            const encodedNameMatch = wirePrompt.match(/"name":"([^"]*read_file[^"]*)"/);
            const encodedName = encodedNameMatch ? encodedNameMatch[1] : 'mcp_server_read_file';
            const callBlock = [
              '```tool_call',
              JSON.stringify({ name: encodedName, arguments: { path: 'README.md' } }),
              '```',
            ].join('\n');
            yield { type: 'frame', bytes: contFrame('c_pi_1', 'tok_pi_1') };
            yield { type: 'frame', bytes: responseFrame(callBlock, { convId: 'c_pi_1' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            return;
          }
          if (callMode === 'stale_buffered' && opts.continuation) {
            // Emit <2KB valid text with matching convId (populates textBuffer, started === false),
            // then fail pre-output -> must discard buffered draft and fall back cleanly!
            yield {
              type: 'frame',
              bytes: responseFrame('BUFFERED_DRAFT_MUST_BE_DISCARDED ', { convId: lastPiConvId, completed: false }),
            };
            throw Object.assign(new Error('pre-output drop after short buffer'), { code: 'NATIVE_TURN_FAILED' });
          }
          if (callMode === 'thought_then_fail' && opts.continuation) {
            yield {
              type: 'frame',
              bytes: responseFrame(null, { convId: lastPiConvId, thought: 'Pi thinking...', completed: false }),
            };
            throw Object.assign(new Error('stream dropped after thought'), { code: 'NATIVE_TURN_FAILED' });
          }
          const cid = opts.continuation ? lastPiConvId : `c_pi_${seen.length}`;
          if (!opts.continuation && tok !== 'unknown-direct-token') lastPiConvId = cid;
          yield { type: 'frame', bytes: contFrame(cid, `tok_pi_${seen.length}`) };
          yield { type: 'frame', bytes: responseFrame('Pi final answer.', { convId: cid }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        });
      },
    },
  );

  // Bind initial OAuth credential via getApiKey
  const cred1 = makeOAuthCred('pi-1');
  const apiKey1 = registered.oauth.getApiKey(cred1);
  const tools = [{
    name: 'mcp:server/read_file',
    description: 'Read file via MCP',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }];

  // Turn 1: tool call + mutating onPayload replacement -> hashes & sends mutated payload
  const m1 = await drainStream(registered.streamSimple(
    PI_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [{ role: 'user', content: 'Inspect README.md' }],
    },
    {
      apiKey: apiKey1,
      sessionId: 'sess-pi-1',
      onPayload: (payload) => ({
        ...payload,
        messages: payload.messages.map((msg) =>
          msg.role === 'user' ? { ...msg, content: `${msg.content} [onPayload-mutated]` } : msg,
        ),
      }),
    },
  ));
  assert.equal(m1.stopReason, 'toolUse');
  assert.equal(m1.content[0].name, 'mcp:server/read_file');
  assert.equal(m1.usage.cacheRead, 0);
  assert.equal(seen[0].opts.continuation, undefined);
  assert.ok(seen[0].opts.messages[0].content.includes('[onPayload-mutated]'));

  // Refresh OAuth credential (even with rotated refresh token!) -> lineage preserved!
  const cred2 = await registered.oauth.refreshToken(cred1);
  const apiKey2 = registered.oauth.getApiKey(cred2);
  assert.equal(apiKey2, 'a-pi-refreshed-1');

  const toolExchange = (userText) => [
    { role: 'user', content: userText },
    {
      role: 'assistant',
      content: [{
        type: 'toolCall',
        id: m1.content[0].id,
        name: 'mcp:server/read_file',
        arguments: { path: 'README.md' },
      }],
    },
    {
      role: 'toolResult',
      toolCallId: m1.content[0].id,
      toolName: 'mcp:server/read_file',
      content: [{ type: 'text', text: '# README content' }],
    },
  ];

  // Turn 2: replay matching mutated user turn + assistant toolCall + toolResult with refreshed token -> HIT!
  mode = 'answer';
  const m2 = await drainStream(registered.streamSimple(
    PI_TEST_MODEL,
    { systemPrompt: LONG_SYSTEM_BRIEF, tools, messages: toolExchange('Inspect README.md [onPayload-mutated]') },
    { apiKey: apiKey2, sessionId: 'sess-pi-1' },
  ));
  assert.equal(m2.stopReason, 'stop');
  assert.equal(seen[1].tok, 'a-pi-refreshed-1');
  assert.ok(Buffer.isBuffer(seen[1].opts.continuation), 'refreshed Pi OAuth lineage must hit cached continuation');
  assert.ok(m2.usage.cacheRead > 300, 'Pi usage.cacheRead must credit cached prefix');
  assert.ok(m2.usage.input > 0 && m2.usage.input < m2.usage.cacheRead, 'Pi usage.input must be uncached delta only');
  assert.equal(m2.usage.cacheWrite, 0);
  assert.equal(m2.usage.totalTokens, m2.usage.input + m2.usage.output + m2.usage.cacheRead);

  // Unknown direct apiKey (different account) must NOT hit!
  await drainStream(registered.streamSimple(
    PI_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        ...toolExchange('Inspect README.md'),
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Different account follow-up' },
      ],
    },
    { apiKey: 'unknown-direct-token', sessionId: 'sess-pi-1' },
  ));
  assert.equal(seen.at(-1).opts.continuation, undefined, 'unknown direct token must miss safely');

  // Turn 3 with cacheRetention: 'none' -> per-request opt-out
  await drainStream(registered.streamSimple(
    PI_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        ...toolExchange('Inspect README.md'),
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Opt out turn' },
      ],
    },
    { apiKey: apiKey2, sessionId: 'sess-pi-1', cacheRetention: 'none' },
  ));
  assert.equal(seen.at(-1).opts.continuation, undefined, 'cacheRetention:none must bypass prefix cache');

  // Turn 3b: stale handle while buffered (<2KB) -> discards draft and falls back once to Full Replay with cacheRead === 0
  mode = 'stale_buffered';
  const beforeFb = seen.length;
  const mFb = await drainStream(registered.streamSimple(
    PI_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        ...toolExchange('Inspect README.md [onPayload-mutated]'),
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Trigger stale buffered' },
      ],
    },
    { apiKey: apiKey2, sessionId: 'sess-pi-1' },
  ));
  assert.equal(mFb.stopReason, 'stop');
  assert.equal(mFb.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), 'Pi final answer.');
  assert.equal(mFb.usage.cacheRead, 0, 'fallback must reset cacheRead to 0');
  assert.equal(seen.length - beforeFb, 2);
  assert.ok(Buffer.isBuffer(seen[beforeFb].opts.continuation));
  assert.equal(seen[beforeFb + 1].opts.continuation, undefined);

  // Turn 4: thought emitted -> started === true -> NO replay on error!
  mode = 'thought_then_fail';
  const beforeThought = seen.length;
  const mTf = await drainStream(registered.streamSimple(
    PI_TEST_MODEL,
    {
      systemPrompt: LONG_SYSTEM_BRIEF,
      tools,
      messages: [
        ...toolExchange('Inspect README.md [onPayload-mutated]'),
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Trigger stale buffered' },
        { role: 'assistant', content: [{ type: 'text', text: 'Pi final answer.' }] },
        { role: 'user', content: 'Emit thought then drop' },
      ],
    },
    { apiKey: apiKey2, sessionId: 'sess-pi-1' },
  ));
  assert.equal(mTf.stopReason, 'error');
  assert.equal(seen.length - beforeThought, 1, 'must NOT replay after Pi thinking block started output');
});

test('P2-4 regression (Pi): local onProviderStreamEvent and onResponse callback failures never trigger continuation fallback replay', async () => {
  const cache = new ContinuationCache();
  let dispatches = 0;
  let lastCbConvId = 'c_cb_1';
  const handler = createGeminiStreamHandler({
    prefixCache: true,
    streamThoughts: true,
    continuationCache: cache,
    openTurn: (_tok, opts) => {
      dispatches++;
      const cid = opts.continuation ? lastCbConvId : `c_cb_${dispatches}`;
      if (!opts.continuation) lastCbConvId = cid;
      return okTurn('OK', { convId: cid, token: `tok_${dispatches}`, thought: 'Thought before callback' });
    },
  });

  // Seed Turn 1
  await drainStream(handler.streamSimple(PI_TEST_MODEL, { messages: [{ role: 'user', content: 'CB seed' }] }, { apiKey: 'tok-cb' }));
  assert.equal(cache.snapshot({ enabled: true }).entries, 1);

  // Case A: onProviderStreamEvent throws during cache hit -> 1 dispatch only, zero replay, lease cleared
  const beforeA = dispatches;
  const rA = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    {
      messages: [
        { role: 'user', content: 'CB seed' },
        { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
        { role: 'user', content: 'Trigger event callback error' },
      ],
    },
    {
      apiKey: 'tok-cb',
      onProviderStreamEvent: () => {
        throw new Error('local host event hook boom');
      },
    },
  ));
  assert.equal(rA.stopReason, 'error');
  assert.equal(dispatches - beforeA, 1, 'onProviderStreamEvent failure must NOT trigger continuation fallback replay');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);

  // Re-seed and test Case B: onResponse throws on first thinking block during cache hit -> 1 dispatch only
  await drainStream(handler.streamSimple(PI_TEST_MODEL, { messages: [{ role: 'user', content: 'CB seed 2' }] }, { apiKey: 'tok-cb' }));
  const beforeB = dispatches;
  const rB = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    {
      messages: [
        { role: 'user', content: 'CB seed 2' },
        { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
        { role: 'user', content: 'Trigger onResponse callback error' },
      ],
    },
    {
      apiKey: 'tok-cb',
      onResponse: () => {
        throw new Error('local host onResponse boom');
      },
    },
  ));
  assert.equal(rB.stopReason, 'error');
  assert.equal(dispatches - beforeB, 1, 'onResponse failure on first thinking block must NOT trigger continuation fallback replay');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);
});

test('Pi: inline screenshot delta hits continuation (image-1.png), stale handle replays full history + images, and gRPC 9 preserves 412 no-retry', async () => {
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const imgBlock = { type: 'image', data: PNG_B64, mimeType: 'image/png' };
  const calls = [];
  let staleMode = null;
  let lastConvId = null;
  let uploads = 0;

  const handler = createGeminiStreamHandler({
    prefixCache: true,
    continuationCache: new ContinuationCache(),
    NativeDirectProvider: class extends NativeDirectProvider {
      constructor(auth, opts) {
        super(auth, {
          ...opts,
          uploadImages: async (_tok, imgs) => {
            uploads++;
            return imgs.map((img, i) => ({ mimeType: img.mimeType, blobId: `pi_blob_${uploads}_${i}` }));
          },
        });
      }
    },
    openTurn: (_tok, opts) => {
      const isDelta = Buffer.isBuffer(opts.continuation);
      calls.push({ isDelta, imageCount: opts.images?.length ?? 0, text: opts.messages?.[0]?.content ?? '' });
      if (staleMode === 'grpc9' && isDelta) {
        staleMode = null;
        return makeTurn(async function* () {
          yield { type: 'end', httpStatus: 200, grpcStatus: 9 };
        });
      }
      if (staleMode === 'swap' && isDelta) {
        staleMode = null;
        return okTurn('Wrong conv', { convId: 'c_pi_swapped', token: 't_swapped' });
      }
      const cid = isDelta ? lastConvId : `c_pi_img_${calls.length}`;
      if (!isDelta) lastConvId = cid;
      return okTurn(`Img reply #${calls.length}`, { convId: cid, token: `t_${calls.length}` });
    },
  });

  const t1 = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'First screenshot' }, imgBlock] }] },
    { apiKey: 'tok-pi-img', sessionId: 'sess-img' },
  ));
  assert.equal(t1.stopReason, 'stop');
  assert.equal(calls[0].isDelta, false);
  assert.equal(calls[0].imageCount, 1);

  // Turn 2: inline screenshot delta hits continuation with only 1 image re-numbered as image-1.png.
  const t2 = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'First screenshot' }, imgBlock] },
        { role: 'assistant', content: [{ type: 'text', text: 'Img reply #1' }] },
        { role: 'user', content: [{ type: 'text', text: 'Second screenshot' }, imgBlock] },
      ],
    },
    { apiKey: 'tok-pi-img', sessionId: 'sess-img' },
  ));
  assert.equal(t2.stopReason, 'stop');
  assert.equal(calls[1].isDelta, true);
  assert.equal(calls[1].imageCount, 1);
  assert.ok(calls[1].text.includes('[Attached user image 1: image-1.png]'));
  assert.ok(!calls[1].text.includes('First screenshot'));

  // Turn 3: stale handle (convId swap) falls back cleanly to Full Replay with all 3 historical + delta images.
  staleMode = 'swap';
  const beforeSwap = calls.length;
  const t3 = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'First screenshot' }, imgBlock] },
        { role: 'assistant', content: [{ type: 'text', text: 'Img reply #1' }] },
        { role: 'user', content: [{ type: 'text', text: 'Second screenshot' }, imgBlock] },
        { role: 'assistant', content: [{ type: 'text', text: 'Img reply #2' }] },
        { role: 'user', content: [{ type: 'text', text: 'Third screenshot' }, imgBlock] },
      ],
    },
    { apiKey: 'tok-pi-img', sessionId: 'sess-img' },
  ));
  assert.equal(t3.stopReason, 'stop');
  assert.equal(calls.length - beforeSwap, 2);
  assert.equal(calls[beforeSwap].isDelta, true);
  assert.equal(calls[beforeSwap].imageCount, 1);
  assert.equal(calls[beforeSwap + 1].isDelta, false);
  assert.equal(calls[beforeSwap + 1].imageCount, 3, 'stale fallback must replay all 3 images');
  assert.ok(calls[beforeSwap + 1].text.includes('First screenshot'));

  // Turn 4: gRPC 9 precondition error preserves Pi 412 no-retry contract (1 dispatch only).
  staleMode = 'grpc9';
  const beforeGrpc9 = calls.length;
  const t4 = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'First screenshot' }, imgBlock] },
        { role: 'assistant', content: [{ type: 'text', text: 'Img reply #1' }] },
        { role: 'user', content: [{ type: 'text', text: 'Second screenshot' }, imgBlock] },
        { role: 'assistant', content: [{ type: 'text', text: 'Img reply #2' }] },
        { role: 'user', content: [{ type: 'text', text: 'Third screenshot' }, imgBlock] },
        { role: 'assistant', content: [{ type: 'text', text: 'Img reply #4' }] },
        { role: 'user', content: [{ type: 'text', text: 'Fourth screenshot' }, imgBlock] },
      ],
    },
    { apiKey: 'tok-pi-img', sessionId: 'sess-img' },
  ));
  assert.equal(t4.stopReason, 'error');
  assert.equal(calls.length - beforeGrpc9, 1, 'Pi must not silently retry gRPC 9 / 412 precondition error');
});

test('Pi: CJK prefix-cache hit accounts cached and uncached delta tokens in UTF-8 bytes without clamping input to 0', async () => {
  const cjkSystem = '系統提示內容'.repeat(300); // 1,800 CJK chars = 5,400 UTF-8 bytes
  const cjkDelta = '後續中文問題'.repeat(100);  // 600 CJK chars = 1,800 UTF-8 bytes
  const cjkReply = '中文回覆內容'.repeat(100);  // 600 CJK chars = 1,800 UTF-8 bytes
  const seen = [];
  const handler = createGeminiStreamHandler({
    prefixCache: true,
    continuationCache: new ContinuationCache(),
    openTurn: (_tok, opts) => {
      seen.push({ isDelta: Buffer.isBuffer(opts.continuation) });
      return okTurn(cjkReply, { convId: 'c_pi_cjk', token: `tok_cjk_${seen.length}` });
    },
  });

  const m1 = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    { systemPrompt: cjkSystem, messages: [{ role: 'user', content: '第一個中文問題' }] },
    { apiKey: 'tok-pi-cjk', sessionId: 'sess-cjk' },
  ));
  assert.equal(m1.stopReason, 'stop');
  assert.equal(m1.usage.cacheRead, 0);
  assert.ok(m1.usage.input >= Math.ceil(Buffer.byteLength(cjkSystem, 'utf8') / 3.5));

  const m2 = await drainStream(handler.streamSimple(
    PI_TEST_MODEL,
    {
      systemPrompt: cjkSystem,
      messages: [
        { role: 'user', content: '第一個中文問題' },
        { role: 'assistant', content: [{ type: 'text', text: cjkReply }] },
        { role: 'user', content: cjkDelta },
      ],
    },
    { apiKey: 'tok-pi-cjk', sessionId: 'sess-cjk' },
  ));
  assert.equal(m2.stopReason, 'stop');
  assert.equal(seen[1].isDelta, true);
  assert.ok(m2.usage.cacheRead > 1500, `Expected CJK cacheRead > 1500, got ${m2.usage.cacheRead}`);
  assert.ok(m2.usage.input >= Math.floor(Buffer.byteLength(cjkDelta, 'utf8') / 3.5), `Expected uncached CJK input tokens >= 514, got ${m2.usage.input}`);
  assert.equal(m2.usage.output, Math.ceil(Buffer.byteLength(cjkReply, 'utf8') / 3.5));
  assert.equal(m2.usage.totalTokens, m2.usage.input + m2.usage.output + m2.usage.cacheRead);
});
