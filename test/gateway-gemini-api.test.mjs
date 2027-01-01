// Offline Gateway HTTP integration tests for Google Gemini Native REST API (/v1beta/models/*).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { NATIVE_MODELS } from '../src/openai-contract.mjs';
import { buildSanitizedDiagnosticsSnapshot } from '../src/gateway/diagnostics-bundle.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { fixture, toolBlock } from './gateway-fixture.mjs';
import { PNG, mockOpenTurn } from './helpers/gateway-core-helpers.mjs';
import { contFrame, responseFrame, turnFromFrames } from './helpers/prefix-cache-helpers.mjs';

const VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);

const geminiLookupTool = {
  functionDeclarations: [{
    name: 'fixture_lookup', description: 'Synthetic lookup tool with uppercase Google Schema',
    parameters: {
      type: 'OBJECT', propertyOrdering: ['key', 'note'], example: { key: 'sample' },
      properties: { key: { type: 'STRING', minLength: '1' }, note: { type: 'STRING', nullable: true } },
      required: ['key'],
    },
  }],
};

function parseGeminiSse(rawText) {
  return rawText.split(/\r?\n\r?\n/).map((b) => b.trim()).filter((b) => b.length > 0 && !b.startsWith(':')).map((block) =>
    JSON.parse(block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')));
}

function frameWithThought(text, { thought = null, respId = 'rc_gem_1', convId = 'conv_gem_1', mode = 3, thinking = 2, attribution = mode === 1 ? 'Used 4 Hydrogen High model' : 'Used 4 Neon High model', completed = true } = {}) {
  return m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from(respId, 'utf8')), ...(text !== null ? [m(2, m(1, Buffer.from(text, 'utf8')))] : []), ...(thought !== null ? [m(12, m(1, Buffer.from(thought, 'utf8')))] : [])])),
    ...(convId ? [m(2, m(1, Buffer.from(convId, 'utf8')))] : []), v(9, completed ? 1 : 0), v(11, 0),
    ...(attribution ? [m(30, Buffer.from(attribution, 'utf8'))] : []), v(31, 0), v(41, mode), v(42, thinking),
  ])));
}

test('auth (x-goog-api-key, Bearer, ?key=), model listing/get, Google REST error envelopes, external Host allowlist, and zero ?key= secret leakage', async (t) => {
  const f = await fixture({
    turns: ['Reply via x-goog-api-key', 'Reply via Bearer', 'Reply via ?key=', 'Reply via matching multi-auth'],
  });
  t.after(f.close);
  const secondKey = f.store.createKey('Second synthetic Gemini key');
  const querySecret = f.key.key;
  const payload = { contents: [{ role: 'user', parts: [{ text: 'Hello Gemini v1beta' }] }] };

  // Missing credentials -> 401 UNAUTHENTICATED in Google REST error shape.
  const unauth = await f.request('/v1beta/models/gemini-2.5-pro:generateContent', { method: 'POST', body: payload });
  assert.equal(unauth.status, 401);
  assert.deepEqual(await unauth.json(), {
    error: { code: 401, message: 'INVALID_API_KEY', status: 'UNAUTHENTICATED' },
  });

  // Conflicting credentials fail 401 without echoing secrets.
  for (const conflictReq of [
    {
      path: '/v1beta/models/gemini-2.5-pro:generateContent',
      headers: { 'x-goog-api-key': f.key.key, Authorization: `Bearer ${secondKey.key}` },
    },
    {
      path: `/v1beta/models/gemini-2.5-pro:generateContent?key=${encodeURIComponent(secondKey.key)}`,
      headers: { 'x-goog-api-key': f.key.key },
    },
    {
      path: `/v1beta/models/gemini-2.5-pro:generateContent?key=${encodeURIComponent(f.key.key)}&key=${encodeURIComponent(secondKey.key)}`,
      headers: {},
    },
  ]) {
    const res = await f.request(conflictReq.path, { method: 'POST', body: payload, headers: conflictReq.headers });
    assert.equal(res.status, 401);
    const txt = await res.text();
    assert.doesNotMatch(txt, new RegExp(querySecret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(JSON.parse(txt).error.status, 'UNAUTHENTICATED');
  }

  // External non-admin Host header is permitted on /v1beta/models* API routes.
  const viaGoogHeader = await f.request('/v1beta/models/gemini-2.5-pro:generateContent', {
    method: 'POST',
    body: payload,
    headers: { 'x-goog-api-key': f.key.key, Host: 'gateway.example.com:8443' },
  });
  assert.equal(viaGoogHeader.status, 200);
  const g1 = await viaGoogHeader.json();
  assert.equal(g1.modelVersion, 'gemini-2.5-pro');
  assert.equal(g1.candidates[0].content.role, 'model');
  assert.deepEqual(g1.candidates[0].content.parts, [{ text: 'Reply via x-goog-api-key' }]);
  assert.equal(g1.candidates[0].finishReason, 'STOP');
  assert.ok(g1.responseId.startsWith('gem_'));
  assert.equal(f.seen[0].modeCategory, 3);

  const viaBearer = await f.api('/v1beta/models/gemini-neon:generateContent', { method: 'POST', body: payload });
  assert.equal(viaBearer.status, 200);
  assert.equal((await viaBearer.json()).candidates[0].content.parts[0].text, 'Reply via Bearer');

  const viaQueryKey = await f.request(
    `/v1beta/models/gemini-3-pro-preview:generateContent?key=${encodeURIComponent(querySecret)}`,
    { method: 'POST', body: payload },
  );
  assert.equal(viaQueryKey.status, 200);
  assert.equal((await viaQueryKey.json()).candidates[0].content.parts[0].text, 'Reply via ?key=');

  const viaMatchingMulti = await f.request(
    `/v1beta/models/gemini-neon:generateContent?key=${encodeURIComponent(querySecret)}&alt=json`,
    { method: 'POST', body: payload, headers: { 'x-goog-api-key': querySecret } },
  );
  assert.equal(viaMatchingMulti.status, 200);
  assert.equal((await viaMatchingMulti.json()).candidates[0].content.parts[0].text, 'Reply via matching multi-auth');

  // GET /v1beta/models (+ pagination) & GET /v1beta/models/{model}; GET /v1/models untouched.
  const listRes = await f.request(`/v1beta/models?key=${encodeURIComponent(querySecret)}&pageSize=2`);
  assert.equal(listRes.status, 200);
  const page1 = await listRes.json();
  assert.equal(page1.models.length, 2);
  assert.equal(page1.nextPageToken, '2');
  const page2Res = await f.request(
    `/v1beta/models?key=${encodeURIComponent(querySecret)}&pageSize=2&pageToken=${page1.nextPageToken}`,
  );
  const page2 = await page2Res.json();
  assert.deepEqual(
    [...page1.models, ...page2.models].map((m) => m.name),
    NATIVE_MODELS.map((id) => `models/${id}`),
  );

  const getAlias = await f.api('/v1beta/models/gemini-2.5-pro');
  assert.equal(getAlias.status, 200);
  const resolvedDescriptor = await getAlias.json();
  assert.equal(resolvedDescriptor.name, 'models/gemini-neon');
  assert.equal(resolvedDescriptor.baseModelId, 'gemini-neon');

  const getUnknown = await f.api('/v1beta/models/gemini-nonexistent-99');
  assert.equal(getUnknown.status, 404);
  assert.equal((await getUnknown.json()).error.status, 'NOT_FOUND');

  const openAiModels = await f.api('/v1/models');
  assert.deepEqual((await openAiModels.json()).data.map((m) => m.id), [...NATIVE_MODELS]);

  // Query param enforcement & uncaught /v1beta/* Google error formatting.
  for (const [badUrl, method, expectedStatus, expectedGrpc] of [
    [`/v1beta/models?key=${encodeURIComponent(querySecret)}&alt=sse`, 'GET', 400, 'INVALID_ARGUMENT'],
    [`/v1beta/models/gemini-neon:countTokens?key=${encodeURIComponent(querySecret)}&alt=sse`, 'POST', 400, 'INVALID_ARGUMENT'],
    [`/v1beta/models/gemini-neon:streamGenerateContent?key=${encodeURIComponent(querySecret)}&alt=xml`, 'POST', 400, 'INVALID_ARGUMENT'],
    [`/v1beta/models/gemini-neon:streamGenerateContent?key=${encodeURIComponent(querySecret)}&foo=1`, 'POST', 400, 'INVALID_ARGUMENT'],
    [`/v1beta/models/gemini-neon:embedContent?key=${encodeURIComponent(querySecret)}`, 'POST', 404, 'NOT_FOUND'],
    [`/v1beta/files?key=${encodeURIComponent(querySecret)}`, 'GET', 404, 'NOT_FOUND'],
  ]) {
    const errRes = await f.request(badUrl, { method, ...(method === 'POST' ? { body: payload } : {}) });
    assert.equal(errRes.status, expectedStatus, badUrl);
    const errText = await errRes.text();
    assert.doesNotMatch(errText, new RegExp(querySecret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const errJson = JSON.parse(errText);
    assert.equal(errJson.error.code, expectedStatus);
    assert.equal(errJson.error.status, expectedGrpc);
  }

  // Raw wire dot-segment traversal (literal .. and %2e%2e, un-normalized by WHATWG fetch) rejects with 404 Google REST error and never redirects with ?key=.
  for (const rawPath of [
    `/v1beta/models/../../admin?key=${encodeURIComponent(querySecret)}`,
    `/v1beta/models/%2e%2e/%2e%2e/admin?key=${encodeURIComponent(querySecret)}`,
  ]) {
    const rawTraversal = await new Promise((resolve, reject) => {
      const { port } = f.app.server.address();
      const req = http.get({ hostname: '127.0.0.1', port, path: rawPath }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
    });
    assert.equal(rawTraversal.status, 404, rawPath);
    assert.equal(rawTraversal.location, undefined, rawPath);
    assert.equal(JSON.parse(rawTraversal.body).error.status, 'NOT_FOUND');
    assert.doesNotMatch(rawTraversal.body, new RegExp(querySecret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  // Request log & diagnostics path hygiene: zero ?key= or raw alias leakage.
  const overview = f.app.overview();
  assert.equal(overview.requests[0].path, '/v1beta/models:generateContent');
  assert.equal(overview.requests[0].model, 'gemini-neon');
  assert.doesNotMatch(JSON.stringify(overview), new RegExp(querySecret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const sanitized = buildSanitizedDiagnosticsSnapshot({
    ...overview,
    requests: [
      { at: Date.now(), path: `/v1beta/models/gemini-2.5-pro:generateContent?key=${querySecret}`, model: 'gemini-neon', status: 400, errorCode: 'INVALID_JSON' },
      { at: Date.now(), path: `/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=${querySecret}`, model: 'gemini-helium', status: 502, errorCode: 'NATIVE_STREAM_RESET' },
      { at: Date.now(), path: `/v1beta/models/gemini-2.5-pro:countTokens?key=${querySecret}`, model: 'gemini-neon', status: 413, errorCode: 'PROMPT_SIZE_LIMIT' },
      { at: Date.now(), path: `/v1beta/models/custom-secret-id?key=${querySecret}`, model: 'gemini-neon', status: 404, errorCode: 'UNKNOWN_MODEL' },
    ],
  });
  assert.deepEqual(
    sanitized.recentErrors.map((e) => e.path),
    [
      '/v1beta/models:generateContent',
      '/v1beta/models:streamGenerateContent',
      '/v1beta/models:countTokens',
      '/v1beta/models',
    ],
  );
  assert.doesNotMatch(JSON.stringify(sanitized), /gemini-2\.5-pro|custom-secret-id|gsk_/);
});

test('Flash routing, multimodal inlineData upload, :countTokens zero-RPC estimation, and session/byte limits', async (t) => {
  const uploadedBatches = [];
  const f = await fixture({
    turns: [{ text: 'Flash multimodal summary', mode: 1, thinking: 2, attribution: 'Used 4 Hydrogen High model' }],
  });
  t.after(f.close);
  f.app.provider.uploadImages = async (_token, images) => {
    uploadedBatches.push(images.map((img) => img.mimeType));
    return images.map((img, i) => ({ mimeType: img.mimeType, blobId: `gem_blob_${i}` }));
  };

  const multimodalBody = {
    systemInstruction: { parts: [{ text: 'Summarize concisely.' }] },
    contents: [
      {
        role: 'user',
        parts: [
          { text: 'Inspect PNG and PDF' },
          { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
          { inlineData: { mimeType: 'application/pdf', data: VALID_PDF.toString('base64') } },
        ],
      },
    ],
  };

  const countRes = await f.request('/v1beta/models/gemini-2.5-flash:countTokens', {
    method: 'POST',
    body: multimodalBody,
    headers: { 'x-goog-api-key': f.key.key },
  });
  assert.equal(countRes.status, 200);
  const counted = await countRes.json();
  assert.ok(Number.isSafeInteger(counted.totalTokens) && counted.totalTokens > 258);
  assert.equal(f.seen.length, 0);
  assert.equal(uploadedBatches.length, 0);

  const badSession = await f.api('/v1beta/models/gemini-2.5-flash:countTokens', {
    method: 'POST',
    body: multimodalBody,
    headers: { 'X-Session-ID': 'invalid session!' },
  });
  assert.equal(badSession.status, 400);
  assert.equal((await badSession.json()).error.status, 'INVALID_ARGUMENT');

  const genRes = await f.api('/v1beta/models/gemini-2.5-flash:generateContent', {
    method: 'POST',
    body: multimodalBody,
  });
  assert.equal(genRes.status, 200);
  const genJson = await genRes.json();
  assert.equal(genJson.modelVersion, 'gemini-2.5-flash');
  assert.equal(genJson.usageMetadata.promptTokenCount, counted.totalTokens);
  assert.ok(genJson.usageMetadata.candidatesTokenCount > 0);
  assert.equal(
    genJson.usageMetadata.totalTokenCount,
    genJson.usageMetadata.promptTokenCount + genJson.usageMetadata.candidatesTokenCount,
  );
  assert.equal(f.seen[0].modeCategory, 1);
  assert.deepEqual(uploadedBatches, [['image/png', 'application/pdf']]);
});

test('multi-turn tool loop: uppercase Schema -> functionCall object args -> thoughtSignature replay + sticky 1014 ContinuationCache hit', async (t) => {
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
        contFrame('conv_gem_sticky_1', 'tok_gem_1'),
        responseFrame(`Looking up sample key.\n${toolBlock}`, { convId: 'conv_gem_sticky_1' }),
      ]);
    }
    return turnFromFrames([
      contFrame('conv_gem_sticky_1', 'tok_gem_2'),
      responseFrame('Final grounded lookup value is 99.', { convId: 'conv_gem_sticky_1' }),
    ]);
  };
  const origRunTurn = f.app.provider.runTurn.bind(f.app.provider);
  f.app.provider.runTurn = async (accId, ...rest) => {
    seenAccounts.push(accId);
    return origRunTurn(accId, ...rest);
  };

  const sessionHeaders = { 'x-goog-api-key': f.key.key, 'X-Session-ID': 'gem_cli_sess_01' };
  const turn1Body = {
    tools: [geminiLookupTool],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    contents: [{ role: 'user', parts: [{ text: 'Look up sample key via tool.' }] }],
  };

  const r1 = await f.request('/v1beta/models/gemini-2.5-pro:generateContent', {
    method: 'POST',
    body: turn1Body,
    headers: sessionHeaders,
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-gemini-prefix-cache'), 'seed');
  const m1 = await r1.json();
  assert.equal(m1.candidates[0].finishReason, 'STOP');
  const fcPart = m1.candidates[0].content.parts.find((p) => p.functionCall);
  assert.ok(fcPart);
  assert.equal(fcPart.functionCall.name, 'fixture_lookup');
  assert.equal(typeof fcPart.functionCall.id, 'string');
  assert.deepEqual(fcPart.functionCall.args, { key: 'sample' });

  // Replay Turn 1 with Gemini CLI thought: true + thoughtSignature on text & functionCall parts!
  const replayedModelParts = [
    { text: 'Replayed hidden CLI thought', thought: true, thoughtSignature: 'sig_cli_thought' },
    ...m1.candidates[0].content.parts.map((p, idx) => ({ ...p, thoughtSignature: `sig_cli_part_${idx}` })),
  ];
  const r2 = await f.request('/v1beta/models/gemini-2.5-pro:generateContent', {
    method: 'POST',
    headers: sessionHeaders,
    body: {
      tools: [geminiLookupTool],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      contents: [
        ...turn1Body.contents,
        { role: 'model', parts: replayedModelParts },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: fcPart.functionCall.id,
                name: 'fixture_lookup',
                response: { value: 99 },
              },
            },
          ],
        },
      ],
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-gemini-prefix-cache'), 'hit');
  const m2 = await r2.json();
  assert.equal(m2.candidates[0].content.parts[0].text, 'Final grounded lookup value is 99.');
  assert.ok(m2.usageMetadata.cachedContentTokenCount > 0);
  assert.equal(seenAccounts.length, 2);
  assert.equal(seenAccounts[0], seenAccounts[1]);
  assert.ok(Buffer.isBuffer(f.seen[1].continuation));
});

test(':streamGenerateContent (?alt=sse CRLF SSE & default/?alt=json JSON array), includeThoughts, and googleSearch groundingMetadata', async (t) => {
  const f = await fixture();
  t.after(f.close);

  let turnIdx = 0;
  f.app.provider.openTurn = (_token, opts) => {
    f.seen.push(opts);
    turnIdx++;
    if (turnIdx === 1) {
      return turnFromFrames([
        frameWithThought('', { thought: 'Step 1: inspect key.', completed: false, thinking: 4 }),
        frameWithThought(`Invoking lookup.\n${toolBlock}`, {
          thought: 'Step 1: inspect key. Step 2: call fixture_lookup.',
          completed: true,
          thinking: 4,
        }),
      ]);
    }
    if (turnIdx === 2) {
      const firstHalf = 'Chunk-A '.repeat(300);
      const fullText = firstHalf + 'Chunk-B final.';
      return turnFromFrames([
        frameWithThought(firstHalf, { completed: false, thinking: 2 }),
        frameWithThought(fullText, { completed: true, thinking: 2 }),
      ]);
    }
    // Turn 3: native_search with ROBINRenderableSource (field 14: {5: sourceTitle, 8: webAction{1: URL}}).
    const renderableSource = m(14, Buffer.concat([
      m(5, Buffer.from('Node.js Releases', 'utf8')),
      m(8, m(1, Buffer.from('https://nodejs.org/en/about/previous-releases', 'utf8'))),
    ]));
    const searchFrame = m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([
        m(1, Buffer.from('resp_gem_search_1', 'utf8')),
        m(2, m(1, Buffer.from('Node.js 22 is an active LTS release.', 'utf8'))),
        renderableSource,
      ])),
      m(8, m(2, Buffer.concat([m(1, Buffer.from('google', 'utf8')), v(3, 4)]))),
      m(30, Buffer.from('Used 4 Neon High model', 'utf8')),
      v(9, 1), v(41, 6), v(42, 2),
    ])));
    return mockOpenTurn(async function* () {
      yield { type: 'frame', bytes: searchFrame };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(null, opts);
  };

  // 1. ?alt=sse streaming with includeThoughts + functionCall
  const sseRes = await f.api('/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', {
    method: 'POST',
    body: {
      tools: [geminiLookupTool],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'MEDIUM' } },
      contents: [{ parts: [{ text: 'Stream with thoughts and tool call' }] }],
    },
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
  assert.equal(f.seen[0].thinkingLevel, 4);
  const rawSse = await sseRes.text();
  assert.ok(rawSse.includes('\r\n\r\n'), 'SSE frames use CRLF delimiter');

  const sseChunks = parseGeminiSse(rawSse);
  const allParts = sseChunks.flatMap((c) => c.candidates[0].content.parts);
  const thoughtText = allParts.filter((p) => p.thought === true).map((p) => p.text).join('');
  assert.equal(thoughtText, 'Step 1: inspect key. Step 2: call fixture_lookup.');
  const visibleText = allParts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  assert.match(visibleText, /Invoking lookup\./);
  const streamedCall = allParts.find((p) => p.functionCall);
  assert.ok(streamedCall);
  assert.deepEqual(streamedCall.functionCall.args, { key: 'sample' });
  assert.equal(sseChunks.at(-1).candidates[0].finishReason, 'STOP');
  assert.equal(f.app.overview().requests[0].path, '/v1beta/models:streamGenerateContent');

  // 2. Default (omitted alt) chunked JSON array streaming
  const jsonStreamRes = await f.api('/v1beta/models/gemini-2.5-pro:streamGenerateContent', {
    method: 'POST',
    body: { contents: [{ parts: [{ text: 'Stream as chunked JSON array' }] }] },
  });
  assert.equal(jsonStreamRes.status, 200);
  assert.match(jsonStreamRes.headers.get('content-type'), /application\/json/);
  const rawJsonStream = await jsonStreamRes.text();
  assert.ok(rawJsonStream.startsWith('[\n'));
  assert.ok(rawJsonStream.endsWith('\n]\n'));
  const parsedArray = JSON.parse(rawJsonStream);
  assert.ok(Array.isArray(parsedArray) && parsedArray.length >= 2);
  const joinedJsonText = parsedArray.flatMap((c) => c.candidates[0].content.parts).map((p) => p.text || '').join('');
  assert.equal(joinedJsonText, 'Chunk-A '.repeat(300) + 'Chunk-B final.');
  assert.equal(parsedArray.at(-1).candidates[0].finishReason, 'STOP');

  // 3. tools: [{ googleSearch: {} }] -> groundingMetadata.groundingChunks
  const searchRes = await f.api('/v1beta/models/gemini-2.5-pro:generateContent', {
    method: 'POST',
    body: {
      tools: [{ googleSearch: {} }],
      contents: [{ parts: [{ text: 'What is the Node.js 22 LTS status?' }] }],
    },
  });
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.headers.get('x-gemini-grounding-verified'), 'true');
  const searchJson = await searchRes.json();
  assert.equal(searchJson.candidates[0].content.parts[0].text, 'Node.js 22 is an active LTS release.');
  assert.deepEqual(searchJson.candidates[0].groundingMetadata.groundingChunks, [
    { web: { uri: 'https://nodejs.org/en/about/previous-releases', title: 'Node.js Releases' } },
  ]);
});

test('pre-2048-byte prefix hold recovery (SSE & JSON array), zero-output 422 INTERNAL, keepalive error, and mid-stream interruption', async () => {
  const softErrorPhrase = 'I seem to be encountering an error. Can I try something else for you?';

  for (const endpoint of [
    '/v1beta/models/gemini-2.5-pro:generateContent',
    '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=json',
  ]) {
    const f = await fixture({
      turns: [softErrorPhrase, 'Recovered clean Gemini v1beta answer.'],
      allowFailover: false,
      allowAutomaticRecovery: true,
    });
    try {
      const res = await f.api(endpoint, {
        method: 'POST',
        body: { contents: [{ parts: [{ text: 'Run engineering task.' }] }] },
      });
      assert.equal(res.status, 200, endpoint);
      const raw = await res.text();
      assert.doesNotMatch(raw, /I seem to be encountering/);
      assert.match(raw, /Recovered clean Gemini v1beta answer\./);
      if (!endpoint.includes('alt=sse')) assert.doesNotThrow(() => JSON.parse(raw));
      assert.equal(f.app.overview().requests[0].providerAttempts, 2);
    } finally {
      await f.close();
    }
  }

  // Zero-output exhausted turn -> 422 Google REST error envelope with status: INTERNAL
  {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false });
    try {
      f.app.provider.openTurn = () => ({
        events: {
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error('closed early'), { code: 'NATIVE_STREAM_CLOSED_EARLY', status: 502 });
          },
        },
        cancel() {},
      });
      const res = await f.api('/v1beta/models/gemini-2.5-pro:generateContent', {
        method: 'POST',
        body: { contents: [{ parts: [{ text: 'Zero output turn' }] }] },
      });
      assert.equal(res.status, 422);
      assert.equal(res.headers.get('x-should-retry'), 'false');
      const err = await res.json();
      assert.equal(err.error.code, 422);
      assert.equal(err.error.status, 'INTERNAL');
      assert.match(err.error.message, /Generation ended without output/);
      const diag = await (await f.admin('diagnostics')).json();
      assert.equal(diag.recentErrors[0].path, '/v1beta/models:generateContent');
    } finally {
      await f.close();
    }
  }

  // Mid-stream reset after >2048 bytes committed in both SSE and JSON array modes
  for (const isSse of [true, false]) {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false });
    try {
      const committedPrefix = 'G'.repeat(2400);
      f.app.provider.openTurn = () => ({
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'frame', bytes: frameWithThought(committedPrefix, { completed: false }) };
            throw Object.assign(new Error('mid-stream reset'), { code: 'NATIVE_STREAM_RESET', status: 502 });
          },
        },
        cancel() {},
      });
      const url = isSse
        ? '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse'
        : '/v1beta/models/gemini-2.5-pro:streamGenerateContent';
      const res = await f.api(url, {
        method: 'POST',
        body: { contents: [{ parts: [{ text: 'Long stream interrupted' }] }] },
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      const items = isSse ? parseGeminiSse(raw) : JSON.parse(raw);
      // Streaming splits the committed prefix: the tail holdback publishes it in more
      // than one chunk, so compare the reassembled text, not the first chunk alone.
      const deliveredPrefix = items
        .flatMap((item) => item.candidates?.[0]?.content?.parts ?? [])
        .map((part) => part.text ?? '')
        .join('');
      assert.equal(deliveredPrefix, committedPrefix);
      assert.equal(items.some((item) => item.candidates?.[0]?.finishReason === 'STOP'), false);
      assert.equal(items.at(-1).error.status, 'INTERNAL');
    } finally {
      await f.close();
    }
  }

  // Early keepalive headers (comments_only) followed by 503 UNAVAILABLE in both SSE and JSON array modes
  for (const isSse of [true, false]) {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false, keepaliveHeadersDelayMs: 15 });
    try {
      f.app.provider.openTurn = () => ({
        events: {
          async *[Symbol.asyncIterator]() {
            await new Promise((r) => setTimeout(r, 45));
            throw Object.assign(new Error('unavailable'), { code: 'NATIVE_UPSTREAM_UNAVAILABLE', status: 503 });
          },
        },
        cancel() {},
      });
      const url = isSse
        ? '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse'
        : '/v1beta/models/gemini-2.5-pro:streamGenerateContent';
      const res = await f.api(url, {
        method: 'POST',
        body: { contents: [{ parts: [{ text: 'Slow turn' }] }] },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-gemini-keepalive-headers'), '1');
      const raw = await res.text();
      if (!isSse) assert.equal(Array.isArray(JSON.parse(raw)), true);
      const errObj = isSse ? parseGeminiSse(raw).at(-1) : JSON.parse(raw).at(-1);
      assert.equal(errObj.error.code, 503);
      assert.equal(errObj.error.status, 'UNAVAILABLE');
    } finally {
      await f.close();
    }
  }

  // RequestResumption cross-alias isolation: identical X-Session-ID + body across distinct model aliases preserves exact modelVersion
  {
    const f = await fixture({ turns: ['Reply 2.5 Pro', 'Reply 3 Pro'], allowAutomaticRecovery: true });
    try {
      const sharedBody = { contents: [{ parts: [{ text: 'Same body across model aliases' }] }] };
      const sharedHeaders = { 'x-goog-api-key': f.key.key, 'X-Session-ID': 'resumption_alias_sess' };
      const r25 = await f.request('/v1beta/models/gemini-2.5-pro:generateContent', { method: 'POST', headers: sharedHeaders, body: sharedBody });
      const r30 = await f.request('/v1beta/models/gemini-3-pro-preview:generateContent', { method: 'POST', headers: sharedHeaders, body: sharedBody });
      assert.equal((await r25.json()).modelVersion, 'gemini-2.5-pro');
      assert.equal((await r30.json()).modelVersion, 'gemini-3-pro-preview');
      assert.equal(f.seen.length, 2);
    } finally {
      await f.close();
    }
  }
});
