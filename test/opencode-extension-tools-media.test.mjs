import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import {
  installIsolatedOpenCodeHome,
  loadV1PluginFetch,
  makeFrame,
  makeOAuthCred,
  makeOkTurn,
  makeTurnFromFrames,
  postChat,
} from './helpers/opencode-extension-helpers.mjs';

installIsolatedOpenCodeHome();

const READ_FILE_TOOL = [{
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  },
}];

const LOOKUP_TOOL = [{
  type: 'function',
  function: {
    name: 'lookup',
    description: 'Lookup key',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
}];

test('OpenCode auth.loader emits streaming SSE tool_calls cleanly', async () => {
  const { loaded } = await loadV1PluginFetch({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () =>
      makeOkTurn('Checking file.\n```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```'),
  });

  const toolRes = await postChat(loaded.fetch, {
    model: 'gemini-neon',
    stream: true,
    tools: READ_FILE_TOOL,
    messages: [{ role: 'user', content: 'Use read_file on README.md' }],
  });
  assert.equal(toolRes.status, 200);
  const toolSse = await toolRes.text();
  assert.match(toolSse, /"tool_calls":\[/);
  assert.match(toolSse, /"name":"read_file"/);
  assert.match(toolSse, /"finish_reason":"tool_calls"/);
});

test('OpenCode fetch: post_tool stall delivers validated tool_calls cleanly, salvages valid Call #1 on Call #2 INVALID_TOOL_JSON, and caps uncommitted tool_protocol recovery at 2 retries', async () => {
  const validCall = '```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```\n';
  const badCall = '```tool_call\n{"name":"lookup","arguments":{"key":"line1\nline2"}}\n```\n';
  const validAuth = makeOAuthCred({ refresh: 'r-tool', access: 'a-tool' });

  // 1. post_tool stall MUST finish cleanly with finish_reason: 'tool_calls'
  const { loaded: stallLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(validCall) };
          throw Object.assign(new Error('post_tool timeout'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 });
        })(),
      }),
    },
    validAuth,
  );
  const stallRes = await postChat(stallLoaded.fetch, {
    model: 'gemini-neon',
    stream: true,
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: 'Run lookup' }],
  });
  assert.equal(stallRes.status, 200);
  const stallWire = await stallRes.text();
  assert.match(stallWire, /"name":"lookup"/);
  assert.match(stallWire, /"finish_reason":"tool_calls"/);
  assert.doesNotMatch(stallWire, /NATIVE_TURN_TIMEOUT/);

  // 2. Multi-call tail salvage: Frame 1 commits valid Call #1, Frame 2 appends broken Call #2 (INVALID_TOOL_JSON)
  const { loaded: salvageLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () =>
        makeTurnFromFrames([
          { type: 'frame', bytes: makeFrame(validCall) },
          { type: 'frame', bytes: makeFrame(validCall + badCall) },
        ]),
    },
    validAuth,
  );
  const salvageRes = await postChat(salvageLoaded.fetch, {
    model: 'gemini-neon',
    stream: true,
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: 'Run two lookups' }],
  });
  assert.equal(salvageRes.status, 200);
  const salvageWire = await salvageRes.text();
  assert.match(salvageWire, /"name":"lookup"/);
  assert.match(salvageWire, /"finish_reason":"tool_calls"/);
  assert.doesNotMatch(salvageWire, /INVALID_TOOL_JSON/);

  // 3. Uncommitted INVALID_TOOL_JSON retries up to 2 times (3 attempts total) and injects targeted reason hint
  let attempts = 0;
  const seenPrompts = [];
  const { loaded: recoverLoaded } = await loadV1PluginFetch(
    {
      refreshNativeCredential: async () => ({ accessToken: 'a-tool', expiresInSeconds: 3600 }),
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_tok, opts) => {
        attempts++;
        seenPrompts.push(opts.messages.map((msg) => msg.content).join('\n'));
        return makeOkTurn(attempts < 3 ? badCall : validCall);
      },
    },
    validAuth,
  );
  const recoverRes = await postChat(recoverLoaded.fetch, {
    model: 'gemini-neon',
    stream: false,
    tools: LOOKUP_TOOL,
    messages: [{ role: 'user', content: 'Run lookup' }],
  });
  assert.equal(recoverRes.status, 200);
  assert.equal(attempts, 3);
  assert.match(seenPrompts[1], /encode all newlines.*\\n/i);
  assert.equal((await recoverRes.json()).choices[0].message.tool_calls[0].function.name, 'lookup');
});

test('OpenCode REQUEST_DEADLINE: post-deferred-tool-call timeout releases valid tool_calls without trailing error event', async () => {
  const toolJson = '```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```\n';
  const salvageFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-salvage', subscriptionTier: 'pro' }),
    timeoutMs: 80,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame(toolJson, { complete: false }) };
        await new Promise(() => {});
      })(),
    }),
  });
  const salvageRes = await postChat(salvageFetch, {
    model: 'gemini-neon',
    stream: true,
    tools: READ_FILE_TOOL,
    messages: [{ role: 'user', content: 'Use read_file on README.md' }],
  });
  assert.equal(salvageRes.status, 200);
  const sseText = await salvageRes.text();
  assert.match(sseText, /"tool_calls":\[/);
  assert.match(sseText, /"name":"read_file"/);
  assert.match(sseText, /"finish_reason":"tool_calls"/);
  assert.match(sseText, /"incomplete":true/);
  assert.doesNotMatch(sseText, /"error":\{/, 'salvaged tool_calls on REQUEST_DEADLINE must not emit a trailing error event');
  assert.match(sseText, /data: \[DONE\]/);
});

test('OpenCode media normalization: uploads 5-modality mixed attachments in order, reuses blob cache, and preserves strict validation', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const wav = 'UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAAAAAAA';
  const mp4 = 'AAAAFGZ0eXBpc29tAAAAAAAAAAA=';
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n').toString('base64');
  const audio = `data:audio/wav;base64,${wav}`;
  const video = `data:video/mp4;base64,${mp4}`;
  const image = (url) => ({ type: 'image_url', image_url: { url } });
  const file = (file_data, filename = 'sample') => ({ type: 'file', file: { file_data, filename } });
  const uploads = [];
  const turns = [];
  const customFetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken: 'tok-media', subscriptionTier: 'pro' }),
    uploadImages: async (_token, items) => {
      uploads.push(items.map((i) => i.data.toString('base64')));
      return items.map(({ mimeType }, i) => ({ mimeType, blobId: `blob-${i}` }));
    },
    openTurn: (_tok, options) => {
      turns.push(options);
      return makeOkTurn('OK');
    },
  });
  const send = (content) =>
    postChat(customFetch, { model: 'gemini-neon', messages: [{ role: 'user', content }], stream: false });

  for (const [a, vPart] of [
    [{ type: 'input_audio', input_audio: { data: wav, format: 'wav' } }, { type: 'video_url', video_url: { url: video } }],
    [{ type: 'audio_url', audio_url: { url: audio } }, image(video)],
    [file(audio), file(video)],
    [image(audio), { type: 'video_url', video_url: video }],
  ]) {
    const res = await send([
      { type: 'text', text: 'hi' },
      image(`data:image/png;base64,${png}`),
      a,
      vPart,
      file(`data:application/pdf;base64,${pdf}`, 'report.pdf'),
    ]);
    const json = await res.json();
    assert.equal(res.status, 200, `${a.type}/${vPart.type}: ${json.error?.code}`);
    assert.equal(res.headers.get('x-gemini-prefix-cache'), 'seed');
    assert.ok(
      json.usage.prompt_tokens > 258 && json.usage.prompt_tokens < 516,
      `estimated image tokens should count images only (got ${json.usage.prompt_tokens})`,
    );
    assert.deepEqual(uploads, [[png, wav, mp4, pdf]]);
    assert.deepEqual(
      turns.at(-1).images,
      ['image/png', 'audio/wav', 'video/mp4', 'application/pdf'].map((mimeType, i) => ({ mimeType, blobId: `blob-${i}` })),
    );
    assert.match(turns.at(-1).messages[0].content, /audio-2\.wav[\s\S]*video-3\.mp4/);
  }

  const pdfDataUrl = `data:application/pdf;base64,${pdf}`;
  for (const detail of ['high', 'low']) {
    const wrappedRes = await send([{ type: 'image_url', image_url: { url: pdfDataUrl, detail } }]);
    assert.equal(wrappedRes.status, 200, `image_url PDF wrapper with detail=${detail} must succeed`);
  }
  assert.equal((await send([{ type: 'image_url', image_url: { url: pdfDataUrl, detail: 'original' } }])).status, 400);

  for (const bad of [
    { type: 'audio_url', audio_url: { url: 'https://example.invalid/audio.wav' } },
    file(`data:audio/wav;base64,${mp4}`),
    image(`data:video/mp4;base64,${wav}`),
    { type: 'file', file: { file_data: audio, file_id: 'unexpected' } },
    { type: 'file', file: { file_data: audio, filename: 'bad\u0000name.wav' } },
    { type: 'file', file: { file_data: audio, filename: '   ' } },
    { type: 'input_audio', input_audio: { data: audio } },
    { type: 'input_audio', input_audio: { data: audio, format: 'toString' } },
    { type: 'input_audio', input_audio: { data: audio, format: '  wav  ' } },
  ]) {
    const res = await send([bad]);
    assert.equal(res.status, 400, `expected 400 for invalid media part: ${JSON.stringify(bad)}`);
  }
  assert.equal(turns.length, 6);
  assert.equal(uploads.length, 1);
});
