import { after, before } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { lengthDelimited as m, varintField as v } from '../../native-wire/protobuf.mjs';
import { CLI_AUTH_OWNER, runGeminiCli } from '../../extensions/cli/cli.js';
import { createMcpToolHandlers } from '../../extensions/mcp/tools.js';

export const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b0AAAAASUVORK5CYII=',
  'base64',
);

export const VALID_TEST_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'latin1',
);

export const FAKE_TEST_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

let activeIsolatedDirs = null;

function ensureFallbackIsolatedDirs() {
  if (activeIsolatedDirs) return activeIsolatedDirs;
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-iso-'));
  activeIsolatedDirs = {
    homeDir,
    cliHome: path.join(homeDir, '.gemini-app2api-cli'),
    mcpHome: path.join(homeDir, '.gemini-app2api-mcp'),
    geminiHome: path.join(homeDir, '.gemini'),
  };
  process.once('exit', () => {
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch {}
  });
  return activeIsolatedDirs;
}

/**
 * Isolates process HOME/USERPROFILE and CLI/MCP env paths for a test file so
 * tests never read or write the host ~/.gemini or ~/.gemini-app2api-* dirs.
 */
export function installIsolatedCliHome() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-home-'));
  const dirs = {
    homeDir,
    cliHome: path.join(homeDir, '.gemini-app2api-cli'),
    mcpHome: path.join(homeDir, '.gemini-app2api-mcp'),
    geminiHome: path.join(homeDir, '.gemini'),
  };
  let prevHome;
  let prevUserProfile;

  before(() => {
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    activeIsolatedDirs = dirs;
  });

  after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (activeIsolatedDirs === dirs) activeIsolatedDirs = null;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  return dirs;
}

/** Returns an env object isolated from host ~/.gemini* directories. */
export function isolatedEnv(extra = {}) {
  const dirs = ensureFallbackIsolatedDirs();
  return {
    HOME: dirs.homeDir,
    GEMINI_HOME: dirs.geminiHome,
    GEMINI_CLI_HOME: dirs.cliHome,
    GEMINI_MCP_HOME: dirs.mcpHome,
    GEMINI_MCP_SETTINGS_PATH: path.join(dirs.mcpHome, 'settings.json'),
    ...extra,
  };
}

/** Creates a temp directory and registers automatic cleanup on `t.after`. */
export function makeTempDir(t, prefix = 'gemini-cli-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Captures stdout (text + raw bytes) and stderr for CLI invocations. */
export function makeCapture({ stdoutIsTTY = false, stderrIsTTY = false } = {}) {
  const outChunks = [];
  let err = '';
  const stdout = {
    isTTY: stdoutIsTTY,
    write(chunk) {
      outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      return true;
    },
  };
  const stderr = {
    isTTY: stderrIsTTY,
    write(chunk) {
      err += String(chunk);
      return true;
    },
  };
  return {
    stdout,
    stderr,
    get outBuf() { return Buffer.concat(outChunks); },
    get out() { return Buffer.concat(outChunks).toString('utf8'); },
    get err() { return err; },
  };
}

export function makeStdin(text = '', { isTTY = false } = {}) {
  const stream = Readable.from(text ? [Buffer.from(text, 'utf8')] : []);
  stream.isTTY = isTTY;
  return stream;
}

/** Runs `runGeminiCli` with isolated HOME/env and captured stdout/stderr. */
export async function runCli(
  argv,
  {
    stdinText = '',
    stdinIsTTY = true,
    stdoutIsTTY = false,
    stderrIsTTY = false,
    env,
    stdin,
    ...rest
  } = {},
) {
  const cap = makeCapture({ stdoutIsTTY, stderrIsTTY });
  const code = await runGeminiCli(argv, {
    ...rest,
    env: isolatedEnv(env),
    stdin: stdin ?? makeStdin(stdinText, { isTTY: stdinIsTTY }),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  return { code, out: cap.out, outBuf: cap.outBuf, err: cap.err, cap };
}

/** Builds a mock OAuth authManager for direct-mode CLI/MCP handler tests. */
export function makeDirectAuth(tierOrOpts = 'pro') {
  const opts = typeof tierOrOpts === 'string' ? { tier: tierOrOpts } : tierOrOpts;
  const {
    tier = 'pro',
    subscriptionRpc,
    refresh = 'r-cli-test',
    access = 'tok-initial',
    refreshedAccess = 'tok-refreshed',
    expiresInMs = 600_000,
    accountEpoch = 1,
  } = opts;
  return {
    getValidCredential: async ({ forceRefresh = false } = {}) => ({
      type: 'oauth',
      refresh,
      access: forceRefresh ? refreshedAccess : access,
      expires: Date.now() + expiresInMs,
      subscriptionTier: tier,
      ...(accountEpoch !== undefined ? { accountEpoch } : {}),
      ...(subscriptionRpc ? { subscriptionRpc } : {}),
    }),
    status: () => ({
      signedIn: true,
      subscriptionTier: tier,
      ...(subscriptionRpc ? { subscriptionRpc } : {}),
    }),
  };
}

/** Encodes a single native protobuf frame (field 1003) for direct-turn mocks. */
export function makeNativeFrame(
  text,
  { responseId = 'resp-1', complete = true, mode = 3, modelLabel } = {},
) {
  const str = (n, value) => m(n, Buffer.from(value));
  const label = modelLabel ?? (mode === 1 ? 'Used 4 Hydrogen model' : 'Used 4 Neon High model');
  const inner = [
    m(1, Buffer.concat([str(1, responseId), m(2, str(1, text))])),
    v(9, complete ? 1 : 0),
    str(30, label),
    v(41, mode),
    v(42, 2),
  ];
  return m(1003, m(1, Buffer.concat(inner)));
}

/** Builds a mock native turn returning pre-canned events. */
export function makeNativeTurn(events, { httpStatus = 200, grpcStatus = 0, ended = true } = {}) {
  return {
    cancel() {},
    getSafeStatus: () => ({ httpStatus, grpcStatus, ended }),
    events: (async function* () {
      for (const ev of events) yield ev;
    })(),
  };
}

/** Builds `createMcpToolHandlers` wired for CLI direct mode with isolated env. */
export function makeDirectHandlers({
  authManager = makeDirectAuth(),
  openTurn,
  uploadImages,
  env,
} = {}) {
  return createMcpToolHandlers({
    authManager,
    env: isolatedEnv(env),
    clientLabel: CLI_AUTH_OWNER,
    loginCommand: 'npx gemini-app-cli login',
    openTurn,
    ...(uploadImages ? { uploadImages } : {}),
  });
}

/**
 * Builds a mock `runChatTurn` handler from a step list or callback while
 * recording cloned request payloads in `seen`.
 */
export function makeToolTurnHandlers(seen, stepsOrFn) {
  return {
    async runChatTurn(payload) {
      seen.push(structuredClone(payload));
      const idx = seen.length - 1;
      const step = typeof stepsOrFn === 'function'
        ? await stepsOrFn(payload, idx)
        : (stepsOrFn[idx] ?? stepsOrFn.at(-1));
      return {
        model: 'gemini-neon',
        content: '',
        toolCalls: [],
        annotations: [],
        usage: null,
        incomplete: false,
        incompleteReason: null,
        streamed: false,
        ...step,
      };
    },
    formatError: (e) => e.message,
  };
}
