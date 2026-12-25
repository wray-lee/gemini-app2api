// Synthetic offline contract unit tests for src/gemini-api-contract.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveGeminiApiModel,
  normalizeGeminiSchema,
  buildGeminiModelDescriptor,
  listGeminiModelDescriptors,
  normalizeGeminiGenerateContentRequest,
} from '../src/gemini-api-contract.mjs';
import {
  CANONICAL_PROMPT_CHARS,
  CANONICAL_IMAGE_COUNT,
  REASONING_EFFORT_LEVELS,
  buildCanonicalPrompt,
  normalizeChatRequest,
} from '../src/openai-contract.mjs';
import { compileToolPolicy, validateToolCall } from '../src/tool-protocol.mjs';
import { validateStructuredOutputText } from '../src/gateway/structured-output.mjs';
import { PNG } from './helpers/gateway-core-helpers.mjs';

const VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);
const VALID_WAV = (() => {
  const buf = Buffer.alloc(48);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(40, 4); buf.write('WAVEfmt ', 8, 'latin1');
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(16000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(4, 40);
  return buf;
})();
const VALID_MP4 = (() => {
  const buf = Buffer.alloc(20);
  buf.writeUInt32BE(20, 0); buf.write('ftypisom', 4, 'latin1'); buf.writeUInt32BE(0, 12); buf.write('isom', 16, 'latin1');
  return buf;
})();

test('resolveGeminiApiModel & model descriptors map canonical IDs, legacy aliases, and Gemini family patterns strictly', () => {
  for (const [raw, expectedCanonical, expectedResponse, isAlias] of [
    ['gemini-neon', 'gemini-neon', 'gemini-neon', false],
    ['  models/gemini-neon  ', 'gemini-neon', 'gemini-neon', false],
    ['gemini-carbon', 'gemini-carbon', 'gemini-carbon', false],
    ['gemini-helium', 'gemini-helium', 'gemini-helium', false],
    ['gemini-auto', 'gemini-auto', 'gemini-auto', false],
    ['gemini-argon', 'gemini-neon', 'gemini-argon', true],
    ['gemini-hydrogen', 'gemini-helium', 'gemini-hydrogen', true],
    ['gemini-helium-low', 'gemini-auto', 'gemini-helium-low', true],
    ['gemini-flash-lite', 'gemini-auto', 'gemini-flash-lite', true],
    ['gemini-2.5-flash-lite', 'gemini-auto', 'gemini-2.5-flash-lite', true],
    ['models/gemini-2.5-flash-lite-preview-06-17', 'gemini-auto', 'gemini-2.5-flash-lite-preview-06-17', true],
    ['gemini-2.5-flash', 'gemini-helium', 'gemini-2.5-flash', true],
    ['GEMINI-3-FLASH-PREVIEW', 'gemini-helium', 'GEMINI-3-FLASH-PREVIEW', true],
    ['gemini-2.5-pro', 'gemini-neon', 'gemini-2.5-pro', true],
    ['gemini-3-pro-preview', 'gemini-neon', 'gemini-3-pro-preview', true],
    ['models/gemini-pro-latest', 'gemini-neon', 'gemini-pro-latest', true],
  ]) {
    const res = resolveGeminiApiModel(raw);
    assert.equal(res.canonicalModel, expectedCanonical, raw);
    assert.equal(res.responseModel, expectedResponse, raw);
    assert.equal(res.isGeminiAlias, isAlias, raw);
  }

  for (const bad of ['', '   ', null, undefined, 42, 'gpt-4o', 'claude-sonnet-4-6', 'gemini-ultra', 'gemini-embedding-001', 'models/a/b']) {
    assert.throws(() => resolveGeminiApiModel(bad), { code: 'UNKNOWN_MODEL', status: 400 });
    assert.throws(() => resolveGeminiApiModel(bad, { notFoundStatus: 404 }), { code: 'UNKNOWN_MODEL', status: 404 });
  }

  const descriptors = listGeminiModelDescriptors();
  assert.deepEqual(descriptors.map((m) => m.name), [
    'models/gemini-neon', 'models/gemini-carbon', 'models/gemini-helium', 'models/gemini-auto',
  ]);
  for (const d of descriptors) {
    assert.equal(d.version, 'v1beta');
    assert.equal(d.outputTokenLimit, 65536);
    assert.equal(d.inputTokenLimit, d.baseModelId === 'gemini-auto' ? 128000 : 256000);
    assert.deepEqual(d.supportedGenerationMethods, ['generateContent', 'streamGenerateContent', 'countTokens']);
    assert.equal(d.thinking, true);
  }
  assert.deepEqual(buildGeminiModelDescriptor('gemini-neon'), descriptors[0]);
});

test('camelCase & snake_case fields, systemInstruction, generationConfig advisory controls, safetySettings, and countTokens wrapper', () => {
  const canonical = normalizeGeminiGenerateContentRequest(
    {
      system_instruction: { parts: [{ text: 'System rule 1' }, { text: 'System rule 2' }] },
      contents: [{ parts: [{ text: 'Default user role message' }] }],
      generation_config: {
        temperature: 0.4, top_p: 0.95, top_k: 32, max_output_tokens: 2048, candidate_count: 1,
        stop_sequences: ['END'], presence_penalty: 0.1, frequency_penalty: -0.1, seed: 7,
        response_modalities: ['TEXT'], response_logprobs: false,
      },
      safety_settings: [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' },
      ],
    },
    { pathModel: 'models/gemini-2.5-pro' },
  );

  assert.equal(canonical.model, 'gemini-neon');
  assert.equal(canonical.responseModel, 'gemini-2.5-pro');
  assert.equal(canonical.max_tokens, true);
  assert.equal(canonical.messages[0].role, 'system');
  assert.equal(canonical.messages[0].content, 'System rule 1\n\nSystem rule 2');
  assert.equal(canonical.messages[1].role, 'user');
  assert.equal(canonical.messages[1].content, 'Default user role message');
  assert.ok(canonical[CANONICAL_PROMPT_CHARS] > 0);
  assert.deepEqual(normalizeChatRequest(canonical), canonical);

  const wrappedCount = normalizeGeminiGenerateContentRequest(
    {
      generateContentRequest: {
        model: 'models/gemini-2.5-pro',
        systemInstruction: 'Count carefully',
        contents: [{ role: 'user', parts: [{ text: 'Hello countTokens' }] }],
      },
    },
    { pathModel: 'gemini-neon', countTokensOnly: true },
  );
  assert.equal(wrappedCount.model, 'gemini-neon');
  assert.equal(wrappedCount.messages.length, 2);

  assert.throws(
    () => normalizeGeminiGenerateContentRequest(
      { model: 'gemini-2.5-flash', contents: [{ parts: [{ text: 'hi' }] }] },
      { pathModel: 'gemini-2.5-pro' },
    ),
    { code: 'INVALID_REQUEST', status: 400 },
  );
  assert.throws(
    () => normalizeGeminiGenerateContentRequest(
      { systemInstruction: 'a', system_instruction: 'b', contents: [{ parts: [{ text: 'hi' }] }] },
      { pathModel: 'gemini-neon' },
    ),
    { status: 400 },
  );
  for (const badPayload of [
    { cachedContent: 'cachedContents/123', contents: [{ parts: [{ text: 'hi' }] }] },
    { cached_content: 'cachedContents/123', contents: [{ parts: [{ text: 'hi' }] }] },
    { generationConfig: { candidateCount: 2 }, contents: [{ parts: [{ text: 'hi' }] }] },
    { generationConfig: { responseModalities: ['IMAGE'] }, contents: [{ parts: [{ text: 'hi' }] }] },
    { generationConfig: { responseLogprobs: true }, contents: [{ parts: [{ text: 'hi' }] }] },
    { unknownTopField: true, contents: [{ parts: [{ text: 'hi' }] }] },
  ]) {
    assert.throws(() => normalizeGeminiGenerateContentRequest(badPayload, { pathModel: 'gemini-neon' }), (err) => err.status === 400);
  }
});

test('multimodal inlineData (image, PDF, audio, video, text/plain) normalizes cleanly while fileData/executableCode fail 400', () => {
  const plainTextB64 = Buffer.from('Plain text file via inlineData', 'utf8').toString('base64');
  const normalized = normalizeGeminiGenerateContentRequest(
    {
      contents: [{
        role: 'user',
        parts: [
          { text: 'Inspect all five attachments' },
          { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
          { inline_data: { mime_type: 'application/pdf', display_name: 'spec.pdf', data: VALID_PDF.toString('base64') } },
          { inlineData: { mimeType: 'audio/wav', data: VALID_WAV.toString('base64') } },
          { inline_data: { mime_type: 'video/mp4', data: VALID_MP4.toString('base64') } },
          { inlineData: { mimeType: 'text/plain; charset=utf-8', displayName: 'readme.txt', data: plainTextB64 } },
        ],
      }],
    },
    { pathModel: 'gemini-2.5-pro' },
  );

  assert.equal(normalized[CANONICAL_IMAGE_COUNT], 1, 'only vision image counts toward 258-token tile estimate');
  const built = buildCanonicalPrompt(normalized);
  assert.deepEqual(
    built.images.map((item) => [item.kind, item.mimeType]),
    [['image', 'image/png'], ['document', 'application/pdf'], ['audio', 'audio/wav'], ['video', 'video/mp4']],
  );
  assert.match(built.messages[0].content, /\[Document: readme\.txt\]\nPlain text file via inlineData/);

  for (const badPart of [
    { fileData: { mimeType: 'application/pdf', fileUri: 'https://example.com/a.pdf' } },
    { file_data: { mime_type: 'image/png', file_uri: 'gs://bucket/a.png' } },
    { executableCode: { language: 'PYTHON', code: 'print(1)' } },
    { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } },
    { inlineData: { mimeType: 'application/zip', data: plainTextB64 } },
  ]) {
    assert.throws(
      () => normalizeGeminiGenerateContentRequest({ contents: [{ role: 'user', parts: [badPart] }] }, { pathModel: 'gemini-neon' }),
      (err) => err.status === 400,
    );
  }
});

test('normalizeGeminiSchema converts uppercase Google Schema, nullable, protobuf int64 bounds, propertyOrdering, and example', () => {
  const rawGoogleSchema = {
    type: 'OBJECT',
    description: 'Search workspace files',
    propertyOrdering: ['query', 'tags', 'limit', 'example', 'propertyOrdering'],
    example: { query: 'auth', limit: 5 },
    properties: {
      query: { type: 'STRING', minLength: '1', maxLength: '256', example: 'router' },
      tags: {
        type: 'ARRAY', min_items: '1', maxItems: '8', nullable: true,
        items: { type: 'STRING', enum: ['src', 'test'], nullable: true },
      },
      limit: { type: 'INTEGER', minimum: 1, maximum: 100, nullable: false },
      filter: { type: 'TYPE_UNSPECIFIED', any_of: [{ type: 'STRING' }, { type: 'NUMBER' }], nullable: true },
      example: { type: 'BOOLEAN' },
      propertyOrdering: { type: 'NULL' },
    },
    min_properties: '1',
    maxProperties: '10',
    required: ['query'],
  };

  const normalized = normalizeGeminiSchema(rawGoogleSchema);
  assert.equal(normalized.type, 'object');
  assert.equal(Object.hasOwn(normalized, 'propertyOrdering'), false);
  assert.equal(Object.hasOwn(normalized, 'example'), false);
  assert.deepEqual(normalized.properties.query, { type: 'string', minLength: 1, maxLength: 256 });
  assert.deepEqual(normalized.properties.tags, {
    type: ['array', 'null'], minItems: 1, maxItems: 8, nullable: true,
    items: { type: ['string', 'null'], enum: ['src', 'test', null], nullable: true },
  });
  assert.deepEqual(normalized.properties.limit, { type: 'integer', minimum: 1, maximum: 100 });
  assert.deepEqual(normalized.properties.filter, { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }], nullable: true });
  assert.deepEqual(normalized.properties.example, { type: 'boolean' });
  assert.deepEqual(normalized.properties.propertyOrdering, { type: 'null' });
  assert.equal(normalized.minProperties, 1);
  assert.equal(normalized.maxProperties, 10);

  const compositeNullable = normalizeGeminiSchema({
    type: 'OBJECT',
    properties: {
      code: { type: 'STRING', oneOf: [{ minLength: '2' }, { maxLength: '0' }], nullable: true },
    },
  });
  const compositePolicy = compileToolPolicy([{ type: 'function', function: { name: 'check_code', parameters: compositeNullable } }], 'auto');
  validateToolCall('check_code', { code: null }, compositePolicy);
  validateToolCall('check_code', { code: 'ab' }, compositePolicy);
  assert.throws(() => validateToolCall('check_code', { code: 'a' }, compositePolicy), { code: 'TOOL_ARGUMENT_SCHEMA_MISMATCH' });

  // Empty enum with nullable: true must still fail checkSchema rather than mutating into [null].
  assert.throws(
    () => compileToolPolicy([{ type: 'function', function: { name: 'bad_enum', parameters: normalizeGeminiSchema({ type: 'STRING', enum: [], nullable: true }) } }], 'auto'),
    { code: 'UNSUPPORTED_TOOL_SCHEMA' },
  );

  const policy = compileToolPolicy([{ type: 'function', function: { name: 'search_files', parameters: normalized } }], 'auto');
  validateToolCall('search_files', { query: 'hello', tags: ['src', null], filter: null, example: true, propertyOrdering: null }, policy);
  validateToolCall('search_files', { query: 'hello', tags: null }, policy);
  assert.throws(() => validateToolCall('search_files', { query: '' }, policy), { code: 'TOOL_ARGUMENT_SCHEMA_MISMATCH' });
  assert.throws(() => validateToolCall('search_files', { query: 'ok', tags: [] }, policy), { code: 'TOOL_ARGUMENT_SCHEMA_MISMATCH' });

  assert.throws(() => normalizeGeminiSchema({ type: 'ARRAY', minItems: '-1', items: { type: 'STRING' } }), { status: 400 });
  assert.throws(() => normalizeGeminiSchema({ type: 'STRING', maxLength: 'abc' }), { status: 400 });
  const cyclic = { type: 'OBJECT', properties: {} };
  cyclic.properties.self = cyclic;
  assert.throws(() => normalizeGeminiSchema(cyclic), { code: 'UNSUPPORTED_TOOL_SCHEMA', status: 400 });
});

test('tools, googleSearch -> native_search, parametersJsonSchema, and toolConfig.functionCallingConfig modes', () => {
  const searchReq = normalizeGeminiGenerateContentRequest(
    { tools: [{ googleSearch: {} }], contents: [{ parts: [{ text: 'Latest Node.js LTS release?' }] }] },
    { pathModel: 'gemini-2.5-pro' },
  );
  assert.equal(searchReq.native_search, true);
  assert.equal(searchReq.model, 'gemini-auto');

  const toolDecls = [{
    functionDeclarations: [
      { name: 'read_file', description: 'Read file', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] } },
      { name: 'list_dir', parameters_json_schema: { type: 'object', properties: { dir: { type: 'string' } } } },
      { name: 'get_time' },
    ],
  }];

  for (const badReq of [
    { tools: [{ googleSearch: {}, functionDeclarations: toolDecls[0].functionDeclarations }], contents: [{ parts: [{ text: 'hi' }] }] },
    { tools: [{ googleSearch: {} }, ...toolDecls], contents: [{ parts: [{ text: 'hi' }] }] },
    { tools: [{ google_search: {} }], generationConfig: { responseMimeType: 'application/json' }, contents: [{ parts: [{ text: 'hi' }] }] },
    { tools: [{ codeExecution: {} }], contents: [{ parts: [{ text: 'hi' }] }] },
    { tools: [{ urlContext: {} }], contents: [{ parts: [{ text: 'hi' }] }] },
    { tools: [{ googleSearchRetrieval: {} }], contents: [{ parts: [{ text: 'hi' }] }] },
    { tools: [{ functionDeclarations: [{ name: 'bad_resp', response: { type: 'OBJECT', required: 'not_an_array' } }] }], contents: [{ parts: [{ text: 'hi' }] }] },
  ]) {
    assert.throws(() => normalizeGeminiGenerateContentRequest(badReq, { pathModel: 'gemini-2.5-pro' }), (e) => e.status === 400);
  }

  for (const mode of ['AUTO', 'VALIDATED', 'MODE_UNSPECIFIED']) {
    const req = normalizeGeminiGenerateContentRequest(
      { tools: toolDecls, toolConfig: { functionCallingConfig: { mode } }, contents: [{ parts: [{ text: 'hi' }] }] },
      { pathModel: 'gemini-neon' },
    );
    assert.equal(req.tool_choice, 'auto');
    assert.equal(req.tools.length, 3);
  }

  const noneReq = normalizeGeminiGenerateContentRequest(
    { tools: toolDecls, tool_config: { function_calling_config: { mode: 'NONE' } }, contents: [{ parts: [{ text: 'hi' }] }] },
    { pathModel: 'gemini-neon' },
  );
  assert.equal(noneReq.tool_choice, 'none');

  const singleAny = normalizeGeminiGenerateContentRequest(
    { tools: toolDecls, toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['list_dir'] } }, contents: [{ parts: [{ text: 'list root' }] }] },
    { pathModel: 'gemini-neon' },
  );
  assert.deepEqual(singleAny.tool_choice, { type: 'function', function: { name: 'list_dir' } });

  const subsetAny = normalizeGeminiGenerateContentRequest(
    { tools: toolDecls, tool_config: { function_calling_config: { mode: 'ANY', allowed_function_names: ['read_file', 'get_time'] } }, contents: [{ parts: [{ text: 'use subset' }] }] },
    { pathModel: 'gemini-neon' },
  );
  assert.equal(subsetAny.tool_choice, 'required');
  assert.deepEqual(subsetAny.tools.map((t) => t.function.name), ['read_file', 'get_time']);

  assert.throws(
    () => normalizeGeminiGenerateContentRequest(
      { tools: toolDecls, toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['undeclared_fn'] } }, contents: [{ parts: [{ text: 'hi' }] }] },
      { pathModel: 'gemini-neon' },
    ),
    { code: 'UNDECLARED_TOOL', status: 400 },
  );
});

test('multi-turn & parallel functionCall/functionResponse (with & without id), thought: true, and thoughtSignature replay', () => {
  const tools = [{
    functionDeclarations: [
      { name: 'read_file', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] } },
      { name: 'stat_file', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] } },
    ],
  }];

  const canonical = normalizeGeminiGenerateContentRequest(
    {
      tools,
      contents: [
        { role: 'user', parts: [{ text: 'Inspect a.txt and b.txt' }] },
        {
          role: 'model',
          parts: [
            { text: 'Internal model thought...', thought: true, thoughtSignature: 'sig_thought_1' },
            { text: 'Reading files now.', thoughtSignature: 'sig_text_1' },
            { functionCall: { name: 'read_file', args: { path: 'a.txt' } }, thoughtSignature: 'sig_fc_1' },
            { function_call: { name: 'read_file', args: { path: 'b.txt' } }, thought_signature: 'sig_fc_2' },
            { functionCall: { name: 'stat_file', args: { path: 'a.txt' } }, thoughtSignature: 'sig_fc_3' },
          ],
        },
        {
          role: 'function',
          parts: [
            { functionResponse: { name: 'stat_file', response: { size: 120 } } },
            { function_response: { name: 'read_file', response: { content: 'AAA' } } },
            { functionResponse: { name: 'read_file', response: { content: 'BBB' } } },
          ],
        },
        {
          role: 'model',
          parts: [
            { thoughtSignature: 'sig_standalone_only' },
            { functionCall: { id: 'call_gem_1', name: 'stat_file', args: { path: 'b.txt' } }, thoughtSignature: 'sig_fc_4' },
            { functionCall: { id: 'explicit_2', name: 'read_file', args: { path: 'c.txt' } } },
          ],
        },
        {
          parts: [
            { functionResponse: { id: 'explicit_2', name: 'read_file', response: { content: 'CCC' } } },
            { functionResponse: { id: 'call_gem_1', name: 'stat_file', response: { size: 99 } } },
            { text: 'Summarize everything with this diagram.' },
            { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
          ],
        },
      ],
    },
    { pathModel: 'gemini-3-pro-preview' },
  );

  assert.deepEqual(
    canonical.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'tool', 'assistant', 'tool', 'tool', 'user'],
  );
  assert.deepEqual(canonical.messages[1].tool_calls.map((c) => c.id), ['call_gem_2', 'call_gem_3', 'call_gem_4']);
  assert.equal(canonical.messages[2].tool_call_id, 'call_gem_4');
  assert.equal(canonical.messages[2].content, '{"size":120}');
  assert.equal(canonical.messages[3].tool_call_id, 'call_gem_2');
  assert.equal(canonical.messages[3].content, '{"content":"AAA"}');
  assert.equal(canonical.messages[4].tool_call_id, 'call_gem_3');
  assert.equal(canonical.messages[4].content, '{"content":"BBB"}');
  assert.equal(canonical.messages[6].tool_call_id, 'explicit_2');
  assert.equal(canonical.messages[7].tool_call_id, 'call_gem_1');
  assert.equal(Array.isArray(canonical.messages[8].content), true);

  const builtPrompt = buildCanonicalPrompt(canonical).messages[0].content;
  assert.doesNotMatch(builtPrompt, /Internal model thought|sig_thought_1|sig_fc_1|sig_text_1|sig_standalone_only/);
  assert.match(builtPrompt, /Summarize everything with this diagram\./);

  // Mixed ID-less + explicit-ID same-name parallel functionResponse must not greedily steal explicit IDs,
  // and standalone thought/thoughtSignature-only model Content turns must not inject phantom empty assistant messages.
  const mixedAndThoughtOnly = normalizeGeminiGenerateContentRequest({
    tools,
    contents: [
      { role: 'user', parts: [{ text: 'start' }] },
      { role: 'model', parts: [{ text: 'Pure scratchpad', thought: true }, { thoughtSignature: 'sig_only' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'c1', name: 'read_file', args: { path: 'a.txt' } } },
          { functionCall: { id: 'c2', name: 'read_file', args: { path: 'b.txt' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'read_file', response: { content: 'from_c2' } } },
          { functionResponse: { id: 'c1', name: 'read_file', response: { content: 'from_c1' } } },
        ],
      },
    ],
  }, { pathModel: 'gemini-neon' });
  assert.deepEqual(mixedAndThoughtOnly.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool']);
  assert.equal(mixedAndThoughtOnly.messages[2].tool_call_id, 'c2');
  assert.equal(mixedAndThoughtOnly.messages[3].tool_call_id, 'c1');

  assert.throws(
    () => normalizeGeminiGenerateContentRequest({
      tools,
      contents: [
        { role: 'user', parts: [{ text: 'go' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] },
        { role: 'user', parts: [{ text: 'User text first' }, { functionResponse: { name: 'read_file', response: { content: 'A' } } }] },
      ],
    }, { pathModel: 'gemini-neon' }),
    { code: 'INVALID_TOOL_RESULT', status: 400 },
  );
  assert.throws(
    () => normalizeGeminiGenerateContentRequest(
      { contents: [{ role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] }] },
      { pathModel: 'gemini-neon' },
    ),
    { code: 'INVALID_TOOL_RESULT', status: 400 },
  );
  assert.throws(
    () => normalizeGeminiGenerateContentRequest(
      { contents: [{ role: 'user', parts: [{ text: 'hi', thoughtSignature: 'forbidden_on_user' }] }] },
      { pathModel: 'gemini-neon' },
    ),
    { status: 400 },
  );
});

test('thinkingConfig (levels, 422 on 3, budgets, gemini-auto stripping), responseSchema JSON outputs, and depth <= 32 budget guard', () => {
  for (const [levelInput, expectedWireLevel] of [['MINIMAL', 0], ['LOW', 1], ['MEDIUM', 4], ['HIGH', 2], [0, 0], [1, 1], [4, 4], [2, 2]]) {
    const c = normalizeGeminiGenerateContentRequest(
      { generationConfig: { thinkingConfig: { thinkingLevel: levelInput, includeThoughts: true } }, contents: [{ parts: [{ text: 'think' }] }] },
      { pathModel: 'gemini-2.5-pro' },
    );
    assert.equal(c.thinking_level, expectedWireLevel);
    assert.equal(c.includeGeminiThoughts, expectedWireLevel !== 0);
  }

  assert.throws(
    () => normalizeGeminiGenerateContentRequest(
      { generationConfig: { thinkingConfig: { thinkingLevel: 3 } }, contents: [{ parts: [{ text: 'deep' }] }] },
      { pathModel: 'gemini-2.5-pro' },
    ),
    { code: 'NATIVE_DEEP_THINK_UNSUPPORTED', status: 422 },
  );

  for (const [budget, expectedWireLevel] of [
    [0, 0], [-1, 2], [512, REASONING_EFFORT_LEVELS.low], [2048, REASONING_EFFORT_LEVELS.low],
    [4096, REASONING_EFFORT_LEVELS.medium], [8192, REASONING_EFFORT_LEVELS.medium], [16384, REASONING_EFFORT_LEVELS.high],
  ]) {
    const c = normalizeGeminiGenerateContentRequest(
      { generationConfig: { thinkingConfig: { thinkingBudget: budget } }, contents: [{ parts: [{ text: 'budget test' }] }] },
      { pathModel: 'gemini-2.5-pro' },
    );
    assert.equal(c.thinking_level, expectedWireLevel, `budget=${budget}`);
    assert.equal(c.includeGeminiThoughts, false);
  }

  const autoReq = normalizeGeminiGenerateContentRequest(
    { generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } }, contents: [{ parts: [{ text: 'auto turn' }] }] },
    { pathModel: 'gemini-2.5-flash-lite' },
  );
  assert.equal(autoReq.model, 'gemini-auto');
  assert.equal(autoReq.thinking_level, null);
  assert.equal(autoReq.includeGeminiThoughts, false);

  const jsonSchemaReq = normalizeGeminiGenerateContentRequest(
    {
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          propertyOrdering: ['answer', 'items'],
          properties: {
            answer: { type: 'STRING', nullable: true },
            items: { type: 'ARRAY', minItems: '1', items: { type: 'INTEGER' } },
          },
          required: ['answer', 'items'],
        },
      },
      contents: [{ parts: [{ text: 'Return structured JSON' }] }],
    },
    { pathModel: 'gemini-2.5-pro' },
  );
  assert.equal(jsonSchemaReq.response_format.type, 'json_schema');
  assert.equal(validateStructuredOutputText('{"answer":null,"items":[7]}', jsonSchemaReq.response_format), '{"answer":null,"items":[7]}');

  let deepObj = { leaf: 'ok' };
  for (let i = 0; i < 40; i++) deepObj = { nested: deepObj };
  assert.throws(
    () => normalizeGeminiGenerateContentRequest({
      contents: [
        { role: 'model', parts: [{ functionCall: { name: 'fn', args: {} } }] },
        { role: 'function', parts: [{ functionResponse: { name: 'fn', response: deepObj } }] },
      ],
    }, { pathModel: 'gemini-neon' }),
    { code: 'REQUEST_TOO_LARGE', status: 413 },
  );

  let deepSchema = { type: 'STRING' };
  for (let i = 0; i < 40; i++) deepSchema = { type: 'OBJECT', properties: { child: deepSchema } };
  assert.throws(
    () => normalizeGeminiGenerateContentRequest({
      tools: [{ functionDeclarations: [{ name: 'deep_fn', parameters: deepSchema }] }],
      contents: [{ parts: [{ text: 'hi' }] }],
    }, { pathModel: 'gemini-neon' }),
    { code: 'REQUEST_TOO_LARGE', status: 413 },
  );
});
