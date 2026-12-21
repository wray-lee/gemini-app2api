import { after, before } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';
import { StateStore } from '../../src/gateway/state.mjs';
import { createGateway } from '../../src/gateway/app.mjs';
import { createMcpToolHandlers } from '../../extensions/mcp/tools.js';
import { createAntigravityRoutingManager } from '../../extensions/mcp/antigravity-routing.js';
import { runGeminiCli } from '../../extensions/cli/cli.js';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
export const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
export const TINY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export const SAMPLE_GG_DL_URL =
  'https://lh3.googleusercontent.com/gg-dl/AHlF8Zd67UPyNJ2cZ3oxuGpSvcXEoJqncSx0qgU0EyrCoCl_PjMmaWHt';
export const VALID_VIDEO_URL =
  'https://contribution.usercontent.google.com/download?c=CgveoVideoToken&filename=video.mp4&opi=123';
export const VALID_THUMB_GG_URL =
  'https://lh3.googleusercontent.com/gg/AHlF8ZfTUPe-nYz3C04WCbkwQ9jHAg3GHUFttNigGjD975NzzS7OPsEnC';
export const VALID_THUMB_GGDL_URL =
  'https://lh3.googleusercontent.com/gg-dl/AHlF8ZfTUPe-nYz3C04WCbkwQ9jHAg3GHUFttNigGjD975NzzS7OPsEnC';
export const VALID_MP3_URL =
  'https://contribution.usercontent.google.com/download?c=CgtrackMp3Token&filename=cruising.mp3&opi=123';
export const VALID_MP4_URL =
  'https://contribution.usercontent.google.com/download?c=CgtrackMp4Token&filename=cruising.mp4&opi=123';
export const VALID_COVER_URL = VALID_THUMB_GGDL_URL;

export function makeTinyPng() {
  return Buffer.from(TINY_PNG);
}

export function makeValidMp3Bytes(extraBytes = 64) {
  const header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat([header, Buffer.alloc(extraBytes, 0x55)]);
}

export function makeValidMp4Bytes(extraBytes = 64, fillByte = 0x22) {
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x14,
    0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
  ]);
  return Buffer.concat([ftyp, Buffer.alloc(extraBytes, fillByte)]);
}

export function s(fieldNumber, text) {
  return m(fieldNumber, Buffer.from(text, 'utf8'));
}

export function findField(fields, number) {
  return fields.find((f) => f.number === number);
}

export function readVarintPayload(payload) {
  let val = 0;
  let shift = 0;
  for (const b of payload) {
    val += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return val;
}

export function readPackedVarints(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    let val = 0;
    let shift = 0;
    while (off < buf.length) {
      const b = buf[off++];
      val += (b & 0x7f) * (2 ** shift);
      if (!(b & 0x80)) break;
      shift += 7;
    }
    out.push(val);
  }
  return out;
}

export function makeFakeTurn(frames, endEvent = { type: 'end', httpStatus: 200, grpcStatus: 0 }) {
  return {
    events: (async function* () {
      for (const bytes of frames) yield { type: 'frame', bytes };
      if (endEvent) yield endEvent;
    })(),
    cancel() {},
  };
}

export function makeControllableTurn() {
  const queue = [];
  let waiting = null;
  let closed = false;
  let cancelled = false;
  return {
    get cancelled() { return cancelled; },
    push(ev) {
      if (closed) return;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.resolve({ value: ev, done: false });
      } else {
        queue.push({ ok: true, value: ev });
      }
    },
    fail(err) {
      if (closed) return;
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.reject(err);
      } else {
        queue.push({ ok: false, error: err });
      }
    },
    end() {
      if (closed) return;
      closed = true;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.resolve({ done: true });
      }
    },
    turn: {
      events: {
        [Symbol.asyncIterator]() { return this; },
        next() {
          if (queue.length) {
            const item = queue.shift();
            return item.ok ? Promise.resolve({ value: item.value, done: false }) : Promise.reject(item.error);
          }
          if (closed) return Promise.resolve({ done: true });
          return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
        },
      },
      cancel() {
        cancelled = true;
        closed = true;
        if (waiting) {
          const w = waiting;
          waiting = null;
          w.resolve({ done: true });
        }
      },
    },
  };
}

export function makeStreamResponse(bytes, { status = 200, contentType = 'application/octet-stream', contentLength, contentRange } = {}) {
  const headers = new Headers();
  if (contentType) headers.set('content-type', contentType);
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  if (contentRange !== undefined) headers.set('content-range', contentRange);
  return {
    status,
    headers,
    body: new ReadableStream({
      start(controller) {
        if (bytes && bytes.length) controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

export function makeUnconsumedBodyResponse({
  status = 200,
  contentType = 'text/html',
  contentLength,
  readError = 'should not read unconsumed body',
} = {}) {
  let cancelled = false;
  const headers = new Headers();
  if (contentType) headers.set('content-type', contentType);
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  return {
    wasCancelled: () => cancelled,
    response: {
      status,
      headers,
      bodyUsed: false,
      body: {
        getReader() { throw new Error(readError); },
        async cancel() { cancelled = true; },
      },
    },
  };
}

export function buildImageGenResponseFrame({
  url = SAMPLE_GG_DL_URL,
  mimeType = 'image/png',
  imageId = 'im_synthetic_1234',
  generator = 'imagen_default.ultra',
  width = 2048,
  height = 2048,
  fileSize = TINY_PNG.length,
  attribution = 'Used Nano Banana 3 model',
  displayName = 'Nano Banana 3',
  sizeMetadata = Buffer.alloc(0),
  toolReport = Buffer.alloc(0),
  text = '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
  includeImage = true,
} = {}) {
  const dims = Buffer.concat([v(1, width), v(2, height), v(3, fileSize)]);
  const asset = Buffer.concat([
    m(4, Buffer.from(url)),
    m(12, Buffer.from(mimeType)),
    m(16, dims),
  ]);
  const content31 = Buffer.concat([
    m(1, m(4, asset)),
    m(4, m(19, Buffer.from(generator))),
    m(9, Buffer.from(imageId)),
  ]);
  const genImg = Buffer.concat([
    m(1, Buffer.from(url)),
    m(3, m(1, content31)),
    m(8, m(12, Buffer.from(mimeType))),
    m(10, Buffer.from(imageId)),
    sizeMetadata,
  ]);
  const msgTree = m(1, m(21, m(1, genImg)));
  const modelResp = Buffer.concat([
    m(1, Buffer.from('rc_img_1')),
    m(2, m(1, Buffer.from(text))),
    ...(includeImage ? [m(5, msgTree)] : []),
  ]);
  const inner = Buffer.concat([
    m(1, modelResp),
    toolReport,
    v(9, 1),
    m(30, Buffer.from(attribution)),
    m(52, Buffer.from(displayName)),
  ]);
  return m(1003, m(1, inner));
}

export function buildImageGenFrameVariant({
  url = SAMPLE_GG_DL_URL,
  completed = true,
  text = '\n\nhttp://googleusercontent.com/generated_image_content/0\n\n',
  includeImage = true,
  field2OnlyUrl = null,
  imageIdOnly = null,
} = {}) {
  const genImgParts = [];
  if (includeImage && url) {
    const dims = Buffer.concat([v(1, 1024), v(2, 1024), v(3, TINY_PNG.length)]);
    const asset = Buffer.concat([m(4, Buffer.from(url)), m(12, Buffer.from('image/png')), m(16, dims)]);
    const content31 = Buffer.concat([m(1, m(4, asset)), m(4, m(19, Buffer.from('imagen_default.ultra'))), m(9, Buffer.from('im_var_1'))]);
    genImgParts.push(m(1, Buffer.from(url)), m(3, m(1, content31)), m(8, m(12, Buffer.from('image/png'))), m(10, Buffer.from('im_var_1')));
  } else if (field2OnlyUrl) {
    genImgParts.push(m(2, Buffer.from(field2OnlyUrl)));
  } else if (imageIdOnly) {
    genImgParts.push(m(10, Buffer.from(imageIdOnly)));
  }
  const modelParts = [m(1, Buffer.from('rc_img_var')), m(2, m(1, Buffer.from(text)))];
  if (genImgParts.length) modelParts.push(m(5, m(1, m(21, m(1, Buffer.concat(genImgParts))))));
  const innerParts = [m(1, Buffer.concat(modelParts)), m(30, Buffer.from('Used Nano Banana 3 model')), m(52, Buffer.from('Nano Banana 3'))];
  if (completed) innerParts.push(v(9, 1));
  return m(1003, m(1, Buffer.concat(innerParts)));
}

export function makeVideoEntryAvailable({
  videoUrl = VALID_VIDEO_URL,
  thumbnailUrl = VALID_THUMB_GG_URL,
  durationSec = 10,
  durationNanos = 33_000_000,
  width = 1280,
  height = 720,
  veoMode = 3,
} = {}) {
  const parts = [];
  if (videoUrl) parts.push(s(1, videoUrl));
  if (thumbnailUrl) parts.push(s(2, thumbnailUrl));
  parts.push(m(3, Buffer.concat([
    m(1, Buffer.concat([v(1, durationSec), v(2, durationNanos)])),
    v(2, width),
    v(3, height),
  ])));
  parts.push(m(4, v(2, veoMode)));
  return m(1, Buffer.concat(parts));
}

export function makeVideoProcessQueryFrame({
  mode = 'pending',
  convId = 'c_veo_123',
  reqId = 'r_veo_456',
  respId = 'rc_veo_789',
  videoUrl = VALID_VIDEO_URL,
  thumbnailUrl = VALID_THUMB_GG_URL,
  errorType = 5,
  errorMessage = 'Out of video quota.',
  attribution = 'Generated with Veo',
  displayName = 'Veo 3',
  text = "I'm generating your video...",
} = {}) {
  const treeNodes = [m(1, m(1, m(1, s(1, text))))];
  if (mode === 'pending') {
    treeNodes.push(m(1, m(38, m(1, m(2, s(1, 'Generating...'))))));
  } else if (mode === 'available') {
    treeNodes.push(m(1, m(38, m(1, makeVideoEntryAvailable({ videoUrl, thumbnailUrl })))));
  } else if (mode === 'error') {
    treeNodes.push(m(1, m(38, m(1, m(3, Buffer.concat([v(1, errorType), s(2, errorMessage)]))))));
  } else if (mode === 'malformed') {
    treeNodes.push(m(1, m(38, m(1, Buffer.concat([v(1, 99), m(2, Buffer.alloc(0))])))));
  }
  const modelResp = Buffer.concat([s(1, respId), m(2, s(1, text)), m(5, Buffer.concat(treeNodes))]);
  const clientResp = Buffer.concat([
    m(1, modelResp),
    m(2, Buffer.concat([s(1, convId), s(2, reqId)])),
    v(9, 1),
    s(30, attribution),
    v(41, 1),
    v(42, 1),
    s(52, displayName),
  ]);
  return Buffer.concat([v(1, 1), m(1003, m(1, clientResp))]);
}

export function makeGetConversationTurnPayload({
  mode = 'available',
  videoUrl = VALID_VIDEO_URL,
  thumbnailUrl = VALID_THUMB_GG_URL,
  errorType = 1,
  errorMessage = 'Unsafe video prompt.',
  attribution = 'Generated with Veo',
  displayName = 'Veo 3',
} = {}) {
  const blockEntry = mode === 'pending'
    ? m(2, s(1, 'Still generating...'))
    : mode === 'error'
      ? m(3, Buffer.concat([v(1, errorType), s(2, errorMessage)]))
      : makeVideoEntryAvailable({ videoUrl, thumbnailUrl });
  const msgTree = m(1, m(38, m(1, blockEntry)));
  const modelResp = Buffer.concat([s(1, 'rc_veo_789'), m(5, msgTree)]);
  const response = Buffer.concat([m(1, modelResp), s(17, attribution), s(30, displayName)]);
  return m(1, m(4, response));
}

export function makeMusicResponseFrame({
  mp3Url = VALID_MP3_URL,
  mp4Url = VALID_MP4_URL,
  coverUrl = VALID_COVER_URL,
  durationSec = 88,
  durationNanos = 533_000_000,
  attribution = 'Used Lyria 3.5 model',
  displayName = 'Lyria 3.5',
  mp3Filename = 'cruising_into_july.mp3',
  mp4Filename = 'cruising_into_july.mp4',
  text = 'Track ready!\n\nhttp://googleusercontent.com/generated_music_content/0',
  includeBlock = true,
  toolReport = Buffer.alloc(0),
} = {}) {
  const options = [];
  if (mp4Url) options.push(m(1, Buffer.concat([s(1, mp4Url), s(6, 'video/mp4'), v(7, 1), s(8, mp4Filename)])));
  if (mp3Url) options.push(m(1, Buffer.concat([s(1, mp3Url), s(6, 'audio/mpeg'), v(7, 2), s(8, mp3Filename)])));
  const trackParts = [];
  if (mp4Url) trackParts.push(s(1, mp4Url));
  if (coverUrl) trackParts.push(s(2, coverUrl));
  trackParts.push(m(3, Buffer.concat([m(1, Buffer.concat([v(1, durationSec), v(2, durationNanos)])), v(2, 1024), v(3, 1024)])));
  if (options.length) trackParts.push(m(8, Buffer.concat(options)));
  const treeNodes = [m(1, m(1, m(1, s(1, text))))];
  if (includeBlock) treeNodes.push(m(1, m(38, m(1, m(1, Buffer.concat(trackParts))))));
  const modelResp = Buffer.concat([s(1, 'rc_music_1'), m(2, s(1, text)), m(5, Buffer.concat(treeNodes))]);
  const clientResp = Buffer.concat([
    m(1, modelResp),
    toolReport,
    v(9, 1),
    s(30, attribution),
    v(41, 1),
    v(42, 1),
    s(52, displayName),
  ]);
  return Buffer.concat([v(1, 1), m(1003, m(1, clientResp))]);
}

export function makeTempDir(t, prefix = 'gemini-media-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Isolates process HOME/USERPROFILE and CLI/MCP env paths for a test file. */
export function installIsolatedMediaHome() {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-media-home-')));
  const dirs = {
    homeDir,
    geminiHome: path.join(homeDir, '.gemini'),
    cliHome: path.join(homeDir, '.gemini-app2api-cli'),
    mcpHome: path.join(homeDir, '.gemini-app2api-mcp'),
  };
  const saved = {};
  const overrides = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    GEMINI_HOME: dirs.geminiHome,
    GEMINI_CLI_HOME: dirs.cliHome,
    GEMINI_MCP_HOME: dirs.mcpHome,
  };
  before(() => {
    for (const [k, val] of Object.entries(overrides)) {
      saved[k] = process.env[k];
      process.env[k] = val;
    }
  });
  after(() => {
    for (const [k, prev] of Object.entries(saved)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  return dirs;
}

export function isolatedEnvFor(tmpDir, extra = {}) {
  return {
    HOME: tmpDir,
    GEMINI_HOME: path.join(tmpDir, '.gemini'),
    GEMINI_CLI_HOME: path.join(tmpDir, '.gemini-app2api-cli'),
    GEMINI_MCP_HOME: path.join(tmpDir, '.gemini-app2api-mcp'),
    ...extra,
  };
}

export function makeMockAuthManager({
  access = 'tok-local',
  subscriptionTier = 'plus',
  subscriptionRpc = 'GetUserStatus',
  accountKey,
  accountEpoch = 1,
  getValidCredential,
} = {}) {
  return {
    getValidCredential: getValidCredential ?? (async () => ({
      access,
      subscriptionTier,
      ...(subscriptionRpc !== undefined ? { subscriptionRpc } : {}),
      ...(accountKey !== undefined ? { accountKey } : {}),
      accountEpoch,
    })),
    getAccessToken: async () => access,
    refreshAccessToken: async () => `${access}-refreshed`,
    status: () => ({ signedIn: true, subscriptionTier, ...(subscriptionRpc ? { subscriptionRpc } : {}), accountEpoch }),
  };
}

export function makeMockAccounts(accountList) {
  return {
    list: () => accountList,
    get: (id) => accountList.find((a) => a.id === id) || accountList[0],
    getValidAccessToken: async (id) => `tok-${id}`,
    recordProviderSuccess: () => {},
    markSuccess() {},
    markFailure() {},
    close: () => {},
  };
}

export async function setupMediaGateway(t, {
  prefix = 'gw-media-',
  settings,
  accountList,
  accounts,
  allowFailover = true,
  allowQuotaFailover = false,
  ...gatewayOpts
} = {}) {
  const dir = makeTempDir(t, prefix);
  const store = new StateStore({ directory: dir, adminPassword: 'synthetic-media-password' });
  if (settings) store.updateSettings(settings);
  const createdKey = store.createKey('media-key');
  const apiKey = createdKey.key ?? createdKey;
  const resolvedAccounts = accounts ?? makeMockAccounts(accountList ?? [
    { id: 'acc-1', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
  ]);
  const gw = createGateway({
    store,
    accounts: resolvedAccounts,
    allowFailover,
    allowQuotaFailover,
    ...gatewayOpts,
  });
  const base = await gw.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => gw.close());

  const postJson = (endpoint, body) =>
    fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const callMcp = async (id, name, args) => {
    const res = await postJson('/mcp', {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    return { res, body: await res.json() };
  };

  return { dir, store, apiKey, base, gw, postJson, callMcp };
}

export function createIsolatedMcpHandlers(t, tmpDir, opts = {}) {
  const env = opts.env ?? isolatedEnvFor(tmpDir);
  const antigravityRoutingManager = opts.antigravityRoutingManager ?? createAntigravityRoutingManager({
    configPath: path.join(env.GEMINI_HOME, 'config', 'config.json'),
    statePath: path.join(env.GEMINI_MCP_HOME, 'antigravity-routing.json'),
    adminSettingsPath: path.join(tmpDir, 'admin_settings.json'),
    env,
  });
  const handlers = createMcpToolHandlers({
    defaultOutputDir: path.join(tmpDir, 'out-images'),
    defaultMusicOutputDir: path.join(tmpDir, 'out-music'),
    defaultVideoOutputDir: path.join(tmpDir, 'out-videos'),
    ...opts,
    env,
    antigravityRoutingManager,
  });
  t.after(() => handlers.dispose?.());
  return handlers;
}

export async function runCliCapture(argv, {
  cwd,
  stdinText = '',
  stdinIsTTY,
  stdoutIsTTY = false,
  authManager,
  toolHandlers,
  env,
} = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = stdinIsTTY ?? !stdinText;
  if (stdinText) stdin.end(stdinText);
  else stdin.end();
  const outChunks = [];
  const errChunks = [];
  const stdout = new PassThrough();
  stdout.isTTY = stdoutIsTTY;
  stdout.on('data', (c) => outChunks.push(Buffer.from(c)));
  const stderr = new PassThrough();
  stderr.on('data', (c) => errChunks.push(Buffer.from(c)));
  const code = await runGeminiCli(argv, { cwd, stdin, stdout, stderr, authManager, toolHandlers, env });
  const stdoutBuf = Buffer.concat(outChunks);
  return {
    code,
    stdout: stdoutBuf,
    stdoutText: stdoutBuf.toString('utf8'),
    stderr: Buffer.concat(errChunks).toString('utf8'),
  };
}
