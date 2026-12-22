// Synthetic images and loopback HTTP2 only. No Google, App, user files or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { normalizeResponsesRequest, buildCanonicalPrompt } from '../src/openai-contract.mjs';
import { measurePromptImagePayload } from '../src/openai-usage.mjs';
import { MAX_IMAGES } from '../src/image-input.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { buildClientGenerate, GrpcMessageReader, frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { parse } from '../native-wire/protobuf.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';
import { uploadNativeImages } from '../src/gateway/image-upload.mjs';
import { protocolError } from '../src/tool-protocol.mjs';
import { fixture, textFrame, tools, toolBlock } from './gateway-fixture.mjs';
import { url, png, PNG, image, user, rejected, field, scalar } from './helpers/gateway-core-helpers.mjs';

function inspectWire(frames, expected, mode = 3) {
  assert.equal(frames.length, 3);
  const initial = field(frames[0], 1000), template = field(field(initial, 1001), 1), query = field(template, 1);
  assert.equal(scalar(field(template, 47)), mode); assert.equal(scalar(field(template, 48)), 2);
  assert.equal(scalar(field(template, 15)), 1); assert.equal(field(template, 31), undefined, 'explicit modes must omit temporaryChat (upstream forces Auto when field 31 is set)');
  assert.equal(scalar(field(template, 55)), 0); assert.equal(scalar(field(template, 56)), 0);
  const attachments = parse(query).filter(x => x.number === 3);
  assert.equal(attachments.length, expected.length);
  attachments.forEach((item, index) => {
    assert.deepEqual(parse(item.payload).map(x => x.number), [1, 2]);
    const uploaded = expected[index], blob = field(item.payload, 1);
    const extension = uploaded.mimeType === 'image/jpeg' ? 'jpg' : uploaded.mimeType.slice(6);
    assert.equal(field(item.payload, 2).toString(), `image-${index + 1}.${extension}`);
    assert.deepEqual(parse(blob).map(x => [x.number, x.wire]), [[1, 2], [2, 0], [3, 2], [4, 0]]);
    assert.equal(field(blob, 1).toString(), uploaded.blobId); assert.equal(scalar(field(blob, 2)), 1);
    assert.equal(field(blob, 3).toString(), uploaded.mimeType); assert.equal(scalar(field(blob, 4)), 1);
    assert.equal(field(item.payload, 11), undefined, 'never send rejected FileRawContents');
  });
  const prompt = field(query, 1).toString();
  assert.equal(prompt.includes('data:'), false); assert.equal(prompt.includes(PNG.toString('base64')), false);
  assert.equal(field(field(frames[1], 1007), 1).toString(), prompt);
  return prompt;
}

test('native codec rejects invalid internal attachments instead of dropping them; text wire stays unchanged', () => {
  const options = { userText: 'text', clientMetadata: { clientType: 21 } };
  assert.deepEqual(buildClientGenerate(options), buildClientGenerate({ ...options, images: [] }));
  for (const images of [null, {}, Array(MAX_IMAGES + 1).fill({ mimeType: 'image/png', data: PNG }), [{ mimeType: 'constructor', data: PNG }], [{ mimeType: 'image/png', data: 'not a Buffer' }], [{ mimeType: 'image/png', data: Buffer.alloc(16) }]]) assert.throws(() => buildClientGenerate({ ...options, images }), TypeError);
  for (const blobId of ['', 'invalid id', 'id\nsecret', 'x'.repeat(4097)]) assert.throws(() => buildClientGenerate({ ...options, images: [{ mimeType: 'image/png', blobId }] }), TypeError);
  const request = buildClientGenerate({ ...options, images: [{ mimeType: 'image/png', blobId: 'synthetic_blob_id' }] });
  assert.equal(field(field(parse(field(request, 1)).find(x => x.number === 3).payload, 1), 1).toString(), 'synthetic_blob_id');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ data: PNG, mimeType: 'image/png' }], allowNativeTools: true }), e => e.code === 'NATIVE_SEARCH_IMAGES_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'image/png' }], allowNativeTools: true }), e => e.code === 'NATIVE_SEARCH_IMAGES_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'image/png' }], allowNativeTools: true, nativeToolMode: 'youtube_tool' }), e => e.code === 'NATIVE_YOUTUBE_IMAGES_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'audio/mpeg' }], allowNativeTools: true, nativeToolMode: 'google' }), e => e.code === 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'b1', mimeType: 'video/mp4' }], allowNativeTools: true, nativeToolMode: 'google' }), e => e.code === 'NATIVE_SEARCH_MEDIA_UNSUPPORTED');
  assert.throws(() => buildConsumerToolInitial({ userText: 'x', images: [], allowNativeTools: false, nativeToolMode: 'google' }), e => e.code === 'INVALID_NATIVE_TOOL_MODE');
  const searchInitial = buildConsumerToolInitial({ userText: 'x', images: [{ blobId: 'search_blob_1', mimeType: 'image/png' }], allowNativeTools: true, nativeToolMode: 'google' });
  const searchTemplate = field(field(field(searchInitial, 1000), 1001), 1);
  assert.equal(scalar(field(searchTemplate, 15)), 0, 'allowNativeTools must encode disableNativeTools=0');
  const searchAtt = parse(field(searchTemplate, 1)).filter(x => x.number === 3);
  assert.equal(searchAtt.length, 1);
  assert.equal(field(field(searchAtt[0].payload, 1), 1).toString(), 'search_blob_1');
  assert.equal(field(searchAtt[0].payload, 2).toString(), 'image-1.png');
});

test('Chat/Responses JSON/SSE and caller replay run complete resumable upload -> Blob ID -> generation pipeline', async t => {
  const f = await fixture({ accountCount: 1, allowFailover: false }); t.after(() => f.close());
  const server = http2.createServer(), uploads = new Map(), allIds = [], prompts = [];
  let expectedBytes = PNG, number = 0, startCount = 0, putCount = 0, lastUploaded = null;
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const pathname = headers[':path'];
    if (headers[':method'] === 'POST' && pathname === '/upload/') {
      assert.equal(headers.authorization, 'Bearer synthetic-access');
      assert.equal(headers['push-id'], 'feeds/mcudyrk2a4khkz'); assert.equal(headers['x-tenant-id'], 'bard-storage');
      const id = `synthetic_session_${++number}`, mimeType = headers['x-goog-upload-content-type'];
      uploads.set(id, { mimeType, bytes: Number(headers['x-goog-upload-content-length']) }); startCount++;
      stream.resume(); stream.on('end', () => { stream.respond({ ':status': 200, 'x-goog-upload-status': 'active', 'x-goog-upload-url': 'https://push.clients6.google.com/upload/?upload_id=' + id }); stream.end(); });
    } else if (headers[':method'] === 'PUT') {
      assert.equal(headers.authorization, undefined); assert.equal(headers['x-goog-upload-offset'], '0');
      assert.equal(headers['x-goog-upload-command'], 'upload, finalize');
      const id = new URL(pathname, 'https://push.clients6.google.com').searchParams.get('upload_id'), item = uploads.get(id), chunks = [];
      assert.ok(item); putCount++;
      stream.on('data', bytes => chunks.push(bytes)); stream.on('end', () => {
        const data = Buffer.concat(chunks); assert.equal(data.length, item.bytes); assert.deepEqual(data, expectedBytes);
        const blobId = 'synthetic_blob_' + id; lastUploaded = { blobId, mimeType: item.mimeType }; allIds.push(blobId);
        stream.respond({ ':status': 200, 'x-goog-upload-status': 'final' }); stream.end(blobId);
      });
    } else {
      assert.equal(pathname, '/assistant.mobile.robin.RobinService/ProcessQuery');
      assert.equal(headers.authorization, 'Bearer synthetic-access');
      const reader = new GrpcMessageReader(), frames = [];
      stream.on('data', bytes => frames.push(...reader.push(bytes)));
      stream.on('end', () => {
        reader.finish(); const prompt = inspectWire(frames, [lastUploaded]); prompts.push(prompt);
        const answer = prompt.includes('TOOL_RESULT_IMAGE_FIXTURE') ? 'Synthetic final' : prompt.includes('fixture_lookup') ? toolBlock : 'Synthetic image answer';
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' })); stream.end(frameGrpcMessage(textFrame(answer, 3, 2)));
      });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const connect = () => http2.connect(`http://127.0.0.1:${server.address().port}`);
  f.app.provider.uploadImages = (token, images, context) => uploadNativeImages(token, images, context, { connect });
  f.app.provider.openTurn = (token, options) => openDirectTurn(token, options, { connect });
  for (const responses of [false, true]) for (const stream of [false, true]) {
    const body = responses ? { input: [{ role: 'user', content: [{ type: 'input_text', text: 'inspect synthetic image' }, { type: 'input_image', image_url: url(PNG) }] }] } : { messages: [user([{ type: 'text', text: 'inspect synthetic image' }, image()])] };
    const res = await f.api(responses ? '/v1/responses' : '/v1/chat/completions', { method: 'POST', body: { model: 'gemini-argon', stream, ...body } });
    assert.equal(res.status, 200); assert.equal(res.headers.get('x-native-mode'), '3');
    const output = await res.text(); assert.match(output, /Synthetic image answer/); assert.match(output, /gemini-neon/);
    if (stream) assert.match(output, responses ? /response\.completed/ : /data: \[DONE\]/);
  }
  const first = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user()], tools, tool_choice: 'required' } });
  assert.equal(first.status, 200); const assistant = (await first.json()).choices[0].message;
  const final = await f.api('/v1/chat/completions', { method: 'POST', body: { tools, messages: [user(), assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: 'TOOL_RESULT_IMAGE_FIXTURE' }] } });
  assert.equal(final.status, 200); assert.equal((await final.json()).choices[0].message.content, 'Synthetic final');
  assert.match(prompts.at(-1), new RegExp(assistant.tool_calls[0].id));
  expectedBytes = png({ padding: 3 * 1024 * 1024 });
  const large = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user([image(url(expectedBytes))])] } });
  assert.equal(large.status, 200);
  const largeBody = await large.json();
  assert.equal(largeBody.choices[0].message.content, 'Synthetic image answer');
  assert.ok(largeBody.usage.prompt_tokens >= 258 && largeBody.usage.prompt_tokens < 1000, `expected compact image token estimate, got ${largeBody.usage.prompt_tokens}`);
  const largeResp = await f.api('/v1/responses', { method: 'POST', body: { input: [{ role: 'user', content: [{ type: 'input_text', text: 'check usage' }, { type: 'input_image', image_url: url(expectedBytes) }] }] } });
  assert.equal(largeResp.status, 200);
  const largeRespBody = await largeResp.json();
  assert.ok(largeRespBody.usage.input_tokens >= 258 && largeRespBody.usage.input_tokens < 1000, `expected compact Responses image token estimate, got ${largeRespBody.usage.input_tokens}`);
  assert.equal(prompts.length, 8); assert.equal(startCount, 2); assert.equal(putCount, 2); assert.equal(new Set(allIds).size, 2);
  const diagnostics = await f.admin('diagnostics'); assert.equal(diagnostics.status, 200);
  const safe = JSON.stringify(f.app.overview()) + JSON.stringify(f.store.data) + await diagnostics.text();
  assert.equal(safe.includes(PNG.toString('base64')), false); for (const id of allIds) assert.equal(safe.includes(id), false);
});

test('per-account blob cache isolates accounts and transparently re-uploads if a cached blob is rejected before frames', async t => {
  const f = await fixture({ accountCount: 2, allowFailover: false }); t.after(() => f.close());
  const uploadedByToken = [];
  let seq = 0, rejectFirstCached = false;
  f.app.provider.uploadImages = async (token, imgs) => imgs.map(img => {
    const id = `blob_${++seq}`;
    uploadedByToken.push({ token, id });
    return { blobId: id, mimeType: img.mimeType };
  });
  const seenTurns = [];
  f.app.provider.openTurn = (token, options) => {
    seenTurns.push({ token, blobs: options.images.map(i => i.blobId) });
    if (rejectFirstCached) {
      rejectFirstCached = false;
      return {
        cancel() {},
        getSafeStatus() { return { httpStatus: 200, grpcStatus: 3, ended: true }; },
        events: (async function* () { yield { type: 'end', httpStatus: 200, grpcStatus: 3 }; })(),
      };
    }
    return {
      cancel() {},
      getSafeStatus() { return { httpStatus: 200, grpcStatus: 0, ended: true }; },
      events: (async function* () {
        yield { type: 'frame', bytes: textFrame('Synthetic cached ok', 3, 2) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };
  const r1 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's1' }, body: { messages: [user()] } });
  assert.equal(r1.status, 200);
  const r2 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's1' }, body: { messages: [user()] } });
  assert.equal(r2.status, 200);
  assert.equal(uploadedByToken.length, 1);
  assert.deepEqual(seenTurns[1].blobs, ['blob_1']);
  rejectFirstCached = true;
  const r3 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's1' }, body: { messages: [user()] } });
  assert.equal(r3.status, 200);
  assert.equal(uploadedByToken.length, 2);
  assert.deepEqual(seenTurns.at(-1).blobs, ['blob_2']);
  const r4 = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's2' }, body: { messages: [user()] } });
  assert.equal(r4.status, 200);
  assert.equal(uploadedByToken.length, 3);
  assert.deepEqual(seenTurns.at(-1).blobs, ['blob_3']);

  // Cached blob + continuation + HTTP 200/gRPC 9 MUST invalidate the stale blob key
  // and rethrow without retrying the continuation handle inside NativeDirectProvider.
  let contAttempts = 0;
  f.app.provider.openTurn = (token, options) => {
    contAttempts++;
    seenTurns.push({ token, blobs: options.images.map(i => i.blobId), cont: Buffer.isBuffer(options.continuation) });
    return {
      cancel() {},
      getSafeStatus() { return { httpStatus: 200, grpcStatus: 9, ended: true }; },
      events: (async function* () { yield { type: 'end', httpStatus: 200, grpcStatus: 9 }; })(),
    };
  };
  const body = { model: 'gemini-neon', messages: [user()] };
  await assert.rejects(
    () => f.app.provider.runTurn(f.app.accounts.list()[0].id, body, () => {}, {
      continuation: { bytes: Buffer.from('cont_tok'), expectedConvId: 'c_1' },
      deltaWire: { messages: [{ role: 'user', content: '[User]\n[Attached user image 1: image-1.png]' }], images: [{ kind: 'image', mimeType: 'image/png', data: PNG, width: 1, height: 1 }] },
    }),
    err => err.code === 'NATIVE_PRECONDITION_REQUIRED',
  );
  assert.equal(contAttempts, 1, 'continuation turn must NOT retry inner blobAttempt loop');
  assert.equal(uploadedByToken.length, 3, 'continuation turn must not re-upload inside inner loop');
  // Next Full Replay turn sees the evicted blob key and uploads a fresh blob once.
  f.app.provider.openTurn = (token, options) => {
    seenTurns.push({ token, blobs: options.images.map(i => i.blobId) });
    return {
      cancel() {},
      getSafeStatus() { return { httpStatus: 200, grpcStatus: 0, ended: true }; },
      events: (async function* () {
        yield { type: 'frame', bytes: textFrame('Fresh blob ok', 3, 2) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    };
  };
  const rAfterEvict = await f.api('/v1/chat/completions', { method: 'POST', headers: { 'X-Session-ID': 's1' }, body: { messages: [user()] } });
  assert.equal(rAfterEvict.status, 200);
  assert.equal(uploadedByToken.length, 4, 'stale blob key must have been invalidated on continuation 412');
  assert.deepEqual(seenTurns.at(-1).blobs, ['blob_4']);
});

test('bad images fail before auth; upload failure/missing IDs never starts generation or emits SSE', async t => {
  const f = await fixture({ accountCount: 1, allowFailover: false }); t.after(() => f.close());
  let tokens = 0, uploads = 0; const original = f.app.accounts.getValidAccessToken.bind(f.app.accounts);
  f.app.accounts.getValidAccessToken = (...args) => { tokens++; return original(...args); };
  const bad = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user([image('http://127.0.0.1/private')])] } });
  assert.equal(bad.status, 400); assert.equal(tokens, 0);
  f.app.provider.uploadImages = async () => { uploads++; throw protocolError('NATIVE_IMAGE_UPLOAD_FAILED', 502); };
  const failed = await f.api('/v1/chat/completions', { method: 'POST', body: { stream: true, messages: [user()] } });
  assert.equal(failed.status, 502); assert.equal((await failed.json()).error.code, 'NATIVE_IMAGE_UPLOAD_FAILED');
  f.app.provider.uploadImages = async () => { uploads++; return []; };
  const missing = await f.api('/v1/responses', { method: 'POST', body: { stream: true, input: [{ role: 'user', content: [{ type: 'input_image', image_url: url(PNG) }] }] } });
  assert.equal(missing.status, 502); assert.equal((await missing.json()).error.code, 'INVALID_NATIVE_IMAGE_UPLOAD');
  assert.equal(uploads, 2); assert.equal(f.seen.length, 0);
});

test('image turns retain downgrade/reset verification and never release failed output', async t => {
  const reset = Object.assign(Error('synthetic'), { code: 'NATIVE_STREAM_RESET', status: 502 });
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: [{ text: 'must not leak', mode: 6 }, reset] }); t.after(() => f.close());
  for (const code of ['MODEL_DOWNGRADE_REJECTED', 'NATIVE_STREAM_RESET']) {
    const res = await f.api('/v1/chat/completions', { method: 'POST', body: { model: 'gemini-helium', stream: true, messages: [user()] } });
    assert.equal(res.status, code === 'NATIVE_STREAM_RESET' ? 422 : 502); assert.match(res.headers.get('content-type'), /application\/json/);
    const out = await res.text(); const error = JSON.parse(out).error;
    if (code === 'NATIVE_STREAM_RESET') { assert.equal(error.code, 'GENERATION_FAILED'); assert.equal(error.upstream_code, code); assert.equal(error.client_action, 'stop_turn'); }
    else assert.equal(error.code, code);
    assert.equal(out.includes('must not leak'), false); assert.equal(out.includes('data: '), false);
  }
});

test('Responses function_call_output accepts array output with input_text/input_image and defers images past tool groups', async t => {
  const readImageTool = {
    type: 'function',
    name: 'read_image',
    description: 'Read an image.',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false },
  };
  const pngUrl = url(PNG);
  const call = (call_id, file_path = 'tiny.png') => ({
    type: 'function_call', call_id, name: 'read_image', arguments: JSON.stringify({ file_path }),
  });

  // 1. String output remains unchanged and introduces no synthetic user message or image.
  const strNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: 'Read file' }, call('call_str'), { type: 'function_call_output', call_id: 'call_str', output: 'plain text result' }],
  });
  assert.deepEqual(strNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal(strNorm.body.messages[2].content, 'plain text result');
  assert.equal(buildCanonicalPrompt(strNorm.body).images.length, 0);

  // 2. Text-only array output joins onto the tool message with no synthetic user message.
  const textArrayNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: 'Read file' }, call('call_txt'), { type: 'function_call_output', call_id: 'call_txt', output: [{ type: 'input_text', text: 'part-1 ' }, { type: 'input_text', text: 'part-2' }] }],
  });
  assert.deepEqual(textArrayNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal(textArrayNorm.body.messages[2].content, 'part-1 part-2');
  assert.equal(buildCanonicalPrompt(textArrayNorm.body).images.length, 0);

  // 3. Array output with input_text + input_image keeps text on tool message with attribution marker and flushes image as one user message.
  const mixedInput = [
    { role: 'user', content: 'Reply with the single word OK.' },
    call('call_test'),
    { type: 'function_call_output', call_id: 'call_test', output: [{ type: 'input_text', text: 'before ' }, { type: 'input_image', image_url: pngUrl, detail: 'auto' }, { type: 'input_text', text: ' after' }] },
  ];
  const mixedNorm = normalizeResponsesRequest({ model: 'gemini-neon', tools: [readImageTool], input: mixedInput });
  assert.deepEqual(mixedNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(mixedNorm.body.messages[2].content, 'before \n[Tool image 1 for call_test]\n after');
  assert.equal(mixedNorm.body.messages[3].content.length, 2);
  assert.equal(mixedNorm.body.messages[3].content[0].text, '[Tool image 1 for call_test]:');
  assert.equal(mixedNorm.body.messages[3].content[1].type, 'image_url');
  const mixedPrompt = buildCanonicalPrompt(mixedNorm.body);
  assert.equal(mixedPrompt.images.length, 1);
  assert.match(mixedPrompt.messages[0].content, /"tool_call_id":"call_test","content":"before \\n\[Tool image 1 for call_test\]\\n after"/);
  assert.match(mixedPrompt.messages[0].content, /\[Tool image 1 for call_test\]:\n\[Attached user image 1: image-1\.png\]/);
  assert.deepEqual(measurePromptImagePayload({ input: mixedInput }), { imageCount: 1, imageUrlChars: pngUrl.length });

  // 4. Image-only array output produces attribution marker on tool message + flushed user image message.
  const imgOnlyNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: 'Show image' }, call('call_img_only'), { type: 'function_call_output', call_id: 'call_img_only', output: [{ type: 'input_image', image_url: pngUrl }] }],
  });
  assert.deepEqual(imgOnlyNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(imgOnlyNorm.body.messages[2].content, '[Tool image 1 for call_img_only]');
  assert.equal(buildCanonicalPrompt(imgOnlyNorm.body).images.length, 1);

  // 5. Reversed parallel tool outputs across two groups with distinct PNG dimensions preserve exact attribution and order in canonical prompt.
  const pngA1 = png({ width: 2, height: 1 }), pngA2 = png({ width: 3, height: 2 }), pngC1 = png({ width: 4, height: 1 });
  const groupNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [
      { role: 'user', content: 'Compare both' },
      call('call_a', 'a.png'),
      call('call_b', 'b.txt'),
      { type: 'function_call_output', call_id: 'call_b', output: [{ type: 'input_text', text: 'text only B' }] },
      { type: 'function_call_output', call_id: 'call_a', output: [{ type: 'input_text', text: 'first A' }, { type: 'input_image', image_url: url(pngA1) }, { type: 'input_text', text: 'second A' }, { type: 'input_image', image_url: url(pngA2) }] },
      call('call_c', 'c.png'),
      { type: 'function_call_output', call_id: 'call_c', output: [{ type: 'input_image', image_url: url(pngC1) }] },
      { role: 'user', content: 'Now summarize' },
    ],
  });
  assert.deepEqual(groupNorm.body.messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user', 'assistant', 'tool', 'user', 'user']);
  assert.equal(groupNorm.body.messages[2].content, 'text only B');
  assert.match(groupNorm.body.messages[3].content, /first A\n\[Tool image 1 for call_a\]\nsecond A\n\[Tool image 2 for call_a\]/);
  assert.equal(groupNorm.body.messages[6].content, '[Tool image 3 for call_c]');
  assert.equal(groupNorm.body.messages[8].content, 'Now summarize');
  const groupPrompt = buildCanonicalPrompt(groupNorm.body);
  assert.deepEqual(groupPrompt.images.map(i => [i.width, i.height]), [[2, 1], [3, 2], [4, 1]]);
  assert.match(groupPrompt.messages[0].content, /\[Tool image 1 for call_a\]:\n\[Attached user image 1: image-1\.png\]\n\[Tool image 2 for call_a\]:\n\[Attached user image 2: image-2\.png\]/);
  assert.match(groupPrompt.messages[0].content, /\[Tool image 3 for call_c\]:\n\[Attached user image 3: image-3\.png\]/);

  // 6. Strict toolOutput validation rejects output_text, bare text, and logprobs inside function_call_output.
  for (const badPart of [{ type: 'output_text', text: 'nope' }, { type: 'text', text: 'nope' }, { type: 'input_text', text: 'nope', logprobs: null }]) {
    rejected(() => normalizeResponsesRequest({
      model: 'gemini-neon',
      tools: [readImageTool],
      input: [{ role: 'user', content: 'Read' }, call('call_strict'), { type: 'function_call_output', call_id: 'call_strict', output: [badPart] }],
    }), badPart.logprobs !== undefined ? 'UNSUPPORTED_PARAMETER' : 'UNSUPPORTED_CONTENT_TYPE');
  }

  // 7. Cross-user + multi-tool-output MAX_IMAGES boundary (256 passes, 257 fails with 413 IMAGE_COUNT_EXCEEDED).
  const toolImages255 = Array.from({ length: 255 }, () => ({ type: 'input_image', image_url: pngUrl }));
  const atLimit = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: pngUrl }] }, call('call_lim'), { type: 'function_call_output', call_id: 'call_lim', output: toolImages255 }],
  });
  assert.equal(buildCanonicalPrompt(atLimit.body).images.length, MAX_IMAGES);
  rejected(() => normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: pngUrl }] }, call('call_over'), { type: 'function_call_output', call_id: 'call_over', output: [...toolImages255, { type: 'input_image', image_url: pngUrl }] }],
  }), 'IMAGE_COUNT_EXCEEDED', 413);

  // 8. Large (>4 MiB base64) image in function_call_output uses the image budget slot.
  const largePngUrl = url(png({ padding: 3.5 * 1024 * 1024 }));
  const largeToolNorm = normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: 'Inspect large screenshot' }, call('call_large'), { type: 'function_call_output', call_id: 'call_large', output: [{ type: 'input_text', text: 'big screenshot' }, { type: 'input_image', image_url: largePngUrl }] }],
  });
  assert.equal(buildCanonicalPrompt(largeToolNorm.body).images.length, 1);

  // 9. Non-string, non-array output still fails INVALID_TEXT; empty array fails INVALID_MESSAGE_CONTENT.
  for (const badOutput of [{ text: 'nope' }, 42, null, undefined]) {
    rejected(() => normalizeResponsesRequest({
      model: 'gemini-neon',
      tools: [readImageTool],
      input: [{ role: 'user', content: 'Read' }, call('call_bad'), { type: 'function_call_output', call_id: 'call_bad', output: badOutput }],
    }), 'INVALID_TEXT');
  }
  rejected(() => normalizeResponsesRequest({
    model: 'gemini-neon',
    tools: [readImageTool],
    input: [{ role: 'user', content: 'Read' }, call('call_empty'), { type: 'function_call_output', call_id: 'call_empty', output: [] }],
  }), 'INVALID_MESSAGE_CONTENT');

  // 10. End-to-end HTTP POST /v1/responses uploads the tool-result image and returns compact token usage.
  const f = await fixture({ accountCount: 1, allowFailover: false, turns: [{ text: 'OK', mode: 3 }] });
  t.after(() => f.close());
  let uploadedCount = 0;
  f.app.provider.uploadImages = async (_token, imgs) => {
    uploadedCount += imgs.length;
    return imgs.map((img, i) => ({ blobId: `tool_img_${i}`, mimeType: img.mimeType }));
  };
  const res = await f.api('/v1/responses', {
    method: 'POST',
    body: {
      model: 'gemini-neon', stream: false, tools: [readImageTool],
      input: [
        { role: 'user', content: 'Reply with the single word OK.' },
        call('call_http'),
        { type: 'function_call_output', call_id: 'call_http', output: [{ type: 'input_text', text: '3.5MB png' }, { type: 'input_image', image_url: largePngUrl, detail: 'auto' }] },
      ],
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.output[0].content[0].text, 'OK');
  assert.equal(uploadedCount, 1);
  assert.ok(body.usage.input_tokens >= 258 && body.usage.input_tokens < 1000, `expected compact tool-image token estimate, got ${body.usage.input_tokens}`);

  // 11. Partial NATIVE_IMAGE_UPLOAD_RESET preserves already-uploaded images via onUploaded and retries remaining sequentially.
  const fRetry = await fixture({ accountCount: 2, allowAutomaticRecovery: true, turns: [{ text: 'RECOVERED', mode: 3 }] });
  t.after(() => fRetry.close());
  const uploadCalls = [];
  fRetry.app.provider.uploadImages = async (_token, imgs, opts) => {
    uploadCalls.push({ count: imgs.length, concurrency: opts?.concurrency });
    if (uploadCalls.length === 1) {
      opts?.onUploaded?.(0, { blobId: 'blob_first_ok', mimeType: imgs[0].mimeType });
      throw protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502);
    }
    return imgs.map((img, i) => ({ blobId: `blob_retry_${i}`, mimeType: img.mimeType }));
  };
  const retryRes = await fRetry.api('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect both images' }, { type: 'image_url', image_url: { url: url(png({ width: 2, height: 2 })) } }, { type: 'image_url', image_url: { url: url(png({ width: 3, height: 3 })) } }] }],
    },
  });
  assert.equal(retryRes.status, 200);
  assert.equal((await retryRes.json()).choices[0].message.content, 'RECOVERED');
  assert.deepEqual(uploadCalls, [{ count: 2, concurrency: undefined }, { count: 1, concurrency: 1 }]);
  assert.deepEqual(fRetry.seen[0].images.map(x => x.blobId), ['blob_first_ok', 'blob_retry_0']);
});
