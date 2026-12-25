// Offline Gateway HTTP integration tests for POST /v1/messages and POST /v1/messages/count_tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NATIVE_MODELS } from '../src/openai-contract.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { fixture, toolBlock } from './gateway-fixture.mjs';
import { PNG } from './helpers/gateway-core-helpers.mjs';
import { contFrame, responseFrame, turnFromFrames } from './helpers/prefix-cache-helpers.mjs';

const VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);

const lookupTool = {
  name: 'fixture_lookup',
  description: 'Synthetic lookup tool',
  input_schema: {
    type: 'object',
    properties: { key: { type: 'string' } },
    required: ['key'],
    additionalProperties: false,
  },
};

function frameWithThought(
  text,
  {
    thought = null, respId = 'rc_anth_1', convId = 'conv_anth_1', mode = 3, thinking = 2,
    attribution = mode === 1 ? 'Used 4 Hydrogen High model' : 'Used 4 Neon High model', completed = true,
  } = {},
) {
  return m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from(respId, 'utf8')),
      ...(text !== null ? [m(2, m(1, Buffer.from(text, 'utf8')))] : []),
      ...(thought !== null ? [m(12, m(1, Buffer.from(thought, 'utf8')))] : []),
    ])),
    ...(convId ? [m(2, m(1, Buffer.from(convId, 'utf8')))] : []),
    v(9, completed ? 1 : 0), v(11, 0),
    ...(attribution ? [m(30, Buffer.from(attribution, 'utf8'))] : []),
    v(31, 0), v(41, mode), v(42, thinking),
  ])));
}

function parseAnthropicSse(rawText) {
  return rawText.split('\n\n').filter((chunk) => chunk.trim().length > 0).map((block) => {
    let event = null, data = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7).trim();
      else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
    }
    return { event, data };
  });
}

test('x-api-key & Bearer authentication, anthropic headers, ?beta=true flag, Anthropic error envelopes, and canonical /v1/models isolation', async (t) => {
  const f = await fixture({ turns: ['Hello from x-api-key', 'Hello from Bearer', 'Hello from dual same key'] });
  t.after(f.close);
  const secondKey = f.store.createKey('Second synthetic client');
  const payload = { model: 'claude-sonnet-4-5-20250929', max_tokens: 1024, messages: [{ role: 'user', content: 'Say hello' }] };

  const unauth = await f.request('/v1/messages', { method: 'POST', body: payload });
  assert.equal(unauth.status, 401);
  assert.deepEqual(await unauth.json(), { type: 'error', error: { type: 'authentication_error', message: 'INVALID_API_KEY' } });

  const conflict = await f.request('/v1/messages', {
    method: 'POST', body: payload,
    headers: { 'x-api-key': f.key.key, Authorization: `Bearer ${secondKey.key}` },
  });
  assert.equal(conflict.status, 401);
  assert.equal((await conflict.json()).error.type, 'authentication_error');

  const viaXKey = await f.request('/v1/messages?beta=true', {
    method: 'POST', body: payload,
    headers: {
      'x-api-key': f.key.key,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'interleaved-thinking-2025-05-14,claude-code-20250219',
    },
  });
  assert.equal(viaXKey.status, 200);
  const msg1 = await viaXKey.json();
  assert.equal(msg1.type, 'message');
  assert.equal(msg1.role, 'assistant');
  assert.equal(msg1.model, 'claude-sonnet-4-5-20250929');
  assert.deepEqual(msg1.content, [{ type: 'text', text: 'Hello from x-api-key' }]);
  assert.equal(msg1.stop_reason, 'end_turn');
  assert.equal(f.seen[0].modeCategory, 3);

  const viaBearer = await f.api('/v1/messages', { method: 'POST', body: payload });
  assert.equal(viaBearer.status, 200);
  assert.equal((await viaBearer.json()).content[0].text, 'Hello from Bearer');

  const viaBothSame = await f.request('/v1/messages', {
    method: 'POST', body: payload,
    headers: { 'x-api-key': f.key.key, Authorization: `Bearer ${f.key.key}` },
  });
  assert.equal(viaBothSame.status, 200);

  const badQuery = await f.api('/v1/messages?foo=1', { method: 'POST', body: payload });
  assert.equal(badQuery.status, 400);
  assert.equal((await badQuery.json()).error.type, 'invalid_request_error');

  const notFound = await f.api('/v1/messages/batches', { method: 'POST', body: {} });
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error.type, 'not_found_error');

  const modelsRes = await f.api('/v1/models');
  assert.equal(modelsRes.status, 200);
  assert.deepEqual((await modelsRes.json()).data.map((m) => m.id), [...NATIVE_MODELS]);

  const latestReq = f.app.overview().requests[0];
  assert.equal(latestReq.path, '/v1/messages');
  assert.equal(latestReq.model, 'gemini-neon');
});

test('Claude Haiku routing, multimodal base64 PNG + PDF upload, count_tokens zero-RPC estimation, and fail-closed server tools', async (t) => {
  const uploadedBatches = [];
  const f = await fixture({
    turns: [{ text: 'Haiku multimodal reply', mode: 1, thinking: 2, attribution: 'Used 4 Hydrogen High model' }],
  });
  t.after(f.close);
  f.app.provider.uploadImages = async (_token, images) => {
    uploadedBatches.push(images.map((img) => img.mimeType));
    return images.map((img, i) => ({ mimeType: img.mimeType, blobId: `anth_blob_${i}` }));
  };

  const multimodalBody = {
    model: 'claude-haiku-4-5-20251001',
    system: [{ type: 'text', text: 'Be concise.' }],
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Check this PNG and PDF' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: VALID_PDF.toString('base64') } },
      ],
    }],
  };

  const countRes = await f.request('/v1/messages/count_tokens?beta=true', {
    method: 'POST', body: multimodalBody, headers: { 'x-api-key': f.key.key },
  });
  assert.equal(countRes.status, 200);
  const counted = await countRes.json();
  assert.ok(Number.isSafeInteger(counted.input_tokens) && counted.input_tokens > 258);
  assert.equal(f.seen.length, 0);
  assert.equal(uploadedBatches.length, 0);

  const badCountSession = await f.api('/v1/messages/count_tokens', {
    method: 'POST', body: multimodalBody, headers: { 'X-Session-ID': 'bad session id!' },
  });
  assert.equal(badCountSession.status, 400);
  assert.equal((await badCountSession.json()).error.type, 'invalid_request_error');

  for (const endpoint of ['/v1/messages/count_tokens', '/v1/messages']) {
    const srvToolRes = await f.api(endpoint, {
      method: 'POST',
      body: { ...multimodalBody, max_tokens: 512, tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
    });
    assert.equal(srvToolRes.status, 400);
    const err = await srvToolRes.json();
    assert.equal(err.type, 'error');
    assert.equal(err.error.type, 'invalid_request_error');
    assert.match(err.error.message, /UNSUPPORTED_TOOL_TYPE/);
  }

  const remoteRes = await f.api('/v1/messages/count_tokens', {
    method: 'POST',
    body: {
      model: 'claude-haiku-4-5',
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } }] }],
    },
  });
  assert.equal(remoteRes.status, 403);
  assert.equal((await remoteRes.json()).error.type, 'permission_error');

  const msgRes = await f.api('/v1/messages', { method: 'POST', body: { ...multimodalBody, max_tokens: 1024 } });
  assert.equal(msgRes.status, 200);
  const msgJson = await msgRes.json();
  assert.equal(msgJson.model, 'claude-haiku-4-5-20251001');
  assert.equal(msgJson.usage.input_tokens, counted.input_tokens);
  assert.equal(msgJson.usage.cache_creation_input_tokens, 0);
  assert.equal(msgJson.usage.cache_read_input_tokens, 0);
  assert.ok(msgJson.usage.output_tokens > 0);
  assert.equal(f.seen[0].modeCategory, 1);
  assert.deepEqual(uploadedBatches, [['image/png', 'application/pdf']]);
});

test('SSE streaming: thinking_delta + signature_delta + text_delta + tool_use input_json_delta, and thinking: disabled suppression', async (t) => {
  const f = await fixture();
  t.after(f.close);

  let callIdx = 0;
  f.app.provider.openTurn = (_token, opts) => {
    f.seen.push(opts);
    callIdx++;
    if (callIdx === 1) {
      return turnFromFrames([
        frameWithThought('', { thought: 'Step 1: check lookup key.', completed: false, thinking: 4 }),
        frameWithThought(`Checking lookup.\n${toolBlock}`, {
          thought: 'Step 1: check lookup key. Step 2: invoke tool.', completed: true, thinking: 4,
        }),
      ]);
    }
    return turnFromFrames([
      frameWithThought('Direct answer without thoughts.', {
        thought: 'Internal thought that must remain hidden when disabled.', completed: true, thinking: 0,
      }),
    ]);
  };

  const streamRes = await f.api('/v1/messages', {
    method: 'POST',
    body: {
      model: 'claude-opus-4-6', max_tokens: 4096, stream: true,
      thinking: { type: 'enabled', budget_tokens: 4096 },
      tools: [lookupTool],
      messages: [{ role: 'user', content: 'Look up sample key' }],
    },
  });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type'), /text\/event-stream/);
  assert.equal(f.seen[0].thinkingLevel, 4);

  const events = parseAnthropicSse(await streamRes.text());
  assert.equal(events[0].event, 'message_start');
  assert.equal(events[0].data.message.model, 'claude-opus-4-6');
  assert.equal(events[0].data.message.usage.output_tokens, 0);

  const b0Starts = events.filter((e) => e.event === 'content_block_start' && e.data.index === 0);
  assert.equal(b0Starts.length, 1);
  assert.equal(b0Starts[0].data.content_block.type, 'thinking');
  const thinkingDeltas = events
    .filter((e) => e.event === 'content_block_delta' && e.data.index === 0 && e.data.delta.type === 'thinking_delta')
    .map((e) => e.data.delta.thinking).join('');
  assert.equal(thinkingDeltas, 'Step 1: check lookup key. Step 2: invoke tool.');
  const sigDeltas = events.filter(
    (e) => e.event === 'content_block_delta' && e.data.index === 0 && e.data.delta.type === 'signature_delta',
  );
  assert.equal(sigDeltas.length, 1);
  assert.equal(sigDeltas[0].data.delta.signature, '');

  const textDeltas = events
    .filter((e) => e.event === 'content_block_delta' && e.data.index === 1 && e.data.delta.type === 'text_delta')
    .map((e) => e.data.delta.text).join('');
  assert.match(textDeltas, /Checking lookup\./);

  const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.index === 2);
  assert.equal(toolStart.data.content_block.type, 'tool_use');
  assert.equal(toolStart.data.content_block.name, 'fixture_lookup');
  assert.deepEqual(toolStart.data.content_block.input, {});
  const inputJson = events
    .filter((e) => e.event === 'content_block_delta' && e.data.index === 2 && e.data.delta.type === 'input_json_delta')
    .map((e) => e.data.delta.partial_json).join('');
  assert.deepEqual(JSON.parse(inputJson), { key: 'sample' });

  const msgDelta = events.find((e) => e.event === 'message_delta');
  assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
  assert.ok(msgDelta.data.usage.output_tokens > 0);
  assert.equal(events.at(-1).event, 'message_stop');

  const disabledRes = await f.api('/v1/messages', {
    method: 'POST',
    body: {
      model: 'claude-sonnet-4-6', max_tokens: 1024, stream: true,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: 'No thinking blocks please' }],
    },
  });
  assert.equal(disabledRes.status, 200);
  assert.equal(f.seen[1].thinkingLevel, 0);
  const disabledEvents = parseAnthropicSse(await disabledRes.text());
  assert.equal(
    disabledEvents.some((e) => e.data?.content_block?.type === 'thinking' || e.data?.delta?.type === 'thinking_delta'),
    false,
  );
});

test('metadata.user_id sticky session affinity + 1014 prefix-cache hit across multi-turn tool loop without leaking raw user_id', async (t) => {
  const f = await fixture({ accountCount: 2 });
  t.after(f.close);
  f.store.updateSettings({ prefixCacheEnabled: true });

  const seenAccounts = [];
  let turnNo = 0;
  f.app.provider.openTurn = (_token, opts) => {
    f.seen.push(opts);
    turnNo++;
    if (turnNo === 1) {
      return turnFromFrames([
        contFrame('conv_cc_sticky_1', 'tok_turn_1'),
        responseFrame(`Let me look that up.\n${toolBlock}`, { convId: 'conv_cc_sticky_1' }),
      ]);
    }
    return turnFromFrames([
      contFrame('conv_cc_sticky_1', 'tok_turn_2'),
      responseFrame('Lookup result confirmed: 42.', { convId: 'conv_cc_sticky_1' }),
    ]);
  };
  const origRunTurn = f.app.provider.runTurn.bind(f.app.provider);
  f.app.provider.runTurn = async (accId, ...rest) => {
    seenAccounts.push(accId);
    return origRunTurn(accId, ...rest);
  };

  const userId = 'user_secret_hash_account_aaaa_session_bbbb';
  const r1 = await f.api('/v1/messages', {
    method: 'POST',
    body: {
      model: 'claude-sonnet-4-6', max_tokens: 2048, metadata: { user_id: userId }, tools: [lookupTool],
      messages: [{ role: 'user', content: 'Find the answer for key sample using the tool.' }],
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');
  const m1 = await r1.json();
  assert.equal(m1.stop_reason, 'tool_use');
  const toolUseBlock = m1.content.find((b) => b.type === 'tool_use');
  assert.ok(toolUseBlock);
  assert.deepEqual(toolUseBlock.input, { key: 'sample' });

  const r2 = await f.api('/v1/messages', {
    method: 'POST',
    body: {
      model: 'claude-sonnet-4-6', max_tokens: 2048, metadata: { user_id: userId }, tools: [lookupTool],
      messages: [
        { role: 'user', content: 'Find the answer for key sample using the tool.' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'Replayed scratchpad', signature: 'sig_1' }, ...m1.content] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: toolUseBlock.id, content: '{"value":42}' },
            { type: 'text', text: 'State the final value.' },
          ],
        },
      ],
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-gemini-prefix-cache'), 'hit');
  const m2 = await r2.json();
  assert.equal(m2.stop_reason, 'end_turn');
  assert.equal(m2.content[0].text, 'Lookup result confirmed: 42.');
  assert.ok(m2.usage.cache_read_input_tokens > 0);
  assert.equal(seenAccounts.length, 2);
  assert.equal(seenAccounts[0], seenAccounts[1]);
  assert.ok(Buffer.isBuffer(f.seen[1].continuation));

  const overviewJson = JSON.stringify(f.app.overview());
  assert.doesNotMatch(overviewJson, /user_secret_hash|session_bbbb/);
  assert.equal(f.app.overview().requests[0].sessionSource, 'anthropic_metadata_user_id');
});

test('pre-2048-byte soft-error & transport failover recovery, zero-output HTTP error envelope, and post-commit SSE interruption event: error without message_stop', async () => {
  const softErrorPhrase = 'I seem to be encountering an error. Can I try something else for you?';

  for (const stream of [false, true]) {
    const f = await fixture({
      turns: [softErrorPhrase, 'Recovered clean Anthropic answer.'],
      allowFailover: false, allowAutomaticRecovery: true,
    });
    try {
      const res = await f.api('/v1/messages', {
        method: 'POST',
        body: {
          model: 'claude-sonnet-4-6', max_tokens: 1024, stream,
          messages: [{ role: 'user', content: 'Perform the requested engineering task.' }],
        },
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.doesNotMatch(raw, /I seem to be encountering/);
      assert.match(raw, /Recovered clean Anthropic answer\./);
      assert.equal(f.app.overview().requests[0].providerAttempts, 2);
    } finally {
      await f.close();
    }
  }

  {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false });
    try {
      f.app.provider.openTurn = () => ({
        events: {
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error('stream closed early'), { code: 'NATIVE_STREAM_CLOSED_EARLY', status: 502 });
          },
        },
        cancel() {},
      });
      const res = await f.api('/v1/messages', {
        method: 'POST',
        body: { model: 'claude-sonnet-4-6', max_tokens: 1024, stream: false, messages: [{ role: 'user', content: 'Zero output turn' }] },
      });
      assert.equal(res.status, 422);
      assert.equal(res.headers.get('x-should-retry'), 'false');
      const err = await res.json();
      assert.equal(err.type, 'error');
      assert.equal(err.error.type, 'api_error');
      assert.match(err.error.message, /Generation ended without output/);
      const diag = await (await f.admin('diagnostics')).json();
      assert.equal(diag.recentErrors[0].path, '/v1/messages');
    } finally {
      await f.close();
    }
  }

  {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false });
    try {
      const committedPrefix = 'A'.repeat(2400);
      f.app.provider.openTurn = () => ({
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'frame', bytes: frameWithThought(committedPrefix, { completed: false }) };
            throw Object.assign(new Error('synthetic mid-stream reset'), { code: 'NATIVE_STREAM_RESET', status: 502 });
          },
        },
        cancel() {},
      });
      const res = await f.api('/v1/messages', {
        method: 'POST',
        body: { model: 'claude-opus-4-6', max_tokens: 4096, stream: true, messages: [{ role: 'user', content: 'Stream a long response' }] },
      });
      assert.equal(res.status, 200);
      const events = parseAnthropicSse(await res.text());
      assert.equal(events[0].event, 'message_start');
      assert.equal(events.some((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'text_delta'), true);
      assert.equal(events.at(-1).event, 'error');
      assert.equal(events.at(-1).data.type, 'error');
      assert.equal(events.at(-1).data.error.type, 'api_error');
      assert.equal(events.some((e) => e.event === 'message_stop'), false);
    } finally {
      await f.close();
    }
  }

  {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false, keepaliveHeadersDelayMs: 15 });
    try {
      f.app.provider.openTurn = () => ({
        events: {
          async *[Symbol.asyncIterator]() {
            await new Promise((r) => setTimeout(r, 45));
            throw Object.assign(new Error('upstream unavailable after keepalive'), { code: 'NATIVE_UPSTREAM_UNAVAILABLE', status: 503 });
          },
        },
        cancel() {},
      });
      const res = await f.api('/v1/messages', {
        method: 'POST',
        body: { model: 'claude-sonnet-4-6', max_tokens: 1024, stream: true, messages: [{ role: 'user', content: 'Slow start turn' }] },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-gemini-keepalive-headers'), '1');
      const events = parseAnthropicSse(await res.text());
      assert.equal(events[0].event, 'ping');
      assert.equal(events.at(-1).event, 'error');
      assert.equal(events.at(-1).data.error.type, 'overloaded_error');
      assert.equal(events.some((e) => e.event === 'message_start' || e.event === 'message_stop'), false);
    } finally {
      await f.close();
    }
  }

  {
    const f = await fixture({ accountCount: 2, allowFailover: true, allowAutomaticRecovery: true });
    try {
      let attempt = 0;
      f.app.provider.openTurn = () => {
        attempt++;
        if (attempt === 1) {
          return {
            events: {
              async *[Symbol.asyncIterator]() {
                yield { type: 'frame', bytes: frameWithThought('Discarded 300-byte fragment. '.repeat(8), { completed: false }) };
                throw Object.assign(new Error('reset before 2048-byte commit'), { code: 'NATIVE_STREAM_RESET', status: 502 });
              },
            },
            cancel() {},
          };
        }
        return turnFromFrames([
          frameWithThought('Clean failover answer.', { thought: 'Adaptive thought trace.', completed: true, thinking: 2 }),
        ]);
      };
      const res = await f.api('/v1/messages', {
        method: 'POST',
        body: {
          model: 'claude-opus-4-6', max_tokens: 2048, stream: true,
          thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
          messages: [{ role: 'user', content: 'Test pre-commit failover and adaptive thinking' }],
        },
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.doesNotMatch(raw, /Discarded 300-byte fragment/);
      assert.match(raw, /Adaptive thought trace\./);
      assert.match(raw, /Clean failover answer\./);
      assert.equal(parseAnthropicSse(raw).at(-1).event, 'message_stop');
      assert.equal(f.app.overview().requests[0].providerAttempts, 2);
    } finally {
      await f.close();
    }
  }
});
