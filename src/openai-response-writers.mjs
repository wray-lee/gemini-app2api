import crypto from 'node:crypto';
import { responsesCallFields } from './responses-tool-namespaces.mjs';
import { toResponsesUsage } from './openai-usage.mjs';

const thinkingHeaders = result => ({
  'X-Thinking-Level': String(result.thinkingLevel ?? ''),
  ...(result.requestedThinkingLevel === undefined || result.requestedThinkingLevel === null ? {} : { 'X-Requested-Thinking-Level': String(result.requestedThinkingLevel) }),
  ...(result.requestedReasoningEffort === undefined ? {} : { 'X-Reasoning-Effort': result.requestedReasoningEffort }),
  ...(result.ignoredTokenParameters?.length ? { 'X-Gemini-Token-Limit': 'not-enforced', 'X-Gemini-Ignored-Parameters': result.ignoredTokenParameters.join(', ') } : {}),
});
const jsonHeaders = result => ({ 'Content-Type': 'application/json', ...thinkingHeaders(result), ...(result.incomplete ? { 'X-Gemini-Incomplete': 'true' } : {}) });
const streamHeaders = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' };
const created = result => result.created ?? Math.floor(Date.now() / 1000);
const unique = prefix => prefix + crypto.randomBytes(12).toString('hex');

export const toChatAnnotations = (annotations = []) => annotations.map(a => ({
  type: 'url_citation',
  url_citation: { url: a.url, title: a.title, start_index: a.start_index, end_index: a.end_index },
}));

/** Completed or explicitly incomplete results; never label partial output completed. */
export function writeChatResponse(res, result, { stream = false, includeUsage = false } = {}) {
  const base = { id: result.id, object: stream ? 'chat.completion.chunk' : 'chat.completion', created: created(result), model: result.model, ...(result.requestedReasoningEffort === undefined ? {} : { reasoning_effort: result.requestedReasoningEffort }) };
  const finish = result.incomplete ? null : result.calls.length ? 'tool_calls' : 'stop';
  const chatAnnotations = !result.incomplete && Array.isArray(result.annotations) && result.annotations.length ? toChatAnnotations(result.annotations) : null;
  if (!stream) {
    const message = { role: 'assistant', content: result.calls.length && !result.content.length ? null : result.content };
    if (typeof result.reasoning_content === 'string' && result.reasoning_content.length) message.reasoning_content = result.reasoning_content;
    if (result.calls.length) message.tool_calls = result.calls;
    if (chatAnnotations) message.annotations = chatAnnotations;
    res.writeHead(200, jsonHeaders(result));
    res.end(JSON.stringify({ ...base, ...(result.nativeSearch ? { native_search: result.nativeSearch } : {}), ...(result.nativeYoutube ? { native_youtube: result.nativeYoutube } : {}), ...(result.incomplete ? { status: 'incomplete', incomplete_details: result.incompleteDetails, error: result.outputError } : {}), choices: [{ index: 0, message, finish_reason: finish }], usage: result.usage ?? null }));
    return;
  }
  res.writeHead(200, { ...streamHeaders, ...thinkingHeaders(result) });
  const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ ...base, ...(finish_reason && result.nativeSearch ? { native_search: result.nativeSearch } : {}), ...(finish_reason && result.nativeYoutube ? { native_youtube: result.nativeYoutube } : {}), choices: [{ index: 0, delta, finish_reason }], ...(includeUsage ? { usage: null } : {}) }) + '\n\n');
  send({ role: 'assistant' });
  if (typeof result.reasoning_content === 'string' && result.reasoning_content.length) send({ reasoning_content: result.reasoning_content });
  if (result.content) send({ content: result.content });
  result.calls.forEach((call, index) => send({ tool_calls: [{ index, ...call }] }));
  if (result.incomplete) { res.end('data: ' + JSON.stringify({ error: result.outputError, incomplete: true }) + '\n\n'); return; }
  send(chatAnnotations ? { annotations: chatAnnotations } : {}, finish);
  // Usage is a labelled local estimate when the provider reported none; the caller
  // request size and the delivered output are the only observables on this path.
  if (includeUsage) res.write('data: ' + JSON.stringify({ ...base, choices: [], usage: result.usage ?? null }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

export function writeResponsesResponse(res, result, { stream = false } = {}) {
  const output = [];
  const itemStatus = result.incomplete ? 'incomplete' : 'completed';
  const annotations = !result.incomplete && Array.isArray(result.annotations) ? result.annotations.map(a => ({ ...a })) : [];
  if (result.content.length) output.push({ id: unique('msg_'), type: 'message', status: itemStatus, role: 'assistant', content: [{ type: 'output_text', text: result.content, annotations, logprobs: [] }] });
  for (const call of result.calls) output.push({ id: unique('fc_'), type: 'function_call', status: itemStatus, ...responsesCallFields(call, result) });
  const response = { id: result.id.startsWith('resp_') ? result.id : 'resp_' + result.id.replace(/^chatcmpl-/, ''), object: 'response', created_at: created(result), status: itemStatus, error: result.outputError ?? null, incomplete_details: result.incompleteDetails ?? null, model: result.model, output, usage: toResponsesUsage(result.usage), parallel_tool_calls: result.parallelToolCalls ?? true, ...(result.nativeSearch ? { native_search: result.nativeSearch } : {}), ...(result.nativeYoutube ? { native_youtube: result.nativeYoutube } : {}), ...(result.requestedReasoningEffort === undefined ? {} : { reasoning: { effort: result.requestedReasoningEffort } }) };
  if (!stream) { res.writeHead(200, jsonHeaders(result)); res.end(JSON.stringify(response)); return; }
  res.writeHead(200, { ...streamHeaders, ...thinkingHeaders(result) });
  let sequence = 0;
  const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: sequence++, ...data }) + '\n\n');
  const initial = { ...response, status: 'in_progress', output: [] };
  send('response.created', { response: initial });
  send('response.in_progress', { response: initial });
  output.forEach((item, output_index) => {
    const locator = { item_id: item.id, output_index };
    send('response.output_item.added', { output_index, item: item.type === 'message' ? { ...item, status: 'in_progress', content: [] } : { ...item, status: 'in_progress', arguments: '' } });
    if (item.type === 'message') {
      const part = item.content[0], position = { ...locator, content_index: 0 };
      send('response.content_part.added', { ...position, part: { ...part, text: '', annotations: [] } });
      send('response.output_text.delta', { ...position, delta: part.text, logprobs: [] });
      if (!result.incomplete) {
        part.annotations.forEach((annotation, annotation_index) => send('response.output_text.annotation.added', { ...position, annotation_index, annotation }));
        send('response.output_text.done', { ...position, text: part.text, logprobs: [] });
        send('response.content_part.done', { ...position, part });
      }
    } else {
      send('response.function_call_arguments.delta', { ...locator, delta: item.arguments });
      if (!result.incomplete) send('response.function_call_arguments.done', { ...locator, name: item.name, arguments: item.arguments });
    }
    if (!result.incomplete) send('response.output_item.done', { output_index, item });
  });
  send(result.incomplete ? 'response.incomplete' : 'response.completed', { response });
  res.end();
}
