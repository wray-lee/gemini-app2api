import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { fixture } from './gateway-fixture.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';
import { protocolError } from '../src/tool-protocol.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';

const PI_SHAPED_TOOLS = [
  { type: 'function', function: { name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false } } },
  { type: 'function', function: { name: 'read', description: 'Read a workspace file', parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' } }, required: ['path'], additionalProperties: false } } },
  { type: 'function', function: { name: 'write', description: 'Write file contents', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } },
  { type: 'function', function: { name: 'browser_evaluate', description: 'Evaluate synthetic JS in browser', parameters: { type: 'object', properties: { script: { type: 'string' } }, required: ['script'], additionalProperties: false } } },
];
const responsesTools = PI_SHAPED_TOOLS.map(t => ({ type: 'function', ...t.function }));
const toolFence = (name, args) => '```tool_call\n' + JSON.stringify({ name, arguments: args }) + '\n```\n';

function makeNativeFrame(text, { id = 'resp-adv-1', complete = true, mode = 3, thinking = 2, thoughtText = null, thoughtHeaders = [] } = {}) {
  const modelParts = [m(1, Buffer.from(id))];
  if (text !== null && text !== undefined) modelParts.push(m(2, m(1, Buffer.from(text))));
  if (thoughtText !== null && thoughtText !== undefined && thoughtText.length > 0) modelParts.push(m(12, m(1, Buffer.from(thoughtText))));
  for (const hdr of thoughtHeaders) modelParts.push(m(16, Buffer.from(hdr)));
  return m(1003, m(1, Buffer.concat([m(1, Buffer.concat(modelParts)), v(9, Number(complete)), m(30, Buffer.from('Used 4 Neon High model')), v(41, mode), v(42, thinking)])));
}

function startLocalH2Server(getScenario) {
  const server = http2.createServer();
  server.on('stream', (stream) => {
    stream.on('error', () => {});
    stream.resume();
    stream.on('end', async () => {
      const scenario = getScenario();
      stream.respond({ ':status': scenario.httpStatus ?? 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => {
        stream.sendTrailers({ 'grpc-status': String(scenario.grpcStatus ?? 0), ...(scenario.grpcMessage ? { 'grpc-message': encodeURIComponent(scenario.grpcMessage) } : {}) });
      });
      try {
        for (const step of scenario.frames ?? []) {
          if (stream.closed || stream.destroyed) return;
          if (step.delayMs) await new Promise(r => setTimeout(r, step.delayMs));
          if (stream.closed || stream.destroyed) return;
          stream.write(frameGrpcMessage(step.bytes));
        }
        if (!stream.closed && !stream.destroyed) stream.end();
      } catch {}
    });
  });
  return server;
}

test('high-fanout 8 parallel tool calls + 16KB escaped code payload fragmented into 128-byte HTTP/2 frames streams cleanly in O(1) idle time', async t => {
  const bigCode = Array.from({ length: 240 }, (_, i) => `export const line_${i} = "val_${i} \\"quoted\\" \`\`\`js\\nconst r = /\\\\d+/;\\n\`\`\` 🚀";`).join('\n');
  assert.ok(Buffer.byteLength(bigCode) > 16_000);
  const fullReply = [
    toolFence('read', { path: 'src/a.mjs', offset: 1 }),
    toolFence('read', { path: 'src/b.mjs', offset: 20 }),
    toolFence('bash', { command: 'npm test -- --grep "quoted \\"test\\""' }),
    toolFence('browser_evaluate', { script: '(() => document.querySelectorAll("div[data-id=\\"x\\"]").length)()' }),
    toolFence('write', { path: 'src/large.mjs', content: bigCode }),
    toolFence('read', { path: 'src/c.mjs' }),
    toolFence('bash', { command: 'git status --short' }),
    toolFence('browser_evaluate', { script: 'window.location.href' }),
  ].join('');
  const codePoints = Array.from(fullReply);
  const frames = [];
  for (let end = 128; end < codePoints.length; end += 128) frames.push({ bytes: makeNativeFrame(codePoints.slice(0, end).join(''), { complete: false }) });
  frames.push({ bytes: makeNativeFrame(fullReply, { complete: true }) });
  assert.ok(frames.length > 130, `expected >130 fragmented frames, got ${frames.length}`);

  const h2 = startLocalH2Server(() => ({ frames, grpcStatus: 0 }));
  await new Promise(resolve => h2.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => h2.close(resolve)));
  const connect = () => http2.connect(`http://127.0.0.1:${h2.address().port}`);
  const f = await fixture({ accountCount: 2, allowFailover: false, allowAutomaticRecovery: true });
  t.after(f.close);
  f.app.provider.openTurn = (token, opts) => openDirectTurn(token, opts, { connect });

  const startedAt = Date.now();
  const res = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Run 8 parallel ops' }], tools: PI_SHAPED_TOOLS, stream: true } });
  assert.equal(res.status, 200);
  const wire = await res.text();
  assert.ok(Date.now() - startedAt < 3000, `fragmented 16KB+ 8-call stream must stay fast`);

  const byIndex = new Map();
  let finishReason = null;
  for (const line of wire.split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const choice = JSON.parse(line.slice(6)).choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    for (const tc of choice?.delta?.tool_calls ?? []) {
      const entry = byIndex.get(tc.index) ?? { name: '', args: '' };
      if (tc.function?.name) entry.name += tc.function.name;
      if (tc.function?.arguments) entry.args += tc.function.arguments;
      byIndex.set(tc.index, entry);
    }
  }
  assert.equal(finishReason, 'tool_calls');
  assert.equal(byIndex.size, 8);
  assert.equal(byIndex.get(4).name, 'write');
  assert.deepEqual(JSON.parse(byIndex.get(4).args), { path: 'src/large.mjs', content: bigCode });
});

test('Issue #6: Responses SSE short verified postOutputIdleStall completes with response.error: null and next turn in same conversation succeeds', async t => {
  const f = await fixture({ accountCount: 2, allowFailover: false, allowAutomaticRecovery: true });
  t.after(f.close);
  f.app.provider.postOutputIdleMs = 50;
  let turn = 0;
  f.app.provider.openTurn = () => {
    const idx = turn++;
    return {
      events: (async function* () {
        yield { type: 'headers', status: 200 };
        if (idx === 0) {
          yield { type: 'frame', bytes: makeNativeFrame('Hello! I am ready to help with your workspace task.', { complete: false }) };
          await new Promise(() => {});
        }
        yield { type: 'frame', bytes: makeNativeFrame('Follow-up turn succeeded cleanly.', { complete: true }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    };
  };

  const sid = { 'X-Session-ID': 'issue6_responses_proxy_compat' };
  const r1 = await f.api('/v1/responses', { method: 'POST', headers: sid, body: { model: 'gemini-argon', input: 'hi', stream: true } });
  assert.equal(r1.status, 200);
  const evs1 = (await r1.text()).split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)));
  const completed1 = evs1.find(e => e.type === 'response.completed');
  assert.ok(completed1);
  assert.equal(completed1.incomplete, true);
  assert.equal(completed1.response.status, 'completed');
  assert.equal(completed1.response.error, null);
  assert.equal(completed1.response.incomplete, true);
  assert.deepEqual(completed1.response.incomplete_details, { reason: 'upstream_interrupted', code: 'NATIVE_TURN_TIMEOUT' });
  assert.equal(evs1.filter(e => e.type === 'response.output_text.done').length, 1);
  assert.equal(evs1.filter(e => e.type === 'response.output_item.done').length, 1);
  assert.equal(evs1.some(e => e.type === 'response.failed' || e.type === 'response.incomplete'), false);
  const acc1 = f.app.overview().requests[0].accountId;

  const r2 = await f.api('/v1/responses', {
    method: 'POST', headers: sid,
    body: { model: 'gemini-argon', input: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello! I am ready to help with your workspace task.' }, { role: 'user', content: 'Now confirm next turn works.' }], stream: true },
  });
  assert.equal(r2.status, 200);
  assert.match(await r2.text(), /Follow-up turn succeeded cleanly\./);
  assert.equal(f.app.overview().requests[0].accountId, acc1);
  assert.equal(r2.headers.get('x-gemini-failover-reason'), null);
});

test('Issue #9: tool_choice=auto pre-fence preamble survives >postOutputIdleMs pause and delivers large tool_call on both Responses SSE and JSON, while true stalls stay bounded', async t => {
  const f = await fixture({ accountCount: 2, allowFailover: false, allowAutomaticRecovery: true });
  t.after(f.close);
  f.app.provider.postCompleteGraceMs = 40;
  f.app.provider.postToolIdleMs = 50;
  f.app.provider.postOutputIdleMs = 60;
  f.app.provider.postOutputToolIdleMs = 450;

  const largePayload = 'export const line = "synthetic-content";\n'.repeat(120);
  const fullToolText = `Let me write the migration script to src/\n${toolFence('write', { path: 'src/migrate.mjs', content: largePayload })}`;

  for (const stream of [true, false]) {
    let attempts = 0;
    f.app.provider.openTurn = () => {
      attempts++;
      return {
        events: (async function* () {
          yield { type: 'headers', status: 200 };
          yield { type: 'frame', bytes: makeNativeFrame('Let me write the migration script to src/', { complete: false }) };
          await new Promise(r => setTimeout(r, 120));
          yield { type: 'frame', bytes: makeNativeFrame(fullToolText, { complete: true }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
        cancel() {},
      };
    };
    const res = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Write src/migrate.mjs', tools: responsesTools, tool_choice: 'auto', stream } });
    assert.equal(res.status, 200);
    assert.equal(attempts, 1);
    const body = stream
      ? (await res.text()).split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6))).find(e => e.type === 'response.completed')?.response
      : await res.json();
    assert.ok(body);
    assert.equal(body.status, 'completed');
    assert.equal(body.incomplete, undefined);
    const calls = body.output.filter(o => o.type === 'function_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'write');
    if (stream) assert.equal(JSON.parse(calls[0].arguments).path, 'src/migrate.mjs');
  }

  let stalledAttempts = 0;
  f.app.provider.openTurn = () => {
    stalledAttempts++;
    return {
      events: (async function* () {
        yield { type: 'headers', status: 200 };
        yield { type: 'frame', bytes: makeNativeFrame('All checks passed.', { complete: false }) };
        await new Promise(() => {});
      })(),
      cancel() {},
    };
  };
  const tToolStall = Date.now();
  const rToolStall = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Summarize', tools: responsesTools, tool_choice: 'auto', stream: true } });
  const elapsedToolStall = Date.now() - tToolStall;
  assert.equal(rToolStall.status, 200);
  const compToolStall = (await rToolStall.text()).split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6))).find(e => e.type === 'response.completed');
  assert.ok(compToolStall);
  assert.equal(compToolStall.response.error, null);
  assert.equal(stalledAttempts, 1);
  assert.ok(elapsedToolStall >= 380 && elapsedToolStall < 1800, `tool_choice=auto stall took ${elapsedToolStall}ms`);

  const tPlainStall = Date.now();
  const rPlainStall = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Summarize', tools: responsesTools, tool_choice: 'none', stream: true } });
  const elapsedPlainStall = Date.now() - tPlainStall;
  assert.equal(rPlainStall.status, 200);
  await rPlainStall.text();
  assert.ok(elapsedPlainStall < 350, `tool_choice=none took ${elapsedPlainStall}ms`);
});

test('Issue #9: thought growth + one-shot rebase extend awaitingOptionalTool safely while duplicates, oscillation, post_complete, and thought-only cap stay strictly bounded', async t => {
  const f = await fixture({ accountCount: 2, allowFailover: false, allowAutomaticRecovery: true });
  t.after(f.close);
  f.app.provider.postCompleteGraceMs = 40;
  f.app.provider.postToolIdleMs = 50;
  f.app.provider.postOutputIdleMs = 50;
  f.app.provider.postOutputToolIdleMs = 110;
  f.app.provider.maxPostOutputThoughtHoldMs = 360;

  const finalToolText = `Preparing patch.\n${toolFence('read', { path: 'src/index.mjs' })}`;
  f.app.provider.openTurn = () => ({
    events: (async function* () {
      yield { type: 'headers', status: 200 };
      yield { type: 'frame', bytes: makeNativeFrame('', { complete: false, thoughtText: 'T'.repeat(300) }) };
      yield { type: 'frame', bytes: makeNativeFrame('Preparing patch.', { complete: false, thoughtText: 'T'.repeat(500) }) };
      await new Promise(r => setTimeout(r, 40));
      yield { type: 'frame', bytes: makeNativeFrame('Preparing patch.', { complete: false, thoughtText: 'a'.repeat(100) }) };
      await new Promise(r => setTimeout(r, 40));
      yield { type: 'frame', bytes: makeNativeFrame('Preparing patch.', { complete: false, thoughtText: 'a'.repeat(180) }) };
      await new Promise(r => setTimeout(r, 60));
      yield { type: 'frame', bytes: makeNativeFrame('Preparing patch.', { complete: false, thoughtText: 'a'.repeat(260), thoughtHeaders: ['h1'] }) };
      await new Promise(r => setTimeout(r, 60));
      yield { type: 'frame', bytes: makeNativeFrame(finalToolText, { complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
    cancel() {},
  });
  const rGrow = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Read index', tools: responsesTools, tool_choice: 'auto', stream: true } });
  assert.equal(rGrow.status, 200);
  const wGrow = await rGrow.text();
  assert.match(wGrow, /src\/index\.mjs/);
  assert.equal(wGrow.includes('"incomplete":true'), false);

  f.app.provider.openTurn = () => ({
    events: (async function* () {
      yield { type: 'headers', status: 200 };
      yield { type: 'frame', bytes: makeNativeFrame('Checking state.', { complete: false, thoughtText: 'x'.repeat(200) }) };
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 25));
        yield { type: 'frame', bytes: makeNativeFrame('Checking state.', { complete: false, thoughtText: 'x'.repeat(i % 2 === 0 ? 100 : 200) }) };
      }
    })(),
    cancel() {},
  });
  const tOsc = Date.now();
  const rOsc = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Check', tools: responsesTools, tool_choice: 'auto', stream: true } });
  await rOsc.text();
  const elapsedOsc = Date.now() - tOsc;
  assert.equal(rOsc.status, 200);
  assert.ok(elapsedOsc < 320, `oscillating thoughts took ${elapsedOsc}ms`);

  f.app.provider.openTurn = () => ({
    events: (async function* () {
      yield { type: 'headers', status: 200 };
      yield { type: 'frame', bytes: makeNativeFrame('Still thinking.', { complete: false, thoughtText: 't'.repeat(50) }) };
      for (let i = 1; i <= 40; i++) {
        await new Promise(r => setTimeout(r, 30));
        yield { type: 'frame', bytes: makeNativeFrame('Still thinking.', { complete: false, thoughtText: 't'.repeat(50 + i * 50) }) };
      }
    })(),
    cancel() {},
  });
  const tCap = Date.now();
  const rCap = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Think', tools: responsesTools, tool_choice: 'auto', stream: true } });
  await rCap.text();
  const elapsedCap = Date.now() - tCap;
  assert.equal(rCap.status, 200);
  assert.ok(elapsedCap >= 300 && elapsedCap < 900, `unbounded thoughts cap took ${elapsedCap}ms`);

  f.app.provider.openTurn = () => ({
    events: (async function* () {
      yield { type: 'headers', status: 200 };
      yield { type: 'frame', bytes: makeNativeFrame('Finished answer.', { complete: true, thoughtText: 't'.repeat(50) }) };
      for (let i = 1; i <= 20; i++) {
        await new Promise(r => setTimeout(r, 15));
        yield { type: 'frame', bytes: makeNativeFrame('Finished answer.', { complete: true, thoughtText: 't'.repeat(50 + i * 50) }) };
      }
    })(),
    cancel() {},
  });
  const tComplete = Date.now();
  const rComplete = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Done', tools: responsesTools, tool_choice: 'auto', stream: true } });
  const wComplete = await rComplete.text();
  const elapsedComplete = Date.now() - tComplete;
  assert.equal(rComplete.status, 200);
  assert.match(wComplete, /Finished answer\./);
  assert.ok(elapsedComplete < 350, `thoughts after modelComplete took ${elapsedComplete}ms`);
});

test('Issue #9: review-hardening invariants (empty completed hang, postOutputIdleMs:null disable, !incremental stream:false/postToolIdleStall order & sink error)', async t => {
  const f = await fixture({ accountCount: 2, allowFailover: false, allowAutomaticRecovery: false });
  t.after(f.close);
  f.app.provider.postCompleteGraceMs = 40;
  f.app.provider.postToolIdleMs = 50;
  f.app.provider.postOutputIdleMs = 60;
  f.app.provider.postOutputToolIdleMs = 500;

  const noTrailingLfTool = 'Running read.\n```tool_call\n{"name":"read","arguments":{"path":"src/no-lf.mjs"}}\n```';
  f.app.provider.openTurn = () => ({
    events: (async function* () { yield { type: 'headers', status: 200 }; yield { type: 'frame', bytes: makeNativeFrame(noTrailingLfTool, { complete: false }) }; await new Promise(() => {}); })(),
    cancel() {},
  });
  const tNoLf = Date.now();
  const rNoLf = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Read file' }], tools: PI_SHAPED_TOOLS, stream: true } });
  const wNoLf = await rNoLf.text();
  const elapsedNoLf = Date.now() - tNoLf;
  assert.equal(rNoLf.status, 200);
  assert.match(wNoLf, /src\/no-lf\.mjs/);
  assert.match(wNoLf, /"finish_reason":"tool_calls"/);
  assert.ok(elapsedNoLf < 350, `closing fence without trailing LF took ${elapsedNoLf}ms`);

  f.app.provider.openTurn = (_token, opts) => ({
    events: (async function* () { if (opts?.emitHeaders) yield { type: 'headers', status: 200 }; yield { type: 'frame', bytes: makeNativeFrame('{"ok":true,"count":3}', { complete: false }) }; await new Promise(() => {}); })(),
    cancel() {},
  });
  const rJsonSse = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Return JSON' }], response_format: { type: 'json_object' }, stream: true } });
  assert.equal(rJsonSse.status, 200);
  const wJsonSse = await rJsonSse.text();
  assert.match(wJsonSse, /\\"ok\\":true/);
  assert.match(wJsonSse, /"finish_reason":"stop"/);
  assert.match(wJsonSse, /"incomplete":true/);

  const rJsonBuf = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-neon', messages: [{ role: 'user', content: 'Return JSON buffered' }], response_format: { type: 'json_object' }, stream: false } });
  assert.equal(rJsonBuf.status, 200);
  const jBuf = await rJsonBuf.json();
  assert.equal(jBuf.choices[0].message.content, '{"ok":true,"count":3}');
  assert.equal(jBuf.status, 'incomplete');
  assert.deepEqual(jBuf.incomplete_details, { reason: 'upstream_interrupted', code: 'NATIVE_TURN_TIMEOUT' });

  const callThenText = `${toolFence('read', { path: 'src/order.mjs' })}Trailing explanation after call.`;
  f.app.provider.openTurn = (_token, opts) => ({
    events: (async function* () { if (opts?.emitHeaders) yield { type: 'headers', status: 200 }; yield { type: 'frame', bytes: makeNativeFrame(callThenText, { complete: false }) }; await new Promise(() => {}); })(),
    cancel() {},
  });
  const tOrder = Date.now();
  const rOrder = await f.api('/v1/responses', { method: 'POST', body: { model: 'gemini-neon', input: 'Read then note', tools: responsesTools, text: { format: { type: 'json_object' } }, stream: true } });
  const wOrder = await rOrder.text();
  const elapsedOrder = Date.now() - tOrder;
  assert.equal(rOrder.status, 200);
  assert.ok(elapsedOrder < 350, `non-incremental postToolIdleStall took ${elapsedOrder}ms`);
  const compOrder = wOrder.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6))).find(e => e.type === 'response.completed');
  assert.ok(compOrder);
  assert.deepEqual(compOrder.response.output.map(o => o.type), ['function_call', 'message']);

  f.app.provider.openTurn = () => ({ events: (async function* () { yield { type: 'frame', bytes: makeNativeFrame('{"ok":true}', { complete: false }) }; await new Promise(() => {}); })(), cancel() {} });
  await assert.rejects(
    f.app.provider.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'Return JSON' }], response_format: { type: 'json_object' } }, () => { throw protocolError('REQUEST_CANCELLED', 499); }, { incrementalOutput: false }),
    err => err.code === 'REQUEST_CANCELLED' && !err.postOutputIdleStall && !err.partialResult,
  );

  f.app.provider.openTurn = () => ({ events: (async function* () { yield { type: 'headers', status: 200 }; yield { type: 'frame', bytes: makeNativeFrame('```tool_call\n{"name":"read","arguments":{"path":"src/reject.mjs"}}\n```', { complete: false }) }; await new Promise(() => {}); })(), cancel() {} });
  await assert.rejects(
    f.app.provider.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'read' }], tools: PI_SHAPED_TOOLS }, ev => { if (ev.call) throw protocolError('REQUEST_CANCELLED', 499); }, { incrementalOutput: true }),
    err => err.code === 'REQUEST_CANCELLED' && !err.postToolIdleStall && !err.partialResult,
  );

  f.app.provider.openTurn = () => ({
    events: (async function* () {
      yield { type: 'frame', bytes: makeNativeFrame('', { complete: true }) };
      await new Promise(r => setTimeout(r, 120));
      yield { type: 'frame', bytes: makeNativeFrame('Delayed answer after pre-text complete frame.', { complete: true }) };
      await new Promise(r => setTimeout(r, 15));
      yield { type: 'frame', bytes: makeNativeFrame('Delayed answer after pre-text complete frame. Final tail.', { complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
    cancel() {},
  });
  const preTextCompleteRes = await f.app.provider.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(preTextCompleteRes.content, 'Delayed answer after pre-text complete frame. Final tail.');

  f.app.provider.postOutputIdleMs = null;
  f.app.provider.postOutputToolIdleMs = undefined;
  f.app.provider.openTurn = () => ({
    events: (async function* () {
      yield { type: 'headers', status: 200 };
      yield { type: 'frame', bytes: makeNativeFrame('Waiting with postOutputIdleMs disabled.', { complete: false }) };
      await new Promise(r => setTimeout(r, 120));
      yield { type: 'frame', bytes: makeNativeFrame(`Waiting with postOutputIdleMs disabled.\n${toolFence('read', { path: 'src/null-ok.mjs' })}`, { complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
    cancel() {},
  });
  const nullDisabledResult = await f.app.provider.runTurn('acc-0', { model: 'gemini-neon', messages: [{ role: 'user', content: 'read' }], tools: PI_SHAPED_TOOLS, tool_choice: 'auto' }, () => {}, { incrementalOutput: true, timeoutMs: 2000 });
  assert.equal(nullDisabledResult.calls.length, 1);
  assert.equal(nullDisabledResult.calls[0].function.name, 'read');
});
