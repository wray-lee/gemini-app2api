import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import OpenAI from 'openai';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { normalizeChatRequest, normalizeResponsesRequest } from '../src/openai-contract.mjs';
import { parseChatStreamThoughtsEnv, createGateway } from '../src/gateway/app.mjs';
import { StateStore } from '../src/gateway/state.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { fixture } from './gateway-fixture.mjs';

const user = { role: 'user', content: 'Reply OK.' };
test('PI high and xhigh stay on normal extended thinking, never async Deep Think', async t => {
  const f = await fixture({ turns: ['OK', 'OK'], allowFailover: false }); t.after(() => f.close());
  for (const model of ['gemini-argon', 'gemini-helium']) {
    const r = await f.api('/v1/chat/completions', { method: 'POST', body: { model, messages: [user], reasoning_effort: 'high', max_completion_tokens: 16000 } });
    assert.equal(r.status, 200); assert.equal((await r.json()).choices[0].message.content, 'OK');
    assert.equal(f.seen.at(-1).thinkingLevel, 2);
    assert.equal(f.seen.at(-1).modeCategory, model === 'gemini-argon' ? 3 : 1);
    assert.equal(r.headers.get('x-requested-thinking-level'), '2');
  }
  assert.equal(normalizeChatRequest({ messages: [user], reasoning_effort: 'xhigh' }).thinking_level, 2);
  assert.equal(normalizeResponsesRequest({ input: 'Reply OK.', reasoning: { effort: 'high', summary: 'auto' } }).body.thinking_level, 2);
  const before = f.seen.length;
  const r = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user], thinking_level: 3 } });
  assert.equal(r.status, 422); assert.equal((await r.json()).error.code, 'NATIVE_DEEP_THINK_UNSUPPORTED'); assert.equal(f.seen.length, before);
});

test('gRPC success without model completion cannot release text or calls', async () => {
  const bytes = m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from('Only partial text')))), m(30, Buffer.from('Used 4 Neon High model')), v(9, 0), v(41, 3), v(42, 2)])));
  const provider = new NativeDirectProvider({ getValidAccessToken: async () => 'synthetic-access' }, { openTurn: () => ({ events: { async *[Symbol.asyncIterator]() { yield { type: 'frame', bytes }; yield { type: 'end', httpStatus: 200, grpcStatus: 0 }; } }, cancel() {} }) });
  let outputs = 0;
  await assert.rejects(provider.runTurn('synthetic', { messages: [user] }, () => outputs++), { code: 'INCOMPLETE_NATIVE_RESPONSE' });
  assert.equal(outputs, 0);
});

// The async placeholder detector is a terminal diagnosis, not a pre-output hard
// rejection: incremental text may already exist, so the turn ends as explicit
// incomplete JSON (finish_reason:null) — never a normal completion. The held
// short fragment is replaced once internally; the SDK itself does not retry.
test('unsupported async result is explicit incomplete output and never retried by the OpenAI client', async t => {
  const stub = "I'm on it. Responses with Deep Think can take some time, so check back in a bit.\n\n http://googleusercontent.com/agentic_processing_chip/0";
  const f = await fixture({ turns: [stub, stub, 'Must not run'], allowFailover: false }); t.after(() => f.close());
  const client = new OpenAI({ baseURL: f.base + '/v1', apiKey: f.key.key, maxRetries: 2, timeout: 5000 });
  const { data, response } = await client.chat.completions.create({ model: 'gemini-helium', messages: [user], reasoning_effort: 'high' }).withResponse();
  assert.equal(response.status, 200); assert.equal(response.headers.get('x-gemini-incomplete'), 'true');
  assert.equal(data.status, 'incomplete'); assert.equal(data.choices[0].finish_reason, null);
  assert.equal(data.error.code, 'NATIVE_ASYNC_RESPONSE_UNSUPPORTED'); assert.equal(data.incomplete_details.code, 'NATIVE_ASYNC_RESPONSE_UNSUPPORTED');
  assert.equal(JSON.stringify(data).includes('Must not run'), false);
  assert.equal(f.seen.length, 2); // one internal short-output replacement, zero SDK retries
});

test('schema annotations are ignored without erasing identically named tool properties', () => {
  const names = ['title', 'format', 'default', 'examples', '$schema'];
  const properties = Object.fromEntries(names.map(name => [name, { type: 'string', title: 'ignored annotation', format: 'ignored hint' }]));
  const tool = { type: 'function', function: { name: 'fixture', parameters: { type: 'object', title: 'ignored root', properties, required: names, additionalProperties: false } } };
  const body = normalizeChatRequest({ messages: [user], tools: [tool] });
  assert.deepEqual(Object.keys(body.tools[0].function.parameters.properties), names);
  for (const schema of Object.values(body.tools[0].function.parameters.properties)) assert.deepEqual(schema, { type: 'string' });
  assert.deepEqual(normalizeChatRequest(body), body);
});

test('zero-output stream resets end as terminal GENERATION_FAILED and SDK retries are explicitly disabled', async t => {
  const failure = Object.assign(new Error('synthetic stream reset'), { code: 'NATIVE_STREAM_RESET' });
  const f = await fixture({ turns: [failure], allowFailover: false }); t.after(() => f.close());
  const client = new OpenAI({ baseURL: f.base + '/v1', apiKey: f.key.key, maxRetries: 2, timeout: 5000 });
  await assert.rejects(client.chat.completions.create({ model: 'gemini-helium', messages: [user], reasoning_effort: 'high' }), e =>
    e.status === 422 && e.code === 'GENERATION_FAILED' && e.type === 'server_error' && e.error?.upstream_code === 'NATIVE_STREAM_RESET' &&
    e.error?.upstream_status === 502 && e.error?.client_action === 'stop_turn' && e.headers.get('x-should-retry') === 'false');
  assert.equal(f.seen.length, 1);
});

const thoughtFrame = ({
  thought = null,
  text = null,
  mode = 3,
  thinking = 2,
  attribution = 'Used 4 Neon High model',
  complete = false,
  responseId = 'resp-thought-1',
} = {}) =>
  m(
    1003,
    m(
      1,
      Buffer.concat([
        m(
          1,
          Buffer.concat([
            ...(responseId ? [m(1, Buffer.from(responseId))] : []),
            ...(text !== null ? [m(2, m(1, Buffer.from(text)))] : []),
            ...(thought !== null ? [m(12, m(1, Buffer.from(thought)))] : []),
          ]),
        ),
        ...(attribution !== null ? [m(30, Buffer.from(attribution))] : []),
        v(9, Number(complete)),
        ...(mode !== null ? [v(41, mode)] : []),
        ...(thinking !== null ? [v(42, thinking)] : []),
      ]),
    ),
  );

test('Gateway Chat thought streaming is off by default (preserving thoughts_only retry) and opts in strictly on /v1/chat/completions', async t => {
  // 1. Validation & startup fail-fast
  assert.equal(parseChatStreamThoughtsEnv(undefined), false);
  assert.equal(parseChatStreamThoughtsEnv(''), false);
  assert.equal(parseChatStreamThoughtsEnv('0'), false);
  assert.equal(parseChatStreamThoughtsEnv('1'), true);
  for (const bad of ['true', 'yes', '2', 'on']) {
    assert.throws(() => parseChatStreamThoughtsEnv(bad), { code: 'INVALID_CHAT_STREAM_THOUGHTS' });
  }
  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gw-chat-thoughts-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = new StateStore({ directory: tmpDir, adminPassword: 'synthetic-password-123' });
  store.save();
  assert.throws(() => createGateway({ store, chatStreamThoughts: '1' }), { code: 'INVALID_CHAT_STREAM_THOUGHTS' });
  const badStart = spawnSync(process.execPath, ['src/gateway-server.mjs'], {
    env: { ...process.env, GATEWAY_DATA_DIR: tmpDir, GATEWAY_CHAT_STREAM_THOUGHTS: 'maybe' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.notEqual(badStart.status, 0);
  assert.match(badStart.stderr, /INVALID_CHAT_STREAM_THOUGHTS/);

  // 2. Default OFF: omits reasoning_content and still recovers verified thoughts_only automatically.
  const fOff = await fixture({ accountCount: 2, allowAutomaticRecovery: true, chatStreamThoughts: false });
  t.after(fOff.close);
  let offAttempt = 0;
  fOff.app.provider.openTurn = () => {
    offAttempt++;
    const a = offAttempt;
    return {
      cancel() {},
      events: (async function* () {
        if (a === 1) {
          yield { type: 'frame', bytes: thoughtFrame({ thought: 'Only thinking here', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        yield { type: 'frame', bytes: thoughtFrame({ thought: 'Second attempt thought', text: 'Recovered answer', complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };
  const offRes = await fOff.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], stream: true },
  });
  assert.equal(offRes.status, 200);
  const offWire = await offRes.text();
  assert.equal(offAttempt, 2, 'default OFF must keep thoughts_only automatic recovery');
  assert.equal(offWire.includes('reasoning_content'), false);
  assert.equal(offWire.includes('Recovered answer'), true);

  // 3. Opt-in ON: Chat SSE streams verified reasoning_content deltas before content, includes usage, and withholds unverified frames.
  const fOn = await fixture({ accountCount: 2, allowAutomaticRecovery: true, chatStreamThoughts: true });
  t.after(fOn.close);
  fOn.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      // Unverified placeholder frame (mode=null, attribution=null) must NOT emit thought!
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Placeholder ', mode: null, attribution: null, complete: false }) };
      // Verified thought frame 1 -> emits full verified prefix
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Placeholder step 1.', complete: false }) };
      // Verified thought frame 2 -> emits delta only
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Placeholder step 1. Step 2.', complete: false }) };
      // Final answer text
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Placeholder step 1. Step 2.', text: 'Final answer.', complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  });
  const sseRes = await fOn.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], stream: true, stream_options: { include_usage: true } },
  });
  assert.equal(sseRes.status, 200);
  const sseWire = await sseRes.text();
  const sseChunks = sseWire
    .split('\n')
    .filter(l => l.startsWith('data: {'))
    .map(l => JSON.parse(l.slice(6)));
  const reasoningDeltas = sseChunks.map(c => c.choices?.[0]?.delta?.reasoning_content).filter(Boolean);
  const contentDeltas = sseChunks.map(c => c.choices?.[0]?.delta?.content).filter(Boolean);
  assert.deepEqual(reasoningDeltas, ['Placeholder step 1.', ' Step 2.']);
  assert.deepEqual(contentDeltas, ['Final answer.']);
  const firstReasoningIdx = sseChunks.findIndex(c => c.choices?.[0]?.delta?.reasoning_content);
  const firstContentIdx = sseChunks.findIndex(c => c.choices?.[0]?.delta?.content);
  assert.ok(firstReasoningIdx >= 0 && firstReasoningIdx < firstContentIdx, 'reasoning_content must stream before content');
  const usageChunk = sseChunks.find(c => c.usage && c.choices.length === 0);
  assert.ok(usageChunk.usage.completion_tokens >= 10, 'usage must count streamed thought bytes');

  // 4. Opt-in ON: Chat non-streaming JSON includes message.reasoning_content.
  const jsonRes = await fOn.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], stream: false },
  });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.equal(jsonBody.choices[0].message.reasoning_content, 'Placeholder step 1. Step 2.');
  assert.equal(jsonBody.choices[0].message.content, 'Final answer.');

  // 5. Opt-in ON: /v1/responses NEVER streams thoughts and still recovers thoughts_only automatically.
  let respAttempt = 0;
  fOn.app.provider.openTurn = () => {
    respAttempt++;
    const a = respAttempt;
    return {
      cancel() {},
      events: (async function* () {
        if (a === 1) {
          yield { type: 'frame', bytes: thoughtFrame({ thought: 'Responses thoughts only', complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          return;
        }
        yield { type: 'frame', bytes: thoughtFrame({ thought: 'Hidden on responses', text: 'Responses OK', complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };
  const respSse = await fOn.api('/v1/responses', {
    method: 'POST',
    body: { model: 'gemini-neon', input: 'Reply OK.', stream: true },
  });
  assert.equal(respSse.status, 200);
  const respWire = await respSse.text();
  assert.equal(respAttempt, 2, '/v1/responses must never commit early on thoughts and must keep recovery');
  assert.equal(respWire.includes('reasoning_content'), false);
  assert.equal(respWire.includes('Hidden on responses'), false);
  assert.equal(respWire.includes('Responses OK'), true);

  // 6. Opt-in ON: Post-thought thoughts_only failure on Chat SSE cannot retry or emit finish_reason: stop.
  let postThoughtAttempts = 0;
  fOn.app.provider.openTurn = () => {
    postThoughtAttempts++;
    return {
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: thoughtFrame({ thought: 'Streamed thought with no answer', complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };
  const errSse = await fOn.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], stream: true },
  });
  assert.equal(errSse.status, 200);
  const errWire = await errSse.text();
  assert.equal(postThoughtAttempts, 1, 'must not retry after reasoning_content already committed HTTP 200');
  assert.equal(errWire.includes('"finish_reason":"stop"'), false);
  assert.equal(errWire.includes('"incomplete":true'), true);
  assert.equal(errWire.includes('EMPTY_NATIVE_RESPONSE'), true);

  // 7. P1-1a: Unverified Frame 1 thought rewritten before verification must NOT leak draft or disable verified thoughts.
  fOn.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Unverified draft A', mode: null, attribution: null, text: null, complete: false }) };
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Verified Neon step 1', text: null, complete: false }) };
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Verified Neon step 1 -> step 2', text: 'Answer B', complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  });
  const rewriteSse = await fOn.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], stream: true },
  });
  assert.equal(rewriteSse.status, 200);
  const rewriteChunks = (await rewriteSse.text())
    .split('\n')
    .filter(l => l.startsWith('data: {'))
    .map(l => JSON.parse(l.slice(6)));
  assert.deepEqual(
    rewriteChunks.map(c => c.choices?.[0]?.delta?.reasoning_content).filter(Boolean),
    ['Verified Neon step 1', ' -> step 2'],
  );

  // 8. P1-1b: Buffered response_format same-ID snapshot replacement resets draft thoughts instead of splicing.
  fOn.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Draft 1', text: '{"a":1', complete: false, responseId: 'resp-rf-1' }) };
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Final 2', text: '{"b":2}', complete: true, responseId: 'resp-rf-1' }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  });
  const rfRes = await fOn.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], response_format: { type: 'json_object' }, stream: false },
  });
  assert.equal(rfRes.status, 200);
  const rfBody = await rfRes.json();
  assert.equal(rfBody.choices[0].message.reasoning_content, 'Final 2');
  assert.equal(rfBody.choices[0].message.content, '{"b":2}');

  // 9. P2-1: Held <2KB pre-thought visible text flushes BEFORE post-text reasoning_content.
  fOn.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'frame', bytes: thoughtFrame({ thought: null, text: 'Pre-thought intro. ', complete: false, responseId: 'resp-ord-1' }) };
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Post-text check...', text: 'Pre-thought intro. ', complete: false, responseId: 'resp-ord-1' }) };
      yield { type: 'frame', bytes: thoughtFrame({ thought: 'Post-text check...', text: 'Pre-thought intro. Done.', complete: true, responseId: 'resp-ord-1' }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  });
  const ordRes = await fOn.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], stream: true },
  });
  assert.equal(ordRes.status, 200);
  const ordChunks = (await ordRes.text())
    .split('\n')
    .filter(l => l.startsWith('data: {'))
    .map(l => JSON.parse(l.slice(6)));
  const firstPreTextIdx = ordChunks.findIndex(c => c.choices?.[0]?.delta?.content === 'Pre-thought intro. ');
  const postThoughtIdx = ordChunks.findIndex(c => c.choices?.[0]?.delta?.reasoning_content === 'Post-text check...');
  assert.ok(firstPreTextIdx >= 0 && firstPreTextIdx < postThoughtIdx, 'held pre-thought text must flush before post-text reasoning_content');

  // 10. P2-2: Multi-frame 12.1.1-wrapped thoughts grow across 32..126-byte ASCII length range without breaking monotonicity.
  const wrappedThoughtFrame = (innerThought, { text = null, complete = false } = {}) =>
    m(
      1003,
      m(
        1,
        Buffer.concat([
          m(
            1,
            Buffer.concat([
              m(1, Buffer.from('resp-wrap-1')),
              ...(text !== null ? [m(2, m(1, Buffer.from(text)))] : []),
              m(12, m(1, m(1, Buffer.from(innerThought, 'utf8')))),
            ]),
          ),
          m(30, Buffer.from('Used 4 Neon High model')),
          v(9, Number(complete)),
          v(41, 3),
          v(42, 2),
        ]),
      ),
    );
  const t15 = '123456789012345'; // 15 bytes -> 0x0f C0 length byte -> triggers 12.1.1 unwrap
  const t40 = t15 + 'abcdefghijklmnopqrstuvwxy'; // 40 bytes -> 0x28 '(' printable ASCII -> sticky unwrap must stay active!
  fOn.app.provider.openTurn = () => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'frame', bytes: wrappedThoughtFrame(t15, { complete: false }) };
      yield { type: 'frame', bytes: wrappedThoughtFrame(t40, { text: 'Wrapped OK', complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  });
  const wrapSse = await fOn.api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'gemini-neon', messages: [user], stream: true },
  });
  assert.equal(wrapSse.status, 200);
  const wrapChunks = (await wrapSse.text())
    .split('\n')
    .filter(l => l.startsWith('data: {'))
    .map(l => JSON.parse(l.slice(6)));
  assert.deepEqual(
    wrapChunks.map(c => c.choices?.[0]?.delta?.reasoning_content).filter(Boolean),
    [t15, 'abcdefghijklmnopqrstuvwxy'],
  );

  // 11. P1-2: Multi-turn replay of assistant.reasoning_content uses the 16 MiB strippedSlots budget (not 4 MiB plaintext budget).
  const bigReasoning = 'R'.repeat(900 * 1024);
  const multiTurnMessages = [];
  for (let i = 0; i < 5; i++) {
    multiTurnMessages.push({ role: 'user', content: `Turn ${i}` });
    multiTurnMessages.push({ role: 'assistant', content: `Reply ${i}`, reasoning_content: bigReasoning });
  }
  multiTurnMessages.push({ role: 'user', content: 'Final question' });
  const normalizedMulti = normalizeChatRequest({ model: 'gemini-neon', messages: multiTurnMessages });
  assert.equal(normalizedMulti.messages.length, 11);
  assert.equal(Object.hasOwn(normalizedMulti.messages[1], 'reasoning_content'), false);
});
