import http2 from 'node:http2';
import { tools } from '../gateway-fixture.mjs';
import { frameGrpcMessage } from '../../native-wire/robin-current.mjs';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';

export const recoveryInput = {
  model: 'gemini-argon',
  messages: [{ role: 'user', content: 'Continue the synthetic lookup task.' }],
  tools,
};

export const recoveryHeaders = { 'X-Session-ID': 'automatic_continuity' };
export const recoveryOptions = { accountCount: 4, allowFailover: false, allowAutomaticRecovery: true };
export const badToolCall = '```tool_call\nnot json\n```';
export const badToolLine = `${badToolCall}\n`;

export const resetError = () => Object.assign(Error('Synthetic reset'), { code: 'NATIVE_STREAM_RESET', status: 502 });
export const quotaError = () => Object.assign(Error('Synthetic quota'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 });
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const sendRecovery = (f, body = recoveryInput, headers = recoveryHeaders) =>
  f.api('/v1/chat/completions', { method: 'POST', body, headers });

export const incompleteFrame = (text) => m(1003, m(1, Buffer.concat([
  m(1, m(2, m(1, Buffer.from(text)))),
  m(30, Buffer.from('Used 4 Neon High model')),
  v(9, 0), v(41, 3), v(42, 2),
])));

export const snapshotFrame = (text, { id = 'rev-id-1', complete = false, mode = 3 } = {}) => ({
  type: 'frame',
  bytes: m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from(id)), m(2, m(1, Buffer.from(text)))])),
    m(30, Buffer.from(mode === 3 ? 'Used 4 Neon High model' : 'Used 4 Flash model')),
    v(9, Number(complete)), v(41, mode), v(42, 2),
  ]))),
});

export function openGenTurn(genFn, { cancel, getSafeStatus } = {}) {
  return {
    events: genFn(),
    ...(getSafeStatus ? { getSafeStatus } : {}),
    cancel: cancel ?? (() => {}),
  };
}

export async function createH2TestServer(t, onRequest) {
  const sessions = new Set();
  const openStreams = [];
  const server = http2.createServer();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  server.on('stream', (stream) => {
    stream.on('error', () => {});
    stream.resume();
    stream.on('end', () => onRequest(stream, { openStreams, frameGrpcMessage }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const s of openStreams) try { s.close(); } catch {}
    for (const s of sessions) try { s.destroy(); } catch {}
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    server,
    port: server.address().port,
    connect: () => http2.connect(`http://127.0.0.1:${server.address().port}`),
  };
}

export function parseSseJsonEvents(wire) {
  return wire.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)));
}

export function parseStreamedToolCalls(wire) {
  const calls = new Map();
  for (const event of parseSseJsonEvents(wire)) {
    for (const tc of event.choices?.[0]?.delta?.tool_calls ?? []) {
      const entry = calls.get(tc.index) ?? { name: '', args: '' };
      if (tc.function?.name) entry.name += tc.function.name;
      if (tc.function?.arguments) entry.args += tc.function.arguments;
      calls.set(tc.index, entry);
    }
  }
  return [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => ({ name: v.name, key: JSON.parse(v.args).key }));
}
