/** Strictly scoped, Gateway-only Google Gemini Native REST API contract (/v1beta/models/*).
 * Translates Gemini GenerateContent / CountTokens payloads into the Gateway's single-source-of-truth
 * canonical chat shape via normalizeChatRequest, with full Schema & multi-turn tool conversion.
 */
import { TextDecoder } from 'node:util';
import { plainObject, protocolError } from './tool-protocol.mjs';
import { compilePromptTools, normalizeToolCallId, stripSchemaAnnotations } from './prompt-tool-schema.mjs';
import {
  NATIVE_MODELS, MODEL_SPECS, PROMPT_MAX_BYTES, REQUEST_MAX_NON_IMAGE_BYTES,
  MAX_STRIPPED_REASONING_BYTES, MAX_MESSAGES, REASONING_EFFORT_LEVELS,
  canonicalModel, ignoresThinkingInput, normalizeChatRequest,
} from './openai-contract.mjs';
import { MAX_IMAGES, MAX_IMAGE_URL_BYTES, MAX_TOTAL_IMAGE_URL_BYTES, SUPPORTED_DOCUMENT_MIMES, hasCanonicalBase64Tail, resolveMaxImages } from './image-input.mjs';

const SUPPORTED_DOCUMENT_MIME_SET = new Set(SUPPORTED_DOCUMENT_MIMES);

export const GEMINI_REQUEST_META = Symbol('geminiRequestMeta');

const fail = (code, status = 400, param = null) => { throw protocolError(code, status, param); };
const REQUEST_MAX_NODES = 131072;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const GEMINI_FLASH_LITE_RE = /^gemini-[a-z0-9._-]*flash-lite[a-z0-9._-]*$/i;
const GEMINI_FLASH_RE = /^gemini-[a-z0-9._-]*flash[a-z0-9._-]*$/i;
const GEMINI_PRO_RE = /^gemini-[a-z0-9._-]*pro[a-z0-9._-]*$/i;
const MODEL_TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const tryNormalizeCallId = (raw) => {
  try { return normalizeToolCallId(raw); } catch { return null; }
};

const AUDIO_MIME_TO_FORMAT = Object.freeze({
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/webm': 'webm',
});
const SCHEMA_TYPES = new Set(['object', 'string', 'number', 'integer', 'boolean', 'array', 'null']);
const SCHEMA_INT64_BOUNDS = new Map([
  ['minItems', 'minItems'], ['min_items', 'minItems'], ['maxItems', 'maxItems'], ['max_items', 'maxItems'],
  ['minLength', 'minLength'], ['min_length', 'minLength'], ['maxLength', 'maxLength'], ['max_length', 'maxLength'],
  ['minProperties', 'minProperties'], ['min_properties', 'minProperties'],
  ['maxProperties', 'maxProperties'], ['max_properties', 'maxProperties'],
]);
const SCHEMA_SNAKE_TO_CAMEL = Object.freeze({
  any_of: 'anyOf', one_of: 'oneOf', all_of: 'allOf', prefix_items: 'prefixItems',
  additional_items: 'additionalItems', additional_properties: 'additionalProperties',
  pattern_properties: 'patternProperties', unique_items: 'uniqueItems',
  exclusive_minimum: 'exclusiveMinimum', exclusive_maximum: 'exclusiveMaximum',
  multiple_of: 'multipleOf', read_only: 'readOnly', write_only: 'writeOnly',
});
const THINKING_LEVEL_STRINGS = Object.freeze({
  MINIMAL: { level: 0, effort: 'minimal' }, LOW: { level: 1, effort: 'low' },
  MEDIUM: { level: 4, effort: 'medium' }, HIGH: { level: 2, effort: 'high' },
});
const UNSUPPORTED_TOOL_KEYS = new Set([
  'codeExecution', 'code_execution', 'urlContext', 'url_context',
  'googleSearchRetrieval', 'google_search_retrieval', 'retrieval',
  'computerUse', 'computer_use', 'enterpriseWebSearch', 'enterprise_web_search',
  'googleMaps', 'google_maps', 'fileSearch', 'file_search',
]);
const UNSUPPORTED_PART_KEYS = new Set([
  'fileData', 'file_data', 'executableCode', 'executable_code',
  'codeExecutionResult', 'code_execution_result', 'videoMetadata', 'video_metadata',
]);
const ALLOWED_TOP_KEYS = [
  'model', 'contents', 'systemInstruction', 'system_instruction', 'tools',
  'toolConfig', 'tool_config', 'generationConfig', 'generation_config', 'safetySettings', 'safety_settings',
];
const ALLOWED_GEN_CONFIG_KEYS = [
  'thinkingConfig', 'thinking_config', 'responseMimeType', 'response_mime_type',
  'responseSchema', 'response_schema', 'responseJsonSchema', 'response_json_schema',
  'temperature', 'topP', 'top_p', 'topK', 'top_k', 'maxOutputTokens', 'max_output_tokens',
  'candidateCount', 'candidate_count', 'stopSequences', 'stop_sequences',
  'presencePenalty', 'presence_penalty', 'frequencyPenalty', 'frequency_penalty',
  'seed', 'responseModalities', 'response_modalities', 'responseLogprobs', 'response_logprobs', 'logprobs',
];

const ALLOWED_PART_KEYS = [
  'text', 'inlineData', 'inline_data', 'functionCall', 'function_call',
  'functionResponse', 'function_response', 'thought', 'thoughtSignature', 'thought_signature',
];

function keys(value, allowed, prefix = '') {
  if (!plainObject(value)) fail('INVALID_REQUEST', 400, prefix || null);
  const unexpected = Object.keys(value).find((k) => !allowed.includes(k));
  if (unexpected !== undefined) {
    const safeParam = /^[A-Za-z0-9_.-]{1,64}$/.test(unexpected)
      ? (prefix ? `${prefix}.${unexpected}` : unexpected) : (prefix || null);
    fail('UNSUPPORTED_PARAMETER', 400, safeParam);
  }
}

function pickDual(obj, camel, snake, prefix = '') {
  const hasCamel = Object.hasOwn(obj, camel) && obj[camel] !== undefined;
  const hasSnake = Object.hasOwn(obj, snake) && obj[snake] !== undefined;
  if (hasCamel && hasSnake) fail('INVALID_REQUEST', 400, prefix ? `${prefix}.${camel}` : camel);
  return hasCamel ? obj[camel] : hasSnake ? obj[snake] : undefined;
}

const validUtf8String = (value, maxBytes = PROMPT_MAX_BYTES) =>
  typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value, 'utf8') <= maxBytes;

/** Route-scoped model resolution strictly for /v1beta/models/*.
 * GET /v1/models and GET /v1beta/models remain strictly the 4 canonical IDs. */
export function resolveGeminiApiModel(rawModel, { notFoundStatus = 400 } = {}) {
  if (typeof rawModel !== 'string' || !rawModel.isWellFormed()) fail('UNKNOWN_MODEL', notFoundStatus, 'model');
  const trimmed = rawModel.trim(), bare = trimmed.startsWith('models/') ? trimmed.slice(7) : trimmed;
  if (!trimmed || trimmed.length > 135 || !MODEL_TOKEN_RE.test(bare)) fail('UNKNOWN_MODEL', notFoundStatus, 'model');
  const direct = canonicalModel(bare);
  if (NATIVE_MODELS.includes(direct)) return { canonicalModel: direct, responseModel: bare, isGeminiAlias: bare !== direct };
  if (GEMINI_FLASH_LITE_RE.test(bare)) return { canonicalModel: 'gemini-auto', responseModel: bare, isGeminiAlias: true };
  if (GEMINI_FLASH_RE.test(bare)) return { canonicalModel: 'gemini-helium', responseModel: bare, isGeminiAlias: true };
  if (GEMINI_PRO_RE.test(bare)) return { canonicalModel: 'gemini-neon', responseModel: bare, isGeminiAlias: true };
  fail('UNKNOWN_MODEL', notFoundStatus, 'model');
}

export function buildGeminiModelDescriptor(modelId) {
  const spec = MODEL_SPECS[modelId];
  if (!spec) fail('UNKNOWN_MODEL', 404, 'model');
  return {
    name: `models/${modelId}`, baseModelId: modelId, version: 'v1beta', displayName: spec.name,
    inputTokenLimit: modelId === 'gemini-auto' ? 128000 : 256000, outputTokenLimit: 65536,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'], thinking: true,
  };
}
export const listGeminiModelDescriptors = () => NATIVE_MODELS.map((id) => buildGeminiModelDescriptor(id));

function geminiRequestBudget(root, { maxImages = MAX_IMAGES } = {}) {
  if (!plainObject(root)) fail('INVALID_REQUEST');
  const imageLimit = resolveMaxImages(maxImages);
  let nodes = 0, bytes = 0, mediaBytes = 0, strippedBytes = 0, mediaCount = 0;
  const mediaSlots = new WeakMap(), strippedSlots = new WeakMap();
  const markStripped = (obj, field) => {
    let set = strippedSlots.get(obj);
    if (!set) { set = new Set(); strippedSlots.set(obj, set); }
    set.add(field);
  };
  const target = plainObject(root.generateContentRequest)
    ? root.generateContentRequest
    : plainObject(root.generate_content_request) ? root.generate_content_request : root;

  if (Array.isArray(target.contents)) {
    for (const item of target.contents.slice(0, MAX_MESSAGES)) {
      if (!plainObject(item) || !Array.isArray(item.parts) || item.parts.length > 1024) continue;
      for (const part of item.parts) {
        if (!plainObject(part)) continue;
        const inline = plainObject(part.inlineData) ? part.inlineData : plainObject(part.inline_data) ? part.inline_data : null;
        if (inline) {
          const rawMime = typeof inline.mimeType === 'string' ? inline.mimeType : typeof inline.mime_type === 'string' ? inline.mime_type : '';
          const mime = rawMime.trim().toLowerCase().split(';', 1)[0].trim();
          if (mime !== 'text/plain') {
            if (++mediaCount > imageLimit) fail('IMAGE_COUNT_EXCEEDED', 413);
            mediaSlots.set(inline, { key: 'data', kind: mime.startsWith('image/') ? 'image' : 'media' });
          }
        }
        if (item.role === 'model') {
          markStripped(part, 'thoughtSignature'); markStripped(part, 'thought_signature');
          if (part.thought === true) markStripped(part, 'text');
        }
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
      } else {
        if (len > PROMPT_MAX_BYTES) fail('REQUEST_TOO_LARGE', 413);
        if (slot === 'stripped') strippedBytes += len; else bytes += len;
      }
    } else if (value === null || value === undefined || typeof value === 'boolean') bytes += 4;
    else if (typeof value === 'number' && Number.isFinite(value)) bytes += 8;
    else {
      if ((!Array.isArray(value) && !plainObject(value)) || ancestors.has(value)) fail('INVALID_REQUEST');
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
          const keyLen = Buffer.byteLength(k, 'utf8');
          if (keyLen > 4096) fail('REQUEST_TOO_LARGE', 413);
          bytes += keyLen;
          const mediaSlot = mediaSlots.get(value);
          visit(child, depth + 1, mediaSlot?.key === k ? mediaSlot.kind : strippedSlots.get(value)?.has(k) ? 'stripped' : null);
        }
      }
      ancestors.delete(value);
    }
    if (bytes > REQUEST_MAX_NON_IMAGE_BYTES || mediaBytes > MAX_TOTAL_IMAGE_URL_BYTES || strippedBytes > MAX_STRIPPED_REASONING_BYTES) fail('REQUEST_TOO_LARGE', 413);
  };
  visit(root, 0);
}

/** Recursively converts Google `Schema` (uppercase `type`, `nullable`, protobuf int64 string
 * bounds, `propertyOrdering`, `example`) into standard JSON Schema for `compileToolPolicy` / `compileOutputSchema`. */
export function normalizeGeminiSchema(schema, { isOutputSchema = false } = {}) {
  const errCode = isOutputSchema ? 'UNSUPPORTED_OUTPUT_SCHEMA' : 'UNSUPPORTED_TOOL_SCHEMA';
  const ancestors = new Set();
  const walk = (node, depth = 0) => {
    if (depth > 32) fail(isOutputSchema ? 'OUTPUT_SCHEMA_SIZE_LIMIT' : 'TOOL_SIZE_LIMIT', 400);
    if (typeof node === 'boolean') return node;
    if (!plainObject(node) || ancestors.has(node)) fail(errCode, 400);
    ancestors.add(node);
    const out = {};
    let hasNullable = false, isNullable = false;

    for (const [rawKey, rawVal] of Object.entries(node)) {
      if (rawKey === 'example') continue;
      if (rawKey === 'propertyOrdering' || rawKey === 'property_ordering') {
        if (rawVal !== undefined && (!Array.isArray(rawVal) || rawVal.some((x) => typeof x !== 'string'))) fail(errCode, 400);
        continue;
      }
      if (rawKey === 'nullable') {
        if (typeof rawVal !== 'boolean') fail(errCode, 400);
        hasNullable = true; isNullable = rawVal;
        continue;
      }
      if (SCHEMA_INT64_BOUNDS.has(rawKey)) {
        const targetKey = SCHEMA_INT64_BOUNDS.get(rawKey);
        if (Object.hasOwn(out, targetKey)) fail(errCode, 400);
        const parsed = typeof rawVal === 'string' && /^\d+$/.test(rawVal) ? Number(rawVal) : rawVal;
        if (!Number.isSafeInteger(parsed) || parsed < 0 || typeof rawVal === 'boolean') fail(errCode, 400);
        out[targetKey] = parsed;
        continue;
      }
      const key = Object.hasOwn(SCHEMA_SNAKE_TO_CAMEL, rawKey) ? SCHEMA_SNAKE_TO_CAMEL[rawKey] : rawKey;
      if (key !== rawKey && Object.hasOwn(node, key)) fail(errCode, 400);

      if (key === 'type') {
        if (typeof rawVal === 'string') {
          if (rawVal === 'TYPE_UNSPECIFIED') continue;
          const lower = rawVal.toLowerCase();
          if (!SCHEMA_TYPES.has(lower)) fail(errCode, 400);
          out.type = lower;
        } else if (Array.isArray(rawVal) && rawVal.length > 0) {
          const mapped = rawVal.map((item) => {
            if (typeof item !== 'string') fail(errCode, 400);
            const lower = item.toLowerCase();
            if (!SCHEMA_TYPES.has(lower)) fail(errCode, 400);
            return lower;
          });
          if (new Set(mapped).size !== mapped.length) fail(errCode, 400);
          out.type = mapped;
        } else fail(errCode, 400);
      } else if (key === 'properties' || key === '$defs' || key === 'definitions' || key === 'patternProperties') {
        if (!plainObject(rawVal)) fail(errCode, 400);
        out[key] = Object.fromEntries(Object.entries(rawVal).map(([pName, pSchema]) => [pName, walk(pSchema, depth + 1)]));
      } else if (key === 'items' || key === 'additionalProperties' || key === 'additionalItems' || key === 'not' || key === 'if' || key === 'then' || key === 'else') {
        if (typeof rawVal === 'boolean') out[key] = rawVal;
        else if (key === 'items' && Array.isArray(rawVal)) out[key] = rawVal.map((c) => walk(c, depth + 1));
        else if (plainObject(rawVal)) out[key] = walk(rawVal, depth + 1);
        else fail(errCode, 400);
      } else if (key === 'anyOf' || key === 'oneOf' || key === 'allOf' || key === 'prefixItems') {
        if (!Array.isArray(rawVal)) fail(errCode, 400);
        out[key] = rawVal.map((c) => walk(c, depth + 1));
      } else out[key] = rawVal;
    }
    if (hasNullable && isNullable) {
      if (Array.isArray(out.enum) && out.enum.length > 0 && !out.enum.includes(null)) out.enum = [...out.enum, null];
      if (out.type !== undefined) {
        const list = Array.isArray(out.type) ? out.type : [out.type];
        out.type = list.includes('null') ? (list.length === 1 ? list[0] : list) : [...list, 'null'];
      } else if (Array.isArray(out.anyOf)) {
        if (!out.anyOf.some((entry) => plainObject(entry) && entry.type === 'null')) out.anyOf = [...out.anyOf, { type: 'null' }];
      } else if (out.properties || out.required || out.additionalProperties !== undefined || out.patternProperties) {
        out.type = ['object', 'null'];
      }
      out.nullable = true;
    }
    ancestors.delete(node);
    return out;
  };
  return walk(schema, 0);
}

function normalizeSystemInstruction(sys) {
  if (sys === undefined || sys === null) return null;
  if (typeof sys === 'string') {
    if (!validUtf8String(sys)) fail('INVALID_TEXT', 400, 'systemInstruction');
    return sys;
  }
  let partsList = sys;
  if (!Array.isArray(sys)) {
    if (!plainObject(sys)) fail('INVALID_SYSTEM_PROMPT', 400, 'systemInstruction');
    keys(sys, ['role', 'parts'], 'systemInstruction');
    if (sys.role !== undefined && sys.role !== 'system' && sys.role !== 'user') fail('UNSUPPORTED_ROLE', 400, 'systemInstruction.role');
    if (!Array.isArray(sys.parts)) fail('INVALID_SYSTEM_PROMPT', 400, 'systemInstruction.parts');
    partsList = sys.parts;
  }
  if (partsList.length > 1024) fail('INVALID_SYSTEM_PROMPT', 400, 'systemInstruction.parts');
  if (partsList.length === 0) return null;
  return partsList.map((part) => {
    if (!plainObject(part) || typeof part.text !== 'string') fail('UNSUPPORTED_CONTENT_TYPE', 400, 'systemInstruction.parts');
    keys(part, ['text'], 'systemInstruction.parts');
    if (!validUtf8String(part.text)) fail('INVALID_TEXT', 400, 'systemInstruction.parts.text');
    return part.text;
  }).join('\n\n');
}

function normalizeInlineDataPart(inline, prefix = 'contents.parts.inlineData') {
  if (!plainObject(inline)) fail('INVALID_INLINE_DATA', 400, prefix);
  keys(inline, ['mimeType', 'mime_type', 'data', 'displayName', 'display_name'], prefix);
  const rawMime = pickDual(inline, 'mimeType', 'mime_type', prefix);
  if (typeof rawMime !== 'string' || !rawMime.trim()) fail('INVALID_INLINE_DATA', 400, `${prefix}.mimeType`);
  const baseMime = rawMime.trim().toLowerCase().split(';', 1)[0].trim();
  const mime = baseMime === 'image/jpg' ? 'image/jpeg' : baseMime;
  const data = inline.data;
  if (typeof data !== 'string') fail('INVALID_INLINE_DATA', 400, `${prefix}.data`);

  const rawDisplayName = pickDual(inline, 'displayName', 'display_name', prefix);
  let safeName = null;
  if (rawDisplayName !== undefined && rawDisplayName !== null) {
    if (!validUtf8String(rawDisplayName, 255) || /[\u0000-\u001f\u007f]/.test(rawDisplayName)) {
      fail('INVALID_DOCUMENT_FILENAME', 400, `${prefix}.displayName`);
    }
    safeName = rawDisplayName.trim() || null;
  }

  if (mime === 'text/plain') {
    let decodedText = '';
    if (data.length > 0) {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || !hasCanonicalBase64Tail(data)) fail('INVALID_INLINE_DATA', 400, `${prefix}.data`);
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length !== (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)) fail('INVALID_INLINE_DATA', 400, `${prefix}.data`);
      if (bytes.length > PROMPT_MAX_BYTES) fail('PROMPT_TOO_LARGE', 413, `${prefix}.data`);
      try { decodedText = utf8Decoder.decode(bytes); } catch { fail('INVALID_INLINE_DATA', 400, `${prefix}.data`); }
      if (!decodedText.isWellFormed()) fail('INVALID_INLINE_DATA', 400, `${prefix}.data`);
    }
    return { type: 'text', text: safeName ? `[Document: ${safeName}]\n${decodedText}` : decodedText };
  }
  if (!data.length) fail('INVALID_INLINE_DATA', 400, `${prefix}.data`);
  if (mime.startsWith('image/')) return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}`, detail: 'auto' } };
  if (SUPPORTED_DOCUMENT_MIME_SET.has(mime)) return { type: 'file', file: { file_data: `data:${mime};base64,${data}`, ...(safeName ? { filename: safeName } : {}) } };
  if (mime.startsWith('audio/')) {
    if (!Object.hasOwn(AUDIO_MIME_TO_FORMAT, mime)) fail('UNSUPPORTED_AUDIO_FORMAT', 400, `${prefix}.mimeType`);
    return { type: 'input_audio', input_audio: { data, format: AUDIO_MIME_TO_FORMAT[mime] } };
  }
  if (mime.startsWith('video/')) return { type: 'video_url', video_url: { url: `data:${mime};base64,${data}` } };
  fail('UNSUPPORTED_MEDIA_FORMAT', 400, `${prefix}.mimeType`);
}

function normalizeGeminiToolsAndConfig(tools, toolConfig, toolLimits) {
  let nativeSearch = false, canonicalTools;
  if (tools !== undefined && tools !== null) {
    if (!Array.isArray(tools)) fail('INVALID_TOOLS', 400, 'tools');
    const fnDecls = [];
    for (const tool of tools) {
      if (!plainObject(tool)) fail('INVALID_TOOLS', 400, 'tools');
      for (const k of Object.keys(tool)) if (UNSUPPORTED_TOOL_KEYS.has(k)) fail('UNSUPPORTED_TOOL_TYPE', 400, `tools.${k}`);
      keys(tool, ['functionDeclarations', 'function_declarations', 'googleSearch', 'google_search'], 'tools');
      const decls = pickDual(tool, 'functionDeclarations', 'function_declarations', 'tools');
      const gs = pickDual(tool, 'googleSearch', 'google_search', 'tools');
      if (decls === undefined && gs === undefined) fail('INVALID_TOOLS', 400, 'tools');
      if (decls !== undefined && gs !== undefined) fail('NATIVE_SEARCH_TOOL_CONFLICT', 400, 'tools');
      if (gs !== undefined) {
        if (!plainObject(gs)) fail('INVALID_TOOLS', 400, 'tools.googleSearch');
        keys(gs, [], 'tools.googleSearch');
        nativeSearch = true;
      }
      if (decls !== undefined) {
        if (!Array.isArray(decls) || decls.length === 0) fail('INVALID_TOOLS', 400, 'tools.functionDeclarations');
        for (const fn of decls) {
          if (!plainObject(fn)) fail('INVALID_TOOL_DECLARATION', 400, 'tools.functionDeclarations');
          keys(fn, ['name', 'description', 'parameters', 'parametersJsonSchema', 'parameters_json_schema', 'response', 'responseJsonSchema', 'response_json_schema', 'behavior'], 'tools.functionDeclarations');
          if (typeof fn.name !== 'string' || !TOOL_NAME_RE.test(fn.name)) fail('INVALID_TOOL_DECLARATION', 400, 'tools.functionDeclarations.name');
          if (fn.description !== undefined && !validUtf8String(fn.description, 65536)) fail('INVALID_TOOL_DECLARATION', 400, 'tools.functionDeclarations.description');
          if (fn.behavior !== undefined && fn.behavior !== 'BLOCKING' && fn.behavior !== 'UNSPECIFIED') fail('UNSUPPORTED_PARAMETER', 400, 'tools.functionDeclarations.behavior');
          const jsonSchemaParams = pickDual(fn, 'parametersJsonSchema', 'parameters_json_schema', 'tools.functionDeclarations');
          if (fn.parameters !== undefined && jsonSchemaParams !== undefined) fail('INVALID_TOOL_DECLARATION', 400, 'tools.functionDeclarations.parameters');
          const respJsonSchema = pickDual(fn, 'responseJsonSchema', 'response_json_schema', 'tools.functionDeclarations');
          if (fn.response !== undefined && respJsonSchema !== undefined) fail('INVALID_TOOL_DECLARATION', 400, 'tools.functionDeclarations.response');
          const rawResp = fn.response ?? respJsonSchema;
          if (rawResp !== undefined) {
            try { compilePromptTools([{ type: 'function', function: { name: fn.name, parameters: stripSchemaAnnotations(normalizeGeminiSchema(rawResp)) } }], toolLimits); }
            catch (err) { fail(err?.code || 'UNSUPPORTED_TOOL_SCHEMA', 400, 'tools.functionDeclarations.response'); }
          }
          const rawParams = fn.parameters ?? jsonSchemaParams;
          fnDecls.push({
            type: 'function',
            function: {
              name: fn.name, ...(fn.description !== undefined ? { description: fn.description } : {}),
              parameters: rawParams !== undefined ? normalizeGeminiSchema(rawParams) : { type: 'object' },
            },
          });
        }
      }
    }
    if (nativeSearch && fnDecls.length > 0) fail('NATIVE_SEARCH_TOOL_CONFLICT', 400, 'tools');
    if (fnDecls.length > 0) canonicalTools = fnDecls;
  }

  let canonicalChoice;
  if (toolConfig !== undefined && toolConfig !== null) {
    if (!plainObject(toolConfig)) fail('UNSUPPORTED_TOOL_CHOICE', 400, 'toolConfig');
    keys(toolConfig, ['functionCallingConfig', 'function_calling_config'], 'toolConfig');
    const fcc = pickDual(toolConfig, 'functionCallingConfig', 'function_calling_config', 'toolConfig');
    if (fcc !== undefined && fcc !== null) {
      if (nativeSearch) fail('NATIVE_SEARCH_TOOL_CONFLICT', 400, 'toolConfig');
      if (!plainObject(fcc)) fail('UNSUPPORTED_TOOL_CHOICE', 400, 'toolConfig.functionCallingConfig');
      keys(fcc, ['mode', 'allowedFunctionNames', 'allowed_function_names'], 'toolConfig.functionCallingConfig');
      const rawMode = fcc.mode === undefined ? 'MODE_UNSPECIFIED' : fcc.mode;
      if (typeof rawMode !== 'string') fail('UNSUPPORTED_TOOL_CHOICE', 400, 'toolConfig.functionCallingConfig.mode');
      const mode = rawMode.toUpperCase();
      if (!['AUTO', 'VALIDATED', 'MODE_UNSPECIFIED', 'NONE', 'ANY'].includes(mode)) fail('UNSUPPORTED_TOOL_CHOICE', 400, 'toolConfig.functionCallingConfig.mode');

      const rawAllowed = pickDual(fcc, 'allowedFunctionNames', 'allowed_function_names', 'toolConfig.functionCallingConfig');
      let allowedNames = null;
      if (rawAllowed !== undefined && rawAllowed !== null) {
        if (!Array.isArray(rawAllowed) || rawAllowed.some((n) => typeof n !== 'string' || !TOOL_NAME_RE.test(n))) {
          fail('UNSUPPORTED_TOOL_CHOICE', 400, 'toolConfig.functionCallingConfig.allowedFunctionNames');
        }
        allowedNames = [...new Set(rawAllowed)];
        const declaredSet = new Set((canonicalTools ?? []).map((t) => t.function.name));
        for (const name of allowedNames) if (!declaredSet.has(name)) fail('UNDECLARED_TOOL', 400, 'toolConfig.functionCallingConfig.allowedFunctionNames');
      }

      if (mode === 'NONE') {
        if (allowedNames?.length) fail('UNSUPPORTED_TOOL_CHOICE', 400, 'toolConfig.functionCallingConfig.allowedFunctionNames');
        canonicalChoice = 'none';
      } else if (mode === 'ANY') {
        if (allowedNames !== null) {
          if (allowedNames.length === 0) fail('TOOLS_REQUIRED', 400, 'toolConfig.functionCallingConfig.allowedFunctionNames');
          if (allowedNames.length === 1) canonicalChoice = { type: 'function', function: { name: allowedNames[0] } };
          else {
            const keep = new Set(allowedNames);
            canonicalTools = (canonicalTools ?? []).filter((t) => keep.has(t.function.name));
            canonicalChoice = 'required';
          }
        } else canonicalChoice = 'required';
      } else {
        if (allowedNames?.length) {
          if (mode === 'AUTO') fail('UNSUPPORTED_TOOL_CHOICE', 400, 'toolConfig.functionCallingConfig.allowedFunctionNames');
          const keep = new Set(allowedNames);
          canonicalTools = (canonicalTools ?? []).filter((t) => keep.has(t.function.name));
        }
        canonicalChoice = 'auto';
      }
    }
  }
  return { nativeSearch, canonicalTools, canonicalChoice };
}

function normalizeGenerationConfig(genConfig, targetModel, { nativeSearch = false } = {}) {
  if (genConfig === undefined || genConfig === null) {
    return { thinkingLevel: undefined, reasoningEffort: undefined, includeGeminiThoughts: false, responseFormat: undefined, maxTokens: undefined };
  }
  if (!plainObject(genConfig)) fail('INVALID_REQUEST', 400, 'generationConfig');
  keys(genConfig, ALLOWED_GEN_CONFIG_KEYS, 'generationConfig');

  const candidateCount = pickDual(genConfig, 'candidateCount', 'candidate_count', 'generationConfig');
  if (candidateCount !== undefined && candidateCount !== null && (!Number.isSafeInteger(candidateCount) || candidateCount !== 1)) {
    fail('UNSUPPORTED_PARAMETER', 400, 'generationConfig.candidateCount');
  }
  let maxTokens;
  const rawMax = pickDual(genConfig, 'maxOutputTokens', 'max_output_tokens', 'generationConfig');
  if (rawMax !== undefined && rawMax !== null) {
    if (!Number.isSafeInteger(rawMax) || rawMax < 1) fail('INVALID_MAX_TOKENS', 400, 'generationConfig.maxOutputTokens');
    maxTokens = rawMax;
  }
  const checkRange = (v, min, max, p) => {
    if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max)) fail('UNSUPPORTED_PARAMETER', 400, p);
  };
  checkRange(genConfig.temperature, 0, 2, 'generationConfig.temperature');
  checkRange(pickDual(genConfig, 'topP', 'top_p', 'generationConfig'), 0, 1, 'generationConfig.topP');
  checkRange(pickDual(genConfig, 'presencePenalty', 'presence_penalty', 'generationConfig'), -2, 2, 'generationConfig.presencePenalty');
  checkRange(pickDual(genConfig, 'frequencyPenalty', 'frequency_penalty', 'generationConfig'), -2, 2, 'generationConfig.frequencyPenalty');
  const topK = pickDual(genConfig, 'topK', 'top_k', 'generationConfig');
  if (topK !== undefined && topK !== null && (!Number.isSafeInteger(topK) || topK < 0)) fail('UNSUPPORTED_PARAMETER', 400, 'generationConfig.topK');
  if (genConfig.seed !== undefined && genConfig.seed !== null && !Number.isSafeInteger(genConfig.seed)) fail('UNSUPPORTED_PARAMETER', 400, 'generationConfig.seed');

  const stopSeq = pickDual(genConfig, 'stopSequences', 'stop_sequences', 'generationConfig');
  if (stopSeq !== undefined && stopSeq !== null && (!Array.isArray(stopSeq) || stopSeq.length > 64 || stopSeq.some((s) => !validUtf8String(s, 1024)))) {
    fail('INVALID_STOP', 400, 'generationConfig.stopSequences');
  }
  const modalities = pickDual(genConfig, 'responseModalities', 'response_modalities', 'generationConfig');
  if (modalities !== undefined && modalities !== null && (!Array.isArray(modalities) || modalities.length !== 1 || typeof modalities[0] !== 'string' || modalities[0].toUpperCase() !== 'TEXT')) {
    fail('UNSUPPORTED_PARAMETER', 400, 'generationConfig.responseModalities');
  }
  const respLogprobs = pickDual(genConfig, 'responseLogprobs', 'response_logprobs', 'generationConfig');
  if (respLogprobs !== undefined && respLogprobs !== null && respLogprobs !== false) fail('UNSUPPORTED_PARAMETER', 400, 'generationConfig.responseLogprobs');
  if (genConfig.logprobs !== undefined && genConfig.logprobs !== null) fail('UNSUPPORTED_PARAMETER', 400, 'generationConfig.logprobs');

  let responseFormat;
  const responseMime = pickDual(genConfig, 'responseMimeType', 'response_mime_type', 'generationConfig');
  const responseSchema = pickDual(genConfig, 'responseSchema', 'response_schema', 'generationConfig');
  const responseJsonSchema = pickDual(genConfig, 'responseJsonSchema', 'response_json_schema', 'generationConfig');
  if (responseSchema !== undefined && responseJsonSchema !== undefined) fail('INVALID_RESPONSE_FORMAT', 400, 'generationConfig.responseSchema');
  const chosenSchema = responseSchema ?? responseJsonSchema;
  if (responseMime === undefined || responseMime === null || responseMime === 'text/plain') {
    if (chosenSchema !== undefined && chosenSchema !== null) fail('INVALID_RESPONSE_FORMAT', 400, 'generationConfig.responseMimeType');
  } else if (responseMime === 'application/json') {
    if (chosenSchema !== undefined && chosenSchema !== null) {
      if (!plainObject(chosenSchema)) fail('INVALID_RESPONSE_FORMAT', 400, 'generationConfig.responseSchema');
      responseFormat = { type: 'json_schema', json_schema: { name: 'gemini_response_schema', schema: normalizeGeminiSchema(chosenSchema, { isOutputSchema: true }) } };
    } else responseFormat = { type: 'json_object' };
  } else fail('INVALID_RESPONSE_FORMAT', 400, 'generationConfig.responseMimeType');

  let thinkingLevel, reasoningEffort, includeGeminiThoughts = false;
  const thinkingConfig = pickDual(genConfig, 'thinkingConfig', 'thinking_config', 'generationConfig');
  if (thinkingConfig !== undefined && thinkingConfig !== null) {
    if (!plainObject(thinkingConfig)) fail('INVALID_THINKING_CONFIG', 400, 'generationConfig.thinkingConfig');
    keys(thinkingConfig, ['includeThoughts', 'include_thoughts', 'thinkingBudget', 'thinking_budget', 'thinkingLevel', 'thinking_level'], 'generationConfig.thinkingConfig');
    const inc = pickDual(thinkingConfig, 'includeThoughts', 'include_thoughts', 'generationConfig.thinkingConfig');
    if (inc !== undefined && inc !== null) {
      if (typeof inc !== 'boolean') fail('INVALID_THINKING_CONFIG', 400, 'generationConfig.thinkingConfig.includeThoughts');
      includeGeminiThoughts = inc;
    }
    const rawLevel = pickDual(thinkingConfig, 'thinkingLevel', 'thinking_level', 'generationConfig.thinkingConfig');
    let fromLevel;
    if (rawLevel !== undefined && rawLevel !== null) {
      if (typeof rawLevel === 'string') {
        const upper = rawLevel.toUpperCase();
        if (upper !== 'THINKING_LEVEL_UNSPECIFIED') {
          if (!Object.hasOwn(THINKING_LEVEL_STRINGS, upper)) fail('INVALID_THINKING_LEVEL', 400, 'generationConfig.thinkingConfig.thinkingLevel');
          fromLevel = THINKING_LEVEL_STRINGS[upper];
        }
      } else if (Number.isSafeInteger(rawLevel)) {
        if (rawLevel === 3) fail('NATIVE_DEEP_THINK_UNSUPPORTED', 422, 'generationConfig.thinkingConfig.thinkingLevel');
        if (![0, 1, 2, 4].includes(rawLevel)) fail('INVALID_THINKING_LEVEL', 400, 'generationConfig.thinkingConfig.thinkingLevel');
        fromLevel = { level: rawLevel, effort: undefined };
      } else fail('INVALID_THINKING_LEVEL', 400, 'generationConfig.thinkingConfig.thinkingLevel');
    }
    const rawBudget = pickDual(thinkingConfig, 'thinkingBudget', 'thinking_budget', 'generationConfig.thinkingConfig');
    let fromBudget;
    if (rawBudget !== undefined && rawBudget !== null) {
      if (!Number.isSafeInteger(rawBudget) || rawBudget < -1 || rawBudget > 1_000_000) fail('INVALID_THINKING_BUDGET', 400, 'generationConfig.thinkingConfig.thinkingBudget');
      if (rawBudget === 0) fromBudget = { level: 0, effort: 'none' };
      else if (rawBudget > 0) {
        const effort = rawBudget <= 2048 ? 'low' : rawBudget <= 8192 ? 'medium' : 'high';
        fromBudget = { level: REASONING_EFFORT_LEVELS[effort], effort };
      }
    }
    if (fromLevel && fromBudget && fromLevel.level !== fromBudget.level) fail('CONFLICTING_THINKING_SETTINGS', 400, 'generationConfig.thinkingConfig');
    const chosen = fromLevel ?? fromBudget;
    if (chosen) {
      thinkingLevel = chosen.level; reasoningEffort = chosen.effort;
      if (thinkingLevel === 0) includeGeminiThoughts = false;
    }
  }

  if (ignoresThinkingInput(targetModel, { nativeTool: nativeSearch })) {
    thinkingLevel = undefined; reasoningEffort = undefined; includeGeminiThoughts = false;
  } else if (nativeSearch) includeGeminiThoughts = false;

  return { thinkingLevel, reasoningEffort, includeGeminiThoughts, responseFormat, maxTokens };
}

function validateSafetySettings(safetySettings) {
  if (safetySettings === undefined || safetySettings === null) return;
  if (!Array.isArray(safetySettings) || safetySettings.length > 64) fail('INVALID_SAFETY_SETTINGS', 400, 'safetySettings');
  for (const entry of safetySettings) {
    if (!plainObject(entry)) fail('INVALID_SAFETY_SETTINGS', 400, 'safetySettings');
    keys(entry, ['category', 'threshold', 'method'], 'safetySettings');
    if (typeof entry.category !== 'string' || !/^(?:HARM_CATEGORY_)?[A-Z0-9_]{1,96}$/i.test(entry.category)) fail('INVALID_SAFETY_SETTINGS', 400, 'safetySettings.category');
    if (typeof entry.threshold !== 'string' || !/^(?:HARM_BLOCK_THRESHOLD_UNSPECIFIED|BLOCK_[A-Z0-9_]+|OFF)$/i.test(entry.threshold)) fail('INVALID_SAFETY_SETTINGS', 400, 'safetySettings.threshold');
    if (entry.method !== undefined && (typeof entry.method !== 'string' || !/^(?:HARM_BLOCK_METHOD_UNSPECIFIED|SEVERITY|PROBABILITY)$/i.test(entry.method))) fail('INVALID_SAFETY_SETTINGS', 400, 'safetySettings.method');
  }
}

export function normalizeGeminiGenerateContentRequest(rawPayload, { model, pathModel, stream = false, countTokensOnly = false, allowRemoteImages = false, allowAutoModel = false, maxImages = MAX_IMAGES, nativeSearchMaxPromptBytes, toolLimits = undefined, defaultThinkingLevel } = {}) {
  if (!plainObject(rawPayload)) fail('INVALID_REQUEST');
  geminiRequestBudget(rawPayload, { maxImages });
  let payload = rawPayload;
  if (countTokensOnly && (Object.hasOwn(rawPayload, 'generateContentRequest') || Object.hasOwn(rawPayload, 'generate_content_request'))) {
    keys(rawPayload, ['generateContentRequest', 'generate_content_request']);
    payload = pickDual(rawPayload, 'generateContentRequest', 'generate_content_request');
    if (!plainObject(payload)) fail('INVALID_REQUEST', 400, 'generateContentRequest');
  }

  if (Object.hasOwn(payload, 'cachedContent') || Object.hasOwn(payload, 'cached_content')) fail('UNSUPPORTED_CACHED_CONTENT', 400, 'cachedContent');
  keys(payload, ALLOWED_TOP_KEYS);

  const effectivePathModel = pathModel ?? model;
  const resolvedModelInfo = effectivePathModel !== undefined && effectivePathModel !== null
    ? resolveGeminiApiModel(effectivePathModel) : resolveGeminiApiModel(payload.model);
  if (effectivePathModel !== undefined && effectivePathModel !== null && payload.model !== undefined && payload.model !== null &&
      resolveGeminiApiModel(payload.model).canonicalModel !== resolvedModelInfo.canonicalModel) {
    fail('INVALID_REQUEST', 400, 'model');
  }
  const { canonicalModel: resolvedModel, responseModel } = resolvedModelInfo;

  validateSafetySettings(pickDual(payload, 'safetySettings', 'safety_settings'));
  const systemText = normalizeSystemInstruction(pickDual(payload, 'systemInstruction', 'system_instruction'));
  const { nativeSearch, canonicalTools, canonicalChoice } = normalizeGeminiToolsAndConfig(payload.tools, pickDual(payload, 'toolConfig', 'tool_config'), toolLimits);
  const { thinkingLevel, reasoningEffort, includeGeminiThoughts, responseFormat, maxTokens } = normalizeGenerationConfig(
    pickDual(payload, 'generationConfig', 'generation_config'), resolvedModel, { nativeSearch },
  );
  if (nativeSearch && responseFormat) fail('NATIVE_SEARCH_RESPONSE_FORMAT_CONFLICT', 400, 'generationConfig.responseMimeType');
  if (!Array.isArray(payload.contents) || payload.contents.length === 0) fail('MESSAGES_REQUIRED', 400, 'contents');
  if (payload.contents.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'contents');

  const explicitCallIds = new Set();
  for (const item of payload.contents) {
    if (!plainObject(item) || !Array.isArray(item.parts)) continue;
    for (const part of item.parts) {
      const fc = plainObject(part) ? (plainObject(part.functionCall) ? part.functionCall : plainObject(part.function_call) ? part.function_call : null) : null;
      if (fc && typeof fc.id === 'string') {
        const norm = tryNormalizeCallId(fc.id);
        if (norm !== null) explicitCallIds.add(norm);
      }
    }
  }

  const canonicalMessages = systemText !== null ? [{ role: 'system', content: systemText }] : [];
  const seenCallIds = new Set(), pendingCalls = [];
  let synthSeq = 0;

  for (const item of payload.contents) {
    keys(item, ['role', 'parts'], 'contents');
    const role = item.role === undefined ? 'user' : item.role;
    if (role !== 'user' && role !== 'model' && role !== 'function') fail('UNSUPPORTED_ROLE', 400, 'contents.role');
    if (!Array.isArray(item.parts) || item.parts.length === 0 || item.parts.length > 1024) fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');

    if (role === 'model') {
      if (pendingCalls.length > 0) fail('PENDING_TOOL_CALLS', 400, 'contents');
      const textParts = [], toolCalls = [];
      let sawVisibleTextPart = false;
      for (const part of item.parts) {
        if (!plainObject(part)) fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');
        for (const k of Object.keys(part)) if (UNSUPPORTED_PART_KEYS.has(k)) fail('UNSUPPORTED_CONTENT_TYPE', 400, `contents.parts.${k}`);
        keys(part, ALLOWED_PART_KEYS, 'contents.parts');
        if (part.thought !== undefined && typeof part.thought !== 'boolean') fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts.thought');
        const sig = pickDual(part, 'thoughtSignature', 'thought_signature', 'contents.parts');
        if (sig !== undefined && sig !== null && !validUtf8String(sig)) fail('INVALID_TEXT', 400, 'contents.parts.thoughtSignature');

        const inline = pickDual(part, 'inlineData', 'inline_data', 'contents.parts');
        const fc = pickDual(part, 'functionCall', 'function_call', 'contents.parts');
        const fr = pickDual(part, 'functionResponse', 'function_response', 'contents.parts');
        if (inline !== undefined) fail('UNSUPPORTED_MEDIA_ROLE', 400, 'contents.parts.inlineData');
        if (fr !== undefined) fail('INVALID_TOOL_RESULT', 400, 'contents.parts.functionResponse');
        const unionCount = (part.text !== undefined ? 1 : 0) + (fc !== undefined ? 1 : 0);
        if (unionCount > 1) fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');

        if (part.thought === true) {
          if (fc !== undefined) fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');
          if (part.text !== undefined && !validUtf8String(part.text)) fail('INVALID_TEXT', 400, 'contents.parts.text');
          continue;
        }
        if (unionCount === 0) {
          if (sig !== undefined && sig !== null) continue;
          fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');
        }
        if (part.text !== undefined) {
          if (!validUtf8String(part.text)) fail('INVALID_TEXT', 400, 'contents.parts.text');
          sawVisibleTextPart = true;
          textParts.push(part.text);
        } else {
          if (!plainObject(fc)) fail('INVALID_TOOL_CALL', 400, 'contents.parts.functionCall');
          keys(fc, ['id', 'name', 'args'], 'contents.parts.functionCall');
          if (typeof fc.name !== 'string' || !TOOL_NAME_RE.test(fc.name)) fail('INVALID_TOOL_CALL', 400, 'contents.parts.functionCall.name');
          const argsObj = fc.args === undefined || fc.args === null ? {} : fc.args;
          if (!plainObject(argsObj)) fail('INVALID_TOOL_ARGUMENTS', 400, 'contents.parts.functionCall.args');

          let callId;
          if (fc.id !== undefined && fc.id !== null) {
            callId = normalizeToolCallId(fc.id, 'contents.parts.functionCall.id');
          } else do { callId = `call_gem_${++synthSeq}`; } while (explicitCallIds.has(callId) || seenCallIds.has(callId));
          if (seenCallIds.has(callId)) fail('INVALID_TOOL_CALL', 400, 'contents.parts.functionCall.id');
          seenCallIds.add(callId);
          pendingCalls.push({ id: callId, name: fc.name });
          toolCalls.push({ id: callId, type: 'function', function: { name: fc.name, arguments: JSON.stringify(argsObj) } });
        }
      }
      if (!sawVisibleTextPart && !toolCalls.length) continue;
      canonicalMessages.push({
        role: 'assistant', content: textParts.length > 0 ? textParts.join('') : (toolCalls.length > 0 ? null : ''),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else {
      const toolResultMsgs = [], userParts = [], reservedIds = new Set();
      for (const p of item.parts) {
        const cand = plainObject(p) ? (plainObject(p.functionResponse) ? p.functionResponse : plainObject(p.function_response) ? p.function_response : null) : null;
        if (cand && typeof cand.id === 'string') {
          const norm = tryNormalizeCallId(cand.id);
          if (norm !== null) reservedIds.add(norm);
        }
      }
      let seenUserContent = false;
      for (const part of item.parts) {
        if (!plainObject(part)) fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');
        for (const k of Object.keys(part)) if (UNSUPPORTED_PART_KEYS.has(k)) fail('UNSUPPORTED_CONTENT_TYPE', 400, `contents.parts.${k}`);
        keys(part, ALLOWED_PART_KEYS, 'contents.parts');
        if (part.thought === true || (part.thought !== undefined && typeof part.thought !== 'boolean')) fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts.thought');
        const sig = pickDual(part, 'thoughtSignature', 'thought_signature', 'contents.parts');
        if (sig !== undefined && sig !== null) fail('UNSUPPORTED_PARAMETER', 400, 'contents.parts.thoughtSignature');

        const inline = pickDual(part, 'inlineData', 'inline_data', 'contents.parts');
        const fc = pickDual(part, 'functionCall', 'function_call', 'contents.parts');
        const fr = pickDual(part, 'functionResponse', 'function_response', 'contents.parts');
        if (fc !== undefined) fail('INVALID_TOOL_CALL', 400, 'contents.parts.functionCall');
        if ((part.text !== undefined ? 1 : 0) + (inline !== undefined ? 1 : 0) + (fr !== undefined ? 1 : 0) !== 1) fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');

        if (fr !== undefined) {
          if (seenUserContent || !plainObject(fr)) fail('INVALID_TOOL_RESULT', 400, 'contents.parts.functionResponse');
          keys(fr, ['id', 'name', 'response'], 'contents.parts.functionResponse');
          if (typeof fr.name !== 'string' || !TOOL_NAME_RE.test(fr.name)) fail('INVALID_TOOL_RESULT', 400, 'contents.parts.functionResponse.name');
          if (!plainObject(fr.response)) fail('INVALID_TOOL_RESULT', 400, 'contents.parts.functionResponse.response');

          let matchIdx = -1;
          if (fr.id !== undefined && fr.id !== null) {
            const responseId = normalizeToolCallId(fr.id, 'contents.parts.functionResponse.id');
            matchIdx = pendingCalls.findIndex((c) => c.id === responseId);
            if (matchIdx < 0 || pendingCalls[matchIdx].name !== fr.name) fail('INVALID_TOOL_RESULT', 400, 'contents.parts.functionResponse');
          } else {
            matchIdx = pendingCalls.findIndex((c) => c.name === fr.name && !reservedIds.has(c.id));
            if (matchIdx < 0) matchIdx = pendingCalls.findIndex((c) => c.name === fr.name);
            if (matchIdx < 0) fail('INVALID_TOOL_RESULT', 400, 'contents.parts.functionResponse');
          }
          const [matched] = pendingCalls.splice(matchIdx, 1);
          const serialized = JSON.stringify(fr.response);
          if (Buffer.byteLength(serialized, 'utf8') > PROMPT_MAX_BYTES) fail('PROMPT_TOO_LARGE', 413);
          toolResultMsgs.push({ role: 'tool', tool_call_id: matched.id, content: serialized });
        } else {
          if (role === 'function') fail('INVALID_MESSAGE_CONTENT', 400, 'contents.parts');
          seenUserContent = true;
          if (part.text !== undefined) {
            if (!validUtf8String(part.text)) fail('INVALID_TEXT', 400, 'contents.parts.text');
            userParts.push({ type: 'text', text: part.text });
          } else userParts.push(normalizeInlineDataPart(inline));
        }
      }
      if (userParts.length > 0 && pendingCalls.length > 0) fail('PENDING_TOOL_CALLS', 400, 'contents');
      canonicalMessages.push(...toolResultMsgs);
      if (userParts.length > 0) canonicalMessages.push({ role: 'user', content: userParts });
    }
  }

  if (pendingCalls.length > 0) fail('PENDING_TOOL_CALLS', 400, 'contents');
  if (canonicalMessages.length > MAX_MESSAGES) fail('REQUEST_TOO_LARGE', 413, 'contents');

  const chatPayload = {
    model: resolvedModel, messages: canonicalMessages, stream: countTokensOnly ? false : Boolean(stream),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(nativeSearch ? { native_search: true } : {}),
    ...(canonicalTools !== undefined ? { tools: canonicalTools } : {}),
    ...(canonicalChoice !== undefined ? { tool_choice: canonicalChoice } : {}),
    ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    ...(responseFormat !== undefined ? { response_format: responseFormat } : {}),
  };
  const canonical = normalizeChatRequest(chatPayload, { allowAutoModel, maxImages, nativeSearchMaxPromptBytes, toolLimits, defaultThinkingLevel });
  return Object.defineProperties(canonical, {
    responseModel: { value: responseModel, enumerable: false },
    includeGeminiThoughts: { value: includeGeminiThoughts, enumerable: false },
  });
}
