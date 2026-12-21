import { after, before } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { startLoopbackLogin } from '../../native-wire/oauth-loopback.mjs';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';
import { createGeminiOAuthAuth } from '../../extensions/pi/auth.js';
import { createGeminiStreamHandler } from '../../extensions/pi/stream.js';
import { registerGeminiAppExtension } from '../../extensions/pi/provider.js';

export const TEST_PROFILE = Object.freeze({
  clientId: '12345-fixture.apps.googleusercontent.com',
  clientSecret: 'fixture-secret-only',
  scopes: ['https://www.googleapis.com/auth/assistant', 'https://www.googleapis.com/auth/gemini'],
});

export const jsonReply = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

export const geminiModel = (id = 'gemini-argon') => ({
  id,
  provider: 'gemini-app',
  api: 'gemini-app-api',
});

let activeIsolatedDirs = null;

function ensureFallbackIsolatedDirs() {
  if (activeIsolatedDirs) return activeIsolatedDirs;
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ext-iso-'));
  activeIsolatedDirs = {
    homeDir,
    agentDir: path.join(homeDir, '.pi', 'agent'),
    geminiHome: path.join(homeDir, '.gemini'),
  };
  process.once('exit', () => {
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch {}
  });
  return activeIsolatedDirs;
}

/**
 * Isolates HOME, USERPROFILE, PI_CODING_AGENT_DIR, and GEMINI_HOME for a test
 * file so Pi extension tests never touch host ~/.pi or ~/.gemini state.
 */
export function installIsolatedPiHome() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ext-home-'));
  const dirs = {
    homeDir,
    agentDir: path.join(homeDir, '.pi', 'agent'),
    geminiHome: path.join(homeDir, '.gemini'),
  };
  const saved = {};
  const keys = ['HOME', 'USERPROFILE', 'PI_CODING_AGENT_DIR', 'GEMINI_HOME'];

  before(() => {
    for (const k of keys) saved[k] = process.env[k];
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.PI_CODING_AGENT_DIR = dirs.agentDir;
    process.env.GEMINI_HOME = dirs.geminiHome;
    activeIsolatedDirs = dirs;
  });

  after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    if (activeIsolatedDirs === dirs) activeIsolatedDirs = null;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  return dirs;
}

/** Returns an isolated env object referencing temp HOME / PI_CODING_AGENT_DIR / GEMINI_HOME. */
export function isolatedPiEnv(extra = {}) {
  const dirs = ensureFallbackIsolatedDirs();
  return {
    HOME: dirs.homeDir,
    USERPROFILE: dirs.homeDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
    GEMINI_HOME: dirs.geminiHome,
    ...extra,
  };
}

/** Creates a temp directory and registers cleanup on `t.after`. */
export function createTempDir(t, prefix = 'pi-ext-test-') {
  const scratch = process.env.PI_SCRATCH_DIR || os.tmpdir();
  const dir = fs.mkdtempSync(path.join(scratch, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMinimalPngBase64() {
  const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    let c = value;
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'latin1');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

export const VALID_PNG_BASE64 = makeMinimalPngBase64();

export function buildNativeFrame(
  text,
  {
    thought = null,
    mode = 3,
    complete = true,
    thinking = 2,
    responseId = 'resp_synthetic_1',
    attribution = mode === 1
      ? 'Used 4 Hydrogen High model'
      : mode === 3
        ? 'Used 4 Neon High model'
        : mode === 8
          ? 'Used 4 Carbon High model'
          : undefined,
  } = {},
) {
  const modelFields = Buffer.concat([
    ...(responseId ? [m(1, Buffer.from(responseId))] : []),
    ...(text !== null && text !== undefined ? [m(2, m(1, Buffer.from(text)))] : []),
    ...(thought !== null && thought !== undefined ? [m(12, m(1, Buffer.from(thought)))] : []),
  ]);
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        ...(modelFields.length ? [m(1, modelFields)] : []),
        ...(mode !== null ? [v(41, mode)] : []),
        ...(thinking !== null ? [v(42, thinking)] : []),
        v(9, Number(Boolean(complete))),
        ...(attribution ? [m(30, Buffer.from(attribution))] : []),
      ]),
    ),
  );
}

export function buildUsagePayload(rows) {
  const floatField = (number, value) => {
    const buf = Buffer.alloc(5);
    buf[0] = number * 8 + 5;
    buf.writeFloatLE(value, 1);
    return buf;
  };
  return m(
    3,
    Buffer.concat(rows.map(([fraction, label]) => m(2, Buffer.concat([floatField(2, fraction), m(3, Buffer.from(label))])))),
  );
}

export class MockEventStream {
  constructor() {
    this.events = [];
    this.ended = false;
    this._waiters = [];
    this._resultPromise = new Promise((resolve) => {
      this._resolveResult = resolve;
    });
  }
  push(event) {
    if (this.ended) return;
    this.events.push(event);
    if (event.type === 'done') this._resolveResult(event.message);
    if (event.type === 'error') this._resolveResult(event.error);
    const waiter = this._waiters.shift();
    if (waiter) waiter({ value: event, done: false });
  }
  end(result) {
    if (this.ended) return;
    this.ended = true;
    if (result !== undefined) this._resolveResult(result);
    while (this._waiters.length) {
      this._waiters.shift()({ value: undefined, done: true });
    }
  }
  result() {
    return this._resultPromise;
  }
  async *[Symbol.asyncIterator]() {
    let idx = 0;
    while (true) {
      if (idx < this.events.length) {
        yield this.events[idx++];
        continue;
      }
      if (this.ended) return;
      const next = await new Promise((resolve) => this._waiters.push(resolve));
      if (next.done) return;
      yield next.value;
      idx++;
    }
  }
}

export const systemHelpers = {
  getCurrentSystemPrompt: (messages) =>
    messages
      .filter((msg) => msg.role === 'system')
      .map((msg) => (typeof msg.content === 'string' ? msg.content : msg.content.map((b) => b.text).join('\n')))
      .filter(Boolean)
      .join('\n\n'),
  getCurrentTools: (messages) => {
    const map = new Map();
    for (const msg of messages) {
      if (msg.role !== 'system') continue;
      for (const removed of msg.toolsRemoved ?? []) map.delete(removed.name);
      for (const added of msg.toolsAdded ?? []) map.set(added.name, added);
    }
    return [...map.values()];
  },
  toToolDeclaration: (tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: JSON.parse(JSON.stringify(tool.parameters ?? { type: 'object' })),
  }),
};

export function makeStreamHandler(overrides = {}) {
  return createGeminiStreamHandler({
    createAssistantMessageEventStream: () => new MockEventStream(),
    ...systemHelpers,
    env: isolatedPiEnv(),
    ...overrides,
  });
}

export function makeTurn(events, { cancel = () => {} } = {}) {
  return {
    cancel,
    events: (async function* () {
      for (const ev of events) yield ev;
    })(),
  };
}

export function makeFramesHandler(openTurnFn, extraOpts = {}) {
  return makeStreamHandler({ openTurn: openTurnFn, ...extraOpts });
}

export function makeDirectProviderHandler(runTurnFn, extraOpts = {}) {
  return makeStreamHandler({
    NativeDirectProvider: class {
      async runTurn(sessionId, body, onDelta) {
        return runTurnFn(sessionId, body, onDelta);
      }
    },
    ...extraOpts,
  });
}

export async function collectStream(stream) {
  const events = [];
  for await (const ev of stream) events.push(ev);
  const finalMsg = await stream.result();
  const text = finalMsg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return { events, finalMsg, text };
}

export function registerTestExtension(depsOverrides = {}) {
  let registeredProvider = null;
  const registeredByName = [];
  const commands = new Map();
  const events = new Map();

  registerGeminiAppExtension(
    {
      registerProvider: (idOrDef, maybeCfg) => {
        if (maybeCfg !== undefined) registeredByName.push({ id: idOrDef, config: maybeCfg });
        else registeredProvider = idOrDef;
      },
      registerCommand: (name, def) => {
        commands.set(name, def);
      },
      on: (event, handler) => {
        events.set(event, handler);
      },
    },
    {
      createProvider: (def) => def,
      createAssistantMessageEventStream: () => new MockEventStream(),
      ...systemHelpers,
      env: isolatedPiEnv(),
      ...depsOverrides,
    },
  );

  return { registeredProvider, registeredByName, commands, events };
}

export function makeCommandUiContext({ token = 'token', hasUI = true, notices = [] } = {}) {
  return {
    hasUI,
    modelRegistry: {
      getApiKeyForProvider: async () => (typeof token === 'function' ? token() : token),
    },
    ui: {
      notify: (msg, level) => notices.push({ msg, level }),
    },
  };
}

export function makeMockOAuthAuth({
  tokenResponse = { access_token: 'bootstrap-token', refresh_token: 'initial-refresh-token', expires_in: 3600 },
  onTokenRequest,
  ...overrides
} = {}) {
  return createGeminiOAuthAuth({
    defaultProfile: TEST_PROFILE,
    startLoopbackLogin: (cfg, deps) =>
      startLoopbackLogin(cfg, {
        ...deps,
        fetchImpl: async (url, init) => {
          if (onTokenRequest) onTokenRequest(Object.fromEntries(init.body.entries()), url);
          return jsonReply(tokenResponse);
        },
      }),
    refreshNativeCredential: async (_cfg, refreshToken) => ({
      accessToken: `scoped-for-${refreshToken}`,
      refreshToken: null,
      expiresInSeconds: 3600,
    }),
    acceptGoogleMainTerms: async () => ({ status: 'accepted' }),
    fetchGoogleSubscription: async () => ({ payload: v(21, 2) }),
    fetchGoogleHistory: async () => true,
    ...overrides,
  });
}

export async function startLoopbackAttempt(auth, { notify, prompt } = {}) {
  const notifications = [];
  let authUrl;
  const loginPromise = auth.login({
    signal: new AbortController().signal,
    notify: (event) => {
      notifications.push(event);
      if (event.type === 'auth_url') authUrl = new URL(event.url);
      if (notify) notify(event);
    },
    prompt: prompt ?? (() => new Promise(() => {})),
  });

  while (!authUrl) await new Promise((r) => setImmediate(r));

  return {
    loginPromise,
    notifications,
    authUrl,
    sendRedirect: async (code = 'auth-code') => {
      const redirect = new URL(authUrl.searchParams.get('redirect_uri'));
      redirect.hostname = '127.0.0.1';
      redirect.search = new URLSearchParams({
        state: authUrl.searchParams.get('state'),
        code,
      }).toString();
      return fetch(redirect);
    },
  };
}
