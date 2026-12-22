#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMcpAuthManager } from '../mcp/auth.js';
import { createMcpToolHandlers } from '../mcp/tools.js';
import { createUpdateChecker } from '../../src/gateway/update-check.mjs';
import { fetchGoogleHistory as defaultFetchGoogleHistory } from '../../src/gateway/subscription-transport.mjs';
import {
  listAllNativeConversations as defaultListAllNativeConversations,
  clearAllNativeConversations as defaultClearAllNativeConversations,
} from '../../src/gateway/native-conversation-cleanup.mjs';
import {
  KNOWN_COMMANDS,
  USAGE_ERROR_CODES,
  buildHelpText,
  emitCliError,
  parseCommandArgs,
  usageError,
} from './cli-args.js';
import {
  GEMINI_CLI_HISTORY_OFF_WARNING,
  handleCheckUpdate,
  handleConversations,
  handleHistory,
  handleLogin,
  handleLogout,
  handleModels,
  handleQuota,
  handleStatus,
} from './commands-account.js';
import { handleAsk, handleSearch, handleYoutube } from './commands-text.js';
import { handleImage, handleMusic, handleVideo } from './commands-media.js';

export const CLI_AUTH_OWNER = 'gemini-app-cli';
export const DEFAULT_CLI_HOME_DIRNAME = '.gemini-app2api-cli';
export { GEMINI_CLI_HISTORY_OFF_WARNING };

function readCliVersion() {
  for (const rel of ['./package-meta.json', '../../package.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
      if (parsed?.name === 'gemini-app-cli' && typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try fallback manifest path.
    }
  }
  return '0.1.13';
}

export const CLI_VERSION = readCliVersion();

const HELP_TEXT = buildHelpText(CLI_VERSION);

const COMMAND_HANDLERS = {
  models: handleModels,
  login: handleLogin,
  logout: handleLogout,
  status: handleStatus,
  quota: handleQuota,
  history: handleHistory,
  conversations: handleConversations,
  ask: handleAsk,
  search: handleSearch,
  image: handleImage,
  music: handleMusic,
  video: handleVideo,
  youtube: handleYoutube,
};

export function createCliAuthManager({ authPath, env = process.env, ...rest } = {}) {
  return createMcpAuthManager({
    authPath,
    env,
    owner: CLI_AUTH_OWNER,
    authPathEnv: 'GEMINI_CLI_AUTH_PATH',
    homeEnv: 'GEMINI_CLI_HOME',
    defaultHomeDirname: DEFAULT_CLI_HOME_DIRNAME,
    loginCommand: 'npx gemini-app-cli login',
    ...rest,
  });
}

export async function runGeminiCli(
  argv = process.argv.slice(2),
  {
    env = process.env,
    cwd = process.cwd(),
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    signal: externalSignal,
    authManager,
    toolHandlers,
    checkUpdates = createUpdateChecker('cli', { current: CLI_VERSION }),
    historyFetch = defaultFetchGoogleHistory,
    listAllConversations = defaultListAllNativeConversations,
    clearAllConversations = defaultClearAllNativeConversations,
  } = {},
) {
  const args = [...argv];
  if (args.length === 0 || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    stdout.write(HELP_TEXT);
    return 0;
  }
  if (args[0] === 'version' || args[0] === '--version' || args[0] === '-v') {
    stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  const command = args.shift();
  const wantsJsonEarly = args.includes('--json');
  if (!KNOWN_COMMANDS.has(command)) {
    emitCliError(
      stderr,
      usageError(`Unknown command: ${command}. Run \`gemini-app --help\` for usage.`),
      { json: wantsJsonEarly },
    );
    return 2;
  }

  let parsed;
  try {
    parsed = parseCommandArgs(command, args);
  } catch (err) {
    emitCliError(stderr, err, { json: wantsJsonEarly });
    return err.exitCode || 2;
  }

  if (parsed.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (command === 'check-update') {
    return handleCheckUpdate({ parsed, stdout, stderr, checkUpdates });
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason ?? new Error('Aborted'));
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  let handlers = null;
  const streamState = { lastStreamedChar: '' };
  let auth = null;
  try {
    auth = authManager ?? createCliAuthManager({ env });
    handlers =
      toolHandlers ??
      createMcpToolHandlers({
        authManager: auth,
        clientLabel: CLI_AUTH_OWNER,
        loginCommand: 'npx gemini-app-cli login',
        errorSurface: 'cli',
        enableYoutube: true,
      });

    const handler = COMMAND_HANDLERS[command];
    if (!handler) return 2;

    return await handler({
      parsed,
      auth,
      handlers,
      cwd,
      stdin,
      stdout,
      stderr,
      signal: controller.signal,
      streamState,
      historyFetch,
      listAllConversations,
      clearAllConversations,
    });
  } catch (err) {
    if (!parsed.json && streamState.lastStreamedChar && streamState.lastStreamedChar !== '\n') {
      stdout.write('\n');
    }
    if (USAGE_ERROR_CODES.has(err?.code)) {
      emitCliError(stderr, err, { json: parsed.json });
      return err.exitCode || 2;
    }
    emitCliError(stderr, err, {
      json: parsed.json,
      formatError: handlers?.formatError
        ? (error) => handlers.formatError(error, { nativeToolTurn: command !== 'ask' })
        : undefined,
    });
    return 1;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isMainModule()) {
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    controller.abort(Object.assign(new Error('Interrupted'), { code: 'SIGINT' }));
  };
  const onSigterm = () => {
    controller.abort(Object.assign(new Error('Terminated'), { code: 'SIGTERM' }));
  };
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  runGeminiCli(process.argv.slice(2), { signal: controller.signal }).then(
    (code) => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.exitCode = interrupted ? 130 : code;
    },
    (err) => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.stderr.write(`Error: ${err?.message || String(err)}\n`);
      process.exitCode = interrupted ? 130 : 1;
    },
  );
}
