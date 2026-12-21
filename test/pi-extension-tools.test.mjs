import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeChatRequest } from '../src/openai-contract.mjs';
import { buildChatPayload, resolveThinkingLevel } from '../extensions/pi/transcript.js';
import {
  VALID_PNG_BASE64,
  geminiModel,
  installIsolatedPiHome,
  systemHelpers,
} from './helpers/pi-extension-helpers.mjs';

installIsolatedPiHome();

test('transcript collapses multi-system messages, encodes/decodes nested IDs & MCP tool names, and passes normalizeChatRequest', async () => {
  const longMcpName = 'mcp.server.namespace.extremely_long_tool_identifier_that_exceeds_sixty_four_characters';
  const nestedRawId = 'call_parent_123/0';
  const model = geminiModel('gemini-helium');
  const context = {
    messages: [
      { role: 'system', content: 'Base instruction', toolsAdded: [{ name: longMcpName, description: 'MCP tool', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }], timestamp: 1 },
      { role: 'system', content: 'Secondary instruction', timestamp: 2 },
      { role: 'user', content: 'Run the tool', timestamp: 3 },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Internal chain of thought' },
          { type: 'toolCall', id: nestedRawId, name: longMcpName, arguments: { q: 'hello' } },
        ],
        timestamp: 4,
      },
      {
        role: 'toolResult',
        toolCallId: nestedRawId,
        toolName: longMcpName,
        content: [{ type: 'text', text: 'result payload' }],
        details: { raw: 'must be stripped' },
        nestedCalls: { calls: [], complete: true },
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        durationMs: 42,
        isError: true,
        timestamp: 5,
      },
    ],
  };

  const { payload, codec } = await buildChatPayload(model, context, { reasoning: 'high' }, { ...systemHelpers, simple: true });
  assert.equal(payload.thinking_level, 2);
  assert.equal(payload.messages[0].role, 'system');
  assert.equal(payload.messages[0].content, 'Base instruction\n\nSecondary instruction');
  assert.equal(payload.messages[2].role, 'assistant');
  assert.equal(payload.messages[2].content, null);

  const encodedToolName = payload.tools[0].function.name;
  const encodedCallId = payload.messages[2].tool_calls[0].id;
  assert.match(encodedToolName, /^[A-Za-z0-9_-]{1,64}$/);
  assert.match(encodedCallId, /^[A-Za-z0-9_-]{1,256}$/);
  assert.equal(codec.decodeToolName(encodedToolName), longMcpName);
  assert.equal(codec.decodeToolCallId(encodedCallId), nestedRawId);

  assert.equal(payload.messages[3].role, 'tool');
  assert.equal(payload.messages[3].tool_call_id, encodedCallId);
  assert.equal(payload.messages[3].content, '[Tool Error] result payload');
  assert.equal('details' in payload.messages[3], false);

  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 4);
});

test('transcript repairs dangling aborted tool_calls and places batched tool images after all tool messages', async () => {
  const model = geminiModel();
  const context = {
    messages: [
      {
        role: 'system',
        content: 'Sys',
        toolsAdded: [
          { name: 'read_img', description: 'Read image', parameters: { type: 'object' } },
          { name: 'check_status', description: 'Check status', parameters: { type: 'object' } },
        ],
        timestamp: 1,
      },
      { role: 'user', content: 'Inspect both', timestamp: 2 },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'call_1', name: 'read_img', arguments: {} },
          { type: 'toolCall', id: 'call_2', name: 'check_status', arguments: {} },
        ],
        timestamp: 3,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'read_img',
        content: [
          { type: 'text', text: 'Screenshot loaded' },
          { type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' },
        ],
        isError: false,
        timestamp: 4,
      },
      { role: 'user', content: 'Continue anyway', timestamp: 5 },
    ],
  };

  const { payload } = await buildChatPayload(model, context, {}, systemHelpers);
  const roles = payload.messages.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'tool', 'user', 'user']);
  assert.equal(payload.messages[4].tool_call_id, 'call_2');
  assert.equal(payload.messages[4].content, '[Tool execution aborted]');
  assert.equal(payload.messages[5].content[0].type, 'image_url');

  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 7);
});

test('image budget keeps large E2E screenshot batches and degrades >256-image, >20MB, and unsupported formats to text placeholders', async () => {
  const model = geminiModel();
  const oversizedBase64 = Buffer.alloc(20 * 1024 * 1024 + 64, 1).toString('base64');
  const context = {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' },
          { type: 'image', data: 'PHN2Zy8+', mimeType: 'image/svg+xml' },
          { type: 'image', data: oversizedBase64, mimeType: 'image/png' },
          { type: 'image', data: 'R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==', mimeType: 'image/gif' },
          ...Array.from({ length: 253 }, () => ({ type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' })),
        ],
        timestamp: 1,
      },
      {
        role: 'user',
        content: [
          { type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' },
          { type: 'image', data: VALID_PNG_BASE64, mimeType: 'image/png' },
        ],
        timestamp: 2,
      },
    ],
  };

  const { payload } = await buildChatPayload(model, context, {}, systemHelpers);
  const msg1 = payload.messages[0].content;
  assert.equal(msg1[0].type, 'text');
  assert.match(msg1[0].text, /256-image limit/);
  assert.equal(msg1[1].type, 'text');
  assert.match(msg1[1].text, /unsupported format image\/svg\+xml/);
  assert.equal(msg1[2].type, 'text');
  assert.match(msg1[2].text, /exceeded 20MB limit/);
  assert.equal(msg1[3].type, 'image_url');
  assert.match(msg1[3].image_url.url, /^data:image\/gif;base64,/);
  assert.equal(msg1[256].type, 'image_url');

  const msg2 = payload.messages[1].content;
  assert.equal(msg2[0].type, 'image_url');
  assert.equal(msg2[1].type, 'image_url');

  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 2);
});

test('onPayload replacement hook and resolveThinkingLevel semantics work as specified', async () => {
  assert.equal(resolveThinkingLevel({}, { simple: true }), 0);
  assert.equal(resolveThinkingLevel({ reasoning: 'minimal' }, { simple: true }), 0);
  assert.equal(resolveThinkingLevel({ reasoning: 'low' }, { simple: true }), 1);
  assert.equal(resolveThinkingLevel({ reasoning: 'xhigh' }, { simple: true }), 2);
  assert.equal(resolveThinkingLevel({}, { simple: false }), 2);

  const { payload } = await buildChatPayload(
    geminiModel(),
    { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
    { toolChoice: 'none', onPayload: async (p) => ({ ...p, customReplaced: true }) },
    systemHelpers,
  );
  assert.equal(payload.customReplaced, true);
  assert.equal(payload.tool_choice, 'none');
});

test('transcript supports string ToolResultMessage content and duplicate raw toolCall IDs across turns', async () => {
  const model = geminiModel('gemini-helium');
  const context = {
    messages: [
      { role: 'system', content: 'Sys', toolsAdded: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }], timestamp: 1 },
      { role: 'user', content: 'First ping', timestamp: 2 },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'call_dup', name: 'ping', arguments: {} }], timestamp: 3 },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'ping', content: 'pong-1', isError: false, timestamp: 4 },
      { role: 'user', content: 'Second ping', timestamp: 5 },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'call_dup', name: 'ping', arguments: {} }], timestamp: 6 },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'ping', content: 'pong-2', isError: true, timestamp: 7 },
    ],
  };

  const { payload, codec } = await buildChatPayload(model, context, {}, systemHelpers);
  const firstAssistantId = payload.messages[2].tool_calls[0].id;
  const firstToolResultId = payload.messages[3].tool_call_id;
  const secondAssistantId = payload.messages[5].tool_calls[0].id;
  const secondToolResultId = payload.messages[6].tool_call_id;

  assert.equal(firstAssistantId, 'call_dup');
  assert.equal(firstToolResultId, firstAssistantId);
  assert.equal(payload.messages[3].content, 'pong-1');

  assert.notEqual(secondAssistantId, firstAssistantId);
  assert.equal(secondToolResultId, secondAssistantId);
  assert.equal(payload.messages[6].content, '[Tool Error] pong-2');
  assert.equal(codec.decodeToolCallId(firstAssistantId), 'call_dup');
  assert.equal(codec.decodeToolCallId(secondAssistantId), 'call_dup');

  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 7);
});

test('transcript handles orphan toolResult followed by matching raw toolCall ID without duplicate tool_call_id', async () => {
  const model = geminiModel('gemini-helium');
  const context = {
    messages: [
      { role: 'system', content: 'Sys', toolsAdded: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }], timestamp: 1 },
      { role: 'user', content: 'Compacted history start', timestamp: 2 },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'ping', content: 'orphan-result', isError: false, timestamp: 3 },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'call_dup', name: 'ping', arguments: '{"ok":true}' }], timestamp: 4 },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'ping', content: 'paired-result', isError: false, timestamp: 5 },
    ],
  };

  const { payload, codec } = await buildChatPayload(model, context, {}, systemHelpers);
  assert.deepEqual(payload.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'tool']);

  const orphanAssistantId = payload.messages[2].tool_calls[0].id;
  const orphanToolId = payload.messages[3].tool_call_id;
  const secondAssistantId = payload.messages[4].tool_calls[0].id;
  const secondToolId = payload.messages[5].tool_call_id;

  assert.equal(orphanAssistantId, 'call_dup');
  assert.equal(orphanToolId, 'call_dup');
  assert.notEqual(secondAssistantId, orphanAssistantId);
  assert.equal(secondToolId, secondAssistantId);
  assert.equal(payload.messages[4].tool_calls[0].function.arguments, '{"ok":true}');
  assert.equal(codec.decodeToolCallId(orphanAssistantId), 'call_dup');
  assert.equal(codec.decodeToolCallId(secondAssistantId), 'call_dup');

  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 6);
});

test('transcript deterministically pairs parallel duplicate raw toolCall IDs in FIFO order', async () => {
  const model = geminiModel('gemini-helium');
  const context = {
    messages: [
      { role: 'system', content: 'Sys', toolsAdded: [{ name: 'ping', description: 'Ping', parameters: { type: 'object' } }], timestamp: 1 },
      { role: 'user', content: 'Run two pings in parallel', timestamp: 2 },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'call_dup', name: 'ping', arguments: { seq: 1 } },
          { type: 'toolCall', id: 'call_dup', name: 'ping', arguments: { seq: 2 } },
        ],
        timestamp: 3,
      },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'ping', content: 'result-a', isError: false, timestamp: 4 },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'ping', content: 'result-b', isError: false, timestamp: 5 },
    ],
  };

  const { payload, codec } = await buildChatPayload(model, context, {}, systemHelpers);
  assert.deepEqual(payload.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'tool']);

  const [call1, call2] = payload.messages[2].tool_calls;
  assert.notEqual(call1.id, call2.id);
  assert.equal(codec.decodeToolCallId(call1.id), 'call_dup');
  assert.equal(codec.decodeToolCallId(call2.id), 'call_dup');

  assert.equal(payload.messages[3].tool_call_id, call1.id);
  assert.equal(payload.messages[3].content, 'result-a');
  assert.equal(payload.messages[4].tool_call_id, call2.id);
  assert.equal(payload.messages[4].content, 'result-b');

  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 5);
});

test('transcript preserves string AssistantMessage content', async () => {
  const { payload } = await buildChatPayload(
    geminiModel(),
    {
      messages: [
        { role: 'user', content: 'Hello', timestamp: 1 },
        { role: 'assistant', content: 'Plain string reply', timestamp: 2 },
        { role: 'user', content: 'Follow up', timestamp: 3 },
      ],
    },
    {},
    systemHelpers,
  );
  assert.equal(payload.messages[1].role, 'assistant');
  assert.equal(payload.messages[1].content, 'Plain string reply');
  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 3);
});

test('transcript sanitizes lone UTF-16 surrogates in user/tool messages so normalizeChatRequest succeeds', async () => {
  const context = {
    messages: [
      { role: 'system', content: 'Sys \uD83D', toolsAdded: [{ name: 'read', description: 'Read \uDE80', parameters: { type: 'object' } }], timestamp: 1 },
      { role: 'user', content: 'Check \uD83D file', timestamp: 2 },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'bad\uDE80.bin' } }], timestamp: 3 },
      { role: 'toolResult', toolCallId: 'call_1', toolName: 'read', content: 'output with lone surrogate \uD83D end', isError: false, timestamp: 4 },
    ],
  };

  const { payload } = await buildChatPayload(geminiModel('gemini-helium'), context, {}, systemHelpers);
  const normalized = normalizeChatRequest(payload);
  assert.equal(normalized.messages.length, 4);
});

test('buildChatPayload falls back to built-in helpers for both legacy Context and TranscriptContext sections/deltas', async () => {
  const model = geminiModel('gemini-helium');

  const legacyContext = {
    systemPrompt: 'System header',
    tools: [{ name: 'bash', description: 'Run cmd', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } }],
    messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
  };
  const legacyBuilt = await buildChatPayload(model, legacyContext, {}, {});
  assert.deepEqual(legacyBuilt.payload.messages, [
    { role: 'system', content: 'System header' },
    { role: 'user', content: 'hi' },
  ]);
  assert.equal(legacyBuilt.payload.tools?.length, 1);
  assert.equal(legacyBuilt.payload.tools[0].function.name, 'bash');

  const transcriptContext = {
    messages: [
      {
        role: 'system',
        content: 'Base prompt',
        sections: { workspace: 'Initial workspace', temp: 'Temporary section' },
        toolsAdded: [
          { name: 'read', description: 'Read file', parameters: { type: 'object' } },
          { name: 'write', description: 'Write file', parameters: { type: 'object' } },
        ],
        timestamp: 1,
      },
      { role: 'user', content: 'first', timestamp: 2 },
      {
        role: 'system',
        content: 'Updated note',
        sections: { workspace: 'Updated workspace', temp: null, extra: 'Added section' },
        toolsRemoved: [{ name: 'write' }],
        toolsAdded: [{ name: 'grep', description: 'Search text', parameters: { type: 'object' } }],
        timestamp: 3,
      },
      { role: 'user', content: 'second', timestamp: 4 },
    ],
  };
  const transcriptBuilt = await buildChatPayload(model, transcriptContext, {}, {});
  assert.equal(transcriptBuilt.payload.messages[0].role, 'system');
  assert.equal(transcriptBuilt.payload.messages[0].content, 'Base prompt\n\nUpdated note\n\nUpdated workspace\n\nAdded section');
  assert.deepEqual(transcriptBuilt.payload.tools.map((t) => t.function.name), ['read', 'grep']);
  assert.deepEqual(transcriptBuilt.payload.messages.slice(1), [
    { role: 'user', content: 'first' },
    { role: 'user', content: 'second' },
  ]);
});
