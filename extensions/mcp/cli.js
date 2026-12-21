#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  listAllNativeConversations as defaultListAllNativeConversations,
  clearAllNativeConversations as defaultClearAllNativeConversations,
} from '../../src/gateway/native-conversation-cleanup.mjs';
import { createMcpAuthManager } from './auth.js';
import { createAntigravityRoutingManager } from './antigravity-routing.js';
import {
  DEFAULT_DIRECT_BRIDGE_PORT,
  computeAuthStoreId,
  ensureDirectBridgeConfig,
  probeDirectBridge as defaultProbeDirectBridge,
  readDirectBridgeConfig,
  resolveDirectBridgeConfigPath,
  setDirectBridgeAutoStart,
} from './direct-bridge-config.js';
import { createDirectBridgeSupervisor } from './direct-bridge-supervisor.js';
import { createDirectOpenAiBridge as defaultCreateDirectOpenAiBridge } from './direct-bridge.js';
import { createMcpFeatureSettingsStore, normalizeSettingsProfile } from './settings.js';
import { createMcpToolHandlers, parseMcpNativeYoutubeEnv } from './tools.js';
import { createMcpServer, MCP_SERVER_VERSION } from './server.js';
import { SUBSCRIPTION_LABELS } from '../pi/provider.js';

const HELP_TEXT = `mcp-gemini-app v${MCP_SERVER_VERSION}
Zero-dependency native Google Gemini HTTP/2 MCP server (stdio)

Usage:
  mcp-gemini-app [serve] [--enable-youtube] [--profile <name>]  Start the MCP server over stdio (default)
  mcp-gemini-app login              Sign in to Google Gemini via localhost OAuth (accepts native Gemini Terms)
  mcp-gemini-app login --remote     Headless/VPS sign-in (paste localhost redirect URL)
  mcp-gemini-app login --no-accept-terms  Sign in only without submitting Gemini Terms acceptance
  mcp-gemini-app status          Check authentication mode and token status
  mcp-gemini-app quota           Query current subscription tier and remaining quota
  mcp-gemini-app conversations count [--json]              Show total Gemini conversation count (no titles/content)
  mcp-gemini-app conversations clear-all [--yes] [--json]  Permanently delete ALL Gemini conversations on this account
  mcp-gemini-app logout          Remove locally stored OAuth credentials
  mcp-gemini-app antigravity-routing status             Inspect Antigravity config.json Gateway routing status
  mcp-gemini-app antigravity-routing enable --direct  Configure Antigravity config.json to use the running local bridge
  mcp-gemini-app antigravity-routing disable [--force]  Restore Antigravity config.json and disable Gateway routing
  mcp-gemini-app proxy [--port <n>]                 Run lightweight loopback OpenAI bridge using Direct OAuth
  mcp-gemini-app proxy status                       Check if the local Direct OAuth bridge is running
  mcp-gemini-app --version       Print version
  mcp-gemini-app --help          Show this help

Optional environment variables:
  GEMINI_MCP_HOME            Custom credential directory (default: ~/.gemini-app2api-mcp)
  GEMINI_MCP_AUTH_PATH       Explicit path to auth.json
  GEMINI_MCP_NATIVE_YOUTUBE  Opt-in (1) to expose gemini_youtube (default: 0 / off)
  HTTPS_PROXY / HTTP_PROXY / NO_PROXY
`;

// Human-facing reminder printed once after sign-in. Always stderr so machine-readable
// stdout (status/JSON/pipelines) and the MCP stdio channel stay clean.
export const LOGIN_CHAT_PRIVACY_NOTICE = [
  '',
  'Chat privacy: explicit models (Neon / Helium / Carbon), Veo video, and YouTube summary require Gemini History ON and run as normal Gemini chats (Veo and YouTube run best-effort cleanup).',
  'Google may save prompts, code and tool results on this account — prefer a dedicated Google account. Auto, Search, Image, and Music use temporary chat.',
  '私隱提醒：明確指定模型（Neon / Helium / Carbon）、Veo 影片與 YouTube 摘要需開啟 Gemini 記錄並以普通對話執行（Veo 與 YouTube 會自動嘗試清理）；建議使用專用 Google 帳戶。Auto、搜尋、圖片與音樂使用暫時對話。',
  '隐私提醒：明确指定模型（Neon / Helium / Carbon）、Veo 视频与 YouTube 摘要需开启 Gemini 历史记录并以普通对话运行（Veo 与 YouTube 会自动尝试清理）；建议使用专用 Google 账号。Auto、搜索、图片与音乐使用临时对话。',
  'Manage Gemini Activity: https://myactivity.google.com/product/gemini (turning History off causes Google to force Auto model selection)',
  '',
].join('\n');

export async function runMcpCli(
  argv = process.argv.slice(2),
  {
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    authManager,
    toolHandlers,
    antigravityRoutingManager,
    directBridgeConfigPath,
    directBridgeSupervisor,
    probeBridge = defaultProbeDirectBridge,
    createBridge = defaultCreateDirectOpenAiBridge,
    signal,
    listAllConversations = defaultListAllNativeConversations,
    clearAllConversations = defaultClearAllNativeConversations,
  } = {},
) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'serve';

  if (args.includes('--help') || args.includes('-h') || command === 'help') {
    stdout.write(HELP_TEXT);
    return 0;
  }
  if (args.includes('--version') || args.includes('-v') || command === 'version') {
    stdout.write(`${MCP_SERVER_VERSION}\n`);
    return 0;
  }

  if (command === 'antigravity-routing') {
    const sub = args.shift();
    if (sub === 'status') {
      if (args.length > 0) {
        stderr.write(`Unknown argument for \`antigravity-routing status\`: ${args[0]}\n`);
        return 2;
      }
      const manager = antigravityRoutingManager ?? createAntigravityRoutingManager({ env });
      const info = manager.getStatus();
      stdout.write(JSON.stringify(info, null, 2) + '\n');
      return 0;
    }
    if (sub === 'enable') {
      for (const arg of args) {
        if (arg !== '--direct') {
          stderr.write(`Unknown argument for \`antigravity-routing enable\`: ${arg}\n`);
          return 2;
        }
      }
      if (!args.includes('--direct')) {
        stderr.write(
          'Missing `--direct` flag for `antigravity-routing enable` (expected `mcp-gemini-app antigravity-routing enable --direct`).\n',
        );
        return 2;
      }
      const bridgeConfigPath = directBridgeConfigPath ?? resolveDirectBridgeConfigPath({ env });
      let cfg;
      try {
        cfg = readDirectBridgeConfig(bridgeConfigPath);
      } catch (err) {
        const prefix = err?.code ? `[${err.code}] ` : '';
        stderr.write(`${prefix}${err?.message || String(err)}\n`);
        return 1;
      }
      if (!cfg) {
        stderr.write('Local Direct Bridge is not running. Start it first with `npx -y mcp-gemini-app proxy`.\n');
        return 1;
      }
      const auth = authManager ?? createMcpAuthManager({ env });
      const expectedAuthStoreId = computeAuthStoreId(auth?.authPath || null);
      if (cfg.authStoreId && expectedAuthStoreId && cfg.authStoreId !== expectedAuthStoreId) {
        stderr.write(
          '[DIRECT_BRIDGE_CREDENTIAL_MISMATCH] Local Direct Bridge belongs to a different OAuth credential file (GEMINI_MCP_AUTH_PATH).\n',
        );
        return 1;
      }
      const probe = await probeBridge({
        ...cfg,
        authStoreId: cfg.authStoreId ?? null,
      });
      if (!probe?.running) {
        if (probe?.portConflict) {
          stderr.write(
            `[DIRECT_BRIDGE_PORT_CONFLICT] Port ${cfg.port} is in use by another process instead of the Local Direct Bridge. Start the bridge on another port with \`npx -y mcp-gemini-app proxy --port <n>\`.\n`,
          );
        } else {
          stderr.write(
            '[DIRECT_BRIDGE_NOT_RUNNING] Local Direct Bridge is not running. Start it first with `npx -y mcp-gemini-app proxy`.\n',
          );
        }
        return 1;
      }
      if (!probe.signedIn) {
        stderr.write('[MCP_AUTH_REQUIRED] Sign in first with `mcp-gemini-app login`.\n');
        return 1;
      }
      const routableModels = Array.isArray(probe.routableModels) ? probe.routableModels : [];
      if (routableModels.length === 0) {
        stderr.write('[NO_ROUTABLE_GATEWAY_MODELS] No routable models available.\n');
        return 1;
      }
      const manager = antigravityRoutingManager ?? createAntigravityRoutingManager({ env });
      try {
        const res = manager.enable({
          url: probe.url,
          apiKey: cfg.apiKey,
          routableModels,
        });
        const modelCount = res.status?.modelIds?.length ?? routableModels.length;
        const defaultId = res.status?.defaultModelId || 'auto';
        stdout.write(
          `Antigravity model routing configured for Local Direct Bridge (${probe.url}, ${modelCount} model(s), default: ${defaultId}).\n` +
          'Restart Antigravity for changes to take effect.\n',
        );
        return 0;
      } catch (err) {
        const prefix = err?.code ? `[${err.code}] ` : '';
        stderr.write(`${prefix}${err?.message || String(err)}\n`);
        return 1;
      }
    }
    if (sub === 'disable') {
      const allowedDisableFlags = new Set(['--force']);
      for (const arg of args) {
        if (!allowedDisableFlags.has(arg)) {
          stderr.write(`Unknown argument for \`antigravity-routing disable\`: ${arg}\n`);
          return 2;
        }
      }
      const force = args.includes('--force');
      const manager = antigravityRoutingManager ?? createAntigravityRoutingManager({ env });
      const bridgeConfigPath = directBridgeConfigPath ?? resolveDirectBridgeConfigPath({ env });
      try {
        const res = manager.disable({ force });
        try {
          setDirectBridgeAutoStart(bridgeConfigPath, false);
        } catch {}
        if (res.alreadyDisabled) {
          stdout.write(`Antigravity Gateway routing is already disabled (${res.status.configPath}).\n`);
        } else {
          stdout.write(
            `Antigravity Gateway routing disabled and config restored (${res.status.configPath}).\n` +
            'Restart Antigravity for changes to take effect.\n',
          );
        }
        return 0;
      } catch (err) {
        const prefix = err?.code ? `[${err.code}] ` : '';
        stderr.write(`${prefix}${err?.message || String(err)}\n`);
        if (err?.code === 'ANTIGRAVITY_CONFIG_DRIFT' || err?.code === 'ANTIGRAVITY_GATEWAY_UNMANAGED') {
          stderr.write('Run `mcp-gemini-app antigravity-routing disable --force` to reset gateway/models fields anyway.\n');
        } else if (err?.code === 'ANTIGRAVITY_OWNERSHIP_PATH_MISMATCH' || err?.code === 'ANTIGRAVITY_STATE_CORRUPT') {
          stderr.write(
            'Automatic restore is disabled to protect your config and backup state. Inspect and restore `~/.gemini/config/config.json` manually.\n',
          );
        }
        return 1;
      }
    }
    stderr.write(
      `${sub ? `Unknown subcommand for \`antigravity-routing\`: ${sub}` : 'Missing subcommand for `antigravity-routing` (expected `status`, `enable --direct`, or `disable`)'}\n` +
      'Run `mcp-gemini-app --help` for usage.\n',
    );
    return 2;
  }

  if (command === 'proxy') {
    const bridgeConfigPath = directBridgeConfigPath ?? resolveDirectBridgeConfigPath({ env });
    let statusMode = false;
    let port;
    const parsePort = (rawPort) => {
      if (!/^\d+$/.test(rawPort)) return null;
      const parsed = Number(rawPort);
      return Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : null;
    };
    if (args[0] === 'status') {
      args.shift();
      statusMode = true;
      if (args.length > 0) {
        stderr.write(`Unknown argument for \`proxy status\`: ${args[0]}\n`);
        return 2;
      }
    } else {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--status') {
          statusMode = true;
        } else if (arg === '--port') {
          if (i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith('-')) {
            stderr.write('Missing value for --port\nRun `mcp-gemini-app --help` for usage.\n');
            return 2;
          }
          const parsed = parsePort(args[++i]);
          if (parsed === null) {
            stderr.write(`Invalid --port value (expected integer 1024..65535)\n`);
            return 2;
          }
          port = parsed;
        } else if (arg.startsWith('--port=')) {
          const parsed = parsePort(arg.slice('--port='.length));
          if (parsed === null) {
            stderr.write(`Invalid --port value (expected integer 1024..65535)\n`);
            return 2;
          }
          port = parsed;
        } else {
          stderr.write(`Unknown argument for \`proxy\`: ${arg}\n`);
          return 2;
        }
      }
      if (statusMode && port !== undefined) {
        stderr.write('Cannot combine --status and --port.\n');
        return 2;
      }
    }

    if (statusMode) {
      let cfg;
      try {
        cfg = readDirectBridgeConfig(bridgeConfigPath);
      } catch (err) {
        const prefix = err?.code ? `[${err.code}] ` : '';
        stderr.write(`${prefix}${err?.message || String(err)}\n`);
        return 1;
      }
      if (!cfg) {
        stdout.write(
          JSON.stringify(
            {
              running: false,
              configured: false,
              port: DEFAULT_DIRECT_BRIDGE_PORT,
            },
            null,
            2,
          ) + '\n',
        );
        return 1;
      }
      const res = await probeBridge({
        ...cfg,
        authStoreId: cfg.authStoreId ?? null,
      });
      const statusPayload = {
        running: Boolean(res?.running),
        configured: true,
        port: cfg.port,
        url: res?.url ?? `http://127.0.0.1:${cfg.port}`,
        portConflict: Boolean(res?.portConflict),
        signedIn: Boolean(res?.signedIn ?? false),
        routableModels: Array.isArray(res?.routableModels) ? res.routableModels : [],
      };
      stdout.write(JSON.stringify(statusPayload, null, 2) + '\n');
      return statusPayload.running ? 0 : 1;
    }

    const auth = authManager ?? createMcpAuthManager({ env });
    const authStoreId = computeAuthStoreId(auth?.authPath || null);
    let baseCfg;
    try {
      baseCfg = ensureDirectBridgeConfig(bridgeConfigPath, { authStoreId });
    } catch (err) {
      const prefix = err?.code ? `[${err.code}] ` : '';
      stderr.write(`${prefix}${err?.message || String(err)}\n`);
      return 1;
    }
    if (baseCfg.authStoreId && authStoreId && baseCfg.authStoreId !== authStoreId) {
      stderr.write(
        '[DIRECT_BRIDGE_CREDENTIAL_MISMATCH] Local Direct Bridge belongs to a different OAuth credential file (GEMINI_MCP_AUTH_PATH).\n',
      );
      return 1;
    }
    const requestedPort = port;
    let cfg =
      requestedPort !== undefined && requestedPort !== baseCfg.port
        ? { ...baseCfg, port: requestedPort }
        : baseCfg;
    const bridge = createBridge({
      authManager: auth,
      config: cfg,
      env,
      version: MCP_SERVER_VERSION,
    });
    let startInfo;
    try {
      startInfo = await bridge.start();
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        const probe = await probeBridge({
          ...cfg,
          authStoreId: cfg.authStoreId || authStoreId,
        });
        if (probe?.running) {
          stdout.write(`Local Direct Bridge is already running on http://127.0.0.1:${cfg.port}\n`);
          return 0;
        }
        stderr.write(`Port ${cfg.port} is already in use by another process. Pass --port <n> to use another port.\n`);
        return 1;
      }
      const prefix = err?.code ? `[${err.code}] ` : '';
      stderr.write(`${prefix}${err?.message || String(err)}\n`);
      return 1;
    }
    if (requestedPort !== undefined && requestedPort !== baseCfg.port) {
      try {
        cfg = ensureDirectBridgeConfig(bridgeConfigPath, { port: requestedPort, authStoreId });
      } catch (err) {
        await bridge.stop().catch(() => {});
        const prefix = err?.code ? `[${err.code}] ` : '';
        stderr.write(`${prefix}${err?.message || String(err)}\n`);
        return 1;
      }
    }
    const listeningPort = startInfo?.port ?? cfg.port;
    stdout.write(`mcp-gemini-app Direct Bridge listening on http://127.0.0.1:${listeningPort}\n`);
    if (!auth.status?.()?.signedIn) {
      stderr.write('Not signed in yet. Run `mcp-gemini-app login` or sign in via the Gemini App panel.\n');
    }
    stdout.write(
      'Enable Antigravity routing via the Gemini App panel or `mcp-gemini-app antigravity-routing enable --direct`. Press Ctrl+C to stop.\n',
    );
    try {
      if (!signal?.aborted) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            process.off('SIGINT', finish);
            process.off('SIGTERM', finish);
            signal?.removeEventListener('abort', finish);
            resolve();
          };
          process.once('SIGINT', finish);
          process.once('SIGTERM', finish);
          signal?.addEventListener('abort', finish, { once: true });
        });
      }
    } finally {
      await bridge.stop();
    }
    return 0;
  }

  const auth = authManager ?? createMcpAuthManager({ env });

  if (command === 'login') {
    const allowedLoginFlags = new Set(['--remote', '--accept-terms', '--no-accept-terms']);
    for (const arg of args) {
      if (!allowedLoginFlags.has(arg)) {
        stderr.write(`Unknown argument for \`login\`: ${arg}\n`);
        return 1;
      }
    }
    const remote = args.includes('--remote');
    const explicitAccept = args.includes('--accept-terms');
    const noAccept = args.includes('--no-accept-terms');
    if (explicitAccept && noAccept) {
      stderr.write('Cannot combine --accept-terms and --no-accept-terms.\n');
      return 1;
    }
    const acceptTerms = !noAccept;
    const result = await auth.login({ remote, acceptTerms, input: stdin, output: stderr });
    const tierLabel = SUBSCRIPTION_LABELS[result.subscriptionTier] || result.subscriptionTier || 'Unknown';
    const who = result.accountEmail ? ` as ${result.accountEmail}` : '';
    stdout.write(`Signed in to Google Gemini${who} (tier: ${tierLabel}). Credentials saved to ${result.authPath}\n`);
    // Reminder goes to stderr only: stdout stays one machine-readable line for pipelines/JSON.
    stderr.write(LOGIN_CHAT_PRIVACY_NOTICE);
    return 0;
  }

  if (command === 'logout') {
    const removed = auth.logout();
    stdout.write(removed ? `Removed credentials at ${auth.authPath}\n` : 'No stored credentials found.\n');
    return 0;
  }

  if (command === 'status') {
    const info = auth.status();
    stdout.write(JSON.stringify(info, null, 2) + '\n');
    return info.signedIn ? 0 : 1;
  }

  if (command === 'quota') {
    const handlers = toolHandlers ?? createMcpToolHandlers({ authManager: auth });
    const res = await handlers.callTool('gemini_quota', {});
    const text = res.content?.map((c) => c.text).join('\n') || '';
    if (res.isError) {
      stderr.write(`${text}\n`);
      return 1;
    }
    stdout.write(`${text}\n`);
    return 0;
  }

  if (command === 'conversations') {
    const sub = args.shift();
    if (sub !== 'count' && sub !== 'clear-all') {
      stderr.write(
        `${sub ? `Unknown subcommand for \`conversations\`: ${sub}` : 'Missing subcommand for `conversations` (expected `count` or `clear-all`)'}\n` +
        'Run `mcp-gemini-app --help` for usage.\n',
      );
      return 2;
    }
    let yes = false;
    let json = false;
    for (const arg of args) {
      if (arg === '--json') {
        json = true;
      } else if (arg === '--yes') {
        if (sub !== 'clear-all') {
          stderr.write('Option --yes is only valid with `mcp-gemini-app conversations clear-all`.\n');
          return 2;
        }
        yes = true;
      } else {
        stderr.write(`Unknown argument for \`conversations ${sub}\`: ${arg}\n`);
        return 2;
      }
    }

    const emitErr = (code, message) => {
      if (json) {
        stderr.write(JSON.stringify({ ok: false, code, error: message }) + '\n');
      } else {
        stderr.write(`Error: ${message}\n`);
      }
    };

    if (sub === 'count') {
      let accessToken = '';
      try {
        const cred = await auth.getValidCredential();
        accessToken = typeof cred?.access === 'string' ? cred.access : '';
      } catch (err) {
        const code = typeof err?.code === 'string' && err.code ? err.code : 'ACCOUNT_LOGIN_REQUIRED';
        emitErr(code, `No usable Google Gemini credentials (${code}). Run \`mcp-gemini-app login\` to sign in.`);
        return 1;
      }
      if (!accessToken) {
        emitErr('ACCOUNT_LOGIN_REQUIRED', 'No usable Google Gemini credentials. Run `mcp-gemini-app login` to sign in.');
        return 1;
      }
      const res = await listAllConversations(accessToken);
      if (!res?.ok) {
        const code = typeof res?.code === 'string' && res.code ? res.code : 'CLEANUP_LIST_FAILED';
        emitErr(code, `Gemini conversations could not be listed (${code}).`);
        return 1;
      }
      const count = Array.isArray(res.conversations) ? res.conversations.length : 0;
      const truncated = Boolean(res.truncated);
      const pages = Number.isInteger(res.pages) ? res.pages : 0;
      if (json) {
        stdout.write(JSON.stringify({ ok: true, count, truncated, pages }, null, 2) + '\n');
      } else {
        stdout.write(`Gemini conversations: ${count}${truncated ? ' (truncated; more exist upstream)' : ''}\n`);
      }
      return 0;
    }

    // sub === 'clear-all'
    const initialStatus = typeof auth?.status === 'function' ? auth.status() : null;
    const expectedAccountEpoch = Number.isSafeInteger(initialStatus?.accountEpoch)
      ? initialStatus.accountEpoch
      : undefined;
    if (!yes) {
      if (!stdin?.isTTY) {
        emitErr(
          'CONFIRMATION_REQUIRED',
          'Refusing to clear all Gemini conversations without interactive TTY confirmation. Re-run with --yes to confirm.',
        );
        return 2;
      }
      stderr.write(
        'WARNING: This will permanently delete ALL Gemini conversations on this Google account across web, mobile, and API.\n' +
        'This action cannot be undone.\n' +
        'Type DELETE ALL to confirm: ',
      );
      const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
      let answer = null;
      try {
        answer = await new Promise((resolve) => {
          let settled = false;
          const onLine = (line) => {
            if (settled) return;
            settled = true;
            rl.off('close', onClose);
            resolve(line);
          };
          const onClose = () => {
            if (settled) return;
            settled = true;
            rl.off('line', onLine);
            resolve(null);
          };
          rl.once('line', onLine);
          rl.once('close', onClose);
        });
      } finally {
        rl.close();
      }
      if (typeof answer !== 'string' || answer.trim() !== 'DELETE ALL') {
        emitErr('CONFIRMATION_CANCELLED', 'Aborted: confirmation did not match "DELETE ALL".');
        return 1;
      }
    }

    let authMismatchErr = null;
    const res = await clearAllConversations({
      getAccessToken: async () => {
        try {
          const cred = await auth.getValidCredential(
            expectedAccountEpoch !== undefined ? { expectedAccountEpoch } : undefined,
          );
          if (
            expectedAccountEpoch !== undefined &&
            Number.isSafeInteger(cred?.accountEpoch) &&
            cred.accountEpoch !== expectedAccountEpoch
          ) {
            throw Object.assign(
              new Error('Google Gemini account changed during conversation cleanup; aborting.'),
              { code: 'OAUTH_ACCOUNT_CHANGED' },
            );
          }
          return typeof cred?.access === 'string' ? cred.access : '';
        } catch (err) {
          if (err?.code === 'OAUTH_ACCOUNT_CHANGED' || err?.code === 'OAUTH_LOGGED_OUT') {
            authMismatchErr = err;
          }
          throw err;
        }
      },
    });
    const discovered = res?.discovered ?? 0;
    const attempted = res?.attempted ?? 0;
    const deleted = res?.deleted ?? 0;
    const skippedActive = res?.skippedActive ?? 0;
    const failed = res?.failed ?? 0;
    const remaining = res?.remaining ?? 0;
    const verified = Boolean(res?.verified);
    const truncated = Boolean(res?.truncated);
    if (!res?.ok) {
      const code =
        authMismatchErr && (!res?.code || res.code === 'CLEANUP_INVALID_CREDENTIAL')
          ? authMismatchErr.code
          : typeof res?.code === 'string' && res.code
            ? res.code
            : 'CLEANUP_FAILED';
      const msg = `Failed to clear all Gemini conversations (${code}): deleted=${deleted}, failed=${failed}, remaining=${remaining}, verified=${verified}`;
      if (json) {
        stderr.write(
          JSON.stringify({
            ok: false,
            code,
            error: msg,
            discovered,
            attempted,
            deleted,
            skippedActive,
            failed,
            remaining,
            verified,
            truncated,
          }) + '\n',
        );
      } else {
        stderr.write(`Error: ${msg}\n`);
      }
      return 1;
    }
    if (json) {
      stdout.write(
        JSON.stringify(
          {
            ok: true,
            discovered,
            attempted,
            deleted,
            skippedActive,
            failed,
            remaining,
            verified,
            truncated,
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      stdout.write(
        `Cleared Gemini conversations: deleted=${deleted}, failed=${failed}, remaining=${remaining}, verified=${verified}\n`,
      );
    }
    return 0;
  }

  if (command === 'serve') {
    let enableYoutubeFlag = false;
    let rawProfile = env.GEMINI_MCP_PROFILE;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--enable-youtube') {
        enableYoutubeFlag = true;
      } else if (arg === '--profile') {
        if (i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith('-')) {
          stderr.write('Missing value for --profile\nRun `mcp-gemini-app --help` for usage.\n');
          return 2;
        }
        rawProfile = args[++i];
      } else if (arg.startsWith('--profile=')) {
        rawProfile = arg.slice('--profile='.length);
      } else {
        stderr.write(`Unknown option for serve: ${arg}\nRun \`mcp-gemini-app --help\` for usage.\n`);
        return 2;
      }
    }
    let profile;
    try {
      profile = normalizeSettingsProfile(rawProfile);
    } catch (err) {
      stderr.write(`${err.message}\n`);
      return 2;
    }
    let enableYoutubeEnv = false;
    try {
      enableYoutubeEnv = parseMcpNativeYoutubeEnv(env.GEMINI_MCP_NATIVE_YOUTUBE);
    } catch (err) {
      stderr.write(`${err.message}\n`);
      return 2;
    }
    const enableYoutube = enableYoutubeFlag || enableYoutubeEnv;
    const featureSettings = toolHandlers
      ? undefined
      : createMcpFeatureSettingsStore({ profile, youtubeDefault: enableYoutube, env });
    const routingManager = antigravityRoutingManager ?? createAntigravityRoutingManager({ env });
    const bridgeConfigPath = directBridgeConfigPath ?? resolveDirectBridgeConfigPath({ env });
    const bridgeHooks = {
      isBusy: () => false,
      onTurnStart: () => {},
      onTurnEnd: () => {},
    };
    const supervisor = directBridgeSupervisor ?? createDirectBridgeSupervisor({
      authManager: auth,
      routingManager,
      configPath: bridgeConfigPath,
      env,
      version: MCP_SERVER_VERSION,
      isBusy: () => bridgeHooks.isBusy(),
      onTurnStart: () => bridgeHooks.onTurnStart(),
      onTurnEnd: () => bridgeHooks.onTurnEnd(),
    });
    const handlers = toolHandlers ?? createMcpToolHandlers({
      authManager: auth,
      enableYoutube,
      featureSettings,
      antigravityRoutingManager: routingManager,
      directBridgeConfigPath: bridgeConfigPath,
      directBridgeSupervisor: supervisor,
      directBridgeHooks: bridgeHooks,
      env,
    });
    const server = createMcpServer({ toolHandlers: handlers });
    let runner;
    const onSignal = () => runner?.stop();
    try {
      try {
        await supervisor.autoStartIfEnabled();
      } catch (err) {
        stderr.write(`[mcp-gemini-app] Direct Bridge auto-start skipped: ${err?.message || String(err)}\n`);
      }
      runner = server.startStdio({ input: stdin, output: stdout });
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      await runner.done;
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await supervisor.dispose();
    }
    return 0;
  }

  stderr.write(`Unknown command: ${command}\nRun \`mcp-gemini-app --help\` for usage.\n`);
  return 2;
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
  runMcpCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Error: ${err?.message || String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
