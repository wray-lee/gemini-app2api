/** Caller-owned PROMPT tool protocol, not native function calling.
 * A call requests caller execution; it is never evidence of execution.
 * Tool-call blocks outside quoted/ordinary code request execution, including examples.
 * Inline code references are text; legacy prose-prefixed opening blocks are supported.
 */
import crypto from 'node:crypto';
import { TOOL_LIMITS } from '../native-wire/consumer-tool-codec.mjs';
import { compilePromptTools, validatePromptToolArguments } from './prompt-tool-schema.mjs';

export const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
export class ProtocolError extends Error {
  constructor(code, status = 400, param = null) {
    super(status >= 500 || status === 429 || status === 499 ? 'Native response failed verification' : 'Unsupported or invalid request');
    this.code = code; this.status = status;
    this.param = typeof param === 'string' ? param : null;
    this.type = status === 429 ? 'rate_limit_error' : status >= 500 || status === 499 ? 'api_error' : 'invalid_request_error';
  }
}
export const protocolError = (code, status = 400, param = null) => new ProtocolError(code, status, param);
const fail = (code, status = 400, param = null) => { throw protocolError(code, status, param); };

export const TOOL_JSON_REASONS = Object.freeze([
  'multiple_root_values',
  'raw_newline_in_string',
  'control_char_in_string',
  'invalid_escape',
  'unexpected_token_after_string',
  'trailing_comma',
  'unterminated_json',
  'duplicate_key',
  'nonfinite_number',
  'invalid_surrogate',
  'limit_exceeded',
  'invalid_syntax',
]);

const JSON_SCALAR_RE = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
const HEX4_RE = /[0-9a-fA-F]{4}/y;

/** Bounded JSON parser: rejects duplicate keys, non-finite numbers and deep or
 * oversized trees, rather than silently overwriting ambiguous arguments. */
export function parseBoundedJson(text, { status = 400 } = {}) {
  const bad = (reason = 'invalid_syntax') => {
    const error = protocolError('INVALID_TOOL_JSON', status);
    error.toolProtocolReason = reason;
    throw error;
  };
  if (typeof text !== 'string') bad('invalid_syntax');
  if (Buffer.byteLength(text) > TOOL_LIMITS.bytes) bad('limit_exceeded');
  let pos = 0, nodes = 0;
  const ws = () => {
    while (pos < text.length) {
      const code = text.charCodeAt(pos);
      if (code === 32 || code === 9 || code === 10 || code === 13) pos++;
      else break;
    }
  };
  const string = () => {
    const start = pos++;
    while (pos < text.length) {
      const ch = text[pos++];
      if (ch === '"') {
        let result;
        try { result = JSON.parse(text.slice(start, pos)); } catch { bad('invalid_syntax'); }
        if (!result.isWellFormed()) bad('invalid_surrogate');
        return result;
      }
      if (ch === '\n' || ch === '\r') bad('raw_newline_in_string');
      if (ch.charCodeAt(0) < 0x20) bad('control_char_in_string');
      if (ch === '\\') {
        if (pos >= text.length) bad('unterminated_json');
        const esc = text[pos++];
        if (esc === 'u') {
          HEX4_RE.lastIndex = pos;
          if (!HEX4_RE.test(text)) bad('invalid_escape');
          pos += 4;
        } else if (!'"\\/bfnrt'.includes(esc)) {
          bad('invalid_escape');
        }
      }
    }
    bad('unterminated_json');
  };
  const value = depth => {
    if (++nodes > TOOL_LIMITS.nodes || depth > TOOL_LIMITS.depth) bad('limit_exceeded');
    ws();
    if (pos >= text.length) bad('unterminated_json');
    if (text[pos] === '"') return string();
    if (text[pos] === '{' || text[pos] === '[') {
      const object = text[pos++] === '{', result = object ? Object.create(null) : [];
      const end = object ? '}' : ']';
      ws();
      if (pos >= text.length) bad('unterminated_json');
      if (text[pos] === end) { pos++; return result; }
      for (;;) {
        ws();
        if (pos >= text.length) bad('unterminated_json');
        if (text[pos] === end) bad('trailing_comma');
        let key;
        if (object) {
          if (text[pos] !== '"') bad('invalid_syntax');
          key = string();
          if (Object.hasOwn(result, key)) bad('duplicate_key');
          ws();
          if (pos >= text.length) bad('unterminated_json');
          if (text[pos++] !== ':') bad('unexpected_token_after_string');
        }
        const childWasString = (() => { ws(); return text[pos] === '"'; })();
        const child = value(depth + 1);
        if (object) result[key] = child; else result.push(child);
        ws();
        if (pos >= text.length) bad('unterminated_json');
        const separator = text[pos++];
        if (separator === end) return result;
        if (separator !== ',') bad(childWasString ? 'unexpected_token_after_string' : 'invalid_syntax');
      }
    }
    JSON_SCALAR_RE.lastIndex = pos;
    const token = JSON_SCALAR_RE.exec(text);
    if (!token) bad('invalid_syntax');
    pos += token[0].length;
    const result = JSON.parse(token[0]);
    if (typeof result === 'number' && !Number.isFinite(result)) bad('nonfinite_number');
    return result;
  };
  const result = value(0);
  ws();
  if (pos !== text.length) {
    bad(text[pos] === '{' || text[pos] === '[' || text[pos] === ',' ? 'multiple_root_values' : 'invalid_syntax');
  }
  return result;
}

const compiledPolicyMeta = new WeakMap();
function readOnlyRegistry(map) {
  return Object.freeze({
    get size() { return map.size; },
    has: name => map.has(name),
    get: name => map.get(name),
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    [Symbol.iterator]: () => map[Symbol.iterator](),
  });
}

/** Caller prompt tools use bounded JSON Schema, not the native protobuf encoder.
 * PI unions, lengths, arrays, free objects and local definition refs are supported.
 * Strict is an inert client hint; caller execution and tool-choice checks remain.
 */
export function compileToolPolicy(tools = [], choice = 'auto', toolLimits = undefined) {
  let registry;
  try { registry = compilePromptTools(tools, toolLimits); }
  catch (error) { throw protocolError(error.code || 'INVALID_TOOLS', 400, error.param ?? null); }
  let forced = null;
  if (plainObject(choice)) {
    if (Object.keys(choice).some(k => !['type', 'function'].includes(k)) || choice.type !== 'function' || !plainObject(choice.function) || Object.keys(choice.function).some(k => k !== 'name') || typeof choice.function.name !== 'string') fail('UNSUPPORTED_TOOL_CHOICE');
    forced = choice.function.name;
    if (!registry.has(forced)) fail('UNDECLARED_TOOL');
  } else if (!['none', 'auto', 'required'].includes(choice)) fail('UNSUPPORTED_TOOL_CHOICE');
  if ((choice === 'required' || forced) && !registry.size) fail('TOOLS_REQUIRED');
  const frozenChoice = forced ? Object.freeze({ type: 'function', function: Object.freeze({ name: forced }) }) : choice;
  const serializedTools = JSON.stringify(tools);
  const policy = Object.freeze({
    registry: readOnlyRegistry(registry),
    choice: frozenChoice,
    forced,
    enabled: choice !== 'none' && registry.size > 0,
  });
  compiledPolicyMeta.set(policy, Object.freeze({ serializedTools }));
  return policy;
}

export function isCompiledToolPolicy(value) {
  return Boolean(value && typeof value === 'object' && compiledPolicyMeta.has(value));
}

export function getCompiledSerializedTools(policy) {
  return compiledPolicyMeta.get(policy)?.serializedTools ?? null;
}

export function validateToolCall(name, args, policy, { status = 502, historical = false } = {}) {
  if (historical) {
    // Replayed calls are caller-supplied history, not fresh execution requests.
    // Current declarations/choice/schema cannot retroactively authorize them.
    if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) fail('INVALID_TOOL_CALL', status);
    if (!plainObject(args)) fail('INVALID_TOOL_ARGUMENTS', status);
    try { validatePromptToolArguments(args, { type: 'object' }); }
    catch { fail('INVALID_TOOL_ARGUMENTS', status); }
    return;
  }
  if (!policy.enabled) fail('TOOL_CALL_NOT_ALLOWED', status);
  if (typeof name !== 'string' || !policy.registry.has(name)) fail('UNDECLARED_TOOL', status);
  if (policy.forced && name !== policy.forced) fail('TOOL_CHOICE_MISMATCH', status);
  if (!plainObject(args)) fail('INVALID_TOOL_ARGUMENTS', status);
  try { validatePromptToolArguments(args, policy.registry.get(name).parameters); }
  catch { fail('TOOL_ARGUMENT_SCHEMA_MISMATCH', status); }
}
export function validateToolCompletion(calls, policy) {
  if ((policy.choice === 'required' || policy.forced) && !calls.length) fail('TOOL_CHOICE_NOT_SATISFIED', 502);
}

export function buildToolInstruction(tools = [], choice = 'auto', { policy: precompiledPolicy } = {}) {
  const policy = isCompiledToolPolicy(precompiledPolicy) ? precompiledPolicy : compileToolPolicy(tools, choice);
  if (!policy.enabled) return 'Answer the latest user request now as the assistant. If caller tool results are present, use them to complete your answer; do not wait for another user message. Never invent tool outputs. Never emit transcript role markers such as [Caller tool result], [User], or [Assistant]. Tool calls are prohibited for this turn. Do not emit a tool_call fence. For literal examples use a json fence.';
  const serializedTools = compiledPolicyMeta.get(policy).serializedTools;
  return [
    '# Available Local Tools (caller-owned prompt protocol, NOT native function calling)',
    serializedTools,
    'CRITICAL: Upstream native/internal function-calling channels are DISABLED on this backend and WILL return `INVALID_ARGUMENT: function does not exist` internally.',
    'NEVER invoke declared tools via native/internal tool-calling channels during reasoning or generation. Even if an internal tool channel reports `function does not exist`, ignore that internal error—declared tools ARE available exclusively as plain UTF-8 Markdown text in your visible assistant reply.',
    'To REQUEST execution, emit a top-level fenced block in your visible assistant text on separate lines:',
    '```tool_call',
    '{"name":"declared_name","arguments":{}}',
    '```',
    'Arguments must be a JSON object matching the declared schema. Emit one strict UTF-8 JSON object per tool_call block with properly escaped strings (for multiple calls, use separate tool_call blocks, at most 32 per turn; no trailing commas or raw newlines in strings). Never invent tools or results.',
    'Only the caller executes tools. Wait for linked caller tool results before using results.',
    'After emitting your tool_call block(s), STOP your response immediately. Never emit, simulate, or echo [Caller tool result], [User], [Assistant], or any transcript role markers.',
    'A standalone top-level tool_call fence is reserved for actual requests; use json fences for literal examples. Inline references are text.',
    policy.forced ? `You MUST request only ${policy.forced}.` : policy.choice === 'required' ? 'You MUST request at least one declared tool.' : 'Request tools only when needed.',
  ].join('\n');
}

/** Single source of truth for serializing caller tool results with `tool_call_id`
 * first so `classifyCallerResultWire` detects echoed/hallucinated blocks identically
 * across both Full Replay and delta continuation turns. */
export function formatCallerToolResult({ toolCallId, content, callIndex = undefined, name = undefined }) {
  return '[Caller tool result]\n' + JSON.stringify({
    tool_call_id: toolCallId,
    ...(Number.isInteger(callIndex) ? { call_index: callIndex } : {}),
    ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
    content,
  });
}

/** Full replay only. Never truncate history (especially call/result links). */
export function flattenMessages(messages = [], { maxChars = 3_500_000 } = {}) {
  if (!Array.isArray(messages) || !messages.length) fail('MESSAGES_REQUIRED');
  const systems = [], transcript = [];
  for (const message of messages) {
    const content = message.content ?? '';
    if (typeof content !== 'string') fail('INVALID_MESSAGE_CONTENT');
    if (['system', 'developer'].includes(message.role)) { systems.push(content); continue; }
    if (message.role === 'user') transcript.push('[User]\n' + content);
    else if (message.role === 'assistant') {
      const calls = (message.tool_calls ?? []).map(call => ({ id: call.id, name: call.function.name, arguments: parseBoundedJson(call.function.arguments) }));
      transcript.push('[Assistant]\n' + content + (calls.length ? '\n[Prior markdown tool_call fence requests; not execution proof]\n' + JSON.stringify(calls) : ''));
    } else if (message.role === 'tool') {
      // JSON quoting prevents caller text from escaping delimiters; the caller is
      // still the source, not an assertion that the provider executed anything.
      transcript.push(formatCallerToolResult({ toolCallId: message.tool_call_id, content }));
    } else fail('UNSUPPORTED_ROLE');
  }
  if (!transcript.length) fail('NON_SYSTEM_MESSAGE_REQUIRED');
  const systemText = systems.join('\n\n'), userText = '[Conversation]\n' + transcript.join('\n\n');
  if (systemText.length + userText.length > maxChars) fail('PROMPT_TOO_LARGE', 413);
  return { systemText, userText };
}

const CALLER_RESULT_MARKER = '[Caller tool result]';

// Single source of truth for classifying an unquoted buffer against the internal
// `[Caller tool result]` + `{"tool_call_id":` wire format (supporting spaces, tabs, LF, and CRLF).
// Returns:
// - 'match'   : confirmed synthetic wire block prefix
// - 'pending' : valid prefix that could still become a 'match' with more bytes
// - 'none'    : definitely ordinary text (safe to stream immediately)
function classifyCallerResultWire(str, { jsonOnly = false } = {}) {
  let i = 0;
  const skipIndent = () => {
    let spaces = 0;
    while (i < str.length && spaces < 3 && str[i] === ' ') { i++; spaces++; }
  };
  const matchLiteral = literal => {
    const rem = str.length - i;
    if (rem <= 0) return 'pending';
    if (rem < literal.length) return literal.startsWith(str.slice(i)) ? 'pending' : 'none';
    if (!str.startsWith(literal, i)) return 'none';
    i += literal.length;
    return 'ok';
  };
  if (!jsonOnly) {
    skipIndent();
    if (i >= str.length) return 'pending';
    const m = matchLiteral(CALLER_RESULT_MARKER);
    if (m !== 'ok') return m;
    let sawSep = false;
    while (i < str.length && (str[i] === ' ' || str[i] === '\t')) { i++; sawSep = true; }
    if (i < str.length && str[i] === '\r') {
      i++;
      if (i === str.length) return 'pending';
      if (str[i] !== '\n') return 'none';
      i++;
      sawSep = true;
      skipIndent();
    } else if (i < str.length && str[i] === '\n') {
      i++;
      sawSep = true;
      skipIndent();
    }
    if (i === str.length) return 'pending';
    if (!sawSep) return 'none';
  } else {
    skipIndent();
    if (i >= str.length) return 'pending';
  }
  const j = matchLiteral('{"tool_call_id"');
  if (j !== 'ok') return j;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
  if (i === str.length) return 'pending';
  return str[i] === ':' ? 'match' : 'none';
}

// Returns the safe prefix length before a full or trailing partial CALLER_RESULT_MARKER.
// Because CALLER_RESULT_MARKER contains '[' only at index 0, any partial prefix at the end
// of `str` must start at the last '[' within the trailing slice.
function callerResultPreviewCut(str) {
  const full = str.indexOf(CALLER_RESULT_MARKER);
  if (full >= 0) return full;
  const lastBracket = str.lastIndexOf('[');
  if (lastBracket >= 0 && CALLER_RESULT_MARKER.startsWith(str.slice(lastBracket))) {
    return lastBracket;
  }
  return -1;
}

/** Bounded tool-fence splitter. Only complete JSON/name/schema-checked calls
 * become call events; preview exposes ordinary pending text, never a tool body.
 * Once at least one real tool_call has been emitted, any unquoted hallucinated
 * `[Caller tool result]` continuation and everything after it is suppressed so
 * the caller receives only the real tool calls. Even before any tool_call, an
 * unquoted wire-format `[Caller tool result]` + `{"tool_call_id":...}` block is
 * rejected as recoverable MALFORMED_TOOL_CALL when leading (no prior visible
 * text) or suppressed when trailing after real visible text. */
const URL_PREVIEW_TRIGGERS = ['http://', 'https://', 'www.', '[http://', '[https://', '[www.'];
const BLOCK_PREFIX_RE = /^(?: {4}|\t| {0,3}(?:>|[-+*][ \t]|\d+[.)][ \t]))/;
const TILDE_FENCE_OPEN_RE = /^ {0,3}~{3,}/;
const SPAN_OPEN_PREFIX = '[span_';
const SPAN_START_SUFFIX = 'start_span)';
const SPAN_END_SUFFIX = 'end_span)';
const MAX_SPAN_ID_DIGITS = 6;
function isAsciiAlnum(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}
export function matchGroundingSpanMarker(str, i) {
  const len = str.length;
  if (i >= len || str.charCodeAt(i) !== 91 /* '[' */) return { kind: 'none', length: 0 };
  const rem = len - i;
  const prefixCheck = rem < 6 ? rem : 6;
  for (let k = 1; k < prefixCheck; k++) {
    if (str.charCodeAt(i + k) !== SPAN_OPEN_PREFIX.charCodeAt(k)) return { kind: 'none', length: 0 };
  }
  if (rem <= 6) return { kind: 'partial', length: rem };
  let pos = i + 6;
  let digits = 0;
  while (pos < len && digits < MAX_SPAN_ID_DIGITS) {
    const c = str.charCodeAt(pos);
    if (c < 48 || c > 57) break;
    pos++;
    digits++;
  }
  if (digits === 0) return { kind: 'none', length: 0 };
  if (pos === len) return { kind: 'partial', length: len - i };
  if (str.charCodeAt(pos) !== 93 /* ']' */) return { kind: 'none', length: 0 };
  pos++;
  if (pos === len) return { kind: 'partial', length: len - i };
  if (str.charCodeAt(pos) !== 40 /* '(' */) return { kind: 'none', length: 0 };
  pos++;
  if (pos === len) return { kind: 'partial', length: len - i };
  const first = str.charCodeAt(pos);
  const suffix = first === 115 /* 's' */ ? SPAN_START_SUFFIX : first === 101 /* 'e' */ ? SPAN_END_SUFFIX : null;
  if (suffix === null) return { kind: 'none', length: 0 };
  const suffixRem = len - pos;
  const suffixCheck = suffixRem < suffix.length ? suffixRem : suffix.length;
  for (let k = 1; k < suffixCheck; k++) {
    if (str.charCodeAt(pos + k) !== suffix.charCodeAt(k)) return { kind: 'none', length: 0 };
  }
  if (suffixRem < suffix.length) return { kind: 'partial', length: len - i };
  return { kind: 'full', length: pos + suffix.length - i };
}
function matchUrlPreviewTrigger(str, i) {
  if (i > 0 && isAsciiAlnum(str.charCodeAt(i - 1))) return 'none';
  const rem = str.length - i;
  let partial = false;
  for (let t = 0; t < URL_PREVIEW_TRIGGERS.length; t++) {
    const trig = URL_PREVIEW_TRIGGERS[t];
    const len = rem < trig.length ? rem : trig.length;
    let k = 0;
    for (; k < len; k++) {
      let c = str.charCodeAt(i + k);
      if (c >= 65 && c <= 90) c += 32;
      if (c !== trig.charCodeAt(k)) break;
    }
    if (k === trig.length) return 'full';
    if (k === rem) partial = true;
  }
  return partial ? 'partial' : 'none';
}

const MAX_PRESERVED_SELF_LINKS = 512;

function matchAsciiPrefixLower(str, offset, prefix) {
  if (offset + prefix.length > str.length) return false;
  for (let k = 0; k < prefix.length; k++) {
    let c = str.charCodeAt(offset + k);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== prefix.charCodeAt(k)) return false;
  }
  return true;
}

/** O(N) scanner for Gemini App's Markdown URL auto-linker (`[url](url)`).
 * Skips escaped `\[`, enforces balanced parens, allows `http(s)://` on target
 * only when label starts with `www.`, and never backtracks quadratically. */
function scanSelfLinkedUrls(str, { onMatch = null, rewrite = false, preserveSelfLinks = null } = {}) {
  if (typeof str !== 'string' || !str.includes('](')) return str;
  let out = null, copyFrom = 0;
  for (let i = 0; i < str.length;) {
    if (str.charCodeAt(i) !== 91) { i++; continue; }
    let bs = 0;
    for (let k = i - 1; k >= 0 && str.charCodeAt(k) === 92; k--) bs++;
    if (bs & 1) { i++; continue; }
    const isHttps = matchAsciiPrefixLower(str, i + 1, 'https://');
    const isHttp = !isHttps && matchAsciiPrefixLower(str, i + 1, 'http://');
    const isWww = !isHttps && !isHttp && matchAsciiPrefixLower(str, i + 1, 'www.');
    if (!isHttps && !isHttp && !isWww) { i++; continue; }
    let depth = 0, closeIdx = -1, j = i + 1;
    for (; j < str.length; j++) {
      const code = str.charCodeAt(j);
      if (code === 93) {
        if (depth === 0 && j > i + 1 && j + 1 < str.length && str.charCodeAt(j + 1) === 40) closeIdx = j;
        break;
      }
      if (code <= 32 || code === 91) break;
      if (code === 40) depth++;
      else if (code === 41) { if (depth === 0) break; depth--; }
    }
    if (closeIdx === -1) { i = j > i ? (j < str.length && str.charCodeAt(j) === 91 ? j : j + 1) : i + 1; continue; }
    const label = str.slice(i + 1, closeIdx), tStart = closeIdx + 2;
    let tEnd = -1;
    if (str.startsWith(label, tStart) && str.charCodeAt(tStart + label.length) === 41) {
      tEnd = tStart + label.length + 1;
    } else if (isWww) {
      const sLen = matchAsciiPrefixLower(str, tStart, 'https://') ? 8 : matchAsciiPrefixLower(str, tStart, 'http://') ? 7 : 0;
      if (sLen > 0 && str.startsWith(label, tStart + sLen) && str.charCodeAt(tStart + sLen + label.length) === 41) {
        tEnd = tStart + sLen + label.length + 1;
      }
    }
    if (tEnd === -1) { i = closeIdx + 1; continue; }
    const full = str.slice(i, tEnd);
    if (onMatch) onMatch(full, label);
    if (rewrite && !(preserveSelfLinks && preserveSelfLinks.has(full))) {
      out = (out ?? '') + str.slice(copyFrom, i) + label;
      copyFrom = tEnd;
    }
    i = tEnd;
  }
  return !rewrite || out === null ? str : out + str.slice(copyFrom);
}

/** Collect literal `[url](url)` sequences from caller messages so Markdown edits stay exact. */
export function extractLiteralSelfLinks(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (!messages.length) return null;
  const preserved = new Set();
  const collect = text => {
    if (preserved.size >= MAX_PRESERVED_SELF_LINKS || typeof text !== 'string' || !text.includes('](')) return;
    scanSelfLinkedUrls(text, { onMatch: full => { if (preserved.size < MAX_PRESERVED_SELF_LINKS) preserved.add(full); } });
  };
  for (const msg of messages) {
    if (!msg || msg.role === 'assistant') continue;
    if (typeof msg.content === 'string') collect(msg.content);
    else if (Array.isArray(msg.content)) for (const p of msg.content) if (typeof p?.text === 'string') collect(p.text);
    if (preserved.size >= MAX_PRESERVED_SELF_LINKS) break;
  }
  return preserved.size > 0 ? preserved : null;
}

/** Recursively unwrap self-linked URLs inside parsed `tool_call` arguments. */
export function unlinkToolArgUrls(value, preserveSelfLinks = null) {
  if (typeof value === 'string') return scanSelfLinkedUrls(value, { rewrite: true, preserveSelfLinks });
  if (Array.isArray(value)) return value.map(item => unlinkToolArgUrls(item, preserveSelfLinks));
  if (!plainObject(value)) return value;
  const result = Object.create(null);
  for (const key of Object.keys(value)) result[key] = unlinkToolArgUrls(value[key], preserveSelfLinks);
  return result;
}

export function createToolCallSplitter({ newId = () => 'call_' + crypto.randomBytes(12).toString('hex'), policy = compileToolPolicy([]), onStripSpan = null, stripGroundingSpans = true, preserveSelfLinks = null } = {}) {
  let pending = '', scanned = 0, seen = 0, closed = false, suppressed = false, bytes = 0, consumedChars = 0;
  let mode = 'text', marker = '`', fenceLength = 3, toolBody = '', toolBytes = 0, headerBytes = 0, inlineTicks = 0;
  let hasVisibleContent = false, leadingWhitespace = '', heldMarkerLine = null, heldMarkerOffset = 0;
  const ids = new Set();
  const pushContent = (events, chunk) => {
    if (!chunk) return;
    if (!hasVisibleContent && seen === 0) {
      if (!chunk.trim().length) {
        leadingWhitespace += chunk;
        return;
      }
      hasVisibleContent = true;
      events.push({ type: 'content', text: leadingWhitespace + chunk });
      leadingWhitespace = '';
      return;
    }
    if (chunk.trim().length > 0) hasVisibleContent = true;
    events.push({ type: 'content', text: chunk });
  };
  const malformed = (reason, offset = undefined) => {
    const error = protocolError('MALFORMED_TOOL_CALL', 502);
    error.toolProtocolReason = reason;
    if (offset !== undefined) error.postFenceOffset = offset;
    throw error;
  };
  const handleZeroCallHallucination = offset => {
    heldMarkerLine = null;
    heldMarkerOffset = 0;
    if (!hasVisibleContent) {
      leadingWhitespace = '';
      malformed('hallucinated_caller_result', offset);
    }
    suppressed = true;
  };
  const emitCall = events => {
    const parsed = parseBoundedJson(toolBody.trim(), { status: 502 });
    if (!plainObject(parsed) || Object.keys(parsed).some(k => !['name', 'arguments'].includes(k)) || typeof parsed.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(parsed.name) || !plainObject(parsed.arguments)) fail('INVALID_TOOL_CALL', 502);
    parsed.arguments = unlinkToolArgUrls(parsed.arguments, preserveSelfLinks);
    validateToolCall(parsed.name, parsed.arguments, policy);
    if (++seen > TOOL_LIMITS.calls) fail('TOOL_CALL_LIMIT', 502);
    const id = newId();
    if (typeof id !== 'string' || !/^call_[A-Za-z0-9_-]{1,200}$/.test(id) || ids.has(id)) fail('INVALID_TOOL_CALL_ID', 502);
    ids.add(id);
    if (leadingWhitespace) {
      events.push({ type: 'content', text: leadingWhitespace });
      leadingWhitespace = '';
    }
    events.push({ type: 'call', call: { id, type: 'function', function: { name: parsed.name, arguments: JSON.stringify(parsed.arguments) } } });
  };
  const scanInlineText = (text, raw, eol, events, { interrupted = false, allowToolFence = true, persistTicks = true, rawOffset = 0 } = {}) => {
    let ticks = persistTicks ? inlineTicks : 0;
    let lastBacktickRun = null;
    let out = null;
    let copyFrom = 0;
    const sliceStripped = endIdx => (out !== null ? out + text.slice(copyFrom, endIdx) : text.slice(0, endIdx));
    for (let i = 0; i < text.length;) {
      if (seen > 0 && !ticks) {
        if (text.startsWith(CALLER_RESULT_MARKER, i)) {
          const prefix = sliceStripped(i);
          if (prefix) pushContent(events, prefix);
          suppressed = true;
          if (persistTicks) inlineTicks = 0;
          return;
        }
        if (interrupted && text[i] === '[' && CALLER_RESULT_MARKER.startsWith(text.slice(i))) {
          const prefix = sliceStripped(i);
          if (prefix) pushContent(events, prefix);
          if (persistTicks) inlineTicks = 0;
          return;
        }
      }
      if (text[i] === '\\' && !ticks) {
        i += 2;
        while (text[i] === '`' && text[i - 1] === '`') i++;
        continue;
      }
      if (stripGroundingSpans && !ticks && text.charCodeAt(i) === 91 /* '[' */) {
        const span = matchGroundingSpanMarker(text, i);
        if (span.kind === 'full') {
          out = (out ?? '') + text.slice(copyFrom, i);
          if (typeof onStripSpan === 'function') onStripSpan(rawOffset + i, rawOffset + i + span.length);
          i += span.length;
          copyFrom = i;
          continue;
        }
        if (interrupted && span.kind === 'partial') {
          const prefix = sliceStripped(i);
          if (prefix) pushContent(events, prefix);
          if (persistTicks) inlineTicks = 0;
          return;
        }
      }
      if (interrupted && !ticks && matchUrlPreviewTrigger(text, i) !== 'none') {
        const prefix = sliceStripped(i);
        if (prefix) pushContent(events, prefix);
        if (persistTicks) inlineTicks = 0;
        return;
      }
      if (text[i] !== '`') { i++; continue; }
      let end = i; while (text[end] === '`') end++;
      const length = end - i;
      // Historical successful responses may append an actual block after prose.
      // It still needs an exact label/newline and cannot be inside inline code.
      if (allowToolFence && !ticks && length >= 3 && eol && /^[ \t]*tool_call[ \t]*$/.test(text.slice(end))) {
        const prefix = sliceStripped(i);
        if (prefix) pushContent(events, prefix);
        mode = 'tool'; fenceLength = length; headerBytes = Buffer.byteLength(text.slice(i) + eol);
        if (persistTicks) inlineTicks = 0;
        return;
      }
      if (!ticks) {
        if (!persistTicks || interrupted) {
          if (lastBacktickRun === null) {
            lastBacktickRun = new Map();
            for (let j = i; j < text.length;) {
              if (text[j] !== '`') { j++; continue; }
              let runEnd = j;
              while (text[runEnd] === '`') runEnd++;
              lastBacktickRun.set(runEnd - j, j);
              j = runEnd;
            }
          }
          if ((lastBacktickRun.get(length) ?? -1) >= end) ticks = length;
        } else {
          ticks = length;
        }
      } else if (ticks === length) ticks = 0;
      i = end;
    }
    if (persistTicks) inlineTicks = ticks;
    pushContent(events, out !== null ? (out + text.slice(copyFrom) + eol) : raw);
  };
  const inlineText = (text, raw, eol, events, interrupted = false, lineStartOffset = 0) => {
    if (BLOCK_PREFIX_RE.test(text)) {
      inlineTicks = 0;
      scanInlineText(text, raw, eol, events, { interrupted, allowToolFence: false, persistTicks: false, rawOffset: lineStartOffset });
      return;
    }
    if (!text.trim()) inlineTicks = 0;
    scanInlineText(text, raw, eol, events, { interrupted, allowToolFence: true, persistTicks: true, rawOffset: lineStartOffset });
  };
  const line = (raw, final, events, lineStartOffset = consumedChars, interrupted = false) => {
    if (suppressed) return;
    const eol = /\r?\n$/.exec(raw)?.[0] ?? '';
    const text = eol ? raw.slice(0, -eol.length) : raw;
    if (heldMarkerLine !== null) {
      if (mode === 'text' && !inlineTicks && seen === 0 && classifyCallerResultWire(text, { jsonOnly: true }) === 'match') {
        handleZeroCallHallucination(heldMarkerOffset);
        return;
      }
      pushContent(events, heldMarkerLine);
      heldMarkerLine = null;
      heldMarkerOffset = 0;
    }
    // Prefix-only matching avoids backtracking across long untrusted lines.
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(text);
    const run = opening?.[1], info = opening ? text.slice(opening[0].length) : '';
    if (mode === 'tool') {
      if (run?.[0] === '`' && run.length >= fenceLength) {
        // JSON/name/schema validation, not incidental Markdown suffix layout,
        // authorizes the call. Never scan the suffix again as another request.
        try {
          emitCall(events);
        } catch (err) {
          if (err && typeof err === 'object') err.postFenceOffset = lineStartOffset + opening[0].length;
          throw err;
        }
        mode = 'text'; toolBody = ''; toolBytes = 0; inlineTicks = 0;
        if (info.trim()) {
          scanInlineText(info, info + eol, eol, events, { interrupted, allowToolFence: false, persistTicks: false, rawOffset: lineStartOffset + opening[0].length });
        } else if (eol) pushContent(events, eol);
        return;
      }
      if (run?.[0] === '`' && info.trim()) malformed('closing_fence');
      toolBody += raw; toolBytes += Buffer.byteLength(raw);
      if (toolBytes > TOOL_LIMITS.bytes + 4) fail('TOOL_SIZE_LIMIT', 502);
      return;
    }
    if (mode === 'ordinary') {
      pushContent(events, raw);
      if (run?.[0] === marker && run.length >= fenceLength && /^[ \t]*$/.test(info)) mode = 'text';
      return;
    }
    if (!opening || (run[0] === '`' && info.includes('`'))) {
      if (seen === 0 && !inlineTicks) {
        const wireState = classifyCallerResultWire(raw);
        if (wireState === 'match') {
          handleZeroCallHallucination(lineStartOffset);
          return;
        }
        if (!final && wireState === 'pending' && eol) {
          heldMarkerLine = raw;
          heldMarkerOffset = lineStartOffset;
          return;
        }
      }
      inlineText(text, raw, eol, events, interrupted, lineStartOffset); return;
    }
    const label = info.trim();
    if (label === 'tool_call' && run[0] === '`') {
      if (final && !eol) fail('TRUNCATED_TOOL_CALL', 502);
      mode = 'tool'; inlineTicks = 0; fenceLength = run.length; headerBytes = Buffer.byteLength(raw);
      return;
    }
    if (label.startsWith('tool_call')) malformed('opening_fence');
    if (final && !eol && label && 'tool_call'.startsWith(label)) fail('TRUNCATED_TOOL_CALL', 502);
    mode = 'ordinary'; inlineTicks = 0; marker = run[0]; fenceLength = run.length;
    pushContent(events, raw);
  };
  const drain = (final, { interrupted = false } = {}) => {
    const events = []; let consumed = 0, from = scanned;
    const runLine = (raw, isFinal, lineStartOffset, isInterrupted = false) => {
      try { line(raw, isFinal, events, lineStartOffset, isInterrupted); }
      catch (err) {
        if (err && typeof err === 'object' && err.postFenceOffset === undefined) {
          err.postFenceOffset = lineStartOffset + raw.length;
        }
        throw err;
      }
    };
    for (;;) {
      const end = pending.indexOf('\n', from);
      if (end < 0) break;
      const lineStartOffset = consumedChars + consumed;
      runLine(pending.slice(consumed, end + 1), false, lineStartOffset);
      consumed = end + 1; from = consumed;
      if (suppressed) { consumedChars += consumed; pending = ''; scanned = 0; return events; }
    }
    if (consumed) { consumedChars += consumed; pending = pending.slice(consumed); }
    scanned = pending.length;
    if (!final && !suppressed && mode === 'text' && !inlineTicks && seen === 0 && pending) {
      if (heldMarkerLine !== null) {
        if (classifyCallerResultWire(pending, { jsonOnly: true }) === 'match') {
          handleZeroCallHallucination(heldMarkerOffset);
          if (suppressed) { consumedChars += pending.length; pending = ''; scanned = 0; return events; }
        } else if (classifyCallerResultWire(pending) === 'match') {
          pushContent(events, heldMarkerLine);
          heldMarkerLine = null;
          heldMarkerOffset = 0;
          handleZeroCallHallucination(consumedChars);
          if (suppressed) { consumedChars += pending.length; pending = ''; scanned = 0; return events; }
        }
      } else if (classifyCallerResultWire(pending) === 'match') {
        handleZeroCallHallucination(consumedChars);
        if (suppressed) { consumedChars += pending.length; pending = ''; scanned = 0; return events; }
      }
    }
    if (final && pending) {
      // On transport interruption (not a normal completed EOF), never release an unresolved
      // `[Caller tool result]` wire prefix or held marker line as visible content.
      // (For `seen > 0`, `inlineText()` handles per-character backtick-aware partial-marker trimming.)
      if (interrupted && mode === 'text' && !inlineTicks && seen === 0) {
        if (heldMarkerLine !== null) {
          if (classifyCallerResultWire(pending, { jsonOnly: true }) !== 'none') {
            heldMarkerLine = null;
            heldMarkerOffset = 0;
            pending = ''; scanned = 0;
            return events;
          }
          // heldMarkerLine is confirmed prose; still guard pending if it starts a new wire prefix.
          if (classifyCallerResultWire(pending) !== 'none') {
            pushContent(events, heldMarkerLine);
            heldMarkerLine = null;
            heldMarkerOffset = 0;
            pending = ''; scanned = 0;
            return events;
          }
        } else if (classifyCallerResultWire(pending) !== 'none') {
          pending = ''; scanned = 0;
          return events;
        }
      }
      if (pending) {
        const lineStartOffset = consumedChars;
        runLine(pending, true, lineStartOffset, interrupted);
        consumedChars += pending.length;
        pending = ''; scanned = 0;
        if (suppressed) return events;
      }
    }
    if (final && heldMarkerLine !== null) {
      if (!interrupted) pushContent(events, heldMarkerLine);
      heldMarkerLine = null;
      heldMarkerOffset = 0;
    }
    if (final && leadingWhitespace) {
      if (!interrupted) events.push({ type: 'content', text: leadingWhitespace });
      leadingWhitespace = '';
    }
    if (mode === 'tool') {
      if (headerBytes + toolBytes + Buffer.byteLength(pending) > TOOL_LIMITS.bytes) fail('TOOL_SIZE_LIMIT', 502);
      if (final) fail('TRUNCATED_TOOL_CALL', 502);
    }
    return events;
  };
  // Incremental O(n) preview scanner matching scanInlineText()'s backtick, escape,
  // URL-hold, and grounding-span-stripping rules. Resets automatically whenever pending
  // advances to a new line (consumedChars changes).
  // `pTickHoldOut` conservatively holds URL triggers and grounding span markers inside
  // an unclosed backtick span until a confirmed closing backtick run arrives so preview()
  // agrees with both closed inline code and unclosed interrupted/list-line parsing.
  let pLineOffset = -1, pIdx = 0, pTicks = 0, pHoldOut = -1, pTickHoldOut = -1, pRunStart = -1, pEscTicks = false, pOut = '', pBlockReset = false;
  const resetPreview = (ticks) => {
    pLineOffset = consumedChars;
    pIdx = 0;
    pTicks = ticks;
    pHoldOut = -1;
    pTickHoldOut = -1;
    pRunStart = -1;
    pEscTicks = false;
    pOut = '';
  };
  const safePendingPreview = str => {
    if (TILDE_FENCE_OPEN_RE.test(str)) return str;
    if (pLineOffset !== consumedChars) {
      pBlockReset = BLOCK_PREFIX_RE.test(str);
      resetPreview(pBlockReset ? 0 : inlineTicks);
    } else if (!pBlockReset && inlineTicks > 0 && BLOCK_PREFIX_RE.test(str)) {
      pBlockReset = true;
      resetPreview(0);
    }
    if (pHoldOut >= 0) return pOut.slice(0, pHoldOut);
    if (pEscTicks) {
      const start = pIdx;
      while (pIdx < str.length && str[pIdx] === '`') pIdx++;
      if (pIdx > start) pOut += str.slice(start, pIdx);
      if (pIdx === str.length) return pOut;
      pEscTicks = false;
    }
    if (pRunStart >= 0) {
      while (pIdx < str.length && str[pIdx] === '`') pIdx++;
      const length = pIdx - pRunStart;
      const atLineOpen = pRunStart <= 3 && /^ *$/.test(str.slice(0, pRunStart));
      if (length >= 3 && (atLineOpen || !pTicks)) {
        pHoldOut = atLineOpen ? 0 : pOut.length;
        pRunStart = -1;
        return pOut.slice(0, pHoldOut);
      }
      if (pIdx === str.length) {
        if (pTickHoldOut >= 0) return pOut.slice(0, pTickHoldOut);
        if (atLineOpen) return '';
        if (!pTicks) return pOut;
        return pOut + str.slice(pRunStart, pIdx);
      }
      pOut += str.slice(pRunStart, pIdx);
      if (!pTicks) pTicks = length;
      else if (pTicks === length) { pTicks = 0; pTickHoldOut = -1; }
      pRunStart = -1;
    }
    let i = pIdx;
    while (i < str.length) {
      if (str[i] === '\\' && !pTicks) {
        if (i + 1 >= str.length) { pIdx = i; return pOut + '\\'; }
        let next = i + 2;
        if (str[i + 1] === '`') {
          while (next < str.length && str[next] === '`') next++;
          pOut += str.slice(i, next);
          pIdx = next;
          if (next === str.length) { pEscTicks = true; return pOut; }
          i = next;
          continue;
        }
        pOut += str.slice(i, next);
        i = next;
        pIdx = i;
        continue;
      }
      if (str[i] !== '`') {
        if (!pTicks) {
          if (stripGroundingSpans && str.charCodeAt(i) === 91 /* '[' */) {
            const span = matchGroundingSpanMarker(str, i);
            if (span.kind === 'full') {
              i += span.length;
              pIdx = i;
              continue;
            }
            if (span.kind === 'partial') {
              pIdx = i;
              return pOut;
            }
          }
          const urlMatch = matchUrlPreviewTrigger(str, i);
          if (urlMatch === 'full') { pHoldOut = pOut.length; pIdx = i; return pOut; }
          if (urlMatch === 'partial') { pIdx = i; return pOut; }
        } else {
          if (stripGroundingSpans && str.charCodeAt(i) === 91 /* '[' */) {
            const span = matchGroundingSpanMarker(str, i);
            if (span.kind === 'partial') {
              pIdx = i;
              return pTickHoldOut >= 0 ? pOut.slice(0, pTickHoldOut) : pOut;
            }
            if (span.kind === 'full') {
              if (pTickHoldOut < 0) pTickHoldOut = pOut.length;
              pOut += str.slice(i, i + span.length);
              i += span.length;
              pIdx = i;
              continue;
            }
          }
          if (pTickHoldOut < 0) {
            const urlMatch = matchUrlPreviewTrigger(str, i);
            if (urlMatch === 'full') { pTickHoldOut = pOut.length; }
            else if (urlMatch === 'partial') { pIdx = i; return pOut; }
          }
        }
        pOut += str[i];
        i++; pIdx = i; continue;
      }
      let end = i;
      while (end < str.length && str[end] === '`') end++;
      const length = end - i;
      const atLineOpen = i <= 3 && /^ *$/.test(str.slice(0, i));
      if (length >= 3 && (atLineOpen || !pTicks)) {
        pHoldOut = atLineOpen ? 0 : pOut.length;
        pIdx = end;
        return pOut.slice(0, pHoldOut);
      }
      if (end === str.length) {
        pRunStart = i;
        pIdx = end;
        if (pTickHoldOut >= 0) return pOut.slice(0, pTickHoldOut);
        if (atLineOpen) return '';
        if (!pTicks) return pOut;
        return pOut + str.slice(i, end);
      }
      pOut += str.slice(i, end);
      if (!pTicks) pTicks = length;
      else if (pTicks === length) { pTicks = 0; pTickHoldOut = -1; }
      i = end;
      pIdx = i;
    }
    return pTickHoldOut >= 0 ? pOut.slice(0, pTickHoldOut) : pOut;
  };
  return {
    push(text) {
      if (closed) fail('SPLITTER_CLOSED', 502);
      if (typeof text !== 'string' || (bytes += Buffer.byteLength(text)) > 8 * 1024 * 1024) fail('RESPONSE_TOO_LARGE', 502);
      if (suppressed) return [];
      pending += text;
      return drain(false);
    },
    flush({ interrupted = false } = {}) {
      if (closed) fail('SPLITTER_CLOSED', 502);
      closed = true;
      if (suppressed) return [];
      return drain(true, { interrupted });
    },
    preview() {
      if (suppressed || mode === 'tool') return '';
      if (mode === 'ordinary') return pending;
      if (heldMarkerLine !== null) {
        if (classifyCallerResultWire(pending, { jsonOnly: true }) !== 'none') return '';
        const safe = (!inlineTicks && classifyCallerResultWire(pending) !== 'none') ? '' : safePendingPreview(pending);
        return (!hasVisibleContent && seen === 0) ? (leadingWhitespace + heldMarkerLine + safe) : (heldMarkerLine + safe);
      }
      if (!pending.trim() && pending.length <= 3) return '';
      if (!hasVisibleContent && seen === 0 && !pending.trim()) return '';
      let safe = safePendingPreview(pending);
      if (seen > 0) {
        const cut = callerResultPreviewCut(safe);
        if (cut >= 0) safe = safe.slice(0, cut);
      } else if (!inlineTicks && classifyCallerResultWire(pending) !== 'none') {
        return '';
      }
      if (!hasVisibleContent && seen === 0) {
        if (!safe.trim()) return '';
        return leadingWhitespace + safe;
      }
      return safe;
    },
    get toolCallCount() { return seen; },
    get suppressed() { return suppressed; },
    get state() { return suppressed ? 'suppressed' : mode === 'tool' ? 'tool_fence' : mode === 'ordinary' ? 'ordinary_fence' : 'text'; },
  };
}

/** Strips upstream `[span_N](start_span|end_span)` markers using the exact same
 * createToolCallSplitter grammar so stripped text and UTF-16 offset ranges can
 * never diverge from live turn output. */
export function stripGroundingSpanMarkers(source) {
  if (typeof source !== 'string' || !source.includes(SPAN_OPEN_PREFIX)) {
    return { text: typeof source === 'string' ? source : '', strippedRanges: [] };
  }
  const strippedRanges = [];
  const splitter = createToolCallSplitter({
    onStripSpan(start, end) {
      strippedRanges.push([start, end]);
    },
  });
  const events = [...splitter.push(source), ...splitter.flush()];
  let text = '';
  for (const ev of events) {
    if (ev.type === 'content') text += ev.text;
  }
  return { text, strippedRanges };
}
