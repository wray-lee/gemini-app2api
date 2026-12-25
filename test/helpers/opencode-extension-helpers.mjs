import { after, before } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';
import { createGeminiAppOpenCodePlugin } from '../../extensions/opencode/plugin.js';
import {
  createGeminiAppOpenCodeV2Plugin,
  OPENCODE_V2_OAUTH_METHOD_ID,
  BRIDGE_TOKEN_HEADER,
} from '../../extensions/opencode/v2.js';
import { PROVIDER_ID, VIRTUAL_BASE_URL } from '../../extensions/opencode/models.js';
import { MODEL_SPECS } from '../../src/openai-contract.mjs';

export {
  PROVIDER_ID,
  VIRTUAL_BASE_URL,
  OPENCODE_V2_OAUTH_METHOD_ID,
  BRIDGE_TOKEN_HEADER,
  MODEL_SPECS,
};

// Plus accounts keep helium and auto (Neon and Carbon are excluded on Free and Plus).
export const MODEL_IDS_FOR_PLUS = Object.keys(MODEL_SPECS).filter(
  (id) => id !== 'gemini-neon' && id !== 'gemini-carbon',
);

const ENV_ISOLATION_KEYS = [
  'HOME',
  'USERPROFILE',
  'GEMINI_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'GEMINI_OPENCODE_ACCEPT_TERMS',
  'GEMINI_OPENCODE_STREAM_THOUGHTS',
  'GEMINI_OPENCODE_TIMEOUT_MS',
  'GEMINI_OPENCODE_OUTPUT_LIMIT',
  'GEMINI_OPENCODE_MODEL_OUTPUT_LIMITS',
  'GEMINI_OPENCODE_PREFIX_CACHE',
  'GEMINI_OPENCODE_AUTO_DELETE_CONVERSATIONS',
  'OPENCODE_GEMINI_REQUEST_GZIP',
  'OPENCODE_GEMINI_CONNECT_TIMEOUT_MS',
  'GEMINI_APP_CHECK_UPDATES',
];

/**
 * Isolates process HOME/USERPROFILE/GEMINI_HOME and OpenCode env flags for a
 * test file so tests never read host `~/.gemini` or host env overrides.
 */
export function installIsolatedOpenCodeHome() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-opencode-home-'));
  const prevEnv = new Map();

  before(() => {
    for (const key of ENV_ISOLATION_KEYS) {
      prevEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.GEMINI_HOME = path.join(homeDir, '.gemini');
    process.env.XDG_CONFIG_HOME = path.join(homeDir, '.config');
    process.env.XDG_CACHE_HOME = path.join(homeDir, '.cache');
  });

  after(() => {
    for (const [key, val] of prevEnv) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  return homeDir;
}

export function makeFrame(
  text,
  { mode = 3, thinking = 2, attribution = 'Used 4 Neon High model', complete = true, id = 'resp-1' } = {},
) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from(id)), m(2, m(1, Buffer.from(text)))])),
        v(9, Number(complete)),
        m(30, Buffer.from(attribution)),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
}

export function makeThoughtFrame({
  thought = null,
  text = null,
  complete = false,
  mode = 3,
  thinking = 2,
  attribution = 'Used 4 Neon High model',
  id = 'resp-oc-think',
} = {}) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(
          1,
          Buffer.concat([
            m(1, Buffer.from(id)),
            ...(text !== null ? [m(2, m(1, Buffer.from(text)))] : []),
            ...(thought !== null ? [m(12, m(1, Buffer.from(thought)))] : []),
          ]),
        ),
        v(9, Number(complete)),
        m(30, Buffer.from(attribution)),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
}

export const floatField = (number, value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeFloatLE(value);
  return Buffer.concat([Buffer.from([number * 8 + 5]), bytes]);
};

export const usagePayload = (rows) =>
  m(
    3,
    Buffer.concat(
      rows.map(({ label, percent, resetsAtSeconds }) =>
        m(
          2,
          Buffer.concat([
            ...(resetsAtSeconds ? [m(1, v(1, resetsAtSeconds))] : []),
            ...(typeof percent === 'number' ? [floatField(2, percent)] : []),
            m(3, Buffer.from(label)),
          ]),
        ),
      ),
    ),
  );

export function makeTurnFromFrames(frames, { httpStatus = 200, grpcStatus = 0, grpcMessage, onCancel } = {}) {
  return {
    cancel() {
      onCancel?.();
    },
    getSafeStatus: () => ({
      httpStatus,
      grpcStatus,
      ...(grpcMessage !== undefined ? { grpcMessage } : {}),
      ended: true,
    }),
    events: (async function* () {
      for (const frame of frames) yield frame;
      yield { type: 'end', httpStatus, grpcStatus };
    })(),
  };
}

export function makeOkTurn(text, frameOpts = {}, turnOpts = {}) {
  return makeTurnFromFrames([{ type: 'frame', bytes: makeFrame(text, frameOpts) }], turnOpts);
}

export function makeOAuthCred(overrides = {}) {
  return {
    type: 'oauth',
    refresh: 'oc-refresh-1',
    access: 'oc-access-1',
    expires: Date.now() + 600_000,
    ...overrides,
  };
}

export function makeV2OAuthCred(overrides = {}) {
  return {
    type: 'oauth',
    methodID: OPENCODE_V2_OAUTH_METHOD_ID,
    refresh: 'r-v2',
    access: 'a-v2',
    expires: Date.now() + 600_000,
    metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    ...overrides,
  };
}

export function makeSyntheticOAuthFetch({
  accessToken = 'initial-flex',
  refreshToken = 'oc-refresh-1',
  scopedPrefix = 'oc-scoped',
} = {}) {
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    const bodyText = String(init?.body ?? '');
    fetchCalls.push({ url: String(url), bodyText });
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: `${scopedPrefix}-${fetchCalls.length}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  return { fetchImpl, fetchCalls };
}

export function postChat(fetchFn, body, { baseUrl = VIRTUAL_BASE_URL, headers = {}, signal } = {}) {
  return fetchFn(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

export function parseSseChunks(wire) {
  return wire
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)));
}

export function createMockOpenCodeV2Context({ initialCred = null } = {}) {
  let activeCred = initialCred;
  const integrations = new Map();
  const oauthMethods = new Map();
  const providers = new Map();
  const modelTransforms = [];
  const eventQueue = [];
  let eventWake = null;
  let modelReloadCount = 0;

  const ctx = {
    integration: {
      async transform(cb) {
        cb({
          list: () => [...integrations.values()],
          get: (id) => integrations.get(id),
          update: (id, fn) => {
            const cur = integrations.get(id) || { id, name: id };
            fn(cur);
            integrations.set(id, cur);
          },
          remove: (id) => integrations.delete(id),
          method: {
            list: (id) => oauthMethods.get(id) || [],
            update: (reg) => {
              const list = oauthMethods.get(reg.integrationID) || [];
              const idx = list.findIndex((x) => x.method?.id === reg.method?.id);
              if (idx === -1) list.push(reg);
              else list[idx] = reg;
              oauthMethods.set(reg.integrationID, list);
            },
            remove: () => {},
          },
        });
        return { async dispose() {} };
      },
      async reload() {},
      connection: {
        async active(id) {
          if (id !== PROVIDER_ID || !activeCred) return undefined;
          return { type: 'credential', id: 'cred-1' };
        },
        async resolve() {
          return activeCred ? structuredClone(activeCred) : undefined;
        },
      },
    },
    provider: {
      async transform(cb) {
        cb({
          add(entry) {
            // Mirror OpenCode V2 packages/core/src/provider.ts structuredClone(definition.info)
            providers.set(entry.info.id, {
              info: structuredClone(entry.info),
              models: structuredClone(entry.models),
            });
          },
        });
        return { async dispose() {} };
      },
      async reload() {},
    },
    model: {
      async transform(cb) {
        modelTransforms.push(cb);
        return { async dispose() {} };
      },
      async reload() {
        modelReloadCount++;
      },
    },
    event: {
      subscribe({ signal } = {}) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              if (eventQueue.length > 0) {
                yield eventQueue.shift();
                continue;
              }
              await new Promise((resolve) => {
                eventWake = resolve;
                signal?.addEventListener('abort', () => resolve(), { once: true });
              });
              eventWake = null;
            }
          },
        };
      },
    },
  };

  return {
    ctx,
    integrations,
    oauthMethods,
    providers,
    setActiveCred(next) {
      activeCred = next;
    },
    emitEvent(ev) {
      eventQueue.push(ev);
      eventWake?.();
    },
    getModelReloadCount: () => modelReloadCount,
    evaluateEnabledModels() {
      const entry = providers.get(PROVIDER_ID);
      const list = structuredClone(entry.models);
      for (const cb of modelTransforms) {
        cb({
          list: (pid) => (pid ? list.filter((item) => item.providerID === pid) : list),
          update: (pid, mid, fn) => {
            const target = list.find((item) => item.providerID === pid && item.id === mid);
            if (target) fn(target);
          },
        });
      }
      return list.filter((item) => item.enabled).map((item) => item.id);
    },
  };
}

export async function setupV2TestBridge(pluginDeps, mockOpts = {}) {
  const plugin = createGeminiAppOpenCodeV2Plugin(pluginDeps);
  const mock = createMockOpenCodeV2Context(mockOpts);
  const cleanup = await plugin.setup(mock.ctx);
  const providerEntry = mock.providers.get(PROVIDER_ID);
  const baseUrl = providerEntry?.info?.settings?.baseURL;
  const bridgeToken = providerEntry?.info?.headers?.[BRIDGE_TOKEN_HEADER];
  const callBridge = (body, extraHeaders = {}) =>
    postChat(fetch, body, {
      baseUrl,
      headers: { [BRIDGE_TOKEN_HEADER]: bridgeToken, ...extraHeaders },
    });
  return { plugin, mock, cleanup, providerEntry, baseUrl, bridgeToken, callBridge };
}

export async function loadV1PluginFetch(pluginDeps, authCred = makeOAuthCred(), { input = {}, options, provider } = {}) {
  const plugin = createGeminiAppOpenCodePlugin(pluginDeps);
  const hooks = await plugin(input, options);
  const getAuth = typeof authCred === 'function' ? authCred : async () => authCred;
  const loaded = await hooks.auth.loader(getAuth, provider);
  return { hooks, loaded };
}
