// Synthetic offline contract unit tests for src/anthropic-contract.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveAnthropicModel,
  normalizeAnthropicMessagesRequest,
} from '../src/anthropic-contract.mjs';
import {
  CANONICAL_PROMPT_CHARS,
  CANONICAL_IMAGE_COUNT,
  REASONING_EFFORT_LEVELS,
  buildCanonicalPrompt,
  normalizeChatRequest,
} from '../src/openai-contract.mjs';
import { resolveSessionIdentity } from '../src/gateway/request-identity.mjs';
import { PNG } from './helpers/gateway-core-helpers.mjs';

const VALID_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);

const customTool = {
  name: 'read_file',
  description: 'Read a workspace file',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  cache_control: { type: 'ephemeral', ttl: '5m' },
};

test('resolveAnthropicModel maps canonical Gemini IDs, legacy aliases, and route-scoped Claude models while rejecting unknown models', () => {
  for (const [raw, expectedCanonical, expectedDisplay, isClaude] of [
    ['gemini-neon', 'gemini-neon', 'gemini-neon', false],
    ['  gemini-carbon  ', 'gemini-carbon', 'gemini-carbon', false],
    ['gemini-helium', 'gemini-helium', 'gemini-helium', false],
    ['gemini-auto', 'gemini-auto', 'gemini-auto', false],
    ['gemini-argon', 'gemini-neon', 'gemini-argon', false],
    ['gemini-hydrogen', 'gemini-helium', 'gemini-hydrogen', false],
    ['gemini-helium-low', 'gemini-auto', 'gemini-helium-low', false],
    ['gemini-flash-lite', 'gemini-auto', 'gemini-flash-lite', false],
    ['models/gemini-neon', 'gemini-neon', 'models/gemini-neon', false],
    ['claude-3-5-haiku-20241022', 'gemini-helium', 'claude-3-5-haiku-20241022', true],
    ['claude-haiku-4-5-20251001', 'gemini-helium', 'claude-haiku-4-5-20251001', true],
    ['CLAUDE-HAIKU-4-5', 'gemini-helium', 'CLAUDE-HAIKU-4-5', true],
    ['claude-sonnet-4-5-20250929', 'gemini-neon', 'claude-sonnet-4-5-20250929', true],
    ['claude-opus-4-6', 'gemini-neon', 'claude-opus-4-6', true],
    ['claude-3-7-sonnet-latest', 'gemini-neon', 'claude-3-7-sonnet-latest', true],
    ['claude-4', 'gemini-neon', 'claude-4', true],
    ['claude-3.5', 'gemini-neon', 'claude-3.5', true],
  ]) {
    const res = resolveAnthropicModel(raw);
    assert.equal(res.canonicalModel, expectedCanonical, raw);
    assert.equal(res.responseModel, expectedDisplay, raw);
    assert.equal(res.isClaudeAlias, isClaude, raw);
  }

  for (const bad of [
    '',
    '   ',
    null,
    undefined,
    42,
    'gpt-4o',
    'o3-mini',
    'claude-2.1',
    'claude-instant-1.2',
    'claude-unknown-model',
    'gemini-pro-1.5',
  ]) {
    assert.throws(() => resolveAnthropicModel(bad), { code: 'UNKNOWN_MODEL', status: 400 });
  }
});

test('max_tokens, system blocks, advisory sampling fields, and unsupported top-level fields enforce strict contract rules', () => {
  assert.throws(
    () =>
      normalizeAnthropicMessagesRequest({
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    { code: 'MAX_TOKENS_REQUIRED', status: 400 },
  );

  for (const badMax of [0, -5, 1.5, '100', null]) {
    assert.throws(
      () =>
        normalizeAnthropicMessagesRequest({
          model: 'claude-sonnet-4-6',
          max_tokens: badMax,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      { code: 'INVALID_MAX_TOKENS', status: 400 },
    );
  }

  // countTokensOnly allows omitting max_tokens while keeping full canonical prompt accounting.
  const countBody = normalizeAnthropicMessagesRequest(
    {
      model: '  claude-opus-4-6  ',
      system: [
        { type: 'text', text: 'Rule 1', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'Rule 2', cache_control: { type: 'ephemeral', ttl: '1h' } },
      ],
      messages: [{ role: 'user', content: 'Count these tokens' }],
      temperature: 0.3,
      top_p: 0.9,
      top_k: 40,
      stop_sequences: ['STOP'],
      service_tier: 'auto',
      cache_control: { type: 'ephemeral' },
    },
    { countTokensOnly: true },
  );
  assert.equal(countBody.model, 'gemini-neon');
  assert.equal(countBody.responseModel, 'claude-opus-4-6');
  assert.equal(countBody.messages[0].role, 'system');
  assert.equal(countBody.messages[0].content, 'Rule 1\n\nRule 2');
  assert.ok(countBody[CANONICAL_PROMPT_CHARS] > 0);
  // Non-enumerable Anthropic properties must never pollute canonical OpenAI chat keys.
  assert.deepEqual(normalizeChatRequest(countBody), countBody);

  // Reject non-text system blocks and unsupported top-level fields (mcp_servers, container).
  assert.throws(
    () =>
      normalizeAnthropicMessagesRequest({
        model: 'gemini-neon',
        max_tokens: 1024,
        system: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    { code: 'UNSUPPORTED_CONTENT_TYPE', status: 400 },
  );

  for (const [field, val] of [
    ['mcp_servers', [{ name: 'srv', url: 'https://example.com/mcp' }]],
    ['container', 'cntr_123'],
    ['unknown_beta_field', true],
  ]) {
    assert.throws(
      () =>
        normalizeAnthropicMessagesRequest({
          model: 'gemini-neon',
          max_tokens: 1024,
          [field]: val,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      { code: 'UNSUPPORTED_PARAMETER', status: 400, param: field },
    );
  }
});

test('multimodal base64 image, remote URL image gate, and PDF/plain-text document blocks normalize cleanly', () => {
  const b64Png = PNG.toString('base64');
  const b64Pdf = VALID_PDF.toString('base64');

  const normalized = normalizeAnthropicMessagesRequest({
    model: 'claude-sonnet-4-6',
    max_tokens: 2048,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect both attachments', cache_control: { type: 'ephemeral' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64Png } },
          {
            type: 'document',
            title: 'architecture.pdf',
            source: { type: 'base64', media_type: 'application/pdf', data: b64Pdf },
          },
          {
            type: 'document',
            title: 'notes.txt',
            source: { type: 'text', media_type: 'text/plain', data: 'Plain text attachment body' },
          },
        ],
      },
    ],
  });

  assert.equal(normalized[CANONICAL_IMAGE_COUNT], 1, 'only image counts toward 258-token vision estimate');
  const built = buildCanonicalPrompt(normalized);
  assert.equal(built.images.length, 2);
  assert.equal(built.images[0].kind, 'image');
  assert.equal(built.images[0].mimeType, 'image/png');
  assert.equal(built.images[1].kind, 'document');
  assert.equal(built.images[1].mimeType, 'application/pdf');
  assert.match(built.messages[0].content, /\[Document: notes\.txt\]\nPlain text attachment body/);

  // Remote URL images fail closed with 403 REMOTE_IMAGES_DISABLED unless allowRemoteImages: true.
  const remotePayload = {
    model: 'gemini-neon',
    max_tokens: 512,
    messages: [
      {
        role: 'user',
        content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/diagram.png' } }],
      },
    ],
  };
  assert.throws(
    () => normalizeAnthropicMessagesRequest(remotePayload, { allowRemoteImages: false }),
    { code: 'REMOTE_IMAGES_DISABLED', status: 403 },
  );
  const remoteAllowed = normalizeAnthropicMessagesRequest(remotePayload, { allowRemoteImages: true });
  assert.equal(remoteAllowed.messages[0].content[0].image_url.url, 'https://example.com/diagram.png');

  // Fail closed on file_id or unsupported document sources.
  for (const badSource of [
    { type: 'file', file_id: 'file_01ABC' },
    { type: 'url', url: 'https://example.com/doc.pdf' },
    { type: 'base64', media_type: 'application/msword', data: b64Pdf },
  ]) {
    assert.throws(
      () =>
        normalizeAnthropicMessagesRequest({
          model: 'gemini-neon',
          max_tokens: 512,
          messages: [{ role: 'user', content: [{ type: 'document', source: badSource }] }],
        }),
      (err) => err.status === 400,
    );
  }
});

test('historical thinking/redacted_thinking replay, multi-tool_result + trailing user text/image turns, and unsupported blocks', () => {
  const b64Png = PNG.toString('base64');
  const canonical = normalizeAnthropicMessagesRequest({
    model: 'claude-opus-4-6',
    max_tokens: 4096,
    tools: [customTool],
    messages: [
      { role: 'user', content: 'Read two files and inspect screenshot' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I should read a.txt and b.txt first.', signature: 'sig_opaque_abc123' },
          { type: 'redacted_thinking', data: 'encrypted_blob_xyz' },
          { type: 'text', text: 'Reading both files now.' },
          { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: { path: 'a.txt' } },
          { type: 'tool_use', id: 'toolu_02', name: 'read_file', input: { path: 'b.txt' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_01',
            content: [
              { type: 'text', text: 'File A contents' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64Png } },
            ],
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_02',
            content: 'ENOENT: b.txt not found',
            is_error: true,
          },
          { type: 'text', text: 'Now summarize what happened.' },
        ],
      },
    ],
  });

  // Expected canonical expansion: user -> assistant(2 tool_calls) -> tool(1) -> tool(2) -> user(deferred image + trailing text)
  assert.deepEqual(
    canonical.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'user'],
  );
  assert.equal(canonical.messages[1].content, 'Reading both files now.');
  assert.equal(canonical.messages[1].tool_calls.length, 2);
  assert.equal(canonical.messages[2].tool_call_id, 'toolu_01');
  assert.match(canonical.messages[2].content, /File A contents/);
  assert.match(canonical.messages[2].content, /\[Tool image 1 for toolu_01\]/);
  assert.equal(canonical.messages[3].tool_call_id, 'toolu_02');
  assert.equal(canonical.messages[3].content, '[Tool error]\nENOENT: b.txt not found');
  assert.equal(Array.isArray(canonical.messages[4].content), true);
  assert.equal(canonical[CANONICAL_IMAGE_COUNT], 1);

  const prompt = buildCanonicalPrompt(canonical).messages[0].content;
  assert.doesNotMatch(prompt, /sig_opaque_abc123|encrypted_blob_xyz|I should read a\.txt/);
  assert.match(prompt, /Now summarize what happened\./);

  // Out-of-order tool_result blocks appearing after user text/media blocks must fail closed with 400 INVALID_TOOL_RESULT.
  for (const outOfOrder of [
    [{ type: 'text', text: 'Preface' }, { type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok' }],
    [
      { type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok' },
      { type: 'text', text: 'Middle' },
      { type: 'tool_result', tool_use_id: 'toolu_02', content: 'ok' },
    ],
  ]) {
    assert.throws(
      () =>
        normalizeAnthropicMessagesRequest({
          model: 'claude-opus-4-6',
          max_tokens: 1024,
          tools: [customTool],
          messages: [
            { role: 'user', content: 'start' },
            {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: { path: 'a.txt' } },
                ...(outOfOrder.length === 3 ? [{ type: 'tool_use', id: 'toolu_02', name: 'read_file', input: { path: 'b.txt' } }] : []),
              ],
            },
            { role: 'user', content: outOfOrder },
          ],
        }),
      { code: 'INVALID_TOOL_RESULT', status: 400 },
    );
  }

  // Deeply nested tool_result arrays must hit bounded REQUEST_TOO_LARGE (413), never RangeError stack overflow.
  let nestedToolResult = { type: 'text', text: 'leaf' };
  for (let i = 0; i < 64; i++) {
    nestedToolResult = { type: 'tool_result', tool_use_id: 'toolu_nested', content: [nestedToolResult] };
  }
  assert.throws(
    () =>
      normalizeAnthropicMessagesRequest({
        model: 'gemini-neon',
        max_tokens: 1024,
        messages: [{ role: 'user', content: [nestedToolResult] }],
      }),
    { code: 'REQUEST_TOO_LARGE', status: 413 },
  );

  // Fail closed on unsupported server/MCP content blocks.
  for (const badBlock of [
    { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'news' } },
    { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'query', server_name: 'db', input: {} },
    { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
    { type: 'code_execution_tool_result', tool_use_id: 'srvtoolu_2', content: {} },
  ]) {
    for (const role of ['user', 'assistant']) {
      assert.throws(
        () =>
          normalizeAnthropicMessagesRequest({
            model: 'gemini-neon',
            max_tokens: 1024,
            messages: [{ role, content: [badBlock] }],
          }),
        { code: 'UNSUPPORTED_CONTENT_TYPE', status: 400 },
      );
    }
  }
});

test('tools, tool_choice, and fail-closed Anthropic server tool rejection', () => {
  for (const serverTool of [
    { type: 'web_search_20250305', name: 'web_search' },
    { type: 'bash_20250124', name: 'bash' },
    { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' },
    { type: 'computer_20250124', name: 'computer', display_width_px: 1024, display_height_px: 768 },
    { name: 'missing_schema_tool' },
  ]) {
    assert.throws(
      () =>
        normalizeAnthropicMessagesRequest({
          model: 'claude-sonnet-4-6',
          max_tokens: 1024,
          tools: [serverTool],
          messages: [{ role: 'user', content: 'hi' }],
        }),
      { code: 'UNSUPPORTED_TOOL_TYPE', status: 400 },
    );
  }

  const anyChoice = normalizeAnthropicMessagesRequest({
    model: 'claude-sonnet-4-6',
    max_tokens: 1024,
    tools: [{ ...customTool, type: 'custom' }],
    tool_choice: { type: 'any', disable_parallel_tool_use: true },
    messages: [{ role: 'user', content: 'use a tool' }],
  });
  assert.equal(anyChoice.tool_choice, 'required');
  assert.equal(anyChoice.parallel_tool_calls, false);

  const namedChoice = normalizeAnthropicMessagesRequest({
    model: 'claude-sonnet-4-6',
    max_tokens: 1024,
    tools: [customTool],
    tool_choice: { type: 'tool', name: 'read_file' },
    messages: [{ role: 'user', content: 'read a.txt' }],
  });
  assert.deepEqual(namedChoice.tool_choice, { type: 'function', function: { name: 'read_file' } });

  const noneChoice = normalizeAnthropicMessagesRequest({
    model: 'claude-sonnet-4-6',
    max_tokens: 1024,
    tools: [customTool],
    tool_choice: { type: 'none' },
    messages: [{ role: 'user', content: 'just answer' }],
  });
  assert.equal(noneChoice.tool_choice, 'none');
});

test('thinking (disabled/enabled/adaptive), output_config.effort, gemini-auto stripping, and hashed metadata.user_id identity', () => {
  const disabled = normalizeAnthropicMessagesRequest({
    model: 'claude-sonnet-4-6',
    max_tokens: 2048,
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: 'quick answer' }],
  });
  assert.equal(disabled.thinking_level, REASONING_EFFORT_LEVELS.none);
  assert.equal(disabled.includeAnthropicThinking, false);

  for (const [budget, expectedEffort] of [
    [1024, 'low'],
    [2048, 'low'],
    [4096, 'medium'],
    [8192, 'medium'],
    [16000, 'high'],
  ]) {
    const enabled = normalizeAnthropicMessagesRequest({
      model: 'claude-opus-4-6',
      max_tokens: 16384,
      thinking: { type: 'enabled', budget_tokens: budget },
      messages: [{ role: 'user', content: 'think carefully' }],
    });
    assert.equal(enabled.reasoning_effort, expectedEffort);
    assert.equal(enabled.thinking_level, REASONING_EFFORT_LEVELS[expectedEffort]);
    assert.equal(enabled.includeAnthropicThinking, true);
  }

  assert.throws(
    () =>
      normalizeAnthropicMessagesRequest({
        model: 'claude-opus-4-6',
        max_tokens: 4096,
        thinking: { type: 'enabled', budget_tokens: 512 },
        messages: [{ role: 'user', content: 'too small budget' }],
      }),
    { code: 'INVALID_THINKING_BUDGET', status: 400 },
  );

  for (const [effort, expectedEffort] of [
    [undefined, 'medium'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['max', 'high'],
  ]) {
    const adaptive = normalizeAnthropicMessagesRequest({
      model: 'claude-opus-4-6',
      max_tokens: 8192,
      thinking: { type: 'adaptive' },
      ...(effort ? { output_config: { effort } } : {}),
      messages: [{ role: 'user', content: 'adaptive' }],
    });
    assert.equal(adaptive.reasoning_effort, expectedEffort);
    assert.equal(adaptive.includeAnthropicThinking, true);
  }

  // gemini-auto strips thinking hints cleanly without failing normalizeChatRequest.
  const autoWithThinking = normalizeAnthropicMessagesRequest({
    model: 'gemini-auto',
    max_tokens: 4096,
    thinking: { type: 'enabled', budget_tokens: 4096 },
    metadata: { user_id: 'user_9f8e7d_account_1111_session_2222' },
    messages: [{ role: 'user', content: 'auto turn' }],
  });
  assert.equal(autoWithThinking.model, 'gemini-auto');
  assert.equal(autoWithThinking.thinking_level, null);
  assert.equal(autoWithThinking.includeAnthropicThinking, false);

  const resolvedId = resolveSessionIdentity({}, autoWithThinking);
  assert.equal(resolvedId.source, 'anthropic_metadata_user_id');
  assert.match(resolvedId.sessionId, /^anth_user_[0-9a-f]{64}$/);
  assert.doesNotMatch(resolvedId.sessionId, /2222|9f8e7d/);

  // Explicit X-Session-ID header still takes precedence over metadata.user_id.
  const explicit = resolveSessionIdentity({ 'x-session-id': 'explicit_sess_1' }, autoWithThinking);
  assert.equal(explicit.sessionId, 'explicit_sess_1');
  assert.equal(explicit.source, 'x-session-id');
});
