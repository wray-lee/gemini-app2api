import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGeminiOAuthAuth } from './auth.js';
import { createGeminiStreamHandler, resolvePiPrefixCache, resolvePiStreamThoughts } from './stream.js';
import { FREE_TIER_MODELS, MODEL_SPECS } from '../../src/openai-contract.mjs';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleHistory as dfltHistoryRead, fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo, sortQuotaUsageRows } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription, isModelExcludedForTier } from '../../src/gateway/subscription.mjs';
import {
  clearAllNativeConversations as defaultClearAllNativeConversations,
  listAllNativeConversations as defaultListAllNativeConversations,
} from '../../src/gateway/native-conversation-cleanup.mjs';

const BASE_URL = 'https://robinfrontend-pa.googleapis.com';
const PROVIDER_ID = 'gemini-app';
const API_ID = 'gemini-app-api';

export const SUBSCRIPTION_LABELS = Object.freeze({
  free: 'Free',
  plus: 'AI Plus',
  pro: 'AI Pro',
  ultra: 'AI Ultra',
  ultra_neon: 'Ultra/Neon',
});

export function filterGeminiModels(models, credential) {
  if (!Array.isArray(models)) return [];
  const tier =
    credential?.type === 'oauth' && credential.subscriptionRpc === 'GetUserStatus'
      ? credential.subscriptionTier
      : undefined;
  if (tier === 'free') {
    // With no saved choice Pi starts on the first listed model, so list ours in FREE_TIER_MODELS
    // order (default first). Other providers keep their positions.
    const own = FREE_TIER_MODELS.flatMap((id) => models.filter((m) => m.provider === PROVIDER_ID && m.id === id));
    return models
      .filter((m) => m.provider !== PROVIDER_ID || FREE_TIER_MODELS.includes(m.id))
      .map((m) => (m.provider === PROVIDER_ID ? own.shift() : m));
  }
  return models.filter((m) => m.provider !== PROVIDER_ID || !isModelExcludedForTier(m.id, tier));
}

const PI_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
});

export const MODELS = Object.freeze(
  Object.entries(MODEL_SPECS).map(([id, spec]) => ({
    id,
    name: spec.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: BASE_URL,
    type: 'chat',
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    input: ['text', 'image'],
    reasoning: spec.reasoning,
    ...(spec.reasoning ? { thinkingLevelMap: { ...PI_THINKING_LEVEL_MAP } } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })),
);

export const geminiHistoryLabel = (v) => (v === true ? 'ON' : v === false ? 'OFF' : 'Unknown');

// Code-only errors: upstream text is never surfaced.
const historyCode = (err, fallback) =>
  typeof err?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code) ? err.code : fallback;

const historyStatusLine = (v) =>
  `Gemini History: ${geminiHistoryLabel(v)}` +
  (v === true
    ? " — explicit models work normally (chats may be saved to this account's Gemini history; use a dedicated account)."
    : v === false
      ? ' — Google forces Auto model selection while History is off, so explicit models (gemini-neon, gemini-helium, gemini-carbon) will fail until turned on at https://myactivity.google.com/product/gemini.'
      : ' — no explicit Gemini Apps Activity setting returned.');

const deliverNotice = (ctx, msg, level = 'info', { stderr } = {}) => {
  if (ctx?.hasUI !== false && typeof ctx?.ui?.notify === 'function') {
    try { ctx.ui.notify(msg, level); return true; } catch { return false; }
  }
  try { stderr.write(msg + '\n'); return true; } catch { return false; }
};

function formatQuotaResetDisplay(rawTimestamp, nowMs = Date.now()) {
  if (typeof rawTimestamp !== 'string' || !rawTimestamp.trim()) return '';
  const raw = rawTimestamp.trim();
  const ms = /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(ms)) return ` (resets: ${raw})`;
  let localText = raw;
  try {
    localText = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  } catch {
    localText = raw;
  }
  const diffMs = ms - nowMs;
  if (diffMs <= 0) return ` (reset time passed, ${localText})`;
  if (diffMs < 60_000) return ` (resetting soon, ${localText})`;
  const totalMins = Math.ceil(diffMs / 60_000);
  const d = Math.floor(totalMins / 1440);
  const h = Math.floor((totalMins % 1440) / 60);
  const m = totalMins % 60;
  const countdown = d >= 1
    ? (h > 0 ? `in ${d}d ${h}h` : `in ${d}d`)
    : h >= 1
      ? (m > 0 ? `in ${h}h ${m}m` : `in ${h}h`)
      : `in ${m}m`;
  return ` (resets ${countdown}, ${localText})`;
}

export function formatQuotaDisplay(usageInfo, subscriptionInfo, { nowMs = Date.now() } = {}) {
  const tier = subscriptionInfo?.tier;
  const label = tier && tier !== 'unknown' ? SUBSCRIPTION_LABELS[tier] || tier : null;
  const header = label
    ? tier === 'free'
      ? `Gemini Subscription: ${label} (available models: ${FREE_TIER_MODELS.join(', ')})`
      : `Gemini Subscription: ${label}`
    : null;
  if (!usageInfo?.usageRows?.length) {
    const emptyMsg = 'No active quota limits reported for this account.';
    return header ? `${header}\n${emptyMsg}` : emptyMsg;
  }
  const lines = sortQuotaUsageRows(usageInfo.usageRows).map((row) => {
    const reset = formatQuotaResetDisplay(row.providerTimestamp, nowMs);
    if (row.providerPercent === null || !Number.isFinite(row.providerPercent)) {
      return `• ${row.label || 'Usage'}: N/A${reset}`;
    }
    const used = Math.round(row.providerPercent);
    const remaining = Math.max(0, Math.min(100, 100 - used));
    return `• ${row.label || 'Usage'}: ${remaining}% remaining (${used}% used)${reset}`;
  });
  const body = `Gemini Quota:\n${lines.join('\n')}`;
  return header ? `${header}\n${body}` : body;
}

const MAX_CREDENTIAL_LINEAGE_ENTRIES = 64;

function readPiOAuthEntryFromAuthJson(env = process.env) {
  const agentDir =
    typeof env?.PI_CODING_AGENT_DIR === 'string' && env.PI_CODING_AGENT_DIR.trim()
      ? env.PI_CODING_AGENT_DIR.trim()
      : path.join(os.homedir(), '.pi', 'agent');
  const authPath = path.join(agentDir, 'auth.json');
  try {
    const st = fs.lstatSync(authPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const entry = parsed?.[PROVIDER_ID];
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

function createCredentialLineageTracker() {
  const secret = crypto.randomBytes(32);
  const accessToLineage = new Map();
  const refreshToLineage = new Map();

  const digest = (kind, value) =>
    crypto.createHmac('sha256', secret).update(kind).update('\0').update(value).digest('hex');

  const putBounded = (map, key, val) => {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > MAX_CREDENTIAL_LINEAGE_ENTRIES) {
      map.delete(map.keys().next().value);
    }
  };

  const bindCredential = (cred, priorRefresh = null) => {
    if (!cred || typeof cred !== 'object') return;
    const refresh = typeof cred.refresh === 'string' && cred.refresh ? cred.refresh : null;
    const access = typeof cred.access === 'string' && cred.access ? cred.access : null;
    if (!refresh || !access) return;
    const priorKey = typeof priorRefresh === 'string' && priorRefresh ? digest('refresh', priorRefresh) : null;
    const refreshKey = digest('refresh', refresh);
    const lineage =
      (priorKey ? refreshToLineage.get(priorKey) : null) ||
      refreshToLineage.get(refreshKey) ||
      `pi-lin:${refreshKey}`;
    putBounded(refreshToLineage, refreshKey, lineage);
    putBounded(accessToLineage, digest('access', access), lineage);
  };

  const resolve = (accessToken) => {
    if (typeof accessToken !== 'string' || !accessToken) return null;
    return accessToLineage.get(digest('access', accessToken)) ?? null;
  };

  return { bindCredential, resolve };
}

export function createGeminiAppProvider({
  createProvider,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  toToolDeclaration,
  auth,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  fetchGoogleHistory,
  decodeSubscription,
  onStreamHandler,
  credentialLineage,
  ...streamDependencies
}) {
  if (typeof createProvider !== 'function') {
    throw new TypeError('createProvider factory is required');
  }

  const lineage = credentialLineage || createCredentialLineageTracker();
  const baseAuth =
    auth ||
    createGeminiOAuthAuth({
      ...(fetchGoogleSubscription ? { fetchGoogleSubscription } : {}),
      ...(fetchGoogleUsageInfo ? { fetchGoogleUsageInfo } : {}),
      ...(fetchGoogleHistory ? { fetchGoogleHistory } : {}),
      ...(decodeSubscription ? { decodeSubscription } : {}),
    });
  const resolvedAuth = {
    ...baseAuth,
    login: async (...args) => {
      const cred = await baseAuth.login(...args);
      lineage.bindCredential(cred);
      return cred;
    },
    refresh: async (cred, ...args) => {
      const next = await baseAuth.refresh(cred, ...args);
      lineage.bindCredential(next, cred?.refresh);
      return next;
    },
    toAuth: async (cred, ...args) => {
      lineage.bindCredential(cred);
      return baseAuth.toAuth(cred, ...args);
    },
  };

  const streamHandler = createGeminiStreamHandler({
    createAssistantMessageEventStream,
    getCurrentSystemPrompt,
    getCurrentTools,
    toToolDeclaration,
    resolveCredentialIdentity: lineage.resolve,
    ...streamDependencies,
  });
  onStreamHandler?.(streamHandler);
  return createProvider({
    id: PROVIDER_ID,
    name: 'Google Gemini App',
    baseUrl: BASE_URL,
    auth: { oauth: resolvedAuth },
    models: MODELS,
    filterModels: filterGeminiModels,
    api: {
      stream: streamHandler.stream,
      streamSimple: streamHandler.streamSimple,
    },
  });
}

export function registerGeminiAppExtension(pi, dependencies = {}) {
  const fetchUsage = dependencies?.fetchGoogleUsageInfo || defaultFetchGoogleUsageInfo;
  const fetchSub = dependencies?.fetchGoogleSubscription || (dependencies?.fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscription);
  const decodeUsage = dependencies?.decodeUsageInfo || defaultDecodeUsageInfo;
  const decodeSub = dependencies?.decodeSubscription || defaultDecodeSubscription;
  const historyFetch = dependencies?.fetchGoogleHistory || dfltHistoryRead;
  const listAllConversations = dependencies?.listAllNativeConversations || defaultListAllNativeConversations;
  const clearAllConversations = dependencies?.clearAllNativeConversations || defaultClearAllNativeConversations;
  const stderr = dependencies?.stderr ?? process.stderr;
  let activeStreamHandler = null;
  let sessionStreamThoughts =
    dependencies?.streamThoughts !== undefined
      ? Boolean(dependencies.streamThoughts)
      : resolvePiStreamThoughts(dependencies?.env ?? process.env);
  const effectiveGetStreamThoughts = dependencies?.getStreamThoughts ?? (() => sessionStreamThoughts);
  const effectivePrefixCache =
    dependencies?.prefixCache !== undefined
      ? Boolean(dependencies.prefixCache)
      : resolvePiPrefixCache(dependencies?.env ?? process.env);
  const lineage = createCredentialLineageTracker();
  const clearIdentitySecret = crypto.randomBytes(32);
  const PENDING_CLEAR_CONFIRM_TTL_MS = 5 * 60_000;
  let pendingClearConfirmation = null; // { identityKey, expiresAt }
  const hmacClearIdentity = (kind, value) =>
    `${kind}:${crypto.createHmac('sha256', clearIdentitySecret).update(kind).update('\0').update(value).digest('hex')}`;
  const resolvePiCredentialIdentity = (token) => {
    if (typeof token !== 'string' || !token) return null;
    const injectedId =
      typeof dependencies?.resolveCredentialIdentity === 'function'
        ? dependencies.resolveCredentialIdentity(token)
        : null;
    if (typeof injectedId === 'string' && injectedId) {
      return hmacClearIdentity('ext', injectedId);
    }
    const linId = lineage.resolve(token);
    if (typeof linId === 'string' && linId) {
      return hmacClearIdentity('lin', linId);
    }
    const storedEntry = readPiOAuthEntryFromAuthJson(dependencies?.env ?? process.env);
    if (storedEntry && storedEntry.access === token) {
      if (typeof storedEntry.refresh === 'string' && storedEntry.refresh) {
        lineage.bindCredential(storedEntry);
        const boundId = lineage.resolve(token);
        if (boundId) return hmacClearIdentity('lin', boundId);
      }
      const storedEmail =
        typeof storedEntry.accountEmail === 'string' && storedEntry.accountEmail.trim()
          ? storedEntry.accountEmail.trim().toLowerCase()
          : typeof storedEntry.email === 'string' && storedEntry.email.trim()
            ? storedEntry.email.trim().toLowerCase()
            : null;
      if (storedEmail) return hmacClearIdentity('email', storedEmail);
    }
    return hmacClearIdentity('tok', token);
  };

  if (dependencies?.createProvider === undefined) {
    const {
      createProvider: _ignoredCreateProvider,
      auth,
      fetchGoogleSubscription: _ignoredFetchSub,
      fetchGoogleUsageInfo: _ignoredFetchUsage,
      fetchGoogleHistory: _ignoredFetchHistory,
      decodeUsageInfo: _ignoredDecodeUsage,
      decodeSubscription: _ignoredDecodeSub,
      ...streamDependencies
    } = dependencies;
    const resolvedAuth =
      auth ||
      createGeminiOAuthAuth({
        ...(dependencies?.fetchGoogleSubscription ? { fetchGoogleSubscription: dependencies.fetchGoogleSubscription } : {}),
        ...(dependencies?.fetchGoogleUsageInfo ? { fetchGoogleUsageInfo: dependencies.fetchGoogleUsageInfo } : {}),
        ...(dependencies?.fetchGoogleHistory ? { fetchGoogleHistory: dependencies.fetchGoogleHistory } : {}),
        ...(dependencies?.decodeSubscription ? { decodeSubscription: dependencies.decodeSubscription } : {}),
      });
    const streamHandler = createGeminiStreamHandler({
      ...streamDependencies,
      getStreamThoughts: effectiveGetStreamThoughts,
      prefixCache: effectivePrefixCache,
      resolveCredentialIdentity: streamDependencies.resolveCredentialIdentity ?? lineage.resolve,
    });
    activeStreamHandler = streamHandler;
    pi.registerProvider(PROVIDER_ID, {
      name: 'Google Gemini App',
      baseUrl: BASE_URL,
      api: API_ID,
      models: MODELS,
      streamSimple: streamHandler.streamSimple,
      oauth: {
        name: resolvedAuth.name,
        login: async (callbacks) => {
          const cred = await resolvedAuth.login({
            signal: callbacks?.signal,
            notify: (ev) => {
              if (ev.type === 'auth_url') {
                callbacks?.onAuth?.({ url: ev.url, instructions: ev.instructions });
              } else if (ev.message) {
                callbacks?.onProgress?.(ev.message);
              }
            },
            prompt: (p) =>
              p.type === 'manual_code' && typeof callbacks?.onManualCodeInput === 'function'
                ? callbacks.onManualCodeInput()
                : callbacks?.onPrompt?.({ message: p.message, placeholder: p.placeholder }),
          });
          lineage.bindCredential(cred);
          return cred;
        },
        refreshToken: async (cred, signal) => {
          const next = await resolvedAuth.refresh(cred, signal);
          lineage.bindCredential(next, cred?.refresh);
          return next;
        },
        getApiKey: (cred) => {
          lineage.bindCredential(cred);
          return cred.access;
        },
        modifyModels: filterGeminiModels,
      },
    });
  } else {
    const provider = createGeminiAppProvider({
      ...dependencies,
      credentialLineage: lineage,
      getStreamThoughts: effectiveGetStreamThoughts,
      prefixCache: effectivePrefixCache,
      onStreamHandler: (handler) => { activeStreamHandler = handler; },
    });
    pi.registerProvider(provider);
  }

  pi.registerCommand('gemini-quota', {
    description: 'Check Gemini account quota and rolling reset windows',
    handler: async (_args, ctx) => {
      let token;
      try {
        token = await ctx.modelRegistry?.getApiKeyForProvider?.('gemini-app');
      } catch (err) {
        ctx.ui?.notify?.(`Failed to retrieve credentials: ${err.message}`, 'error');
        return;
      }
      if (!token) {
        ctx.ui?.notify?.('No active Gemini App token. Run /login gemini-app to sign in.', 'warning');
        return;
      }
      try {
        ctx.ui?.notify?.('Fetching Gemini quota information...', 'info');
        const opts = ctx?.signal ? { signal: ctx.signal } : undefined;
        const [usageRes, subRes] = await Promise.all([
          fetchUsage(token, opts),
          fetchSub ? fetchSub(token, opts).catch(() => null) : Promise.resolve(null),
        ]);
        const decoded = decodeUsage(usageRes.payload);
        let subscription = null;
        if (fetchSub && subRes?.payload) {
          try {
            subscription = decodeSub(subRes.payload);
          } catch {}
        }
        const formatted = formatQuotaDisplay(decoded, subscription);
        ctx.ui?.notify?.(formatted, 'info');
      } catch (err) {
        ctx.ui?.notify?.(`Failed to fetch Gemini quota: ${err.message}`, 'error');
      }
    },
  });

  pi.registerCommand('gemini-thoughts', {
    description: 'Toggle live Gemini thought streaming for this session (on|off|toggle|status)',
    handler: async (args, ctx) => {
      const arg = typeof args === 'string' ? args.trim().toLowerCase() : '';
      if (!arg || arg === 'status') {
        ctx.ui?.notify?.(
          `Gemini live thought streaming is currently ${sessionStreamThoughts ? 'ON' : 'OFF'}. Usage: /gemini-thoughts on|off|toggle`,
          'info',
        );
        return;
      }
      if (arg === 'on' || arg === 'true' || arg === '1') {
        sessionStreamThoughts = true;
      } else if (arg === 'off' || arg === 'false' || arg === '0') {
        sessionStreamThoughts = false;
      } else if (arg === 'toggle') {
        sessionStreamThoughts = !sessionStreamThoughts;
      } else {
        ctx.ui?.notify?.('Invalid argument. Usage: /gemini-thoughts on|off|toggle|status', 'warning');
        return;
      }
      ctx.ui?.notify?.(
        sessionStreamThoughts
          ? 'Gemini live thought streaming enabled for this session (automatic post-thought retry is disabled once thoughts stream).'
          : 'Gemini live thought streaming disabled for this session (full automatic pre-output recovery restored).',
        'info',
      );
    },
  });

  // Read-only diagnostic check for `bard_activity_enabled` (no chat contents, no writes).
  pi.registerCommand('gemini-history', {
    description: 'Check the Gemini Apps Activity (History) setting for this account (read-only)',
    handler: async (args, ctx) => {
      const raw = typeof args === 'string' ? args.trim().toLowerCase() : '';
      const action = raw === '' ? 'status' : raw;
      const say = (msg, level) => deliverNotice(ctx, msg, level, { stderr });
      const rpc = { timeoutMs: 10_000, signal: ctx?.signal };
      if (action !== 'status') {
        return say('Usage: /gemini-history [status] (read-only; manage Gemini History at https://myactivity.google.com/product/gemini)', 'warning');
      }
      let t = null;
      try {
        const key = await ctx?.modelRegistry?.getApiKeyForProvider?.('gemini-app');
        if (typeof key === 'string' && key) t = key;
      } catch {}
      if (!t) return say('No active Gemini App token. Run /login gemini-app to sign in.', 'warning');
      try {
        const value = await historyFetch(t, rpc);
        return say(historyStatusLine(value), value === false ? 'warning' : 'info');
      } catch (err) {
        return say(`Gemini History: Unknown — could not read this account's setting (${historyCode(err, 'HISTORY_CHECK_FAILED')}).`, 'warning');
      }
    },
  });

  pi.registerCommand('gemini-clear-chats', {
    description: 'Permanently delete ALL Gemini conversations on the signed-in Google account',
    handler: async (args, ctx) => {
      const say = (msg, level) => deliverNotice(ctx, msg, level, { stderr });
      const rawArgs = typeof args === 'string' ? args.trim() : '';
      const argTokens = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
      const hasConfirmFlag = argTokens.includes('--confirm');
      if (argTokens.some((tok) => tok !== '--confirm')) {
        say('Usage: /gemini-clear-chats [--confirm]', 'warning');
        return;
      }

      let token = null;
      try {
        const key = await ctx?.modelRegistry?.getApiKeyForProvider?.('gemini-app');
        if (typeof key === 'string' && key) token = key;
      } catch (err) {
        say(`Failed to retrieve credentials: ${err?.message || String(err)}`, 'error');
        return;
      }
      if (!token) {
        say('No active Gemini App token. Run /login gemini-app to sign in.', 'warning');
        return;
      }

      const initialIdentity = resolvePiCredentialIdentity(token);
      const rpcOpts = {
        timeoutMs: 10_000,
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
      };

      if (typeof ctx?.ui?.confirm === 'function') {
        let listed;
        try {
          listed = await listAllConversations(token, rpcOpts);
        } catch (err) {
          say(`Failed to list Gemini conversations: ${err?.message || String(err)}`, 'error');
          return;
        }
        if (!listed?.ok) {
          say(`Failed to list Gemini conversations (${listed?.code || 'CLEANUP_LIST_FAILED'}).`, 'error');
          return;
        }

        const discovered = listed.conversations.length;
        const countLabel = listed.truncated ? `${discovered}+` : String(discovered);
        const title = `Permanently delete ALL Gemini conversations (${countLabel})?`;
        const dangerBody =
          `DANGER: Found ${countLabel} Gemini conversation(s) on your signed-in Google account ` +
          '(including web/mobile Gemini chats, not just Pi chats). ' +
          'Deleting them is permanent and cannot be undone.';
        const confirmed = await ctx.ui.confirm(title, dangerBody);
        if (!confirmed) {
          say('Cancelled. No Gemini conversations were deleted.', 'info');
          return;
        }
        let confirmToken = null;
        try {
          const key = await ctx?.modelRegistry?.getApiKeyForProvider?.('gemini-app');
          if (typeof key === 'string' && key) confirmToken = key;
        } catch (err) {
          say(`Failed to verify credentials after confirmation: ${err?.message || String(err)}`, 'error');
          return;
        }
        if (!confirmToken || resolvePiCredentialIdentity(confirmToken) !== initialIdentity) {
          say(
            'Active Google Gemini account changed during confirmation; refusing to delete. Re-run `/gemini-clear-chats` to inspect the current account.',
            'warning',
          );
          return;
        }
      } else if (!hasConfirmFlag) {
        let listed;
        try {
          listed = await listAllConversations(token, rpcOpts);
        } catch (err) {
          say(`Failed to list Gemini conversations: ${err?.message || String(err)}`, 'error');
          return;
        }
        if (!listed?.ok) {
          say(`Failed to list Gemini conversations (${listed?.code || 'CLEANUP_LIST_FAILED'}).`, 'error');
          return;
        }

        const discovered = listed.conversations.length;
        const countLabel = listed.truncated ? `${discovered}+` : String(discovered);
        pendingClearConfirmation = {
          identityKey: initialIdentity,
          expiresAt: Date.now() + PENDING_CLEAR_CONFIRM_TTL_MS,
        };
        say(
          `DANGER: Found ${countLabel} Gemini conversation(s) on your signed-in Google account ` +
            '(including web/mobile Gemini chats, not just Pi chats). ' +
            'This permanently deletes ALL conversations and cannot be undone. ' +
            'Re-run `/gemini-clear-chats --confirm` to proceed.',
          'warning',
        );
        return;
      } else {
        if (!pendingClearConfirmation || Date.now() > pendingClearConfirmation.expiresAt) {
          pendingClearConfirmation = null;
          say(
            'Confirmation preview missing or expired. Run `/gemini-clear-chats` (without `--confirm`) first to inspect the current account.',
            'warning',
          );
          return;
        }
        if (pendingClearConfirmation.identityKey !== initialIdentity) {
          pendingClearConfirmation = null;
          say(
            'Active Google Gemini account changed since `/gemini-clear-chats` preview; refusing to delete. Run `/gemini-clear-chats` again to inspect the current account.',
            'warning',
          );
          return;
        }
        pendingClearConfirmation = null;
      }

      activeStreamHandler?.clearPiPrefixCache?.();
      let accountChangedDuringClear = false;
      const result = await clearAllConversations({
        getAccessToken: async () => {
          const latestKey = await ctx?.modelRegistry?.getApiKeyForProvider?.('gemini-app');
          if (typeof latestKey !== 'string' || !latestKey) {
            accountChangedDuringClear = true;
            return null;
          }
          if (resolvePiCredentialIdentity(latestKey) !== initialIdentity) {
            accountChangedDuringClear = true;
            return null;
          }
          return latestKey;
        },
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
      });
      if (!result?.ok && accountChangedDuringClear) {
        say(
          'Active Google Gemini account changed while clearing conversations; aborted to protect the new account.',
          'warning',
        );
        return;
      }
      const level = result?.ok ? 'info' : 'warning';
      const codeNote = result?.code ? ` [${result.code}]` : '';
      const truncatedNote = result?.truncated ? ' (listing hit page/item cap; re-run if more remain)' : '';
      say(
        `Gemini conversations cleared${codeNote}: deleted=${result?.deleted ?? 0}, failed=${result?.failed ?? 0}, remaining=${result?.remaining ?? 0}, verified=${Boolean(result?.verified)}${truncatedNote}.`,
        level,
      );
    },
  });
}
