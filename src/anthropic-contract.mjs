/** Strictly scoped, Gateway-only Anthropic Messages API contract (/v1/messages & /v1/messages/count_tokens).
 * Translates Anthropic Messages payloads into the Gateway's single-source-of-truth canonical chat shape
 * via normalizeChatRequest, failing closed on unsupported server tools, MCP servers, or block types.
 */
import { plainObject, protocolError } from './tool-protocol.mjs';
import {
  NATIVE_MODELS, PROMPT_MAX_BYTES, REQUEST_MAX_NON_IMAGE_BYTES, MAX_STRIPPED_REASONING_BYTES,
  MAX_MESSAGES, canonicalModel, ignoresThinkingInput, normalizeChatRequest,
} from './openai-contract.mjs';
import { MAX_IMAGES, MAX_IMAGE_URL_BYTES, MAX_TOTAL_IMAGE_URL_BYTES, resolveMaxImages } from './image-input.mjs';

const fail = (code, status = 400, param = null) => { throw protocolError(code, status, param); };
const REQUEST_MAX_NODES = 131072;
const CLAUDE_HAIKU_RE = /^claude-[a-z0-9.-]*haiku[a-z0-9.-]*$/i;
const CLAUDE_SONNET_OPUS_RE = /^claude-(?:[a-z0-9.-]*(?:opus|sonnet)[a-z0-9.-]*|[34](?:[.-][0-9a-z]+)*)$/i;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL_CALL_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const ANTHROPIC_SERVICE_TIERS = new Set(['auto', 'standard_only']);
const ANTHROPIC_EFFORTS = new Set(['low', 'medium', 'high', 'max']);

function keys(value, allowed, prefix = '') {
  if (!plainObject(value)) fail('INVALID_REQUEST', 400, prefix || null);
  const unexpected = Object.keys(value).find((k) => !allowed.includes(k));
  if (unexpected !== undefined) {
    const safeParam = /^[A-Za-z0-9_.-]{1,64}$/.test(unexpected)
      ? (prefix ? `${prefix}.${unexpected}` : unexpected)
      : (prefix || null);
    fail('UNSUPPORTED_PARAMETER', 400, safeParam);
  }
}

const validUtf8String = (value, maxBytes = PROMPT_MAX_BYTES) =>
  typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value, 'utf8') <= maxBytes;

function validateCacheControl(cc, param) {
  if (cc === undefined || cc === null) return;
  if (!plainObject(cc)) fail('INVALID_CACHE_CONTROL', 400, param);
  keys(cc, ['type', 'ttl'], param);
  if (cc.type !== 'ephemeral') fail('UNSUPPORTED_CACHE_CONTROL', 400, param);
  if (cc.ttl !== undefined && cc.ttl !== '5m' && cc.ttl !== '1h') fail('UNSUPPORTED_CACHE_CONTROL', 400, `${param}.ttl`);
}

/** Route-scoped model resolution strictly for /v1/messages and /v1/messages/count_tokens.
 * GET /v1/models remains strictly canonical gemini-* IDs only. */
export function resolveAnthropicModel(rawModel) {
  if (typeof rawModel !== 'string' || !rawModel.isWellFormed()) fail('UNKNOWN_MODEL', 400, 'model');
  const responseModel = rawModel.trim();
  if (!responseModel || responseModel.length > 128) fail('UNKNOWN_MODEL', 400, 'model');
  const geminiCandidate = canonicalModel(responseModel);
  if (NATIVE_MODELS.includes(geminiCandidate)) {
    return { canonicalModel: geminiCandidate, responseModel, isClaudeAlias: false };
  }
  if (CLAUDE_HAIKU_RE.test(responseModel)) return { canonicalModel: 'gemini-helium', responseModel, isClaudeAlias: true };
  if (CLAUDE_SONNET_OPUS_RE.test(responseModel)) return { canonicalModel: 'gemini-neon', responseModel, isClaudeAlias: true };
  fail('UNKNOWN_MODEL', 400, 'model');
}

function anthropicRequestBudget(root, { maxImages = MAX_IMAGES } = {}) {
  if (!plainObject(root)) fail('INVALID_REQUEST');
  const imageLimit = resolveMaxImages(maxImages);
  let nodes = 0, bytes = 0, mediaBytes = 0, strippedBytes = 0, mediaCount = 0;
  const mediaSlots = new WeakMap(), strippedSlots = new WeakMap();

  const markStripped = (obj, field) => {
    let set = strippedSlots.get(obj);
    if (!set) { set = new Set(); strippedSlots.set(obj, set); }
    set.add(field);
  };

  const markBlock = (block, role, allowToolResult = true) => {
    if (!plainObject(block)) return;
    if (block.type === 'image') {
      if (++mediaCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
      if (plainObject(block.source)) {
        if (block.source.type === 'base64') mediaSlots.set(block.source, { key: 'data', kind: 'image' });
        else if (block.source.type === 'url') mediaSlots.set(block.source, { key: 'url', kind: 'image' });
      }
    } else if (block.type === 'document') {
      if (plainObject(block.source) && block.source.type === 'base64') {
        if (++mediaCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
        mediaSlots.set(block.source, { key: 'data', kind: 'media' });
      }
    } else if (role === 'assistant' && block.type === 'thinking') {
      markStripped(block, 'thinking'); markStripped(block, 'signature');
    } else if (role === 'assistant' && block.type === 'redacted_thinking') {
      markStripped(block, 'data');
    } else if (allowToolResult && role === 'user' && block.type === 'tool_result' && Array.isArray(block.content) && block.content.length <= 1024) {
      for (const nested of block.content) markBlock(nested, 'user', false);
    }
  };

  if (Array.isArray(root.messages)) {
    for (const msg of root.messages.slice(0, MAX_MESSAGES)) {
      if (plainObject(msg) && Array.isArray(msg.content) && msg.content.length <= 1024) {
        for (const block of msg.content) markBlock(block, msg.role);
      }
    }
  }

  const ancestors = new Set();
  const visit = (value, depth, slot = null) => {
    if (++nodes > REQUEST_MAX_NODES || depth > 32) fail('REQUEST_TOO_LARGE', 413);
    if (typeof value === 'string') {
      const len = Buffer.byteLength(value, 'utf8');
      if (slot === 'image' || slot === 'media') {
        if (len > MAX_IMAGE_URL_BYTES) fail(slot === 'media' ? 'MEDIA_TOO_LARGE' : 'IMAGE_TOO_LARGE', 413);
        mediaBytes += len;
      } else if (slot === 'stripped') strippedBytes += len;
      else bytes += len;
    } else if (value === null || value === undefined || typeof value === 'boolean') bytes += 4;
    else if (typeof value === 'number' && Number.isFinite(value)) bytes += 8;
    else {
      if (!Array.isArray(value) && !plainObject(value)) fail('INVALID_REQUEST');
      if (ancestors.has(value)) fail('INVALID_REQUEST');
      ancestors.add(value);
      if (Array.isArray(value)) {
        if (value.length > 32768) fail('REQUEST_TOO_LARGE', 413);
        for (let i = 0; i < value.length; i++) {
          if (!Object.hasOwn(value, i)) fail('INVALID_REQUEST');
          visit(value[i], depth + 1);
        }
      } else {
        const entries = Object.entries(value);
        if (entries.length > 4096) fail('REQUEST_TOO_LARGE', 413);
        for (const [k, child] of entries) {
          bytes += Buffer.byteLength(k, 'utf8');
          const mediaSlot = mediaSlots.get(value);
          const childSlot = mediaSlot?.key === k ? mediaSlot.kind : strippedSlots.get(value)?.has(k) ? 'stripped' : null;
          visit(child, depth + 1, childSlot);
        }
      }
      ancestors.delete(value);
    }
    if (bytes > REQUEST_MAX_NON_IMAGE_BYTES || mediaBytes > MAX_TOTAL_IMAGE_URL_BYTES || strippedBytes > MAX_STRIPPED_REASONING_BYTES) {
      fail('REQUEST_TOO_LARGE', 413);
    }
  };
  visit(root, 0);
}

function normalizeSystemPrompt(system) {
  if (system === undefined || system === null) return null;
  if (typeof system === 'string') {
    if (!validUtf8String(system)) fail('INVALID_TEXT', 400, 'system');
    return system;
  }
  if (!Array.isArray(system) || system.length > 1024) fail('INVALID_SYSTEM_PROMPT', 400, 'system');
  if (system.length === 0) return null;
  const parts = [];
  for (const block of system) {
    if (!plainObject(block) || block.type !== 'text') fail('UNSUPPORTED_CONTENT_TYPE', 400, 'system');
    keys(block, ['type', 'text', 'cache_control'], 'system');
    validateCacheControl(block.cache_control, 'system.cache_control');
    if (!validUtf8String(block.text)) fail('INVALID_TEXT', 400, 'system.text');
    parts.push(block.text);
  }
  return parts.join('\n\n');
}

function normalizeImageBlock(block, { allowRemoteImages = false, prefix = 'messages.content' } = {}) {
  keys(block, ['type', 'source', 'cache_control'], prefix);
  validateCacheControl(block.cache_control, `${prefix}.cache_control`);
  if (!plainObject(block.source)) fail('INVALID_IMAGE_SOURCE', 400, `${prefix}.source`);
  if (block.source.type === 'base64') {
    keys(block.source, ['type', 'media_type', 'data'], `${prefix}.source`);
    const { media_type: mediaType, data } = block.source;
    if (typeof mediaType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(mediaType)) {
      fail('UNSUPPORTED_IMAGE_FORMAT', 400, `${prefix}.source.media_type`);
    }
    if (typeof data !== 'string' || !data.length) fail('INVALID_IMAGE_DATA_URL', 400, `${prefix}.source.data`);
    return { type: 'image_url', image_url: { url: `data:${mediaType.toLowerCase()};base64,${data}`, detail: 'auto' } };
  }
  if (block.source.type === 'url') {
    keys(block.source, ['type', 'url'], `${prefix}.source`);
    if (typeof block.source.url !== 'string' || !/^https?:/i.test(block.source.url)) {
      fail('UNSUPPORTED_IMAGE_URL', 400, `${prefix}.source.url`);
    }
    if (allowRemoteImages !== true) fail('REMOTE_IMAGES_DISABLED', 403, `${prefix}.source.url`);
    return { type: 'image_url', image_url: { url: block.source.url, detail: 'auto' } };
  }
  fail('UNSUPPORTED_IMAGE_SOURCE', 400, `${prefix}.source`);
}

function normalizeDocumentBlock(block, { prefix = 'messages.content' } = {}) {
  keys(block, ['type', 'source', 'title', 'context', 'citations', 'cache_control'], prefix);
  validateCacheControl(block.cache_control, `${prefix}.cache_control`);
  let safeTitle = null;
  if (block.title !== undefined && block.title !== null) {
    if (!validUtf8String(block.title, 255) || /[\u0000-\u001f\u007f]/.test(block.title)) {
      fail('INVALID_DOCUMENT_FILENAME', 400, `${prefix}.title`);
    }
    safeTitle = block.title.trim() || null;
  }
  let safeContext = null;
  if (block.context !== undefined && block.context !== null) {
    if (!validUtf8String(block.context, 16384)) fail('INVALID_TEXT', 400, `${prefix}.context`);
    safeContext = block.context || null;
  }
  if (block.citations !== undefined && block.citations !== null) {
    if (!plainObject(block.citations)) fail('UNSUPPORTED_PARAMETER', 400, `${prefix}.citations`);
    keys(block.citations, ['enabled'], `${prefix}.citations`);
    if (block.citations.enabled === true) fail('UNSUPPORTED_PARAMETER', 400, `${prefix}.citations.enabled`);
  }
  if (!plainObject(block.source)) fail('UNSUPPORTED_DOCUMENT_SOURCE', 400, `${prefix}.source`);
  if (block.source.type === 'base64') {
    keys(block.source, ['type', 'media_type', 'data'], `${prefix}.source`);
    if (typeof block.source.media_type !== 'string' || block.source.media_type.toLowerCase() !== 'application/pdf') {
      fail('UNSUPPORTED_DOCUMENT_FORMAT', 400, `${prefix}.source.media_type`);
    }
    if (typeof block.source.data !== 'string' || !block.source.data.length) {
      fail('INVALID_DOCUMENT_DATA_URL', 400, `${prefix}.source.data`);
    }
    const filePart = {
      type: 'file',
      file: { file_data: `data:application/pdf;base64,${block.source.data}`, ...(safeTitle ? { filename: safeTitle } : {}) },
    };
    return safeContext ? [{ type: 'text', text: safeContext }, filePart] : [filePart];
  }
  if (block.source.type === 'text') {
    keys(block.source, ['type', 'media_type', 'data'], `${prefix}.source`);
    if (typeof block.source.media_type !== 'string' || block.source.media_type.toLowerCase() !== 'text/plain') {
      fail('UNSUPPORTED_DOCUMENT_FORMAT', 400, `${prefix}.source.media_type`);
    }
    if (!validUtf8String(block.source.data)) fail('INVALID_TEXT', 400, `${prefix}.source.data`);
    const header = [safeTitle ? `[Document: ${safeTitle}]` : '', safeContext || ''].filter(Boolean).join('\n');
    return [{ type: 'text', text: header ? `${header}\n${block.source.data}` : block.source.data }];
  }
  fail('UNSUPPORTED_DOCUMENT_SOURCE', 400, `${prefix}.source`);
}

function normalizeAnthropicThinking(thinking, outputConfig, targetModel) {
  let effort;
  let includeAnthropicThinking = false;
  if (outputConfig !== undefined && outputConfig !== null) {
    if (!plainObject(outputConfig)) fail('INVALID_REQUEST', 400, 'output_config');
    keys(outputConfig, ['effort'], 'output_config');
    if (outputConfig.effort !== undefined) {
      if (typeof outputConfig.effort !== 'string' || !ANTHROPIC_EFFORTS.has(outputConfig.effort)) {
        fail('INVALID_REASONING_EFFORT', 400, 'output_config.effort');
      }
      effort = outputConfig.effort === 'max' ? 'high' : outputConfig.effort;
    }
  }
  if (thinking !== undefined && thinking !== null) {
    if (!plainObject(thinking)) fail('INVALID_THINKING_CONFIG', 400, 'thinking');
    if (thinking.type === 'disabled') {
      keys(thinking, ['type'], 'thinking');
      effort = 'none';
      includeAnthropicThinking = false;
    } else if (thinking.type === 'enabled') {
      keys(thinking, ['type', 'budget_tokens', 'display'], 'thinking');
      if (thinking.display !== undefined && thinking.display !== 'summarized' && thinking.display !== 'omitted') {
        fail('UNSUPPORTED_PARAMETER', 400, 'thinking.display');
      }
      const budget = thinking.budget_tokens;
      if (!Number.isSafeInteger(budget) || budget < 1024 || budget > 1_000_000) {
        fail('INVALID_THINKING_BUDGET', 400, 'thinking.budget_tokens');
      }
      if (effort === undefined) effort = budget <= 2048 ? 'low' : budget <= 8192 ? 'medium' : 'high';
      includeAnthropicThinking = thinking.display !== 'omitted';
    } else if (thinking.type === 'adaptive') {
      keys(thinking, ['type', 'display'], 'thinking');
      if (thinking.display !== undefined && thinking.display !== 'summarized' && thinking.display !== 'omitted') {
        fail('UNSUPPORTED_PARAMETER', 400, 'thinking.display');
      }
      if (effort === undefined) effort = 'medium';
      includeAnthropicThinking = thinking.display !== 'omitted';
    } else {
      fail('INVALID_THINKING_CONFIG', 400, 'thinking.type');
    }
  }
  if (ignoresThinkingInput(targetModel)) return { reasoningEffort: undefined, includeAnthropicThinking: false };
  return { reasoningEffort: effort, includeAnthropicThinking };
}

function normalizeAnthropicTools(tools, toolChoice) {
  let canonicalTools;
  if (tools !== undefined) {
    if (!Array.isArray(tools)) fail('INVALID_TOOLS', 400, 'tools');
    canonicalTools = tools.map((tool) => {
      if (!plainObject(tool)) fail('INVALID_TOOLS', 400, 'tools');
      if ((tool.type !== undefined && tool.type !== 'custom') || tool.input_schema === undefined) {
        fail('UNSUPPORTED_TOOL_TYPE', 400, tool.type !== undefined ? 'tools.type' : 'tools');
      }
      keys(tool, ['name', 'description', 'input_schema', 'type', 'cache_control', 'strict'], 'tools');
      validateCacheControl(tool.cache_control, 'tools.cache_control');
      if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) fail('INVALID_TOOLS', 400, 'tools.name');
      if (tool.description !== undefined && !validUtf8String(tool.description, 65536)) fail('INVALID_TOOLS', 400, 'tools.description');
      if (!plainObject(tool.input_schema)) fail('INVALID_TOOLS', 400, 'tools.input_schema');
      if (tool.strict !== undefined && typeof tool.strict !== 'boolean') fail('INVALID_TOOLS', 400, 'tools.strict');
      return {
        type: 'function',
        function: {
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          parameters: tool.input_schema,
          ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
        },
      };
    });
  }
  let canonicalChoice, parallelToolCalls;
  if (toolChoice !== undefined) {
    if (!plainObject(toolChoice)) fail('UNSUPPORTED_TOOL_CHOICE', 400, 'tool_choice');
    if (toolChoice.type === 'auto' || toolChoice.type === 'any' || toolChoice.type === 'none') {
      keys(toolChoice, ['type', 'disable_parallel_tool_use'], 'tool_choice');
      canonicalChoice = toolChoice.type === 'any' ? 'required' : toolChoice.type;
    } else if (toolChoice.type === 'tool') {
      keys(toolChoice, ['type', 'name', 'disable_parallel_tool_use'], 'tool_choice');
      if (typeof toolChoice.name !== 'string' || !TOOL_NAME_RE.test(toolChoice.name)) fail('UNSUPPORTED_TOOL_CHOICE', 400, 'tool_choice.name');
      canonicalChoice = { type: 'function', function: { name: toolChoice.name } };
    } else {
      fail('UNSUPPORTED_TOOL_CHOICE', 400, 'tool_choice.type');
    }
    if (toolChoice.disable_parallel_tool_use !== undefined) {
      if (typeof toolChoice.disable_parallel_tool_use !== 'boolean') fail('INVALID_PARALLEL_TOOL_CALLS', 400, 'tool_choice.disable_parallel_tool_use');
      if (toolChoice.disable_parallel_tool_use === true) parallelToolCalls = false;
    }
  }
  return { canonicalTools, canonicalChoice, parallelToolCalls };
}

function validateAdvisoryAnthropicFields(payload, { countTokensOnly = false } = {}) {
  if (!countTokensOnly && payload.max_tokens === undefined) fail('MAX_TOKENS_REQUIRED', 400, 'max_tokens');
  if (payload.max_tokens !== undefined && (!Number.isSafeInteger(payload.max_tokens) || payload.max_tokens < 1)) {
    fail('INVALID_MAX_TOKENS', 400, 'max_tokens');
  }
  if (payload.stream !== undefined && typeof payload.stream !== 'boolean') fail('INVALID_STREAM', 400, 'stream');
  if (payload.temperature !== undefined && payload.temperature !== null) {
    if (typeof payload.temperature !== 'number' || !Number.isFinite(payload.temperature) || payload.temperature < 0 || payload.temperature > 2) {
      fail('UNSUPPORTED_PARAMETER', 400, 'temperature');
    }
  }
  if (payload.top_p !== undefined && payload.top_p !== null) {
    if (typeof payload.top_p !== 'number' || !Number.isFinite(payload.top_p) || payload.top_p < 0 || payload.top_p > 1) {
      fail('UNSUPPORTED_PARAMETER', 400, 'top_p');
    }
  }
  if (payload.top_k !== undefined && payload.top_k !== null && (!Number.isSafeInteger(payload.top_k) || payload.top_k < 0)) {
    fail('UNSUPPORTED_PARAMETER', 400, 'top_k');
  }
  if (payload.stop_sequences !== undefined && payload.stop_sequences !== null) {
    if (!Array.isArray(payload.stop_sequences) || payload.stop_sequences.length > 64 || payload.stop_sequences.some((s) => !validUtf8String(s, 1024))) {
      fail('INVALID_STOP', 400, 'stop_sequences');
    }
  }
  if (payload.service_tier !== undefined && payload.service_tier !== null) {
    if (typeof payload.service_tier !== 'string' || !ANTHROPIC_SERVICE_TIERS.has(payload.service_tier)) {
      fail('UNSUPPORTED_PARAMETER', 400, 'service_tier');
    }
  }
  validateCacheControl(payload.cache_control, 'cache_control');
  let anthropicUserId = null;
  if (payload.metadata !== undefined && payload.metadata !== null) {
    if (!plainObject(payload.metadata)) fail('INVALID_METADATA', 400, 'metadata');
    keys(payload.metadata, ['user_id'], 'metadata');
    if (payload.metadata.user_id !== undefined && payload.metadata.user_id !== null) {
      if (!validUtf8String(payload.metadata.user_id, 1024)) fail('INVALID_METADATA', 400, 'metadata.user_id');
      anthropicUserId = payload.metadata.user_id.trim() || null;
    }
  }
  return { anthropicUserId };
}

export function normalizeAnthropicMessagesRequest(
  payload,
  { countTokensOnly = false, allowRemoteImages = false, allowAutoModel = false, maxImages = MAX_IMAGES, nativeSearchMaxPromptBytes, toolLimits = undefined, defaultThinkingLevel } = {},
) {
  keys(payload, [
    'model', 'messages', 'max_tokens', 'system', 'stream', 'tools', 'tool_choice', 'thinking',
    'output_config', 'metadata', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'service_tier', 'cache_control',
  ]);
  anthropicRequestBudget(payload, { maxImages });
  const { anthropicUserId } = validateAdvisoryAnthropicFields(payload, { countTokensOnly });
  const { canonicalModel: resolvedModel, responseModel } = resolveAnthropicModel(payload.model);
  const systemText = normalizeSystemPrompt(payload.system);
  const { reasoningEffort, includeAnthropicThinking } = normalizeAnthropicThinking(payload.thinking, payload.output_config, resolvedModel);
  const { canonicalTools, canonicalChoice, parallelToolCalls } = normalizeAnthropicTools(payload.tools, payload.tool_choice);

  if (!Array.isArray(payload.messages) || payload.messages.length === 0) fail('MESSAGES_REQUIRED', 400, 'messages');
  if (payload.messages.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'messages');

  const canonicalMessages = [];
  if (systemText !== null) canonicalMessages.push({ role: 'system', content: systemText });

  let toolAttachmentSeq = 0;
  for (const msg of payload.messages) {
    keys(msg, ['role', 'content'], 'messages');
    if (msg.role !== 'user' && msg.role !== 'assistant') fail('UNSUPPORTED_ROLE', 400, 'messages.role');
    if (typeof msg.content === 'string') {
      if (!validUtf8String(msg.content)) fail('INVALID_TEXT', 400, 'messages.content');
      canonicalMessages.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content) || msg.content.length === 0 || msg.content.length > 1024) {
      fail('INVALID_MESSAGE_CONTENT', 400, 'messages.content');
    }

    if (msg.role === 'assistant') {
      const textParts = [], toolCalls = [];
      for (const block of msg.content) {
        if (!plainObject(block) || typeof block.type !== 'string') fail('INVALID_MESSAGE_CONTENT', 400, 'messages.content');
        if (block.type === 'text') {
          keys(block, ['type', 'text', 'cache_control', 'citations'], 'messages.content');
          validateCacheControl(block.cache_control, 'messages.content.cache_control');
          if (block.citations !== undefined && block.citations !== null && (!Array.isArray(block.citations) || block.citations.length > 0)) {
            fail('UNSUPPORTED_ANNOTATIONS', 400, 'messages.content.citations');
          }
          if (!validUtf8String(block.text)) fail('INVALID_TEXT', 400, 'messages.content.text');
          textParts.push(block.text);
        } else if (block.type === 'thinking') {
          keys(block, ['type', 'thinking', 'signature'], 'messages.content');
          if (!validUtf8String(block.thinking)) fail('INVALID_TEXT', 400, 'messages.content.thinking');
          if (block.signature !== undefined && block.signature !== null && !validUtf8String(block.signature)) {
            fail('INVALID_TEXT', 400, 'messages.content.signature');
          }
        } else if (block.type === 'redacted_thinking') {
          keys(block, ['type', 'data'], 'messages.content');
          if (!validUtf8String(block.data)) fail('INVALID_TEXT', 400, 'messages.content.data');
        } else if (block.type === 'tool_use') {
          keys(block, ['type', 'id', 'name', 'input', 'cache_control'], 'messages.content');
          validateCacheControl(block.cache_control, 'messages.content.cache_control');
          if (typeof block.id !== 'string' || !TOOL_CALL_ID_RE.test(block.id)) fail('INVALID_TOOL_CALL_ID', 400, 'messages.content.id');
          if (typeof block.name !== 'string' || !TOOL_NAME_RE.test(block.name)) fail('INVALID_TOOL_CALL', 400, 'messages.content.name');
          if (!plainObject(block.input)) fail('INVALID_TOOL_ARGUMENTS', 400, 'messages.content.input');
          toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input) } });
        } else {
          fail('UNSUPPORTED_CONTENT_TYPE', 400, 'messages.content.type');
        }
      }
      canonicalMessages.push({
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : (toolCalls.length > 0 ? null : ''),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else {
      const toolResultMsgs = [], deferredToolParts = [], userParts = [];
      let seenUserContent = false;
      for (const block of msg.content) {
        if (!plainObject(block) || typeof block.type !== 'string') fail('INVALID_MESSAGE_CONTENT', 400, 'messages.content');
        if (block.type === 'text') {
          seenUserContent = true;
          keys(block, ['type', 'text', 'cache_control'], 'messages.content');
          validateCacheControl(block.cache_control, 'messages.content.cache_control');
          if (!validUtf8String(block.text)) fail('INVALID_TEXT', 400, 'messages.content.text');
          userParts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image') {
          seenUserContent = true;
          userParts.push(normalizeImageBlock(block, { allowRemoteImages, prefix: 'messages.content' }));
        } else if (block.type === 'document') {
          seenUserContent = true;
          userParts.push(...normalizeDocumentBlock(block, { prefix: 'messages.content' }));
        } else if (block.type === 'tool_result') {
          if (seenUserContent) fail('INVALID_TOOL_RESULT', 400, 'messages.content');
          keys(block, ['type', 'tool_use_id', 'content', 'is_error', 'cache_control'], 'messages.content');
          validateCacheControl(block.cache_control, 'messages.content.cache_control');
          if (typeof block.tool_use_id !== 'string' || !TOOL_CALL_ID_RE.test(block.tool_use_id)) {
            fail('INVALID_TOOL_CALL_ID', 400, 'messages.content.tool_use_id');
          }
          if (block.is_error !== undefined && typeof block.is_error !== 'boolean') fail('INVALID_TOOL_RESULT', 400, 'messages.content.is_error');
          let resultText = '';
          if (block.content === undefined || block.content === null) {
            resultText = '';
          } else if (typeof block.content === 'string') {
            if (!validUtf8String(block.content)) fail('INVALID_TEXT', 400, 'messages.content.content');
            resultText = block.content;
          } else if (Array.isArray(block.content) && block.content.length <= 1024) {
            const subTexts = [];
            for (const sub of block.content) {
              if (!plainObject(sub) || typeof sub.type !== 'string') fail('INVALID_TOOL_RESULT', 400, 'messages.content.content');
              if (sub.type === 'text') {
                keys(sub, ['type', 'text', 'cache_control'], 'messages.content.content');
                validateCacheControl(sub.cache_control, 'messages.content.content.cache_control');
                if (!validUtf8String(sub.text)) fail('INVALID_TEXT', 400, 'messages.content.content.text');
                subTexts.push(sub.text);
              } else if (sub.type === 'image') {
                const imgPart = normalizeImageBlock(sub, { allowRemoteImages, prefix: 'messages.content.content' });
                const label = `[Tool image ${++toolAttachmentSeq} for ${block.tool_use_id}]`;
                subTexts.push(subTexts.length ? `\n${label}\n` : label);
                deferredToolParts.push({ type: 'text', text: `${label}:` }, imgPart);
              } else if (sub.type === 'document') {
                for (const dp of normalizeDocumentBlock(sub, { prefix: 'messages.content.content' })) {
                  if (dp.type === 'text') subTexts.push(dp.text);
                  else {
                    const label = `[Tool document ${++toolAttachmentSeq} for ${block.tool_use_id}]`;
                    subTexts.push(subTexts.length ? `\n${label}\n` : label);
                    deferredToolParts.push({ type: 'text', text: `${label}:` }, dp);
                  }
                }
              } else {
                fail('UNSUPPORTED_CONTENT_TYPE', 400, 'messages.content.content.type');
              }
            }
            resultText = subTexts.join('');
          } else {
            fail('INVALID_TOOL_RESULT', 400, 'messages.content.content');
          }
          const formatted = block.is_error === true ? (resultText ? `[Tool error]\n${resultText}` : '[Tool error]') : resultText;
          toolResultMsgs.push({ role: 'tool', tool_call_id: block.tool_use_id, content: formatted });
        } else {
          fail('UNSUPPORTED_CONTENT_TYPE', 400, 'messages.content.type');
        }
      }
      canonicalMessages.push(...toolResultMsgs);
      const combinedUserParts = [...deferredToolParts, ...userParts];
      if (combinedUserParts.length > 0) canonicalMessages.push({ role: 'user', content: combinedUserParts });
    }
  }

  if (canonicalMessages.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'messages');
  const chatPayload = {
    model: resolvedModel,
    messages: canonicalMessages,
    stream: countTokensOnly ? false : Boolean(payload.stream),
    ...(payload.max_tokens !== undefined ? { max_tokens: payload.max_tokens } : {}),
    ...(canonicalTools !== undefined ? { tools: canonicalTools } : {}),
    ...(canonicalChoice !== undefined ? { tool_choice: canonicalChoice } : {}),
    ...(parallelToolCalls !== undefined ? { parallel_tool_calls: parallelToolCalls } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
  };
  const canonical = normalizeChatRequest(chatPayload, { allowAutoModel, maxImages, nativeSearchMaxPromptBytes, toolLimits, defaultThinkingLevel });
  Object.defineProperties(canonical, {
    responseModel: { value: responseModel, enumerable: false },
    includeAnthropicThinking: { value: includeAnthropicThinking, enumerable: false },
    anthropicUserId: { value: anthropicUserId, enumerable: false },
  });
  return canonical;
}
