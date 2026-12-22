import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';
import { createGeminiAppOpenCodePlugin } from '../../extensions/opencode/plugin.js';
import { VIRTUAL_BASE_URL } from '../../extensions/opencode/models.js';
import { createGeminiAppOpenClawPlugin } from '../../extensions/openclaw/index.js';

export const LONG_SYSTEM_BRIEF =
  'System architectural guidelines: ' + 'Keep responses crisp and verified. '.repeat(60);

export const PI_TEST_MODEL = {
  id: 'gemini-neon',
  provider: 'gemini-app',
  api: 'gemini-app-api',
};

export const OPENCLAW_TEST_MODEL = {
  id: 'gemini-neon',
  provider: 'gemini-app',
  api: 'openai-completions',
};

export const contFrame = (convId, token = 'tok_opaque_1') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

export const thoughtBlock = (thought) =>
  m(12, m(1, Buffer.from(thought, 'utf8')));

export const responseFrame = (
  text,
  {
    convId = null,
    mode = 3,
    thinking = 2,
    attribution = 'Used 4 Neon High model',
    completed = true,
    thought = null,
  } = {},
) =>
  m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([
      m(1, Buffer.from('rc_resp_1')),
      ...(text !== null ? [m(2, m(1, Buffer.from(text, 'utf8')))] : []),
      ...(thought ? [thoughtBlock(thought)] : []),
    ])),
    ...(convId ? [m(2, Buffer.concat([m(1, Buffer.from(convId, 'utf8')), m(2, Buffer.from('req_1'))]))] : []),
    ...(completed ? [v(9, 1)] : []),
    ...(attribution ? [m(30, Buffer.from(attribution, 'utf8'))] : []),
    v(41, mode),
    v(42, thinking),
  ])));

export function gateControl() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function makeTurn(genFn, onCancel = () => {}) {
  return {
    cancel: onCancel,
    events: genFn(),
  };
}

export function okTurn(text, { convId, token = 'tok_opaque_1', ...frameOpts } = {}) {
  return makeTurn(async function* () {
    yield { type: 'frame', bytes: contFrame(convId, token) };
    yield { type: 'frame', bytes: responseFrame(text, { convId, ...frameOpts }) };
    yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
  });
}

export async function drainStream(stream) {
  for await (const _ of stream) {}
  return typeof stream.result === 'function' ? stream.result() : undefined;
}

export function makeOAuthCred(id, { refresh, access, expiresInMs = 3600_000 } = {}) {
  return {
    type: 'oauth',
    refresh: refresh ?? `r-${id}`,
    access: access ?? `a-${id}`,
    expires: Date.now() + expiresInMs,
  };
}

export function supersededAuthError(message = 'Credential superseded') {
  return Object.assign(new Error(message), { code: 'OAUTH_ACCOUNT_CHANGED', status: 401 });
}

export async function postOpenCodeChat(fetchFn, bodyOrMessages, { baseUrl = VIRTUAL_BASE_URL, headers = {} } = {}) {
  const payload = Array.isArray(bodyOrMessages)
    ? { model: 'gemini-neon', stream: false, messages: bodyOrMessages }
    : { model: 'gemini-neon', stream: false, ...bodyOrMessages };
  return fetchFn(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

export async function createOpenCodeLoaded({
  env,
  tier = 'pro',
  pluginOpts,
  loaderOpts = { options: { prefixCache: true } },
  getAuth,
  openTurn,
} = {}) {
  const plugin = createGeminiAppOpenCodePlugin({
    ...(env ? { env } : {}),
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier }),
    openTurn,
  });
  const hooks = await plugin({}, ...(pluginOpts !== undefined ? [pluginOpts] : []));
  const loaded = await hooks.auth.loader(
    getAuth ?? (async () => makeOAuthCred('oc-test')),
    loaderOpts,
  );
  return { plugin, hooks, loaded };
}

export function createMockOpenCodeV2Host(conn) {
  let providerInfo = null;
  const host = {
    integration: {
      transform: async (fn) => {
        fn({
          update: () => {},
          remove: () => {},
          method: { list: () => [], update: () => {}, remove: () => {} },
        });
        return { dispose: async () => {} };
      },
      reload: async () => {},
      connection: {
        active: async () => ({ type: 'credential', id: 'cred-v2-1' }),
        resolve: async () => structuredClone(conn),
      },
    },
    provider: {
      transform: async (fn) => {
        fn({
          add: (entry) => {
            providerInfo = structuredClone(entry.info);
          },
        });
        return { dispose: async () => {} };
      },
      reload: async () => {},
    },
    model: {
      transform: async () => ({ dispose: async () => {} }),
      reload: async () => {},
    },
    event: {
      subscribe: ({ signal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            await delay(10);
          }
        },
      }),
    },
  };
  return { host, getProviderInfo: () => providerInfo };
}

export function registerOpenClawProvider({ env = {}, pluginConfig, continuationCache, openTurn }) {
  const providers = [];
  createGeminiAppOpenClawPlugin({
    env,
    ...(continuationCache ? { continuationCache } : {}),
    openTurn,
  }).register({
    ...(pluginConfig !== undefined ? { pluginConfig } : {}),
    registerProvider: (p) => providers.push(p),
    registerCommand: () => {},
  });
  return providers[0];
}
