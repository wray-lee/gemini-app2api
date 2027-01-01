#!/usr/bin/env node
/** Product entry. Does not import the legacy server, IPC bridge or account store. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  StateStore,
  validateSettings,
  parseNativeYoutubeEnv,
  parsePrefixCacheEnv,
  parseAutoDeleteConversationsEnv,
  parseQueueWaitMsEnv,
  parseQueueMaxPendingEnv,
  parseDowngradeBackoffRetriesEnv,
  parseQuotaFailoverEnv,
  parseEmptyResponseFailoverEnv,
  parseAutomaticRecoveryEnv,
  fault,
} from "./gateway/state.mjs";
import { createGateway, parseProbeHosts, parseChatStreamThoughtsEnv, parseStreamToolCallsEnv } from "./gateway/app.mjs";
import { resolveNativeSearchMaxPromptBytes } from "./openai-contract.mjs";
import { resolvePromptToolLimitsEnv } from "./prompt-tool-schema.mjs";
import { loadLocalEnvironment } from "./gateway/environment.mjs";
import { parseRoutingAccountIds } from './gateway/routing-policy.mjs';
import { HTTP2_PING_INTERVAL_ENV, parseHttp2PingIntervalEnv } from './gateway/native-transport.mjs';
import { resolvePrefixCacheLimitsEnv, resolvePrefixCacheTtlEnv } from './gateway/continuation-cache.mjs';

async function closeBounded(instance, timeoutMs = 7000) {
  if (!instance) return { ok: true, timedOut: false };
  let timer;
  let timedOut = false;
  const closing = Promise.resolve()
    .then(() => instance.close())
    .then(() => ({ ok: true }))
    .catch(() => ({ ok: false }));
  try {
    const result = await Promise.race([
      closing,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ ok: false });
        }, timeoutMs);
      }),
    ]);
    return { ok: result.ok && !timedOut, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function startGatewayServer({ allowCwdDotenv = true } = {}) {
let store, app;
try {
  loadLocalEnvironment({ allowCwdDotenv });
  const nativeYoutubeDefault = parseNativeYoutubeEnv(process.env.GATEWAY_NATIVE_YOUTUBE);
  const prefixCacheDefault = parsePrefixCacheEnv(process.env.GATEWAY_PREFIX_CACHE);
  const autoDeleteConversationsDefault = parseAutoDeleteConversationsEnv(process.env.GATEWAY_AUTO_DELETE_CONVERSATIONS);
  const queueWaitMsDefault = parseQueueWaitMsEnv(process.env.GATEWAY_QUEUE_WAIT_MS);
  const queueMaxPendingDefault = parseQueueMaxPendingEnv(process.env.GATEWAY_QUEUE_MAX_PENDING);
  const downgradeBackoffRetriesDefault = parseDowngradeBackoffRetriesEnv(process.env.GATEWAY_DOWNGRADE_BACKOFF_RETRIES);
  const quotaFailoverDefault = parseQuotaFailoverEnv(process.env.GATEWAY_QUOTA_FAILOVER);
  const emptyResponseFailoverDefault = parseEmptyResponseFailoverEnv(process.env.GATEWAY_EMPTY_RESPONSE_FAILOVER);
  const automaticRecoveryDefault = parseAutomaticRecoveryEnv(process.env.GATEWAY_AUTOMATIC_RECOVERY);
  const chatStreamThoughtsDefault = parseChatStreamThoughtsEnv(process.env.GATEWAY_CHAT_STREAM_THOUGHTS);
  const streamToolCallsDefault = parseStreamToolCallsEnv(process.env.GATEWAY_STREAM_TOOL_CALLS);
  const nativeSearchMaxPromptBytes = resolveNativeSearchMaxPromptBytes(process.env.GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES);
  const toolLimits = resolvePromptToolLimitsEnv(process.env);
  store = new StateStore({
    nativeYoutubeDefault,
    prefixCacheDefault,
    autoDeleteConversationsDefault,
    queueWaitMsDefault,
    queueMaxPendingDefault,
    downgradeBackoffRetriesDefault,
    chatStreamThoughtsDefault,
    streamToolCallsDefault,
    quotaFailoverDefault,
    emptyResponseFailoverDefault,
    automaticRecoveryDefault,
    createIfMissing: false,
  });
  store.lock();
  store.reload();
  const settings = store.settings();
  if (process.env.GATEWAY_HOST !== undefined)
    settings.host = process.env.GATEWAY_HOST;
  if (process.env.PORT !== undefined) settings.port = Number(process.env.PORT);
  validateSettings(settings);
  const external = !["127.0.0.1", "::1"].includes(settings.host);
  let publicOrigin = process.env.GATEWAY_PUBLIC_ORIGIN ?? null;
  if (publicOrigin) {
    let u;
    try {
      u = new URL(publicOrigin);
    } catch {
      throw fault("INVALID_PUBLIC_ORIGIN");
    }
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.pathname !== "/" ||
      u.search ||
      u.hash
    )
      throw fault("INVALID_PUBLIC_ORIGIN");
    if (
      u.protocol === "http:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
    )
      throw fault("TLS_REQUIRED");
    publicOrigin = u.origin;
  }
  if (external && (process.env.GATEWAY_ALLOW_REMOTE !== "1" || !publicOrigin))
    throw fault("EXPLICIT_REMOTE_CONFIGURATION_REQUIRED");
  if (
    !process.env.GATEWAY_ADMIN_PASSWORD &&
    (external ||
      (publicOrigin &&
        !["127.0.0.1", "localhost", "[::1]"].includes(
          new URL(publicOrigin).hostname,
        )))
  )
    throw fault("ADMIN_PASSWORD_REQUIRED_FOR_REMOTE", 503);
  const callbackPort = Number(process.env.GATEWAY_CALLBACK_PORT ?? 18765);
  if (
    !Number.isSafeInteger(callbackPort) ||
    callbackPort < 1 ||
    callbackPort > 65535
  )
    throw fault("INVALID_CALLBACK_PORT");
  const callbackHost = process.env.GATEWAY_CALLBACK_HOST ?? "127.0.0.1";
  if (!["127.0.0.1", "0.0.0.0"].includes(callbackHost))
    throw fault("INVALID_CALLBACK_HOST");
  if (callbackHost === "0.0.0.0" && process.env.GATEWAY_ALLOW_REMOTE !== "1")
    throw fault("EXPLICIT_REMOTE_CONFIGURATION_REQUIRED");
  const routingAccountIds = parseRoutingAccountIds(process.env.GATEWAY_ROUTING_ACCOUNT_IDS);
  const probeHosts = parseProbeHosts(process.env.GATEWAY_ALLOWED_PROBE_HOSTS);
  const persistentChat = process.env.GATEWAY_PERSISTENT_CHAT;
  if (persistentChat !== undefined && !['0', '1'].includes(persistentChat)) throw fault('INVALID_PERSISTENT_CHAT');
  // Fail fast on invalid HTTP/2 keepalive or prefix-cache capacity overrides.
  parseHttp2PingIntervalEnv(process.env[HTTP2_PING_INTERVAL_ENV]);
  const prefixCacheLimits = {
    ...resolvePrefixCacheLimitsEnv(process.env),
    ...resolvePrefixCacheTtlEnv(process.env),
  };
  store.ensureInitialized();
  app = createGateway({
    store,
    publicOrigin,
    secureCookies: publicOrigin?.startsWith("https:") ?? false,
    allowFailover: process.env.GATEWAY_LIVE_VALIDATION !== "1",
    allowQuotaFailover: quotaFailoverDefault,
    allowEmptyResponseFailover: emptyResponseFailoverDefault,
    allowAutomaticRecovery: automaticRecoveryDefault,
    allowPersistentChat: persistentChat === '1',
    routingAccountIds,
    probeHosts,
    callbackPort,
    callbackHost,
    nativeSearchMaxPromptBytes,
    chatStreamThoughts: chatStreamThoughtsDefault,
    streamToolCalls: streamToolCallsDefault,
    prefixCacheLimits,
    toolLimits,
  });
  const origin = await app.listen(settings);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    let closeResult = { ok: true, timedOut: false };
    let unlockFailed = false;
    try {
      closeResult = await closeBounded(app, 7000);
    } finally {
      try {
        store.unlock();
      } catch {
        unlockFailed = true;
      }
    }
    if (!closeResult.ok || unlockFailed) {
      const code = closeResult.timedOut
        ? "SHUTDOWN_TIMEOUT"
        : unlockFailed
          ? "UNLOCK_FAILED"
          : "CLOSE_FAILED";
      try {
        fs.writeSync(
          2,
          JSON.stringify({ event: "gateway.shutdown_failed", code }) + "\n",
        );
      } catch {}
      process.exit(1);
    }
    process.exit(0);
  };
  const onSignal = () => {
    void shutdown();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  if (process.platform === "win32") process.on("SIGBREAK", onSignal);
  console.log(
    JSON.stringify({
      event: "gateway.started",
      mode: "native-direct",
      origin,
      ready: app.overview().ready,
      toolProtocol: "prompt",
      nativeYoutubeEnabled: store.settings().nativeYoutubeEnabled,
    }),
  );
} catch (error) {
  const startupClose = await closeBounded(app, 7000);
  let startupUnlockFailed = false;
  try {
    store?.unlock();
  } catch {
    startupUnlockFailed = true;
  }
  const code = /^[A-Z0-9_]+$/.test(error?.code ?? "")
    ? error.code
    : "STARTUP_FAILED";
  try {
    fs.writeSync(
      2,
      JSON.stringify({
        event: "gateway.start_failed",
        code,
        ...(startupUnlockFailed ? { unlockFailed: true } : {}),
        ...(!startupClose.ok
          ? {
              cleanupCode: startupClose.timedOut
                ? "SHUTDOWN_TIMEOUT"
                : "CLOSE_FAILED",
            }
          : {}),
      }) + "\n",
    );
  } catch {}
  process.exit(1);
}
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  (() => {
    try {
      return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
  })();

if (isDirectEntry) {
  await startGatewayServer({ allowCwdDotenv: true });
}
